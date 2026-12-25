import type { Page, KeyInput, CDPSession } from "puppeteer";
import { CharlotteError, CharlotteErrorCode } from "../types/errors.js";
import { logger } from "../utils/logger.js";
import type { Bounds } from "../types/page-representation.js";

/**
 * Shape of the `exceptionDetails` carried by a CDP `Runtime.callFunctionOn` /
 * `Runtime.evaluate` response. Structurally typed so we don't pull in a
 * transitive `devtools-protocol` import.
 */
interface CdpExceptionDetails {
  text?: string;
  exception?: { description?: string; value?: unknown };
}

/**
 * Throw a CharlotteError if a CDP `Runtime.callFunctionOn` / `Runtime.evaluate`
 * response carries an in-page exception.
 *
 * CDP returns exceptions thrown by injected functions *in-band* via
 * `exceptionDetails` — Puppeteer's `Connection` only rejects the send() promise
 * on protocol-level errors, not on in-page throws. Every call site that runs a
 * function which can throw (e.g. "option not found") must inspect this field or
 * the throw is silently swallowed and the tool falsely reports success (#186).
 *
 * Mirrors the check in `evaluate.ts` and `wait-for.ts`.
 */
export function assertNoInPageException(
  result: { exceptionDetails?: CdpExceptionDetails },
  options: { code?: CharlotteErrorCode; suggestion?: string } = {},
): void {
  const { exceptionDetails } = result;
  if (!exceptionDetails) return;

  const exceptionMessage =
    exceptionDetails.exception?.description ??
    exceptionDetails.exception?.value ??
    exceptionDetails.text ??
    "Unknown in-page error";

  throw new CharlotteError(
    options.code ?? CharlotteErrorCode.EVALUATION_ERROR,
    String(exceptionMessage),
    options.suggestion,
  );
}

/**
 * Scroll an element into view, get its box model, and return the center coordinates.
 * Shared helper that deduplicates the scroll + getBoxModel + compute-center pattern.
 */
export async function scrollAndGetCenter(
  session: CDPSession,
  backendNodeId: number,
): Promise<{ x: number; y: number }> {
  await session.send("DOM.scrollIntoViewIfNeeded", { backendNodeId });

  const { model } = await session.send("DOM.getBoxModel", { backendNodeId });

  if (!model) {
    throw new CharlotteError(
      CharlotteErrorCode.ELEMENT_NOT_FOUND,
      "Element has no visible box model — it may be hidden or zero-sized.",
      "Call charlotte_observe to check the element's state.",
    );
  }

  return centerOfQuad(model.content);
}

/**
 * Convert a CDP box-model content quad ([x1,y1,...,x4,y4]) into an axis-aligned
 * {@link Bounds} rectangle.
 */
export function boundsFromContentQuad(contentQuad: number[]): Bounds {
  const minX = Math.min(contentQuad[0], contentQuad[2], contentQuad[4], contentQuad[6]);
  const minY = Math.min(contentQuad[1], contentQuad[3], contentQuad[5], contentQuad[7]);
  const maxX = Math.max(contentQuad[0], contentQuad[2], contentQuad[4], contentQuad[6]);
  const maxY = Math.max(contentQuad[1], contentQuad[3], contentQuad[5], contentQuad[7]);
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/**
 * Fetch an element's live layout bounds via `DOM.getBoxModel`. Returns null
 * when the element has no box model (hidden, `display: contents`, zero-sized)
 * instead of throwing, so callers can treat "boundsless" as a normal state.
 */
export async function getLiveBounds(
  session: CDPSession,
  backendNodeId: number,
): Promise<Bounds | null> {
  try {
    const { model } = await session.send("DOM.getBoxModel", { backendNodeId });
    return model ? boundsFromContentQuad(model.content) : null;
  } catch {
    return null;
  }
}

/** Compute the centroid of a CDP box-model content quad ([x1,y1,...,x4,y4]). */
function centerOfQuad(contentQuad: number[]): { x: number; y: number } {
  return {
    x: (contentQuad[0] + contentQuad[2] + contentQuad[4] + contentQuad[6]) / 4,
    y: (contentQuad[1] + contentQuad[3] + contentQuad[5] + contentQuad[7]) / 4,
  };
}

/**
 * Maximum total wall-clock duration we allow a slow-typing operation to take.
 * Kept under common MCP tool timeout defaults (often 30–60s) so the guard
 * fails fast with a helpful error instead of letting the tool call time out.
 */
export const MAX_TYPING_DURATION_MS = 30000; // 30 seconds

/**
 * Multiplier applied to the naive `text.length * characterDelayMs` estimate to
 * account for per-keystroke overhead that the estimate ignores: Puppeteer's
 * event dispatch, any clear_first keystrokes, and CDP round-trips. Without this
 * margin a 29s estimate can tip over 30s in practice and still time out.
 */
const TYPING_OVERHEAD_FACTOR = 1.15;

/** Default inter-keystroke delay applied when `slowly` is requested without an explicit delay. */
export const DEFAULT_SLOW_TYPING_DELAY_MS = 50;

/**
 * Resolve the effective inter-keystroke delay for a type operation.
 * An explicit `characterDelay` always wins; otherwise `slowly: true` implies
 * {@link DEFAULT_SLOW_TYPING_DELAY_MS}, and full-speed typing returns undefined.
 */
export function resolveCharacterDelay(
  slowly: boolean | undefined,
  characterDelay: number | undefined,
): number | undefined {
  return characterDelay ?? (slowly ? DEFAULT_SLOW_TYPING_DELAY_MS : undefined);
}

/**
 * Guard against slow-typing operations that would run long enough to risk an
 * MCP tool timeout. Throws a CharlotteError with INVALID_ARGUMENT when the
 * estimated duration (with overhead margin) exceeds {@link MAX_TYPING_DURATION_MS}.
 *
 * No-op when `characterDelayMs` is undefined (full-speed typing is effectively
 * instant and has no meaningful upper bound).
 */
export function assertTypingDurationWithinLimit(
  textLength: number,
  characterDelayMs: number | undefined,
): void {
  if (characterDelayMs === undefined) return;

  const estimatedDurationMs = Math.round(textLength * characterDelayMs * TYPING_OVERHEAD_FACTOR);
  if (estimatedDurationMs > MAX_TYPING_DURATION_MS) {
    throw new CharlotteError(
      CharlotteErrorCode.INVALID_ARGUMENT,
      `Typing would take too long (~${Math.round(estimatedDurationMs / 1000)}s). ` +
        `Maximum allowed duration: ${MAX_TYPING_DURATION_MS / 1000}s.`,
      `Reduce text length (currently ${textLength} chars) or character_delay (currently ${characterDelayMs}ms), ` +
        `or type at full speed by omitting slowly/character_delay.`,
    );
  }
}

/**
 * How long a single interaction may run before the tool gives up on it.
 *
 * An action normally finishes in milliseconds. One that never settles and
 * opens no dialog would otherwise hold the tool call open until the MCP
 * client's own timeout, with no explanation.
 */
export const DEFAULT_ACTION_TIMEOUT_MS = 30000;

/**
 * Action timeout for an operation that types `keystrokeCount` keys with
 * `keystrokeDelayMs` between them: the time the typing is expected to take,
 * plus the normal allowance. Slow typing is allowed to run for up to
 * {@link MAX_TYPING_DURATION_MS} on its own, so it cannot share the flat
 * default.
 */
export function typingActionTimeoutMs(
  keystrokeCount: number,
  keystrokeDelayMs: number | undefined,
): number {
  const expectedTypingMs = Math.round(
    keystrokeCount * Math.max(keystrokeDelayMs ?? 0, 2) * TYPING_OVERHEAD_FACTOR,
  );
  return DEFAULT_ACTION_TIMEOUT_MS + expectedTypingMs;
}

/** Maps short modifier names to Puppeteer KeyInput values. */
export const MODIFIER_KEY_MAP: Record<string, KeyInput> = {
  ctrl: "Control" as KeyInput,
  shift: "Shift" as KeyInput,
  alt: "Alt" as KeyInput,
  meta: "Meta" as KeyInput,
};

/**
 * Click an element by backend node ID using CDP to get coordinates, then click at those coords.
 * The caller supplies the cached {@link CDPSession} (from `CDPSessionManager` via
 * `getSessionForElement`) — helpers no longer create/detach their own sessions (#202).
 */
export async function clickElementByBackendNodeId(
  page: Page,
  backendNodeId: number,
  clickType: "left" | "right" | "double" = "left",
  modifiers: Array<"ctrl" | "shift" | "alt" | "meta"> = [],
  session: CDPSession,
): Promise<void> {
  const { x: centerX, y: centerY } = await scrollAndGetCenter(session, backendNodeId);
  await clickAtCoordinates(page, centerX, centerY, clickType, modifiers);
}

/**
 * Click at viewport coordinates while holding the given modifier keys.
 *
 * Single source of truth for the modifier-down → click-variant → modifier-up
 * sequence shared by `charlotte_click` (via {@link clickElementByBackendNodeId})
 * and `charlotte_click_at` (raw coordinates) — previously duplicated byte-for-byte
 * (#204). Modifiers are always released in reverse order, even if the click throws.
 */
export async function clickAtCoordinates(
  page: Page,
  x: number,
  y: number,
  clickType: "left" | "right" | "double" = "left",
  modifiers: Array<"ctrl" | "shift" | "alt" | "meta"> = [],
): Promise<void> {
  // Hold down modifier keys before the click
  for (const modifier of modifiers) {
    const modifierKey = MODIFIER_KEY_MAP[modifier];
    await page.keyboard.down(modifierKey);
  }

  try {
    if (clickType === "right") {
      await page.mouse.click(x, y, { button: "right" });
    } else if (clickType === "double") {
      // Puppeteer 25 removed `clickCount`; `count: 2` replays the first click before the
      // double-click, so pages see one extra `click` event (accepted, D33).
      await page.mouse.click(x, y, { count: 2 });
    } else {
      await page.mouse.click(x, y);
    }
  } finally {
    // Release modifier keys in reverse order (always release even if click fails)
    for (const modifier of [...modifiers].reverse()) {
      const modifierKey = MODIFIER_KEY_MAP[modifier];
      await page.keyboard.up(modifierKey);
    }
  }
}

/**
 * Wait until the main document reports `readyState === "complete"`, up to
 * `timeoutMs`. Returns at once when the document has already loaded, which is
 * the case for a same-document navigation (pushState, hash change), an iframe
 * navigation, and a cross-document navigation that finished before we looked.
 *
 * `page.waitForNavigation` can't be used here: by the time `framenavigated`
 * has fired the navigation is already committed, so a fresh
 * `waitForNavigation` waits for a *second* navigation and runs out its whole
 * timeout whenever the page loaded quickly (#323).
 */
async function waitForDocumentLoaded(
  page: Page,
  timeoutMs: number,
  abortSignal: AbortSignal,
): Promise<void> {
  try {
    await page.waitForFunction(() => document.readyState === "complete", {
      timeout: timeoutMs,
      signal: abortSignal,
    });
  } catch {
    // Timed out, aborted (a dialog opened), or the page went away. Either way,
    // render what we have.
    logger.debug("Post-navigation load wait ended before the document reported complete");
  }
}

/**
 * Run an action, then wait for any navigation it triggered, or fall back to a
 * brief settle pause.
 *
 * The action is never cut short for being slower than the navigation
 * detection window (slow typing, key sequences, drags). It stops being waited
 * for in two cases only. A JavaScript dialog (alert, confirm, prompt,
 * beforeunload) blocks the action's promise indefinitely, so this returns
 * early and the caller surfaces `pending_dialog`. And an action still running
 * after `actionTimeoutMs` is treated as stuck: this throws a `TIMEOUT` error
 * rather than holding the tool call open with no explanation.
 *
 * Once the action has finished, a `framenavigated` event seen at any point
 * since the action started, or within `detectionWindowMs` after it finished,
 * counts as a navigation: the function then waits for the document to finish
 * loading (up to `loadTimeoutMs`). It always ends with a `settleMs` pause for
 * in-page DOM updates.
 */
export async function waitForPossibleNavigation(
  page: Page,
  action: () => Promise<void>,
  {
    detectionWindowMs = 500,
    loadTimeoutMs = 10000,
    settleMs = 50,
    actionTimeoutMs = DEFAULT_ACTION_TIMEOUT_MS,
  } = {},
): Promise<void> {
  let navigationDetected = false;
  let notifyNavigation: () => void = () => {};
  const navigationPromise = new Promise<void>((resolve) => {
    notifyNavigation = resolve;
  });
  const navigationHandler = () => {
    navigationDetected = true;
    notifyNavigation();
  };

  let dialogDetected = false;
  let notifyDialog: () => void = () => {};
  const dialogPromise = new Promise<void>((resolve) => {
    notifyDialog = resolve;
  });
  const dialogHandler = () => {
    dialogDetected = true;
    notifyDialog();
  };

  const loadWaitAbortController = new AbortController();
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  const sleep = (durationMs: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        resolve();
      }, durationMs);
      pendingTimers.add(timer);
    });

  page.on("framenavigated", navigationHandler);
  page.on("dialog", dialogHandler);

  try {
    // The action is not raced against the detection window: one that outlasts
    // it must still finish before we render (#323). It is raced against a
    // dialog, and against a much longer bound that only a stuck action reaches.
    const actionPromise = action();
    let actionTimedOut = false;
    await Promise.race([
      actionPromise,
      dialogPromise,
      sleep(actionTimeoutMs).then(() => {
        actionTimedOut = true;
      }),
    ]);

    if (actionTimedOut && !dialogDetected) {
      // The action is still pending and may yet settle either way; nothing is
      // listening any more, so keep a late rejection from going unhandled.
      actionPromise.catch(() => {
        logger.debug("Timed-out action promise rejected after the tool returned");
      });
      const timeoutSeconds = Math.round(actionTimeoutMs / 1000);
      throw new CharlotteError(
        CharlotteErrorCode.TIMEOUT,
        `The action did not finish within ${timeoutSeconds} seconds.`,
        "The page may be busy or unresponsive, and the action may still take effect. Call charlotte_observe to see the current state before retrying.",
      );
    }

    if (dialogDetected) {
      // Dialog is blocking the action. Don't await actionPromise — it will
      // resolve later when the dialog is handled via charlotte_dialog.
      // Guard against unhandled rejection from the fire-and-forget promise.
      actionPromise.catch(() => {
        logger.debug("Post-dialog action promise rejected (expected)");
      });
      return;
    }

    // Action completed normally — give a navigation it caused time to commit.
    if (!navigationDetected) {
      await Promise.race([navigationPromise, dialogPromise, sleep(detectionWindowMs)]);
    }
    if (dialogDetected) return;

    if (navigationDetected) {
      await Promise.race([
        waitForDocumentLoaded(page, loadTimeoutMs, loadWaitAbortController.signal),
        dialogPromise,
      ]);
      if (dialogDetected) return;
    }

    // Brief settle for in-page DOM updates (and load handlers).
    await Promise.race([sleep(settleMs), dialogPromise]);
  } finally {
    page.off("framenavigated", navigationHandler);
    page.off("dialog", dialogHandler);
    loadWaitAbortController.abort();
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
  }
}

/**
 * Focus an element by backend node ID using CDP.
 * The caller supplies the cached {@link CDPSession} (#202).
 */
export async function focusElementByBackendNodeId(
  page: Page,
  backendNodeId: number,
  session: CDPSession,
): Promise<void> {
  await session.send("DOM.focus", { backendNodeId });
}

/**
 * Hover over an element by backend node ID.
 * The caller supplies the cached {@link CDPSession} (#202).
 */
export async function hoverElementByBackendNodeId(
  page: Page,
  backendNodeId: number,
  session: CDPSession,
): Promise<void> {
  const { x, y } = await scrollAndGetCenter(session, backendNodeId);
  await page.mouse.move(x, y);
}

/**
 * Drag one element to another using mouse primitives.
 * Sequence: move to source → mousedown → (scroll target in) → move to target → mouseup
 * Includes intermediate move steps and delays to ensure drag events fire reliably.
 * Uses the caller-supplied cached {@link CDPSession} (#202).
 *
 * Coordinates are viewport-relative, so scrolling one element into view can move
 * the other. The old code read the source center, then scrolled the *target* into
 * view (moving the page) and pressed down on the now-stale source coordinates —
 * so drags only worked when both elements were already on screen together (#185).
 *
 * Instead we scroll and press the source FIRST, then scroll the target into view
 * while the button is held and re-read the target center at that final scroll
 * position. This works even when the two elements are more than a viewport apart.
 */
export async function dragElementToElement(
  page: Page,
  sourceBackendNodeId: number,
  targetBackendNodeId: number,
  session: CDPSession,
): Promise<void> {
  // Scroll the source into view and press down on its (current) center.
  const sourceCenter = await scrollAndGetCenter(session, sourceBackendNodeId);
  await page.mouse.move(sourceCenter.x, sourceCenter.y);
  await page.mouse.down();

  // Small intermediate move so engines that gate dragstart on movement begin the
  // drag before we scroll/reposition.
  await page.mouse.move(sourceCenter.x + 4, sourceCenter.y + 4, { steps: 3 });
  await new Promise((resolve) => setTimeout(resolve, 50));

  // Now scroll the target into view (the page may move) and read its center at
  // the resulting scroll position — never relying on a pre-scroll coordinate.
  const targetCenter = await scrollAndGetCenter(session, targetBackendNodeId);

  // Move toward the target in two hops so hover/dragover handlers along the path fire.
  await page.mouse.move(sourceCenter.x + (targetCenter.x - sourceCenter.x) * 0.5, targetCenter.y, {
    steps: 5,
  });
  await page.mouse.move(targetCenter.x, targetCenter.y, { steps: 10 });
  await new Promise((resolve) => setTimeout(resolve, 50));

  // Release over the target.
  await page.mouse.up();
}

/**
 * Select all editable content of an element in page context, platform-independently.
 *
 * For native form fields (`<input>`/`<textarea>`) this calls `.select()`. For
 * contenteditable hosts it builds a Range over the element's children and applies
 * it to the document Selection. This avoids the Ctrl+A vs Meta+A accelerator
 * difference between Linux/Windows and macOS Chromium (#204).
 *
 * The caller supplies the cached {@link CDPSession} (#202).
 */
export async function selectAllContentByBackendNodeId(
  page: Page,
  backendNodeId: number,
  session: CDPSession,
): Promise<void> {
  const { object } = await session.send("DOM.resolveNode", { backendNodeId });
  if (!object?.objectId) {
    throw new CharlotteError(
      CharlotteErrorCode.ELEMENT_NOT_FOUND,
      "Could not resolve element to clear.",
    );
  }

  const callResult = await session.send("Runtime.callFunctionOn", {
    objectId: object.objectId,
    functionDeclaration: `function() {
      if (typeof this.select === 'function' && (this.tagName === 'INPUT' || this.tagName === 'TEXTAREA')) {
        this.select();
        return;
      }
      // contenteditable / rich-text hosts: select the element's contents.
      const selection = (this.ownerDocument || document).getSelection();
      if (selection) {
        const range = (this.ownerDocument || document).createRange();
        range.selectNodeContents(this);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }`,
  });

  // Surface in-page exceptions instead of silently leaving content unselected.
  assertNoInPageException(callResult, { code: CharlotteErrorCode.SESSION_ERROR });
}

/**
 * Strip what native fields drop or sanitize on their own (line breaks never
 * enter an `<input>`; `type=email`/`url` trim surrounding whitespace) so the
 * comparison in {@link isTruncatedEntry} only reacts to lost keystrokes.
 */
function normalizeForTypedComparison(text: string): string {
  return text.replace(/[\r\n]/g, "").trim();
}

/**
 * True when a field's value after typing is a strict prefix of the typed text,
 * i.e. the tail keystrokes never landed (#293).
 *
 * Deliberately narrow: values the page reshaped (input masks, case transforms,
 * typeahead completions, filters that drop characters mid-string) are not
 * prefixes and pass. A value cut short by the field's own `maxlength` also
 * passes — the browser enforced a constraint the page declared.
 */
export function isTruncatedEntry(
  typedText: string,
  fieldValue: string,
  maxLength: number,
): boolean {
  if (maxLength >= 0 && fieldValue.length >= maxLength) return false;
  const expected = normalizeForTypedComparison(typedText);
  const actual = normalizeForTypedComparison(fieldValue);
  return actual.length < expected.length && expected.startsWith(actual);
}

/**
 * Verify that text typed into a cleared field actually landed there (#293).
 *
 * `Input.dispatchKeyEvent` resolves once the renderer has handled each key, but
 * an event Chromium drops (or one the page reroutes) still resolves as success
 * — so without this check fill_form/type could report success while the field
 * held a truncated value. Only native text-entry fields are checked: their
 * `value` is the literal typed text. Date/time/color pickers and
 * contenteditable hosts reshape what is typed, so a comparison there would
 * misfire. Values are never echoed in the error (password fields).
 */
async function assertTypedTextLanded(
  backendNodeId: number,
  typedText: string,
  session: CDPSession,
): Promise<void> {
  const { object } = await session.send("DOM.resolveNode", { backendNodeId });
  if (!object?.objectId) {
    throw new CharlotteError(
      CharlotteErrorCode.ELEMENT_NOT_FOUND,
      "Could not resolve element to verify typed text.",
    );
  }

  const callResult = await session.send("Runtime.callFunctionOn", {
    objectId: object.objectId,
    returnByValue: true,
    functionDeclaration: `function() {
      const textEntryTypes = ['text', 'search', 'email', 'url', 'tel', 'password', 'number'];
      const isTextEntry = this.tagName === 'TEXTAREA' ||
        (this.tagName === 'INPUT' && textEntryTypes.includes((this.type || 'text').toLowerCase()));
      if (!isTextEntry) return { checkable: false };
      const root = this.getRootNode();
      return {
        checkable: true,
        value: this.value,
        maxLength: this.maxLength,
        focused: !!root && root.activeElement === this,
      };
    }`,
  });
  assertNoInPageException(callResult, { code: CharlotteErrorCode.SESSION_ERROR });

  const fieldState = callResult.result?.value as
    | { checkable: false }
    | { checkable: true; value: string; maxLength: number; focused: boolean }
    | undefined;
  if (!fieldState?.checkable) return;
  if (!isTruncatedEntry(typedText, fieldState.value, fieldState.maxLength)) return;

  const typedLength = [...normalizeForTypedComparison(typedText)].length;
  const landedLength = [...normalizeForTypedComparison(fieldState.value)].length;
  throw new CharlotteError(
    CharlotteErrorCode.ELEMENT_NOT_INTERACTIVE,
    `Typing did not complete: the field holds only the first ${landedLength} of ${typedLength} typed characters` +
      (fieldState.focused
        ? "; the remaining keystrokes were lost."
        : "; focus left the field while typing, so the remaining keystrokes went elsewhere."),
    fieldState.focused
      ? "Retry the call. Check the field with charlotte_observe first if the page may have reacted to the partial value."
      : "The page may move focus as you type (e.g. auto-advancing code inputs). Type into each field separately, or retry the call.",
  );
}

/**
 * Type text into an input element. Uses CDP to focus, optionally clears, then types via keyboard.
 * With `clearFirst`, verifies the text landed before pressing Enter and throws
 * instead of reporting a truncated value as success (#293).
 * The caller supplies the cached {@link CDPSession} used for the focus and verify steps (#202).
 */
export async function typeIntoElement(
  page: Page,
  backendNodeId: number,
  text: string,
  clearFirst: boolean,
  pressEnter: boolean,
  characterDelay: number | undefined,
  session: CDPSession,
): Promise<void> {
  // Focus the element
  await focusElementByBackendNodeId(page, backendNodeId, session);

  if (clearFirst) {
    // Select all existing content, then delete it.
    //
    // The old approach pressed Ctrl+A, but on macOS-hosted Chromium the
    // select-all accelerator is Meta+A (Cmd+A) — Ctrl+A there moves the caret
    // to line start, so typing PREPENDED instead of replacing for macOS users
    // of the published package (#204). Rather than branch on process.platform
    // (which describes the *server* host, not necessarily where Chromium runs),
    // we select via the DOM in page context, which is platform-independent:
    //   - <input>/<textarea> expose .select()
    //   - contenteditable hosts use the Selection/Range API
    // We then press Backspace to delete the selection through normal key events
    // so input/change handlers fire as a user would trigger them.
    await selectAllContentByBackendNodeId(page, backendNodeId, session);
    await page.keyboard.press("Backspace");
  }

  // Type the text — with optional per-character delay for sites with
  // key-by-key event handlers (autocomplete, search-as-you-type, etc.)
  await page.keyboard.type(text, characterDelay ? { delay: characterDelay } : undefined);

  // Only a cleared field has a known expected value. Checked before Enter,
  // which may legitimately submit the form or clear the field.
  if (clearFirst) {
    await assertTypedTextLanded(backendNodeId, text, session);
  }

  if (pressEnter) {
    await page.keyboard.press("Enter");
  }
}

/**
 * Select a value in a <select> element using CDP to set the value and dispatch change events.
 * The caller supplies the cached {@link CDPSession} (#202).
 *
 * Throws ELEMENT_NOT_FOUND (listing the available options) when no option matches
 * the requested value or text. The in-page function returns a structured result
 * rather than throwing, and we both inspect `exceptionDetails` and verify the
 * resulting `value` — so a missing option can never be reported as success (#186).
 */
export async function selectOptionByBackendNodeId(
  page: Page,
  backendNodeId: number,
  value: string,
  session: CDPSession,
): Promise<void> {
  // Resolve the node to get a remote object reference
  const { object } = await session.send("DOM.resolveNode", {
    backendNodeId,
  });

  if (!object?.objectId) {
    throw new CharlotteError(
      CharlotteErrorCode.ELEMENT_NOT_FOUND,
      "Could not resolve select element.",
    );
  }

  // Use Runtime.callFunctionOn to set the value and fire events. The function
  // returns a structured result describing whether a match was found and the
  // resulting value, so the caller can verify the post-state.
  const callResult = await session.send("Runtime.callFunctionOn", {
    objectId: object.objectId,
    returnByValue: true,
    functionDeclaration: `function(targetValue) {
      if (!(this instanceof HTMLSelectElement)) {
        return { notNativeSelect: true, matched: false, available: [], value: null };
      }
      const options = Array.from(this.options);
      const matchByValue = options.find(o => o.value === targetValue);
      const matchByText = options.find(o => o.textContent.trim() === targetValue);
      const match = matchByValue || matchByText;
      const available = options.map(o => o.value);
      if (!match) {
        return { matched: false, available, value: this.value };
      }
      this.value = match.value;
      this.dispatchEvent(new Event('input', { bubbles: true }));
      this.dispatchEvent(new Event('change', { bubbles: true }));
      return { matched: true, available, value: this.value };
    }`,
    arguments: [{ value }],
  });

  // In-page throws surface here via exceptionDetails, not a rejected promise.
  assertNoInPageException(callResult, { code: CharlotteErrorCode.ELEMENT_NOT_FOUND });

  const result = callResult.result?.value as
    | { matched: boolean; available: string[]; value: string | null; notNativeSelect?: boolean }
    | undefined;

  if (result?.notNativeSelect) {
    throw new CharlotteError(
      CharlotteErrorCode.INVALID_ARGUMENT,
      `Element is not a native <select>; charlotte_select only operates on native select elements.`,
      `For a custom dropdown widget, charlotte_click the element to expand it, then charlotte_click the desired option.`,
    );
  }

  if (!result || !result.matched) {
    const available = result?.available ?? [];
    const optionList = available.length
      ? available.map((option) => `"${option}"`).join(", ")
      : "(no options)";
    throw new CharlotteError(
      CharlotteErrorCode.ELEMENT_NOT_FOUND,
      `Option "${value}" not found in select element.`,
      `Available option values: ${optionList}. Pass an option's value or visible text.`,
    );
  }
}

/**
 * Submit a form by backend node ID via CDP.
 *
 * Uses `form.requestSubmit()` — which runs constraint validation, fires a
 * cancelable `submit` event, and then performs the *native* submission/navigation.
 * Dispatching a bare `new Event('submit')` (the old behavior) only runs JS submit
 * listeners and does NOT trigger the default action, so plain server-rendered
 * forms never actually submitted (#189). `requestSubmit` is universally available
 * in modern Chromium; we fall back to `submit()` only on exotic/detached cases.
 *
 * The caller supplies the cached {@link CDPSession} (#202).
 */
export async function submitFormByBackendNodeId(
  page: Page,
  backendNodeId: number,
  session: CDPSession,
): Promise<void> {
  const { object } = await session.send("DOM.resolveNode", {
    backendNodeId,
  });

  if (!object?.objectId) {
    throw new CharlotteError(
      CharlotteErrorCode.ELEMENT_NOT_FOUND,
      "Could not resolve form element.",
    );
  }

  const callResult = await session.send("Runtime.callFunctionOn", {
    objectId: object.objectId,
    functionDeclaration: `function() {
      // requestSubmit fires a cancelable submit event AND performs the native
      // submission; fall back to submit() only if it is somehow unavailable.
      if (typeof this.requestSubmit === 'function') {
        this.requestSubmit();
      } else {
        this.submit();
      }
    }`,
  });

  // Surface in-page exceptions (e.g. requestSubmit on a detached node) instead
  // of silently reporting success (#186).
  assertNoInPageException(callResult, { code: CharlotteErrorCode.SESSION_ERROR });
}

/**
 * Set files on a file input element using CDP DOM.setFileInputFiles.
 * Validates that the target element is actually an <input type="file">.
 * The caller supplies the cached {@link CDPSession} (#202).
 */
export async function setFileInputFiles(
  page: Page,
  backendNodeId: number,
  filePaths: string[],
  session: CDPSession,
): Promise<void> {
  const { node } = await session.send("DOM.describeNode", { backendNodeId });
  const isFileInput =
    node.nodeName === "INPUT" &&
    (node.attributes ?? []).some(
      (attr: string, i: number, arr: string[]) => attr === "type" && arr[i + 1] === "file",
    );
  if (!isFileInput) {
    throw new CharlotteError(
      CharlotteErrorCode.ELEMENT_NOT_INTERACTIVE,
      "Element is not a file input.",
      "Use charlotte_find to locate file_input elements.",
    );
  }
  await session.send("DOM.setFileInputFiles", {
    files: filePaths,
    backendNodeId,
  });
}
