import * as fs from "node:fs/promises";
import { z } from "zod";
import type { KeyInput } from "puppeteer";
import { CharlotteError, CharlotteErrorCode } from "../types/errors.js";
import { logger } from "../utils/logger.js";
import { defineTool, type SessionContext, type ToolDefinition } from "./types.js";
import {
  ensureReady,
  renderActivePage,
  renderAfterAction,
  resolveElement,
  getSessionForElement,
  formatPageResponse,
  handleToolError,
  coercedBoolean,
} from "./tool-helpers.js";
import {
  MODIFIER_KEY_MAP,
  clickAtCoordinates,
  clickElementByBackendNodeId,
  focusElementByBackendNodeId,
  hoverElementByBackendNodeId,
  dragElementToElement,
  typeIntoElement,
  typingActionTimeoutMs,
  selectOptionByBackendNodeId,
  submitFormByBackendNodeId,
  setFileInputFiles,
  waitForPossibleNavigation,
  assertTypingDurationWithinLimit,
  resolveCharacterDelay,
} from "./interaction-helpers.js";
import { waitForTools } from "./wait-for.js";

// Re-export for backward compatibility (used by dialog and popup integration tests)
export { waitForPossibleNavigation } from "./interaction-helpers.js";

/** Element types charlotte_toggle accepts (checkbox/radio/switch roles). */
const TOGGLEABLE_TYPES = new Set(["checkbox", "radio", "toggle"]);

/**
 * Classify a resolved DOM node into a fill_form element type and capture its
 * current checked state, by inspecting the live element via CDP.
 *
 * Selector-mode (`dom-`) IDs never appear in `representation.interactive` (that
 * array is built from the accessibility tree), so fill_form cannot read their
 * type from the interactive list. This derives the same `{ type, checked }`
 * classification directly from the DOM element instead (#191).
 *
 * Returns null when the node cannot be resolved or is not a fillable form field.
 */
async function classifyFillableNode(
  deps: SessionContext,
  resolved: import("./tool-helpers.js").ResolvedElement,
): Promise<{ type: string; currentlyChecked: boolean } | null> {
  const session = await getSessionForElement(deps, resolved);
  const { object } = await session.send("DOM.resolveNode", {
    backendNodeId: resolved.backendNodeId,
  });
  if (!object?.objectId) {
    return null;
  }

  const callResult = await session.send("Runtime.callFunctionOn", {
    objectId: object.objectId,
    returnByValue: true,
    functionDeclaration: `function() {
      const tag = (this.tagName || '').toLowerCase();
      const role = (this.getAttribute && this.getAttribute('role')) || '';
      if (tag === 'textarea') return { type: 'textarea', checked: false };
      if (tag === 'select') return { type: 'select', checked: false };
      if (tag === 'input') {
        const inputType = (this.type || 'text').toLowerCase();
        if (inputType === 'checkbox') return { type: 'checkbox', checked: !!this.checked };
        if (inputType === 'radio') return { type: 'radio', checked: !!this.checked };
        if (inputType === 'date' || inputType === 'datetime-local' || inputType === 'month' || inputType === 'week' || inputType === 'time') {
          return { type: 'date_input', checked: false };
        }
        if (inputType === 'color') return { type: 'color_input', checked: false };
        if (inputType === 'file') return { type: 'file_input', checked: false };
        // text, search, email, url, tel, number, password, etc. — all text-like.
        return { type: 'text_input', checked: false };
      }
      // ARIA switch / role-based toggles.
      if (role === 'switch') {
        return { type: 'toggle', checked: this.getAttribute('aria-checked') === 'true' };
      }
      if (this.isContentEditable) return { type: 'text_input', checked: false };
      return { type: null, checked: false };
    }`,
  });

  const value = callResult.result?.value as { type: string | null; checked: boolean } | undefined;
  if (!value || value.type === null) {
    return null;
  }
  return { type: value.type, currentlyChecked: value.checked };
}

// ─── charlotte_click ───
const clickTool = defineTool({
  name: "charlotte_click",
  blockedByDialog: true,
  description:
    "Click an interactive element on the page. Returns full page representation after the click.",
  inputSchema: {
    element_id: z.string().describe("Target element ID from page representation"),
    click_type: z
      .enum(["left", "right", "double"])
      .optional()
      .describe('Click type: "left" (default), "right", "double"'),
    modifiers: z
      .array(z.enum(["ctrl", "shift", "alt", "meta"]))
      .optional()
      .describe(
        'Modifier keys to hold during click: ["ctrl"], ["shift"], ["alt"], ["meta"], or combinations like ["ctrl", "shift"]',
      ),
  },
  async handler(deps, { element_id, click_type, modifiers }) {
    try {
      await ensureReady(deps);
      const resolved = await resolveElement(deps, element_id);
      const session = await getSessionForElement(deps, resolved);
      const clickVariant = click_type ?? "left";
      const activeModifiers = modifiers ?? [];

      logger.info("Clicking element", {
        element_id,
        clickType: clickVariant,
        modifiers: activeModifiers,
      });

      await waitForPossibleNavigation(resolved.page, () =>
        clickElementByBackendNodeId(
          resolved.page,
          resolved.backendNodeId,
          clickVariant,
          activeModifiers,
          session,
        ),
      );

      const representation = await renderAfterAction(deps);
      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_click_at ───
const clickAtTool = defineTool({
  name: "charlotte_click_at",
  blockedByDialog: true,
  description:
    "Click at specific page coordinates. Use when target elements are not in the accessibility tree (custom widgets, canvas, non-semantic interactive divs). Dispatches real CDP-level mouse events. Returns full page representation after the click.",
  inputSchema: {
    x: z.number().describe("X coordinate in page pixels"),
    y: z.number().describe("Y coordinate in page pixels"),
    click_type: z
      .enum(["left", "right", "double"])
      .optional()
      .describe('Click type: "left" (default), "right", "double"'),
    modifiers: z
      .array(z.enum(["ctrl", "shift", "alt", "meta"]))
      .optional()
      .describe(
        'Modifier keys to hold during click: ["ctrl"], ["shift"], ["alt"], ["meta"], or combinations',
      ),
  },
  async handler(deps, { x, y, click_type, modifiers }) {
    try {
      await ensureReady(deps);
      const page = deps.pageManager.getActivePage();
      const clickVariant = click_type ?? "left";
      const activeModifiers = modifiers ?? [];

      logger.info("Clicking at coordinates", {
        x,
        y,
        clickType: clickVariant,
        modifiers: activeModifiers,
      });

      // Move to target coordinates first to trigger pointer/mouse enter events.
      // Real users always hover before clicking; frameworks like Next.js depend
      // on hover-triggered prefetch before click handlers fire.
      await page.mouse.move(x, y);
      await new Promise((resolve) => setTimeout(resolve, 50));

      await waitForPossibleNavigation(page, async () => {
        await clickAtCoordinates(page, x, y, clickVariant, activeModifiers);
      });

      const representation = await renderAfterAction(deps);
      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_type ───
const typeTool = defineTool({
  name: "charlotte_type",
  blockedByDialog: true,
  description: "Type text into an input element. Returns full page representation after typing.",
  inputSchema: {
    element_id: z.string().describe("Target input element ID"),
    text: z.string().describe("Text to enter"),
    clear_first: coercedBoolean
      .optional()
      .describe("Clear existing value before typing (default: true)"),
    press_enter: coercedBoolean.optional().describe("Press Enter after typing (default: false)"),
    slowly: coercedBoolean
      .optional()
      .describe(
        "Type one character at a time with a delay between keystrokes. Use for sites with autocomplete, search-as-you-type, or per-key validation (default: false)",
      ),
    character_delay: z
      .number()
      .min(1)
      .optional()
      .describe(
        "Milliseconds between keystrokes (implies slowly: true). Default when slowly is true: 50ms. " +
          "Total typing time is capped at approximately 30s (including per-keystroke overhead); " +
          "requests whose estimated duration exceeds that are rejected.",
      ),
  },
  async handler(deps, { element_id, text, clear_first, press_enter, slowly, character_delay }) {
    try {
      const shouldClearFirst = clear_first ?? true;
      const shouldPressEnter = press_enter ?? false;
      const delayMs = resolveCharacterDelay(slowly, character_delay);

      // Pure argument validation — guard against typing operations long enough
      // to risk an MCP tool timeout before doing any browser work. Floor the
      // effective per-character delay at 2ms so even *full-speed* typing of a
      // ~100KB payload (delayMs undefined) is bounded, not just slow typing (#204).
      assertTypingDurationWithinLimit(text.length, Math.max(delayMs ?? 0, 2));

      await ensureReady(deps);
      const resolved = await resolveElement(deps, element_id);
      const session = await getSessionForElement(deps, resolved);

      logger.info("Typing into element", {
        element_id,
        textLength: text.length,
        clearFirst: shouldClearFirst,
        pressEnter: shouldPressEnter,
        characterDelay: delayMs,
      });

      // press_enter can submit a form (navigation) or trigger a JS dialog from
      // a keydown/submit handler — guard against the dialog blocking forever (#182).
      await waitForPossibleNavigation(
        resolved.page,
        () =>
          typeIntoElement(
            resolved.page,
            resolved.backendNodeId,
            text,
            shouldClearFirst,
            shouldPressEnter,
            delayMs,
            session,
          ),
        { actionTimeoutMs: typingActionTimeoutMs(text.length, delayMs) },
      );

      const representation = await renderAfterAction(deps);
      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_select ───
const selectTool = defineTool({
  name: "charlotte_select",
  blockedByDialog: true,
  description:
    "Select an option in a select/dropdown element. Returns full page representation after selection.",
  inputSchema: {
    element_id: z.string().describe("Target select element ID"),
    value: z.string().describe("Value or text of the option to select"),
  },
  async handler(deps, { element_id, value }) {
    try {
      await ensureReady(deps);
      const resolved = await resolveElement(deps, element_id);
      const session = await getSessionForElement(deps, resolved);

      logger.info("Selecting option", { element_id, value });

      // A change handler may open a dialog or navigate — guard so the action
      // promise can't block on a dialog forever (#182).
      await waitForPossibleNavigation(resolved.page, () =>
        selectOptionByBackendNodeId(resolved.page, resolved.backendNodeId, value, session),
      );

      const representation = await renderAfterAction(deps);
      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_toggle ───
const toggleTool = defineTool({
  name: "charlotte_toggle",
  blockedByDialog: true,
  description:
    "Toggle a checkbox or switch element. Returns full page representation after toggle.",
  inputSchema: {
    element_id: z.string().describe("Target checkbox or switch element ID"),
  },
  async handler(deps, { element_id }) {
    try {
      await ensureReady(deps);

      // Validate the target is actually a toggleable control before clicking.
      // charlotte_toggle is otherwise an unvalidated left click on any element,
      // so a misrouted call (e.g. a link/button) would fire its real action
      // with no error. Restrict to checkbox/radio/switch roles (#204).
      const preToggleRepresentation = await renderActivePage(deps, { detail: "minimal" });
      const targetElement = preToggleRepresentation.interactive.find((el) => el.id === element_id);
      let targetElementType: string | null = targetElement?.type ?? null;

      const resolved = await resolveElement(deps, element_id);

      // Selector-mode (dom-) IDs never appear in representation.interactive,
      // so the AX-derived type check above can't see them. Classify those
      // live via CDP instead so a dom- ID pointing at a link/button is
      // rejected rather than clicked (#220).
      if (!targetElement && deps.elementIdGenerator.getDomQueryRegistration(element_id)) {
        const liveClassification = await classifyFillableNode(deps, resolved);
        targetElementType = liveClassification?.type ?? "non-form element";
      }

      if (targetElementType !== null && !TOGGLEABLE_TYPES.has(targetElementType)) {
        throw new CharlotteError(
          CharlotteErrorCode.INVALID_ARGUMENT,
          `Element '${element_id}' is a ${targetElementType}, not a checkbox/radio/switch — charlotte_toggle only operates on toggleable controls.`,
          "Use charlotte_click for buttons, links, and other elements.",
        );
      }
      const session = await getSessionForElement(deps, resolved);

      logger.info("Toggling element", { element_id });

      // Toggle by clicking the element. A change handler may open a dialog or
      // navigate — guard so the click can't block on a dialog forever (#182).
      await waitForPossibleNavigation(resolved.page, () =>
        clickElementByBackendNodeId(resolved.page, resolved.backendNodeId, "left", [], session),
      );

      const representation = await renderAfterAction(deps);
      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_submit ───
const submitTool = defineTool({
  name: "charlotte_submit",
  blockedByDialog: true,
  description:
    "Submit a form. Can submit by form ID or by clicking its submit button. Returns full page representation after submission.",
  inputSchema: {
    form_id: z.string().describe("Form ID from page representation"),
  },
  async handler(deps, { form_id }) {
    try {
      await ensureReady(deps);

      // Find the form in the current representation
      const representation = await renderActivePage(deps, { detail: "minimal" });
      const form = representation.forms.find((f) => f.id === form_id);

      if (!form) {
        throw new CharlotteError(
          CharlotteErrorCode.ELEMENT_NOT_FOUND,
          `Form '${form_id}' not found on page.`,
          "Call charlotte_observe to get current page state and verify form IDs.",
        );
      }

      const page = deps.pageManager.getActivePage();

      // If the form has a submit button, click it
      if (form.submit) {
        const submitResolved = await resolveElement(deps, form.submit);
        const submitSession = await getSessionForElement(deps, submitResolved);
        logger.info("Submitting form via submit button", {
          form_id,
          submitButton: form.submit,
        });
        await waitForPossibleNavigation(page, () =>
          clickElementByBackendNodeId(
            submitResolved.page,
            submitResolved.backendNodeId,
            "left",
            [],
            submitSession,
          ),
        );
      } else {
        // Fall back to dispatching submit event on the form itself
        const formResolved = await resolveElement(deps, form_id);
        const formSession = await getSessionForElement(deps, formResolved);
        logger.info("Submitting form via submit event", { form_id });
        await waitForPossibleNavigation(page, () =>
          submitFormByBackendNodeId(formResolved.page, formResolved.backendNodeId, formSession),
        );
      }

      const updatedRepresentation = await renderAfterAction(deps);
      return formatPageResponse(updatedRepresentation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_scroll ───
const scrollTool = defineTool({
  name: "charlotte_scroll",
  blockedByDialog: true,
  description:
    "Scroll the page or a specific container. Returns full page representation after scrolling.",
  inputSchema: {
    direction: z.enum(["up", "down", "left", "right"]).describe("Scroll direction"),
    amount: z
      .string()
      .optional()
      .describe('Scroll amount: "page" (default), "half", or pixel value (e.g. "200")'),
    element_id: z.string().optional().describe("Scroll within a specific container element"),
  },
  async handler(deps, { direction, amount, element_id }) {
    try {
      await ensureReady(deps);
      const page = deps.pageManager.getActivePage();

      const scrollAmount = amount ?? "page";
      logger.info("Scrolling", { direction, amount: scrollAmount, element_id });

      // Calculate pixel distance
      const viewport = page.viewport();
      const { defaultViewport } = deps.config;
      const viewportWidth = viewport?.width ?? defaultViewport.width;
      const viewportHeight = viewport?.height ?? defaultViewport.height;

      let pixelDistance: number;
      if (scrollAmount === "page") {
        pixelDistance =
          direction === "left" || direction === "right" ? viewportWidth : viewportHeight;
      } else if (scrollAmount === "half") {
        pixelDistance =
          direction === "left" || direction === "right" ? viewportWidth / 2 : viewportHeight / 2;
      } else {
        pixelDistance = parseInt(scrollAmount, 10);
        if (isNaN(pixelDistance)) {
          throw new CharlotteError(
            CharlotteErrorCode.INVALID_ARGUMENT,
            `Invalid scroll amount: "${scrollAmount}". Use "page", "half", or a pixel value.`,
          );
        }
      }

      // Determine scroll deltas
      let deltaX = 0;
      let deltaY = 0;
      switch (direction) {
        case "up":
          deltaY = -pixelDistance;
          break;
        case "down":
          deltaY = pixelDistance;
          break;
        case "left":
          deltaX = -pixelDistance;
          break;
        case "right":
          deltaX = pixelDistance;
          break;
      }

      if (element_id) {
        // Scroll within a specific container
        const resolved = await resolveElement(deps, element_id);
        const cdpSession = await getSessionForElement(deps, resolved);
        const { object } = await cdpSession.send("DOM.resolveNode", {
          backendNodeId: resolved.backendNodeId,
        });
        if (object?.objectId) {
          await cdpSession.send("Runtime.callFunctionOn", {
            objectId: object.objectId,
            functionDeclaration: `function(dx, dy) {
                this.scrollBy(dx, dy);
              }`,
            arguments: [{ value: deltaX }, { value: deltaY }],
          });
        }
      } else {
        // Scroll the page
        await page.evaluate(
          (dx, dy) => {
            window.scrollBy(dx, dy);
          },
          deltaX,
          deltaY,
        );
      }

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

// ─── charlotte_hover ───
const hoverTool = defineTool({
  name: "charlotte_hover",
  blockedByDialog: true,
  description:
    "Hover over an element to trigger hover states. Returns full page representation after hover.",
  inputSchema: {
    element_id: z.string().describe("Target element ID"),
  },
  async handler(deps, { element_id }) {
    try {
      await ensureReady(deps);
      const resolved = await resolveElement(deps, element_id);
      const session = await getSessionForElement(deps, resolved);

      logger.info("Hovering element", { element_id });

      await hoverElementByBackendNodeId(resolved.page, resolved.backendNodeId, session);

      const representation = await renderAfterAction(deps);
      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_drag ───
const dragTool = defineTool({
  name: "charlotte_drag",
  blockedByDialog: true,
  description:
    "Drag an element to another element. Uses mouse primitives to simulate drag-and-drop. Returns full page representation after the drag.",
  inputSchema: {
    source_id: z.string().describe("Element ID of the drag source"),
    target_id: z.string().describe("Element ID of the drop target"),
  },
  async handler(deps, { source_id, target_id }) {
    try {
      await ensureReady(deps);
      const sourceResolved = await resolveElement(deps, source_id);
      const targetResolved = await resolveElement(deps, target_id);

      if (sourceResolved.frameId !== targetResolved.frameId) {
        // Caller-fixable (pick elements in the same frame), so INVALID_ARGUMENT
        // rather than SESSION_ERROR (#187).
        throw new CharlotteError(
          CharlotteErrorCode.INVALID_ARGUMENT,
          "Cannot drag between different frames — source and target must be in the same frame.",
          "Use charlotte_find to locate elements within the same frame.",
        );
      }

      const session = await getSessionForElement(deps, sourceResolved);

      logger.info("Dragging element", { source_id, target_id });

      // A drop handler may open a dialog or navigate — guard so the drag can't
      // block on a dialog forever (#182).
      await waitForPossibleNavigation(
        sourceResolved.page,
        () =>
          dragElementToElement(
            sourceResolved.page,
            sourceResolved.backendNodeId,
            targetResolved.backendNodeId,
            session,
          ),
        // Drags include built-in settle pauses; give DOM updates a beat to land.
        { settleMs: 100 },
      );

      const representation = await renderAfterAction(deps);
      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_key ───
const keyTool = defineTool({
  name: "charlotte_key",
  blockedByDialog: true,
  description:
    "Send keyboard input to the page or a specific element. Supports single key with modifiers, or a sequence of keys. Use for keyboard-driven UIs (games, terminals, code editors) and non-input elements with keydown listeners.",
  inputSchema: {
    key: z
      .string()
      .optional()
      .describe(
        'Single key to press: "Escape", "Tab", "Enter", "ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Backspace", "Delete", "Home", "End", "PageUp", "PageDown", "Space", or a single character. Mutually exclusive with keys.',
      ),
    keys: z
      .array(z.string())
      .optional()
      .describe(
        'Sequence of keys to press in order: ["ArrowDown", "ArrowDown", "Enter"]. Each key is pressed and released before the next. Mutually exclusive with key.',
      ),
    modifiers: z
      .array(z.enum(["ctrl", "shift", "alt", "meta"]))
      .optional()
      .describe("Modifier keys to hold during a single key press. Only valid with key, not keys."),
    element_id: z
      .string()
      .optional()
      .describe(
        "Element to focus before sending keys. If omitted, keys go to the currently focused element.",
      ),
    delay: z
      .number()
      .min(0)
      .optional()
      .describe(
        "Milliseconds between key presses in a sequence (default: 0). Only valid with keys.",
      ),
  },
  async handler(deps, { key, keys, modifiers, element_id, delay }) {
    try {
      // Validate: exactly one of key or keys must be provided
      if (key && keys) {
        throw new CharlotteError(
          CharlotteErrorCode.INVALID_ARGUMENT,
          "Provide either key or keys, not both.",
        );
      }
      if (!key && !keys) {
        throw new CharlotteError(
          CharlotteErrorCode.INVALID_ARGUMENT,
          "Provide either key (single) or keys (sequence).",
        );
      }

      // Guard long key sequences the same way charlotte_type guards slow typing:
      // keys:[500 items] with delay:200 would run 100s into the MCP timeout (#180,
      // #204). Each press also has a small fixed per-key cost, so floor the
      // effective delay at 2ms so even a full-speed mega-sequence is bounded.
      if (keys) {
        assertTypingDurationWithinLimit(keys.length, Math.max(delay ?? 0, 2));
      }

      await ensureReady(deps);
      const page = deps.pageManager.getActivePage();

      // Focus target element if specified
      if (element_id) {
        const resolved = await resolveElement(deps, element_id);
        const session = await getSessionForElement(deps, resolved);
        await focusElementByBackendNodeId(resolved.page, resolved.backendNodeId, session);
      }

      // Enter (and other keys) on a focused form can submit/navigate or fire a
      // dialog from a keydown handler — guard so the dispatch can't block on a
      // dialog forever (#182).
      const keySequenceWaitOptions = {
        actionTimeoutMs: typingActionTimeoutMs(keys?.length ?? 1, delay),
      };
      await waitForPossibleNavigation(
        page,
        async () => {
          if (key) {
            // Single key with optional modifiers
            logger.info("Pressing key", { key, modifiers, element_id });

            const activeModifiers = modifiers ?? [];
            for (const modifier of activeModifiers) {
              const modifierKey = MODIFIER_KEY_MAP[modifier];
              await page.keyboard.down(modifierKey as KeyInput);
            }

            try {
              await page.keyboard.press(key as KeyInput);
            } finally {
              for (const modifier of [...activeModifiers].reverse()) {
                const modifierKey = MODIFIER_KEY_MAP[modifier];
                await page.keyboard.up(modifierKey as KeyInput);
              }
            }
          } else if (keys) {
            // Key sequence
            logger.info("Pressing key sequence", { keys, element_id, delay });

            const delayMs = delay ?? 0;
            for (let i = 0; i < keys.length; i++) {
              await page.keyboard.press(keys[i] as KeyInput);
              if (delayMs > 0 && i < keys.length - 1) {
                await new Promise((resolve) => setTimeout(resolve, delayMs));
              }
            }
          }
        },
        keySequenceWaitOptions,
      );

      const representation = await renderAfterAction(deps);
      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_upload ───
const uploadTool = defineTool({
  name: "charlotte_upload",
  blockedByDialog: true,
  description:
    "Set files on a file input element. Validates that files exist and that the target is a file input. Returns full page representation after upload. Not available in remote (HTTP) mode.",
  inputSchema: {
    element_id: z.string().describe("Target file input element ID"),
    paths: z.array(z.string()).min(1).describe("Absolute file paths to upload"),
  },
  async handler(deps, { element_id, paths }) {
    try {
      // In remote (HTTP) mode the paths name files on the SERVER, so an
      // upload would hand server files (config, credentials) to whatever page is
      // open. Refuse before touching the browser or the filesystem.
      if (deps.config.remoteArtifacts.enabled) {
        throw new CharlotteError(
          CharlotteErrorCode.INVALID_ARGUMENT,
          "charlotte_upload is not available in remote (HTTP) mode: the paths would be read " +
            "from the server's filesystem, not the client's.",
          "Run Charlotte locally over stdio to upload files from your machine.",
        );
      }

      await ensureReady(deps);
      const resolved = await resolveElement(deps, element_id);
      const session = await getSessionForElement(deps, resolved);

      // Validate all files exist before sending to CDP
      for (const filePath of paths) {
        try {
          await fs.access(filePath);
        } catch {
          throw new CharlotteError(
            CharlotteErrorCode.INVALID_ARGUMENT,
            `File not found: ${filePath}`,
            "Provide absolute paths to files that exist on disk.",
          );
        }
      }

      logger.info("Uploading files", { element_id, fileCount: paths.length });

      await setFileInputFiles(resolved.page, resolved.backendNodeId, paths, session);

      const representation = await renderAfterAction(deps);
      return formatPageResponse(representation, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

// ─── charlotte_fill_form ───

const FILLABLE_TYPES = new Set([
  "text_input",
  "textarea",
  "select",
  "checkbox",
  "radio",
  "toggle",
  "date_input",
  "color_input",
]);

const fillFormTool = defineTool({
  name: "charlotte_fill_form",
  blockedByDialog: true,
  description:
    "Fill multiple form fields in a single call. Auto-detects element types (text input, select, checkbox, etc.) and applies the appropriate action. Returns a single page representation with delta covering all changes. All fields are validated up front before any field is mutated; if validation fails, no fields are changed. Note: if a field action fails mid-list (e.g. a handler throws after earlier fields succeeded), earlier fields remain applied.",
  inputSchema: {
    fields: z
      .array(
        z.object({
          element_id: z.string().describe("Element ID of the form field"),
          value: z
            .string()
            .describe(
              "Value to set: text for inputs/textareas, option value or text for selects. " +
                'For checkbox/radio/toggle, pass the DESIRED state as "true" (checked) or "false" (unchecked) — ' +
                "the element is clicked only when its current state differs, so re-filling is idempotent. " +
                'Any non-"false" value is treated as "true".',
            ),
        }),
      )
      .min(1)
      .describe("Array of {element_id, value} pairs to fill"),
  },
  async handler(deps, { fields }) {
    try {
      await ensureReady(deps);

      // Render to get element types from the interactive array
      const representation = await renderActivePage(deps, { detail: "minimal" });

      // Validate all fields up front before performing any actions
      const resolvedFields: ResolvedFillField[] = [];

      for (const field of fields) {
        // Selector-mode (dom-) IDs never appear in representation.interactive
        // (that array comes from the AX tree). Resolve them against the live
        // DOM and derive their type/state from the resolved node instead, so
        // the CHANGELOG claim that dom- IDs work with fill_form holds (#191).
        if (field.element_id.startsWith("dom-")) {
          const resolved = await resolveElement(deps, field.element_id);
          const classified = await classifyFillableNode(deps, resolved);
          if (!classified) {
            throw new CharlotteError(
              CharlotteErrorCode.ELEMENT_NOT_INTERACTIVE,
              `Element '${field.element_id}' is not a fillable form field.`,
              "fill_form supports: text_input, textarea, select, checkbox, radio, toggle, date_input, color_input.",
            );
          }
          if (!FILLABLE_TYPES.has(classified.type)) {
            const hint =
              classified.type === "file_input"
                ? "Use charlotte_upload for file inputs."
                : "fill_form supports: text_input, textarea, select, checkbox, radio, toggle, date_input, color_input.";
            throw new CharlotteError(
              CharlotteErrorCode.ELEMENT_NOT_INTERACTIVE,
              `Element '${field.element_id}' is type '${classified.type}' which cannot be filled.`,
              hint,
            );
          }
          resolvedFields.push({
            elementId: field.element_id,
            backendNodeId: resolved.backendNodeId,
            frameId: resolved.frameId,
            type: classified.type,
            value: field.value,
            currentlyChecked: classified.currentlyChecked,
            page: resolved.page,
          });
          continue;
        }

        // Check type before resolving — gives better errors for non-fillable elements
        const element = representation.interactive.find((el) => el.id === field.element_id);
        if (!element) {
          // Fall through to resolveElement for proper "not found" with suggestions
          await resolveElement(deps, field.element_id);
          // If resolveElement didn't throw, the element exists but isn't interactive
          throw new CharlotteError(
            CharlotteErrorCode.ELEMENT_NOT_FOUND,
            `Element '${field.element_id}' is not an interactive form field.`,
            "Call charlotte_find to locate form fields by role or text.",
          );
        }

        if (!FILLABLE_TYPES.has(element.type)) {
          const hint =
            element.type === "file_input"
              ? "Use charlotte_upload for file inputs."
              : "fill_form supports: text_input, textarea, select, checkbox, radio, toggle, date_input, color_input.";
          throw new CharlotteError(
            CharlotteErrorCode.ELEMENT_NOT_INTERACTIVE,
            `Element '${field.element_id}' is type '${element.type}' which cannot be filled.`,
            hint,
          );
        }

        const resolved = await resolveElement(deps, field.element_id);
        resolvedFields.push({
          elementId: field.element_id,
          backendNodeId: resolved.backendNodeId,
          frameId: resolved.frameId,
          type: element.type,
          value: field.value,
          // "mixed" (indeterminate) counts as not-checked so an explicit
          // value: "true" forces it on.
          currentlyChecked: element.state.checked === true,
          page: resolved.page,
        });
      }

      logger.info("Filling form fields", { fieldCount: resolvedFields.length });

      // Fill each field using the appropriate action. Each field action is
      // guarded so a change/input handler that opens a dialog can't block the
      // whole fill forever (#182). If a dialog appears, waitForPossibleNavigation
      // returns early and renderAfterAction surfaces pending_dialog.
      for (const field of resolvedFields) {
        // Stop issuing further field actions once a dialog is blocking — they
        // would queue behind the blocked execution context.
        if (deps.pageManager.getPendingDialogInfo()) break;

        try {
          await fillOneField(deps, field);
        } catch (error: unknown) {
          // Name the failing field: earlier fields are already applied, so the
          // caller needs to know where the fill stopped (#293).
          if (error instanceof CharlotteError) {
            throw new CharlotteError(
              error.code,
              `Field '${field.elementId}': ${error.message}`,
              [error.suggestion, "Fields listed before it were already filled."]
                .filter(Boolean)
                .join(" "),
            );
          }
          throw error;
        }
      }

      // Single render after all fields are filled
      const result = await renderAfterAction(deps);
      return formatPageResponse(result, {
        maxResponseBytes: deps.config.limits.maxResponseBytes,
      });
    } catch (error: unknown) {
      return handleToolError(error);
    }
  },
});

/** A fill_form field after up-front validation, ready to apply. */
interface ResolvedFillField {
  elementId: string;
  backendNodeId: number;
  frameId: string | null;
  type: string;
  value: string;
  /** Current checked state for checkbox/radio/toggle, captured at validation time. */
  currentlyChecked: boolean;
  page: import("puppeteer").Page;
}

/** Apply one validated fill_form field with the action its type calls for. */
async function fillOneField(deps: SessionContext, field: ResolvedFillField): Promise<void> {
  const fieldSession = await getSessionForElement(deps, {
    page: field.page,
    backendNodeId: field.backendNodeId,
    frameId: field.frameId,
  });
  switch (field.type) {
    case "text_input":
    case "textarea":
    case "date_input":
    case "color_input":
      await waitForPossibleNavigation(
        field.page,
        () =>
          typeIntoElement(
            field.page,
            field.backendNodeId,
            field.value,
            true,
            false,
            undefined,
            fieldSession,
          ),
        { actionTimeoutMs: typingActionTimeoutMs(field.value.length, undefined) },
      );
      break;
    case "select":
      await waitForPossibleNavigation(field.page, () =>
        selectOptionByBackendNodeId(field.page, field.backendNodeId, field.value, fieldSession),
      );
      break;
    case "checkbox":
    case "radio":
    case "toggle": {
      // Set-semantics, not toggle: the value expresses the DESIRED state.
      // Only click when the current state differs, so value: "true" on an
      // already-checked box is a no-op instead of unchecking it (#204).
      const desiredChecked = field.value.toLowerCase() !== "false";
      if (desiredChecked !== field.currentlyChecked) {
        await waitForPossibleNavigation(field.page, () =>
          clickElementByBackendNodeId(field.page, field.backendNodeId, "left", [], fieldSession),
        );
      }
      break;
    }
  }
}

export const interactionTools: ToolDefinition[] = [
  clickTool,
  clickAtTool,
  typeTool,
  selectTool,
  toggleTool,
  submitTool,
  scrollTool,
  hoverTool,
  dragTool,
  keyTool,
  uploadTool,
  fillFormTool,
  // ─── charlotte_wait_for (delegated to wait-for.ts) ───
  ...waitForTools,
];
