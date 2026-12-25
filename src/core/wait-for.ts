import { z } from "zod";
import type { Page } from "puppeteer";
import { CharlotteError, CharlotteErrorCode } from "../types/errors.js";
import { isTransientEvalError } from "../utils/wait.js";
import { logger } from "../utils/logger.js";
import {
  defineTool,
  DEFAULT_SESSION_ID,
  type SessionContext,
  type ToolDefinition,
} from "./types.js";
import {
  ensureReady,
  renderActivePage,
  renderAfterAction,
  formatPageResponse,
  capPagePayload,
  handleToolError,
  isElementPresentOnActivePage,
  readDomQueryElementState,
} from "./tool-helpers.js";

// ─── charlotte_wait_for ───
const waitForTool = defineTool({
  name: "charlotte_wait_for",
  blockedByDialog: true,
  description:
    "Wait for a condition to be met on the page. Returns page representation when the condition is satisfied, or a TIMEOUT error.",
  inputSchema: {
    element_id: z.string().optional().describe("Wait for specific element to appear/change"),
    state: z
      .enum(["visible", "hidden", "enabled", "disabled", "exists", "removed"])
      .optional()
      .describe("Target element state to wait for"),
    text: z.string().optional().describe("Wait for text to appear on the page"),
    selector: z.string().optional().describe("Wait for CSS selector to match"),
    js: z.string().optional().describe("Wait for JS expression to return truthy"),
    timeout: z.number().optional().describe("Max wait in ms (default: 10000)"),
  },
  async handler(deps, { element_id, state, text, selector, js, timeout }) {
    try {
      await ensureReady(deps);
      const page = deps.pageManager.getActivePage();
      const waitTimeout = timeout ?? 10000;

      // Validate that at least one condition is provided
      if (!element_id && !text && !selector && !js) {
        throw new CharlotteError(
          CharlotteErrorCode.INVALID_ARGUMENT,
          "At least one wait condition is required (element_id, text, selector, or js).",
        );
      }

      // `state` only applies to an element target. Without element_id it is
      // silently ignored, which masks caller mistakes — reject it (#204).
      if (state && !element_id) {
        throw new CharlotteError(
          CharlotteErrorCode.INVALID_ARGUMENT,
          "'state' requires 'element_id' — it describes the target element's state.",
          "Provide an element_id, or drop 'state' and wait on text/selector/js instead.",
        );
      }

      logger.info("Waiting for condition", {
        element_id,
        state,
        text,
        selector,
        js,
        timeout: waitTimeout,
      });

      // Build a composite wait condition
      let lastExceptionText: string | undefined;
      const satisfied = await pollWaitForCondition(
        deps,
        page,
        { element_id, state, text, selector, js },
        waitTimeout,
        (exceptionText) => {
          lastExceptionText = exceptionText;
        },
      );

      if (!satisfied) {
        const representation = await renderAfterAction(deps);
        const timeoutMessage = lastExceptionText
          ? `Wait condition not met within ${waitTimeout}ms. JS expression threw: ${lastExceptionText}`
          : `Wait condition not met within ${waitTimeout}ms.`;
        const timeoutError = new CharlotteError(
          CharlotteErrorCode.TIMEOUT,
          timeoutMessage,
          "The current page state is included in the response. Consider increasing timeout or adjusting your condition.",
        );
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                session_id: DEFAULT_SESSION_ID,
                ...timeoutError.toResponse(),
                page: capPagePayload(representation, deps.config.limits.maxResponseBytes),
              }),
            },
          ],
          isError: true,
        };
      }

      const representation = await renderAfterAction(deps);
      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

export const waitForTools: ToolDefinition[] = [waitForTool];

/**
 * Poll for complex wait_for conditions that may involve element state checks.
 *
 * Throws CharlotteError(INVALID_ARGUMENT) immediately if the `js` expression
 * evaluates to a function (agent passed a lambda instead of an expression).
 *
 * @param onException - optional callback invoked with the exception text each time
 *   the JS expression throws; the last recorded text is included in timeout errors.
 */
async function pollWaitForCondition(
  deps: SessionContext,
  page: Page,
  condition: {
    element_id?: string;
    state?: string;
    text?: string;
    selector?: string;
    js?: string;
  },
  timeoutMs: number,
  onException?: (exceptionText: string) => void,
): Promise<boolean> {
  const pollInterval = 100;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    let allSatisfied = true;

    // Check element_id + state condition
    if (condition.element_id) {
      const targetState = condition.state ?? "exists";
      const elementSatisfied = await checkElementCondition(deps, condition.element_id, targetState);
      if (!elementSatisfied) allSatisfied = false;
    }

    // Check text condition
    if (allSatisfied && condition.text) {
      const textFound = await page.evaluate((searchText) => {
        return document.body?.innerText?.includes(searchText) ?? false;
      }, condition.text);
      if (!textFound) allSatisfied = false;
    }

    // Check selector condition
    if (allSatisfied && condition.selector) {
      const selectorMatched = await page.$(condition.selector);
      if (!selectorMatched) allSatisfied = false;
    }

    // Check JS condition via CDP Runtime.evaluate (matches evaluate.ts pattern)
    if (allSatisfied && condition.js) {
      const cdpSession = await page.createCDPSession();
      try {
        const evalResult = await cdpSession.send("Runtime.evaluate", {
          expression: condition.js,
          returnByValue: true,
          awaitPromise: true,
          timeout: Math.max(0, deadline - Date.now()),
        });

        // Detect function-type results: agent passed a lambda instead of an expression.
        // Fail immediately with INVALID_ARGUMENT — polling would never fix this.
        if (evalResult.result.type === "function") {
          throw new CharlotteError(
            CharlotteErrorCode.INVALID_ARGUMENT,
            "The 'js' condition evaluated to a function. Pass an expression (e.g. `document.title === 'x'`), not a function literal (e.g. `() => ...`).",
            "Change the 'js' parameter to a plain expression that returns a truthy/falsy value.",
          );
        }

        // Track exception text so it can be surfaced in the timeout error message.
        if (evalResult.exceptionDetails) {
          const exceptionText =
            evalResult.exceptionDetails.text ??
            evalResult.exceptionDetails.exception?.description ??
            "unknown exception";
          onException?.(exceptionText);
          allSatisfied = false;
        } else {
          // Truthy if the value is truthy OR the result is a non-null object
          // (handles DOM nodes that serialize to `{}` under returnByValue).
          const resultValue = evalResult.result.value;
          const resultType = evalResult.result.type;
          const isTruthy =
            !!resultValue ||
            (resultType === "object" && evalResult.result.subtype !== "null" && !resultValue);
          if (!isTruthy) allSatisfied = false;
        }
      } catch (err) {
        // Re-throw CharlotteErrors (e.g. INVALID_ARGUMENT) so the handler can return them.
        if (err instanceof CharlotteError) {
          throw err;
        }
        // Transient protocol errors (navigation/context teardown) can clear on
        // the next poll iteration — treat as "not satisfied" and keep polling.
        if (isTransientEvalError(err)) {
          allSatisfied = false;
        } else {
          // Non-transient protocol/serialization errors (e.g. a cyclic or
          // non-serializable result requested under returnByValue) will never
          // be fixed by polling. Surface them immediately. (#198)
          const message = err instanceof Error ? err.message : String(err);
          throw new CharlotteError(
            CharlotteErrorCode.INVALID_ARGUMENT,
            `The 'js' condition could not be evaluated: ${message}`,
            "The expression returned a value that cannot be serialized (e.g. a cyclic object or `window`). Return a primitive or a plain serializable value instead.",
          );
        }
      } finally {
        await cdpSession.detach().catch(() => {});
      }
    }

    if (allSatisfied) return true;

    const remainingTime = deadline - Date.now();
    if (remainingTime <= 0) break;

    await new Promise((resolve) => setTimeout(resolve, Math.min(pollInterval, remainingTime)));
  }

  return false;
}

/**
 * Check if an element meets a specific state condition.
 */
async function checkElementCondition(
  deps: SessionContext,
  elementId: string,
  targetState: string,
): Promise<boolean> {
  switch (targetState) {
    case "exists": {
      // Always re-render so newly-appearing elements (not yet in the ID map) are detected.
      // Without re-rendering, the exists check polls a frozen map and always misses elements
      // that appeared after the last render — guaranteed timeout (#193).
      await renderActivePage(deps, { detail: "minimal" });
      // A dom- ID from another tab stays in the shared ID map; it is not on
      // the active page, so it does not count as existing here (#299). Nor
      // does a dom- ID whose element has been removed from the document.
      return isElementPresentOnActivePage(deps, elementId);
    }
    case "removed": {
      // Always re-render before declaring the element gone, so a stale ID in the map
      // doesn't produce a false positive (#193).
      await renderActivePage(deps, { detail: "minimal" });
      return !(await isElementPresentOnActivePage(deps, elementId));
    }
    case "visible":
    case "hidden":
    case "enabled":
    case "disabled": {
      // Re-render to get fresh state
      const representation = await renderActivePage(deps, { detail: "minimal" });

      // A dom- ID (charlotte_find selector mode) never appears in the
      // interactive list, so its state is read from the element itself.
      // Deciding it from the list made "hidden" and "disabled" true at once
      // and "visible" and "enabled" never true.
      const domElementState = await readDomQueryElementState(deps, elementId);
      if (domElementState !== undefined) {
        if (domElementState === null) {
          return targetState === "hidden" || targetState === "disabled";
        }
        switch (targetState) {
          case "visible":
            return domElementState.visible;
          case "hidden":
            return !domElementState.visible;
          case "enabled":
            return domElementState.enabled;
          case "disabled":
            return !domElementState.enabled;
        }
      }

      const element = representation.interactive.find((el) => el.id === elementId);
      if (!element) {
        // Element doesn't exist — "hidden" and "disabled" are satisfied, others not
        return targetState === "hidden" || targetState === "disabled";
      }

      // The extractor omits default-valued state to keep output compact: `visible`
      // and `enabled` are only ever set when false, so absence means true.
      switch (targetState) {
        case "visible":
          return element.state.visible !== false;
        case "hidden":
          return element.state.visible === false;
        case "enabled":
          return element.state.enabled !== false;
        case "disabled":
          return element.state.enabled === false;
      }
      return false;
    }
    default:
      return false;
  }
}
