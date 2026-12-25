import { z } from "zod";
import type { CDPSession } from "puppeteer";
import { CharlotteError, CharlotteErrorCode } from "../types/errors.js";
import { logger } from "../utils/logger.js";
import { defineTool, DEFAULT_SESSION_ID, type ToolDefinition } from "./types.js";
import { ensureReady, handleToolError } from "./tool-helpers.js";

/**
 * Default cap for evaluate results.
 *
 * The live ceiling comes from `config.limits.maxEvaluateBytes` (#188); this is
 * the fallback for a context whose config does not carry one.
 */
const DEFAULT_MAX_EVALUATE_BYTES = 256_000;

const evaluateTool = defineTool({
  name: "charlotte_evaluate",
  blockedByDialog: true,
  description:
    "Execute JavaScript in page context. Supports single expressions and multi-statement code. Returns the completion value of the last expression-statement.",
  inputSchema: {
    expression: z.string().describe("JS expression or multi-statement code to evaluate"),
    timeout: z.number().optional().describe("Max execution time in ms (default: 5000)"),
    await_promise: z
      .boolean()
      .optional()
      .describe("If the expression returns a Promise, await it before returning (default: true)"),
  },
  async handler(deps, { expression, timeout, await_promise }) {
    const evaluationTimeout = timeout ?? 5000;
    const shouldAwaitPromise = await_promise ?? true;

    let cdpSession: CDPSession | undefined;
    // Track the race fallback timer so it can be cleared once the CDP call
    // settles — otherwise it leaks a pending timer (and keeps the event loop
    // alive ~500ms past resolution / through teardown) (#204).
    let raceTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Inside the try so a dead browser or a missing tab comes back as a
      // structured error with session_id, like every other tool.
      await ensureReady(deps);
      const page = deps.pageManager.getActivePage();
      cdpSession = await page.createCDPSession();

      const evaluationPromise = cdpSession.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: shouldAwaitPromise,
        timeout: evaluationTimeout,
      });
      // If the fallback timer wins the race, the CDP call is still pending and
      // will reject once the session is detached below. Mark that rejection
      // handled so it cannot surface as an unhandled rejection.
      evaluationPromise.catch(() => {});

      const evalResult = await Promise.race([
        evaluationPromise,
        new Promise<never>((_, reject) => {
          raceTimer = setTimeout(
            () => reject(new EvaluationTimeoutError()),
            evaluationTimeout + 500, // slightly longer than CDP timeout as fallback
          );
        }),
      ]);

      // Check for exceptions
      if (evalResult.exceptionDetails) {
        const exceptionMessage =
          evalResult.exceptionDetails.exception?.description ??
          evalResult.exceptionDetails.text ??
          "Unknown evaluation error";
        throw new CharlotteError(
          CharlotteErrorCode.EVALUATION_ERROR,
          `Evaluation error: ${exceptionMessage}`,
        );
      }

      // Serialize the RemoteObject result
      const remoteObject = evalResult.result;
      const result = serializeRemoteObject(remoteObject);

      // Cap the serialized result so a query like document.documentElement.outerHTML
      // can't round-trip an entire multi-MB document straight into the response (#188).
      const maxBytes = deps.config.limits.maxEvaluateBytes ?? DEFAULT_MAX_EVALUATE_BYTES;
      const serialized = JSON.stringify(result, null, 2);
      const serializedBytes = Buffer.byteLength(serialized, "utf-8");
      if (serializedBytes > maxBytes) {
        const truncatedPayload = {
          type: result.type,
          value: truncateToBytes(serialized, maxBytes),
          truncated: {
            reason: `Evaluate result exceeded ${maxBytes} bytes and was truncated.`,
            total_bytes: serializedBytes,
            suggestion:
              "Return a smaller value (e.g. select a subtree, project specific fields), " +
              "or write the full result to disk yourself via the page before reading it back.",
          },
        };
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                { session_id: DEFAULT_SESSION_ID, ...truncatedPayload },
                null,
                2,
              ),
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ session_id: DEFAULT_SESSION_ID, ...result }, null, 2),
          },
        ],
      };
    } catch (error: unknown) {
      if (error instanceof EvaluationTimeoutError) {
        return handleToolError(
          new CharlotteError(
            CharlotteErrorCode.TIMEOUT,
            `Expression evaluation exceeded ${evaluationTimeout}ms. The expression may have had side effects before termination.`,
          ),
        );
      }
      if (!(error instanceof CharlotteError)) {
        logger.error("Unexpected error in evaluate", error);
      }
      return handleToolError(error);
    } finally {
      // Clear the race fallback timer so it never fires after the CDP call
      // settled (prevents a leaked timer keeping the loop alive) (#204).
      if (raceTimer) clearTimeout(raceTimer);
      // The session may already be gone (page closed, browser crashed); a
      // failed detach must not replace the tool's own result or error.
      await cdpSession?.detach().catch(() => {});
    }
  },
});

/** Raised by the fallback timer when `Runtime.evaluate` never settles. */
class EvaluationTimeoutError extends Error {
  constructor() {
    super("Evaluation timed out");
    this.name = "EvaluationTimeoutError";
  }
}

export const evaluateTools: ToolDefinition[] = [evaluateTool];

const TRUNCATION_MARKER = "…[truncated]";

/**
 * Truncate a string so its UTF-8 encoding fits within `maxBytes`, marker
 * included, and append the marker.
 *
 * Runs in time proportional to `maxBytes`, not to the input: at most
 * `maxBytes` UTF-16 units are encoded once, and the cut is then moved back to
 * a UTF-8 character boundary. (It used to drop one character per iteration
 * and re-measure the whole string each time, which on a few hundred kilobytes
 * of multi-byte text blocked the event loop for tens of seconds.) Cutting on
 * a UTF-8 boundary also never splits a surrogate pair, since a pair encodes
 * to a single 4-byte sequence.
 */
export function truncateToBytes(text: string, maxBytes: number): string {
  const byteBudget = Math.max(0, maxBytes - Buffer.byteLength(TRUNCATION_MARKER, "utf-8"));
  // Every UTF-16 unit encodes to at least one byte, so the first `byteBudget`
  // units always cover the bytes we can keep.
  const encoded = Buffer.from(text.slice(0, byteBudget), "utf-8");
  if (encoded.length <= byteBudget) {
    return encoded.toString("utf-8") + TRUNCATION_MARKER;
  }
  let cutIndex = byteBudget;
  // 0b10xxxxxx is a continuation byte: step back to the start of that
  // character so a partial sequence is dropped, not emitted.
  while (cutIndex > 0 && (encoded[cutIndex] & 0xc0) === 0x80) {
    cutIndex--;
  }
  return encoded.subarray(0, cutIndex).toString("utf-8") + TRUNCATION_MARKER;
}

/**
 * Convert a CDP RemoteObject to a { value, type } result.
 */
function serializeRemoteObject(remoteObject: {
  type: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  className?: string;
}): { value: unknown; type: string } {
  const { type, subtype, value, description, className } = remoteObject;

  if (type === "undefined") {
    return { value: null, type: "undefined" };
  }

  if (subtype === "null") {
    return { value: null, type: "null" };
  }

  if (type === "function") {
    return { value: description ?? "[function]", type: "function" };
  }

  if (type === "object" && subtype === "node") {
    return { value: description ?? "[Node]", type: className ?? "Node" };
  }

  if (type === "object" && subtype === "error") {
    return { value: description ?? "[Error]", type: "Error" };
  }

  // For primitives and serializable objects, returnByValue gives us the value directly
  if (value !== undefined) {
    return { value, type };
  }

  // Fallback for non-serializable objects
  return { value: description ?? `[${className ?? type}]`, type: className ?? type };
}
