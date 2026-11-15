import { z } from "zod";
import type { Page } from "puppeteer";
import { CharlotteError, CharlotteErrorCode } from "../types/errors.js";
import type { NavigationDenyInfo } from "../browser/navigation-guard.js";
import { logger } from "../utils/logger.js";
import type { DetailLevel } from "../renderer/renderer-pipeline.js";
import { defineTool, type ToolDefinition } from "./types.js";
import {
  ensureReady,
  renderActivePage,
  formatPageResponse,
  handleToolError,
  checkNavigationUrl,
} from "./tool-helpers.js";

const detailSchema = z
  .enum(["minimal", "summary", "full"])
  .optional()
  .describe(
    '"minimal" (default), "summary" (includes content context), "full" (includes all text content)',
  );

/**
 * Read history position from CDP so we can decide whether a back/forward move
 * is possible BEFORE attempting it.
 *
 * Why not rely solely on `goBack()`/`goForward()` returning null? They return
 * null both when there is no entry to move to AND when the move is a
 * same-document navigation (SPA pushState) that produces no HTTP response. URL
 * comparison has the inverse problem: a same-URL history entry looks like "no
 * navigation happened". Checking `currentIndex` against the history length
 * distinguishes "no entry" from "real (possibly same-URL) navigation" without
 * either false negative (#202).
 */
async function getHistoryPosition(
  page: Page,
): Promise<{ currentIndex: number; entryCount: number }> {
  const client = await page.createCDPSession();
  try {
    const history = (await client.send("Page.getNavigationHistory")) as {
      currentIndex: number;
      entries: unknown[];
    };
    return { currentIndex: history.currentIndex, entryCount: history.entries.length };
  } finally {
    await client.detach().catch(() => {});
  }
}

/**
 * Turn a recorded SSRF-guard refusal (D14) into a legible NAVIGATION_BLOCKED
 * error whose message names the resolved IP and the matched range, and whose
 * suggestion is the exact copy-pasteable `allowPrivateNetworks` fix. The
 * fail-closed-resolution case gets its own wording so a DNS failure is not
 * misread as a private-range hit.
 */
function buildNavigationBlockedError(url: string, block: NavigationDenyInfo): CharlotteError {
  if (block.reason === "resolution-failed") {
    return new CharlotteError(
      CharlotteErrorCode.NAVIGATION_BLOCKED,
      `Navigation to '${url}' was refused: the host could not be resolved, so the ` +
        `SSRF guard failed closed and no connection was attempted.`,
      "Check that the hostname is correct and resolvable from the server. Security " +
        "requires the guard to deny a host it cannot resolve.",
    );
  }
  const resolvedIp = block.ip ?? "an address";
  const matchedRange = block.matchedRange ?? "a private range";
  // The suggestion snippet uses the ACTUAL matched CIDR so it is copy-pasteable.
  const snippetRange = block.matchedRange ?? "10.0.5.0/24";
  return new CharlotteError(
    CharlotteErrorCode.NAVIGATION_BLOCKED,
    `Navigation to '${url}' was blocked: it resolves to ${resolvedIp}, which is in the ` +
      `denied range ${matchedRange}. Private, loopback, link-local, and cloud-metadata ` +
      `address ranges are refused by default in HTTP mode.`,
    `Add the range to allowPrivateNetworks in your config, e.g. ` +
      `"allowPrivateNetworks": ["${snippetRange}"]`,
  );
}

const navigateTool = defineTool({
  name: "charlotte_navigate",
  description:
    "Load a URL in the active page. Returns page representation after navigation. Default minimal detail includes landmarks, headings, and interactive element counts — use charlotte_find to locate specific elements, or pass detail: 'summary' to get the full element list.",
  inputSchema: {
    url: z.string().describe("URL to navigate to"),
    wait_for: z
      .enum(["load", "domcontentloaded", "networkidle"])
      .optional()
      .describe(
        'Wait condition: "load" (default), "domcontentloaded", "networkidle". Note: "networkidle" is unreliable on SPAs with persistent WebSocket connections.',
      ),
    timeout: z.number().optional().describe("Max wait in ms (default: 30000)"),
    detail: detailSchema,
  },
  async handler(deps, { url: requestedUrl, wait_for, timeout, detail }) {
    try {
      // Remote (HTTP) mode opens network URLs only; refuse before any browser
      // activity. Over stdio the URL passes through unchanged.
      const url = checkNavigationUrl(deps, requestedUrl);
      await ensureReady(deps);
      const page = deps.pageManager.getActivePage();

      const waitUntilValue = wait_for ?? "load";
      const navigationTimeout = timeout ?? 30000;

      // Map our wait_for values to Puppeteer's PuppeteerLifeCycleEvent
      const waitUntilMap = {
        load: "load" as const,
        domcontentloaded: "domcontentloaded" as const,
        networkidle: "networkidle0" as const,
      };

      logger.info("Navigating", { url, waitUntil: waitUntilValue });

      // Clear errors before navigation. A successful navigation also resets
      // console/network errors and dom- IDs when the new document commits
      // (PageManager document tracking, #299); this call is still needed to
      // clear lastNavigationBlock per attempt (D14), including attempts that
      // fail before anything commits.
      deps.pageManager.clearErrors();

      try {
        // Focus the active tab before navigation starts, so the tab is
        // focused even while the page is still loading — the same contract
        // charlotte_tab_switch has. Guarded inside PageManager: owned
        // headless browsers only, and skipped when the tab already has
        // focus. Runs after clearErrors() inside this try, so a failure
        // here can't be misreported as a stale NAVIGATION_BLOCKED.
        await deps.pageManager.focusActiveTab();

        await page.goto(url, {
          waitUntil: waitUntilMap[waitUntilValue],
          timeout: navigationTimeout,
        });
      } catch (navigationError: unknown) {
        // The SSRF guard (D14) records a refusal via onDeny before failRequest
        // rejects the goto, so a recorded block here means this navigation was
        // vetoed at the CDP Fetch stage — surface it as NAVIGATION_BLOCKED with
        // the copy-pasteable fix, never as a raw net::ERR_ACCESS_DENIED.
        const navigationBlock = deps.pageManager.getLastNavigationBlock();
        if (navigationBlock) {
          throw buildNavigationBlockedError(url, navigationBlock);
        }

        const errorMessage =
          navigationError instanceof Error ? navigationError.message : String(navigationError);

        // Check for timeout specifically
        if (errorMessage.includes("timeout") || errorMessage.includes("Timeout")) {
          throw new CharlotteError(
            CharlotteErrorCode.TIMEOUT,
            `Navigation to '${url}' timed out after ${navigationTimeout}ms.`,
            'Try using wait_for: "load" instead of "networkidle", or increase the timeout.',
          );
        }

        throw new CharlotteError(
          CharlotteErrorCode.NAVIGATION_FAILED,
          `Navigation to '${url}' failed: ${errorMessage}`,
        );
      }

      // Without document tracking, nothing else marks the new document (#299).
      deps.pageManager.advanceDocumentIfUntracked();

      const detailLevel: DetailLevel = detail ?? "minimal";
      const representation = await renderActivePage(deps, {
        detail: detailLevel,
        source: "action",
      });
      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      // A guard refusal (D14) recorded during this navigation, not already
      // surfaced as a CharlotteError, becomes NAVIGATION_BLOCKED. Covers a
      // history navigation (back/forward/reload) that redirect-hops into a
      // denied host; navigate's own inner catch has already converted its case.
      const navigationBlock = deps.pageManager.getLastNavigationBlock();
      if (navigationBlock && !(error instanceof CharlotteError)) {
        return handleToolError(buildNavigationBlockedError(navigationBlock.url, navigationBlock));
      }
      return handleToolError(error);
    }
  },
});

const backTool = defineTool({
  name: "charlotte_back",
  description: "Navigate back in browser history. Returns page representation after navigation.",
  inputSchema: {
    detail: detailSchema,
  },
  async handler(deps, { detail }) {
    try {
      await ensureReady(deps);
      const page = deps.pageManager.getActivePage();

      logger.info("Navigating back");
      deps.pageManager.clearErrors();

      // Decide possibility from history position, not URL comparison: a
      // same-URL entry (SPA pushState) is a real navigation that URL
      // comparison would misreport as "no previous page" (#202).
      const { currentIndex } = await getHistoryPosition(page);
      if (currentIndex <= 0) {
        throw new CharlotteError(
          CharlotteErrorCode.NAVIGATION_FAILED,
          "No previous page in history.",
        );
      }

      // goBack() returns null for same-document (pushState) navigations even
      // though the move succeeded, so we do not treat null as failure here.
      await page.goBack({ waitUntil: "load" });

      // Without document tracking, nothing else marks the new document (#299).
      deps.pageManager.advanceDocumentIfUntracked();

      const detailLevel: DetailLevel = detail ?? "minimal";
      const representation = await renderActivePage(deps, {
        detail: detailLevel,
        source: "action",
      });
      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      // A guard refusal (D14) recorded during this navigation, not already
      // surfaced as a CharlotteError, becomes NAVIGATION_BLOCKED. Covers a
      // history navigation (back/forward/reload) that redirect-hops into a
      // denied host; navigate's own inner catch has already converted its case.
      const navigationBlock = deps.pageManager.getLastNavigationBlock();
      if (navigationBlock && !(error instanceof CharlotteError)) {
        return handleToolError(buildNavigationBlockedError(navigationBlock.url, navigationBlock));
      }
      return handleToolError(error);
    }
  },
});

const forwardTool = defineTool({
  name: "charlotte_forward",
  description: "Navigate forward in browser history. Returns page representation after navigation.",
  inputSchema: {
    detail: detailSchema,
  },
  async handler(deps, { detail }) {
    try {
      await ensureReady(deps);
      const page = deps.pageManager.getActivePage();

      logger.info("Navigating forward");
      deps.pageManager.clearErrors();

      // Possibility decided from history position rather than URL comparison,
      // so same-URL SPA entries are not misreported as "no forward page" (#202).
      const { currentIndex, entryCount } = await getHistoryPosition(page);
      if (currentIndex >= entryCount - 1) {
        throw new CharlotteError(
          CharlotteErrorCode.NAVIGATION_FAILED,
          "No forward page in history.",
        );
      }

      // goForward() returns null for same-document (pushState) navigations
      // even though the move succeeded, so null is not treated as failure.
      await page.goForward({ waitUntil: "load" });

      // Without document tracking, nothing else marks the new document (#299).
      deps.pageManager.advanceDocumentIfUntracked();

      const detailLevel: DetailLevel = detail ?? "minimal";
      const representation = await renderActivePage(deps, {
        detail: detailLevel,
        source: "action",
      });
      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      // A guard refusal (D14) recorded during this navigation, not already
      // surfaced as a CharlotteError, becomes NAVIGATION_BLOCKED. Covers a
      // history navigation (back/forward/reload) that redirect-hops into a
      // denied host; navigate's own inner catch has already converted its case.
      const navigationBlock = deps.pageManager.getLastNavigationBlock();
      if (navigationBlock && !(error instanceof CharlotteError)) {
        return handleToolError(buildNavigationBlockedError(navigationBlock.url, navigationBlock));
      }
      return handleToolError(error);
    }
  },
});

const reloadTool = defineTool({
  name: "charlotte_reload",
  description: "Reload the current page. Returns page representation after reload.",
  inputSchema: {
    hard: z.boolean().optional().describe("Bypass cache (default: false)"),
    detail: detailSchema,
  },
  async handler(deps, { hard, detail }) {
    try {
      await ensureReady(deps);
      const page = deps.pageManager.getActivePage();

      const bypassCache = hard ?? false;
      logger.info("Reloading page", { hard: bypassCache });
      deps.pageManager.clearErrors();

      if (bypassCache) {
        // Use CDP to reload with cache bypass.
        const client = await page.createCDPSession();
        try {
          // Register the navigation wait BEFORE sending Page.reload. Fast
          // localhost reloads can complete before waitForNavigation attaches,
          // producing a spurious 30s timeout if registered afterwards (#202).
          const navigationPromise = page.waitForNavigation({ waitUntil: "load" });
          await client.send("Page.reload", { ignoreCache: true });
          await navigationPromise;
        } finally {
          // Always detach so the ad-hoc session does not leak even if the
          // reload throws (#202).
          await client.detach().catch(() => {});
        }
      } else {
        await page.reload({ waitUntil: "load" });
      }

      // Without document tracking, nothing else marks the new document (#299).
      deps.pageManager.advanceDocumentIfUntracked();

      const detailLevel: DetailLevel = detail ?? "minimal";
      const representation = await renderActivePage(deps, {
        detail: detailLevel,
        source: "action",
      });
      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      // A guard refusal (D14) recorded during this navigation, not already
      // surfaced as a CharlotteError, becomes NAVIGATION_BLOCKED. Covers a
      // history navigation (back/forward/reload) that redirect-hops into a
      // denied host; navigate's own inner catch has already converted its case.
      const navigationBlock = deps.pageManager.getLastNavigationBlock();
      if (navigationBlock && !(error instanceof CharlotteError)) {
        return handleToolError(buildNavigationBlockedError(navigationBlock.url, navigationBlock));
      }
      return handleToolError(error);
    }
  },
});

export const navigationTools: ToolDefinition[] = [navigateTool, backTool, forwardTool, reloadTool];
