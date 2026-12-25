import { z } from "zod";
import * as fs from "node:fs";
import * as path from "node:path";
import { CharlotteError, CharlotteErrorCode } from "../types/errors.js";
import { logger } from "../utils/logger.js";
import { Auditor, type AuditCategory } from "../dev/auditor.js";
import { defineTool, DEFAULT_SESSION_ID, type ToolDefinition } from "./types.js";
import {
  ensureReady,
  renderActivePage,
  renderAfterAction,
  formatPageResponse,
  handleToolError,
} from "./tool-helpers.js";

// ─── charlotte_dev_serve ───
const devServeTool = defineTool({
  name: "charlotte_dev_serve",
  description:
    "Serve a local directory as a static website and optionally watch for file changes. Navigates to the served URL and returns the page representation. File changes trigger automatic reloads and surface as reload_event on the next tool response. Not available in remote (HTTP) mode.",
  inputSchema: {
    path: z.string().describe("Local directory to serve"),
    port: z.number().optional().describe("Port to serve on (default: auto-assign)"),
    watch: z.boolean().optional().describe("Auto-reload on file changes (default: true)"),
  },
  async handler(deps, { path: directoryPath, port, watch }) {
    try {
      // In remote (HTTP) mode the path names a directory on the SERVER: serving
      // it would hand the server's files to the browser, and the response echoes
      // absolute server paths. Refuse before touching the browser or the
      // filesystem.
      if (deps.config.remoteArtifacts.enabled) {
        throw new CharlotteError(
          CharlotteErrorCode.INVALID_ARGUMENT,
          "charlotte_dev_serve is not available in remote (HTTP) mode: the path would name a " +
            "directory on the server's filesystem, not the client's.",
          "Run Charlotte locally over stdio to serve a local directory, or serve the site " +
            "yourself and navigate to its http(s) URL.",
        );
      }

      await ensureReady(deps);

      if (!deps.devModeState) {
        throw new CharlotteError(
          CharlotteErrorCode.SESSION_ERROR,
          "Dev mode is not available.",
          "DevModeState was not initialized.",
        );
      }

      // Resolve and validate the directory path
      const absoluteDirectoryPath = path.resolve(directoryPath);
      let directoryStats: fs.Stats;
      try {
        directoryStats = fs.statSync(absoluteDirectoryPath);
      } catch {
        throw new CharlotteError(
          CharlotteErrorCode.INVALID_ARGUMENT,
          `Path does not exist: ${absoluteDirectoryPath}`,
          "Provide a valid directory path.",
        );
      }

      if (!directoryStats.isDirectory()) {
        throw new CharlotteError(
          CharlotteErrorCode.INVALID_ARGUMENT,
          `Path is not a directory: ${absoluteDirectoryPath}`,
          "Provide a path to a directory, not a file.",
        );
      }

      const shouldWatch = watch ?? true;

      logger.info("Starting dev serve", {
        directory: absoluteDirectoryPath,
        port,
        watch: shouldWatch,
      });

      const serverInfo = await deps.devModeState.startServing({
        directoryPath: absoluteDirectoryPath,
        port,
        watch: shouldWatch,
        pageManager: deps.pageManager,
      });

      // Navigate the active page to the served URL
      const page = deps.pageManager.getActivePage();
      await page.goto(serverInfo.url, { waitUntil: "load" });

      const representation = await renderActivePage(deps, {
        source: "action",
      });

      // Route through formatPageResponse so the page payload is stripped and
      // size-capped, with the dev_server metadata merged in (#188, #204).
      return formatPageResponse(representation, {
        extra: {
          dev_server: {
            url: serverInfo.url,
            port: serverInfo.port,
            directory: serverInfo.directoryPath,
            watching: shouldWatch,
          },
        },
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_dev_inject ───

let persistentInjectionCounter = 0;

/** Source label for a persisted injection, e.g. `dev_inject#3`. */
function nextPersistentInjectionLabel(): string {
  persistentInjectionCounter += 1;
  return `dev_inject#${persistentInjectionCounter}`;
}

/**
 * Wrap CSS in a script that appends a `<style>` element once `document.head`
 * exists. Init scripts run before the document has a head, so the append is
 * deferred to DOMContentLoaded unless parsing has already finished.
 */
function buildPersistentStyleScript(css: string): string {
  return `(() => {
  const css = ${JSON.stringify(css)};
  const append = () => {
    const style = document.createElement("style");
    style.textContent = css;
    (document.head ?? document.documentElement).appendChild(style);
  };
  if (document.readyState !== "loading") {
    append();
  } else {
    document.addEventListener("DOMContentLoaded", append, { once: true });
  }
})();`;
}

const devInjectTool = defineTool({
  name: "charlotte_dev_inject",
  blockedByDialog: true,
  description:
    "Inject CSS or JavaScript into the current page for testing modifications without editing files. Returns the page representation with a delta showing changes.",
  inputSchema: {
    css: z.string().optional().describe("CSS to inject into the page"),
    js: z.string().optional().describe("JavaScript to execute in the page context"),
    persist: z
      .boolean()
      .default(false)
      .describe(
        "Also run this injection on every future page load in all tabs for the rest of the session (persistent scripts cannot be removed until the server restarts).",
      ),
  },
  async handler(deps, { css, js, persist }) {
    try {
      await ensureReady(deps);

      if (!css && !js) {
        throw new CharlotteError(
          CharlotteErrorCode.INVALID_ARGUMENT,
          "At least one of 'css' or 'js' must be provided.",
          "Provide CSS to inject, JS to execute, or both.",
        );
      }

      const page = deps.pageManager.getActivePage();

      if (persist) {
        if (css) {
          await deps.pageManager.registerInitScript(
            nextPersistentInjectionLabel(),
            buildPersistentStyleScript(css),
          );
        }
        if (js) {
          await deps.pageManager.registerInitScript(nextPersistentInjectionLabel(), js);
        }
      }

      if (css) {
        await page.addStyleTag({ content: css });
        logger.info("Injected CSS", {
          length: css.length,
        });
      }

      if (js) {
        await page.evaluate(js);
        logger.info("Executed injected JS", {
          length: js.length,
        });
      }

      // Brief pause to allow DOM updates to settle
      await new Promise((resolve) => setTimeout(resolve, 50));

      const representation = await renderAfterAction(deps);
      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_dev_audit ───
const devAuditTool = defineTool({
  name: "charlotte_dev_audit",
  blockedByDialog: true,
  description:
    "Run accessibility and quality audits on the current page. Returns findings with severity levels and actionable recommendations.",
  inputSchema: {
    checks: z
      .array(z.enum(["a11y", "performance", "seo", "contrast", "links"]))
      .optional()
      .describe(
        "Audit categories to run. Options: a11y, performance, seo, contrast, links. Default: all categories.",
      ),
  },
  async handler(deps, { checks }) {
    try {
      await ensureReady(deps);

      const page = deps.pageManager.getActivePage();
      const session = await page.createCDPSession();

      const auditor = new Auditor({
        allowPrivateNetworks: deps.config.navigationGuard.allowPrivateNetworks,
      });
      const categories = checks as AuditCategory[] | undefined;

      logger.info("Running dev audit", {
        categories: categories ?? "all",
      });

      try {
        const auditResult = await auditor.audit(page, session, categories);

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ session_id: DEFAULT_SESSION_ID, ...auditResult }, null, 2),
            },
          ],
        };
      } finally {
        await session.detach();
      }
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

export const devModeTools: ToolDefinition[] = [devServeTool, devInjectTool, devAuditTool];
