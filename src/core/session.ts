import * as fs from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import { logger } from "../utils/logger.js";
import type { AutoSnapshotMode, DialogAutoDismiss } from "../types/config.js";
import {
  resolveDeviceEmulation,
  applyNamedDevice,
  applyPlainViewport,
} from "./device-emulation.js";
import {
  defineTool,
  DEFAULT_SESSION_ID,
  type SessionContext,
  type ToolDefinition,
} from "./types.js";
import {
  ensureReady,
  renderActivePage,
  formatPageResponse,
  handleToolError,
  coercedBoolean,
  isRealPathWithin,
  checkNavigationUrl,
} from "./tool-helpers.js";
import { CharlotteError, CharlotteErrorCode } from "../types/errors.js";

const CookieSchema = z.object({
  name: z.string().describe("Cookie name"),
  value: z.string().describe("Cookie value"),
  domain: z.string().describe("Cookie domain"),
  path: z.string().optional().describe("Cookie path (default: '/')"),
  secure: coercedBoolean.optional().describe("Secure flag"),
  httpOnly: coercedBoolean.optional().describe("HttpOnly flag"),
  sameSite: z.enum(["Strict", "Lax", "None"]).optional().describe("SameSite attribute"),
});

// ─── charlotte_get_cookies ───
const getCookiesTool = defineTool({
  name: "charlotte_get_cookies",
  description:
    "Get cookies for the active page. Optionally filter by URL(s). Returns cookie name, value, domain, path, and flags.",
  inputSchema: {
    urls: z
      .array(z.string())
      .optional()
      .describe("URLs to filter cookies by. If omitted, returns cookies for the current page URL."),
  },
  async handler(deps, { urls }) {
    try {
      await ensureReady(deps);
      const page = deps.pageManager.getActivePage();

      logger.info("Getting cookies", { urls });

      const cookies = urls?.length ? await page.cookies(...urls) : await page.cookies();

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              session_id: DEFAULT_SESSION_ID,
              cookies: cookies.map((c) => ({
                name: c.name,
                value: c.value,
                domain: c.domain,
                path: c.path,
                expires: c.expires,
                httpOnly: c.httpOnly,
                secure: c.secure,
                sameSite: c.sameSite,
              })),
              count: cookies.length,
            }),
          },
        ],
      };
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_clear_cookies ───
const clearCookiesTool = defineTool({
  name: "charlotte_clear_cookies",
  description:
    "Clear cookies from the browser. Optionally filter by name(s) to remove specific cookies. Without a filter, clears all cookies for the current page.",
  inputSchema: {
    names: z
      .array(z.string())
      .optional()
      .describe("Cookie names to delete. If omitted, clears all cookies for the current page."),
  },
  async handler(deps, { names }) {
    try {
      await ensureReady(deps);
      const page = deps.pageManager.getActivePage();

      logger.info("Clearing cookies", { names });

      const currentCookies = await page.cookies();
      const cookiesToDelete = names
        ? currentCookies.filter((c) => names.includes(c.name))
        : currentCookies;

      await page.deleteCookie(...cookiesToDelete);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              session_id: DEFAULT_SESSION_ID,
              success: true,
              cleared: cookiesToDelete.length,
              names: cookiesToDelete.map((c) => c.name),
            }),
          },
        ],
      };
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_set_cookies ───
const setCookiesTool = defineTool({
  name: "charlotte_set_cookies",
  description:
    "Set cookies on the active page. Cookies persist for subsequent navigations within matching domains.",
  inputSchema: {
    cookies: z.array(CookieSchema).describe("Array of cookie objects to set"),
  },
  async handler(deps, { cookies }) {
    try {
      await ensureReady(deps);
      const page = deps.pageManager.getActivePage();

      logger.info("Setting cookies", { count: cookies.length });

      const puppeteerCookies = cookies.map((cookie) => ({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path ?? "/",
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite as "Strict" | "Lax" | "None" | undefined,
      }));

      await page.setCookie(...puppeteerCookies);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              session_id: DEFAULT_SESSION_ID,
              success: true,
              cookies_set: cookies.length,
              details: cookies.map((c) => ({
                name: c.name,
                domain: c.domain,
                path: c.path ?? "/",
              })),
            }),
          },
        ],
      };
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_set_headers ───
const setHeadersTool = defineTool({
  name: "charlotte_set_headers",
  blockedByDialog: true,
  description:
    "Set extra HTTP headers for subsequent requests. Headers persist for all navigations on the active page.",
  inputSchema: {
    headers: z
      .record(z.string(), z.string())
      .describe("Key-value header pairs (e.g. { 'Authorization': 'Bearer token' })"),
  },
  async handler(deps, { headers }) {
    try {
      await ensureReady(deps);
      const page = deps.pageManager.getActivePage();

      logger.info("Setting extra HTTP headers", {
        headerNames: Object.keys(headers),
      });

      await page.setExtraHTTPHeaders(headers);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              session_id: DEFAULT_SESSION_ID,
              success: true,
              headers_set: Object.keys(headers),
            }),
          },
        ],
      };
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

/**
 * Validate a directory passed to charlotte_configure.
 *
 * - Remote (HTTP) mode refuses: the client cannot see the server's filesystem,
 *   and echoing or repointing server paths would break invariant I8.
 * - Otherwise the directory must lie within `allowedWorkspaceRoot` (cwd when
 *   unset), checked through symlinks on the nearest existing ancestor before
 *   anything is created. The agent is trusted within the workspace; this is a
 *   boundary against repointing writes outside it.
 *
 * Returns the normalized absolute directory.
 */
async function validateConfigurableDirectory(
  deps: SessionContext,
  optionName: "screenshot_dir" | "output_dir",
  requestedDir: string,
): Promise<string> {
  if (deps.config.remoteArtifacts.enabled) {
    throw new CharlotteError(
      CharlotteErrorCode.INVALID_ARGUMENT,
      `${optionName} cannot be changed in remote (HTTP) mode: it names a directory on the server.`,
      "Omit this option. The server operator sets artifact directories in the server config.",
    );
  }
  const workspaceRoot = path.resolve(deps.config.allowedWorkspaceRoot ?? process.cwd());
  const resolvedDir = path.resolve(requestedDir);
  if (!(await isRealPathWithin(resolvedDir, workspaceRoot))) {
    throw new CharlotteError(
      CharlotteErrorCode.INVALID_ARGUMENT,
      `${optionName} '${requestedDir}' resolves outside the allowed workspace root '${workspaceRoot}'.`,
      "Use a path within the workspace (symlinks pointing outside it are not followed), " +
        "or start Charlotte from a different working directory.",
    );
  }
  return resolvedDir;
}

// ─── charlotte_configure ───
const configureTool = defineTool({
  name: "charlotte_configure",
  description: "Configure Charlotte runtime settings. Changes take effect immediately.",
  inputSchema: {
    snapshot_depth: z
      .number()
      .optional()
      .describe("Ring buffer size for snapshots (default: 50, min: 5, max: 500)"),
    auto_snapshot: z
      .enum(["every_action", "observe_only", "manual"])
      .optional()
      .describe(
        '"every_action" (default) — snapshot after every tool, "observe_only" — only on observe, "manual" — only with explicit snapshot: true',
      ),
    screenshot_dir: z
      .string()
      .optional()
      .describe(
        "Directory for persistent screenshot artifacts. Changes take effect immediately; existing artifacts remain in the previous directory.",
      ),
    dialog_auto_dismiss: z
      .enum(["none", "accept_alerts", "accept_all", "dismiss_all"])
      .optional()
      .describe(
        'Auto-dismiss behavior for JS dialogs. "none" (default) queues for charlotte_dialog.',
      ),
    output_dir: z
      .string()
      .optional()
      .describe(
        "Directory for large tool output files (used by output_file parameter on observe, screenshot, console, requests). Created automatically if it doesn't exist.",
      ),
    include_iframes: coercedBoolean
      .optional()
      .describe(
        "Include iframe content in page representations (default: false). Extracts accessibility tree, interactive elements, and content from child frames.",
      ),
    iframe_depth: z
      .number()
      .optional()
      .describe("Maximum iframe nesting depth to traverse (default: 3, min: 1, max: 10)"),
  },
  async handler(
    deps,
    {
      snapshot_depth,
      auto_snapshot,
      screenshot_dir,
      dialog_auto_dismiss,
      output_dir,
      include_iframes,
      iframe_depth,
    },
  ) {
    try {
      logger.info("Configuring Charlotte", { snapshot_depth, auto_snapshot, screenshot_dir });

      // Validate both directories before applying ANY setting, so a rejected
      // directory does not leave the other options half-applied.
      const validatedScreenshotDir =
        screenshot_dir !== undefined
          ? await validateConfigurableDirectory(deps, "screenshot_dir", screenshot_dir)
          : undefined;
      const validatedOutputDir =
        output_dir !== undefined
          ? await validateConfigurableDirectory(deps, "output_dir", output_dir)
          : undefined;

      if (snapshot_depth !== undefined) {
        deps.snapshotStore.setDepth(snapshot_depth);
        deps.config.snapshotDepth = Math.max(5, Math.min(500, snapshot_depth));
      }

      if (auto_snapshot !== undefined) {
        deps.config.autoSnapshot = auto_snapshot as AutoSnapshotMode;
      }

      if (validatedScreenshotDir !== undefined) {
        deps.config.screenshotDir = validatedScreenshotDir;
        await deps.artifactStore.setScreenshotDir(validatedScreenshotDir);
      }

      if (dialog_auto_dismiss !== undefined) {
        deps.config.dialogAutoDismiss = dialog_auto_dismiss as DialogAutoDismiss;
      }

      if (validatedOutputDir !== undefined) {
        deps.config.outputDir = validatedOutputDir;
        await fs.mkdir(validatedOutputDir, { recursive: true });
      }

      if (include_iframes !== undefined) {
        deps.config.includeIframes = include_iframes;
      }

      if (iframe_depth !== undefined) {
        deps.config.iframeDepth = Math.max(1, Math.min(10, iframe_depth));
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              session_id: DEFAULT_SESSION_ID,
              success: true,
              config: {
                snapshot_depth: deps.config.snapshotDepth,
                auto_snapshot: deps.config.autoSnapshot,
                // I8: no server filesystem paths over HTTP.
                ...(deps.config.remoteArtifacts.enabled
                  ? {}
                  : { screenshot_dir: deps.artifactStore.screenshotDir }),
                dialog_auto_dismiss: deps.config.dialogAutoDismiss,
                ...(deps.config.remoteArtifacts.enabled
                  ? {}
                  : { output_dir: deps.config.outputDir ?? null }),
                include_iframes: deps.config.includeIframes,
                iframe_depth: deps.config.iframeDepth,
              },
            }),
          },
        ],
      };
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_tabs ───
const tabsTool = defineTool({
  name: "charlotte_tabs",
  description: "List all open browser tabs with their URLs, titles, and active status.",
  inputSchema: {},
  async handler(deps) {
    try {
      await ensureReady(deps);

      const tabs = await deps.pageManager.listTabs();

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ session_id: DEFAULT_SESSION_ID, tabs }),
          },
        ],
      };
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_tab_open ───
const tabOpenTool = defineTool({
  name: "charlotte_tab_open",
  description:
    "Open a new browser tab. Optionally navigate to a URL. The new tab becomes the active tab.",
  inputSchema: {
    url: z.string().optional().describe("URL to navigate to (default: blank page)"),
  },
  async handler(deps, { url: requestedUrl }) {
    try {
      // Same rule as charlotte_navigate, checked before the tab is created.
      const url = requestedUrl ? checkNavigationUrl(deps, requestedUrl) : undefined;
      await ensureReady(deps);

      const tabId = await deps.pageManager.openTab(deps.browserManager, url);
      logger.info("Opened new tab", { tabId, url });

      const representation = await renderActivePage(deps, {
        source: "action",
      });

      // Route through formatPageResponse so the page payload is stripped/size-
      // capped like every other tool, with the new tab_id merged in (#188, #204).
      return formatPageResponse(representation, {
        extra: { tab_id: tabId },
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_tab_switch ───
const tabSwitchTool = defineTool({
  name: "charlotte_tab_switch",
  description:
    "Switch to a different browser tab by its tab ID. Returns the page representation of the activated tab.",
  inputSchema: {
    tab_id: z.string().describe("ID of the tab to switch to"),
  },
  async handler(deps, { tab_id }) {
    try {
      await ensureReady(deps);

      await deps.pageManager.switchTab(tab_id);
      logger.info("Switched to tab", { tab_id });

      const representation = await renderActivePage(deps, {
        source: "action",
      });

      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_tab_close ───
const tabCloseTool = defineTool({
  name: "charlotte_tab_close",
  description:
    "Close a browser tab by its ID. If the closed tab was active, switches to the first remaining tab.",
  inputSchema: {
    tab_id: z.string().describe("ID of the tab to close"),
  },
  async handler(deps, { tab_id }) {
    try {
      await ensureReady(deps);

      await deps.pageManager.closeTab(tab_id);
      logger.info("Closed tab", { tab_id });

      const remainingTabs = await deps.pageManager.listTabs();

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              session_id: DEFAULT_SESSION_ID,
              success: true,
              closed: tab_id,
              remaining_tabs: remainingTabs,
            }),
          },
        ],
      };
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_viewport ───

const viewportTool = defineTool({
  name: "charlotte_viewport",
  blockedByDialog: true,
  description:
    'Change the browser viewport. Use custom width/height, a generic preset (dimensions only), or a named device like "iPhone 15" (any Puppeteer KnownDevices name), which also emulates device pixel ratio, touch, mobile mode, and user agent. Returns page representation at the new viewport size.',
  inputSchema: {
    width: z.number().min(1).optional().describe("Viewport width in pixels"),
    height: z.number().min(1).optional().describe("Viewport height in pixels"),
    device: z
      .string()
      .optional()
      .describe(
        'Device preset (overrides width/height). Generic: "mobile" = 393×852, "tablet" = 768×1024, "desktop" = 1440×900. Or any Puppeteer KnownDevices name (e.g. "iPhone 15", "Pixel 5", "iPad Pro"), matched case-insensitively.',
      ),
  },
  async handler(deps, { width, height, device }) {
    try {
      await ensureReady(deps);
      const page = deps.pageManager.getActivePage();
      const { defaultViewport, deviceViewportPresets } = deps.config;

      let appliedEmulation: Record<string, unknown> | undefined;

      if (device) {
        const resolution = resolveDeviceEmulation(device, deviceViewportPresets);
        if (resolution.kind === "named") {
          logger.info("Emulating named device", { device: resolution.name });
          await applyNamedDevice(page, resolution.name, resolution.descriptor);
          const { descriptor } = resolution;
          appliedEmulation = {
            device: resolution.name,
            user_agent: descriptor.userAgent,
            device_scale_factor: descriptor.viewport.deviceScaleFactor,
            has_touch: descriptor.viewport.hasTouch,
            is_mobile: descriptor.viewport.isMobile,
          };
        } else {
          logger.info("Setting viewport", {
            width: resolution.width,
            height: resolution.height,
            device: resolution.preset,
          });
          await applyPlainViewport(page, resolution.width, resolution.height);
        }
      } else {
        const viewportWidth = width ?? defaultViewport.width;
        const viewportHeight = height ?? defaultViewport.height;
        logger.info("Setting viewport", { width: viewportWidth, height: viewportHeight });
        await applyPlainViewport(page, viewportWidth, viewportHeight);
      }

      const representation = await renderActivePage(deps, {
        source: "action",
      });

      return formatPageResponse(representation, {
        ...(appliedEmulation ? { extra: { emulation: appliedEmulation } } : {}),
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_network ───

const THROTTLE_PRESETS: Record<
  string,
  {
    offline: boolean;
    downloadThroughput: number;
    uploadThroughput: number;
    latency: number;
  }
> = {
  "3g": {
    offline: false,
    downloadThroughput: (1.6 * 1024 * 1024) / 8,
    uploadThroughput: (750 * 1024) / 8,
    latency: 150,
  },
  "4g": {
    offline: false,
    downloadThroughput: (4 * 1024 * 1024) / 8,
    uploadThroughput: (3 * 1024 * 1024) / 8,
    latency: 20,
  },
  offline: {
    offline: true,
    downloadThroughput: 0,
    uploadThroughput: 0,
    latency: 0,
  },
  none: {
    offline: false,
    downloadThroughput: -1,
    uploadThroughput: -1,
    latency: 0,
  },
};

const networkTool = defineTool({
  name: "charlotte_network",
  blockedByDialog: true,
  description:
    "Configure network conditions for the active page. Set throttling presets, block URL patterns, or enable request logging.",
  inputSchema: {
    throttle: z
      .enum(["3g", "4g", "offline", "none"])
      .optional()
      .describe(
        'Network throttling preset. "3g" = slow, "4g" = fast mobile, "offline" = no network, "none" = disable throttling',
      ),
    block: z
      .array(z.string())
      .optional()
      .describe(
        'URL patterns to block (e.g. ["*.ads.com", "tracking.js"]). Pass empty array to clear.',
      ),
  },
  async handler(deps, { throttle, block }) {
    try {
      await ensureReady(deps);
      const page = deps.pageManager.getActivePage();
      // Use the cached long-lived CDP session rather than creating a fresh one: blocking
      // rules die with their session, so the cached session (which lives as long as the
      // page) is the correct lifetime — and a fresh session would be leaked (never
      // detached). Network is NOT pre-enabled on this session (the render path doesn't
      // need it), so enable it here explicitly; without it setBlockedURLs and
      // emulateNetworkConditions are silent no-ops (#192). Idempotent per session.
      const session = await deps.cdpSessionManager.getSession(page);
      await session.send("Network.enable");

      const appliedSettings: {
        throttle?: string;
        blocked_patterns?: string[];
      } = {};

      if (throttle !== undefined) {
        const preset = THROTTLE_PRESETS[throttle];
        await session.send("Network.emulateNetworkConditions", preset);
        appliedSettings.throttle = throttle;
        logger.info("Applied network throttling", { throttle });
      }

      if (block !== undefined) {
        await session.send("Network.setBlockedURLs", { urls: block });
        appliedSettings.blocked_patterns = block;
        logger.info("Set blocked URL patterns", {
          patternCount: block.length,
        });
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              session_id: DEFAULT_SESSION_ID,
              success: true,
              network: appliedSettings,
            }),
          },
        ],
      };
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

export const sessionTools: ToolDefinition[] = [
  getCookiesTool,
  clearCookiesTool,
  setCookiesTool,
  setHeadersTool,
  configureTool,
  tabsTool,
  tabOpenTool,
  tabSwitchTool,
  tabCloseTool,
  viewportTool,
  networkTool,
];
