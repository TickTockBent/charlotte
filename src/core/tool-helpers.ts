import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Page, CDPSession } from "puppeteer";
import type { DomQueryRegistration } from "../renderer/element-id-generator.js";
import type { Snapshot } from "../types/snapshot.js";
import type { CharlotteConfig } from "../types/config.js";
import type { SessionContext } from "./types.js";
import type { PageRepresentation, InteractiveElement } from "../types/page-representation.js";
import type { DetailLevel } from "../renderer/renderer-pipeline.js";
import { z } from "zod";
import { CharlotteError, CharlotteErrorCode } from "../types/errors.js";
import {
  diffRepresentations,
  buildNavigationDiff,
  isCrossDocumentNavigation,
} from "../state/differ.js";
import { isSameDocument } from "../browser/page-manager.js";
import { logger } from "../utils/logger.js";
import { DEFAULT_SESSION_ID } from "./types.js";

/**
 * Boolean schema that accepts both native booleans and string representations
 * ("true"/"false"). Some MCP clients send boolean parameters as strings,
 * causing Zod validation to reject them. This handles the coercion.
 */
export const coercedBoolean = z.preprocess(
  (val) => (val === "true" ? true : val === "false" ? false : val),
  z.boolean(),
);

/**
 * @deprecated Historical name for {@link SessionContext}. Kept so existing
 * imports (`import type { ToolDependencies } from ".../tool-helpers.js"`)
 * keep compiling; new code should use `SessionContext`.
 */
export type ToolDependencies = SessionContext;

/**
 * Ensure the browser is connected and at least one tab is open.
 * Called at the start of every tool handler to support lazy initialization —
 * Chromium is not launched until the first tool call.
 *
 * Uses a module-level mutex to prevent concurrent tool calls from racing
 * to open duplicate initial tabs (common with Claude Desktop which fires
 * multiple tool calls simultaneously at startup).
 */
let initializing: Promise<void> | null = null;

export async function ensureReady(
  deps: Pick<SessionContext, "browserManager" | "pageManager">,
): Promise<void> {
  await deps.browserManager.ensureConnected();
  if (deps.pageManager.hasPages()) return;

  // Prevent concurrent openTab() calls during first initialization
  if (initializing) {
    await initializing;
    return;
  }

  initializing = deps.pageManager.openTab(deps.browserManager).then(() => {});
  try {
    await initializing;
  } finally {
    initializing = null;
  }
}

export interface RenderOptions {
  detail?: DetailLevel;
  /** Who triggered this render. Controls auto-snapshot behavior. */
  source?: "observe" | "action" | "internal";
  /** Force a snapshot regardless of auto_snapshot config. */
  forceSnapshot?: boolean;
}

/**
 * Render the active page, attach console/network errors, and optionally
 * push a snapshot to the store.
 *
 * When a JavaScript dialog is blocking the page, the renderer pipeline cannot
 * complete (page.title() and other JS-dependent calls hang). In that case,
 * returns a minimal stub representation with the pending_dialog info attached.
 */
export async function renderActivePage(
  deps: SessionContext,
  options: RenderOptions = {},
): Promise<PageRepresentation> {
  const { detail = "summary", source = "internal", forceSnapshot = false } = options;

  const page = deps.pageManager.getActivePage();

  // If a dialog is blocking, we can't render — page.title() and other
  // JS-dependent CDP calls will hang. Return a stub with dialog info.
  const pendingDialogInfo = deps.pageManager.getPendingDialogInfo();
  if (pendingDialogInfo) {
    const viewport = page.viewport() ?? deps.config.defaultViewport;
    return {
      url: page.url(),
      title: "(dialog blocking)",
      viewport: { width: viewport.width, height: viewport.height },
      snapshot_id: 0,
      timestamp: new Date().toISOString(),
      structure: { landmarks: [], headings: [] },
      interactive: [],
      forms: [],
      errors: {
        console: deps.pageManager.getConsoleErrors(),
        network: deps.pageManager.getNetworkErrors(),
      },
      pending_dialog: pendingDialogInfo,
    };
  }

  // Read the document identity before rendering: if a navigation commits
  // mid-render, the snapshot is stamped with the older document, so the next
  // action's delta errs toward "page replaced" rather than diffing elements
  // from two different documents (#300).
  const documentKeyBeforeRender = deps.pageManager.getDocumentKey();

  // Forget dom- IDs whose document has been replaced (#299), so the render's
  // ID-map swap doesn't carry them over.
  pruneStaleDomQueryIds(deps);

  const representation = await deps.rendererPipeline.render(page, { detail });

  // Attach collected errors from page manager
  representation.errors = {
    console: deps.pageManager.getConsoleErrors(),
    network: deps.pageManager.getNetworkErrors(),
  };

  // Determine whether to push a snapshot.
  // "internal" renders (e.g. resolveElement re-renders) never auto-snapshot.
  const shouldSnapshot =
    forceSnapshot ||
    (source !== "internal" &&
      (deps.config.autoSnapshot === "every_action" ||
        (deps.config.autoSnapshot === "observe_only" && source === "observe")));

  if (shouldSnapshot) {
    deps.snapshotStore.push(representation, documentKeyBeforeRender);
  }

  // Attach pending reload event from dev mode, if any
  const pendingReloadEvent = deps.devModeState?.consumePendingReloadEvent();
  if (pendingReloadEvent) {
    representation.reload_event = pendingReloadEvent;
  }

  // Attach any tabs opened by popups since the last tool call
  const newTabs = deps.pageManager.consumeNewTabs();
  if (newTabs.length > 0) {
    representation.opened_tabs = newTabs;
  }

  return representation;
}

export interface ResolvedElement {
  page: Page;
  backendNodeId: number;
  /** CDP frame ID if the element is in an iframe, null for main frame. */
  frameId: string | null;
}

/**
 * Resolve an element ID to a Puppeteer ElementHandle via CDP backend node ID.
 * If the ID is stale (not found after re-render), throws ELEMENT_NOT_FOUND
 * with a findSimilar suggestion.
 */
export async function resolveElement(
  deps: SessionContext,
  elementId: string,
): Promise<ResolvedElement> {
  const page = deps.pageManager.getActivePage();

  // Step 0: Selector-mode (dom-) IDs live in a durable registration, not in
  // the per-render maps, which is what keeps them working across the renders
  // every interaction tool triggers (#191). An ID stands for the node it was
  // issued for: it resolves while that node is still in the document and
  // fails once it is gone (#322).
  const domRegistration = deps.elementIdGenerator.getDomQueryRegistration(elementId);
  if (domRegistration && isStaleDomRegistration(deps, domRegistration)) {
    // The document the selector ran against has been replaced (#299). Never
    // re-run the selector on the new document: a match there is a different
    // element, however similar.
    pruneStaleDomQueryIds(deps);
    throw new CharlotteError(
      CharlotteErrorCode.ELEMENT_NOT_FOUND,
      `Element '${elementId}' not found on page.`,
      `'${elementId}' came from charlotte_find on a page that has since been replaced by a new document. Re-run charlotte_find with the selector '${domRegistration.selector}' to get a current ID.`,
    );
  }
  if (domRegistration && !isDomRegistrationOnActiveDocument(deps, domRegistration)) {
    // The registration's own tab still shows its document (it is not stale),
    // but that tab is not the active one. Re-running the selector against the
    // active page would act on a different tab's element. Refuse, and keep the
    // registration so the ID works again once its tab is active.
    const owningTabId = domRegistration.documentKey!.tabId;
    throw new CharlotteError(
      CharlotteErrorCode.ELEMENT_NOT_FOUND,
      `Element '${elementId}' not found on page.`,
      `'${elementId}' came from charlotte_find on tab '${owningTabId}', which is not the active tab. Call charlotte_tab_switch with tab_id '${owningTabId}' to use it there.`,
    );
  }
  if (domRegistration) {
    if (await isDomQueryNodeConnected(deps, page, domRegistration)) {
      return {
        page,
        backendNodeId: domRegistration.backendDOMNodeId,
        frameId: domRegistration.frameId,
      };
    }
    // The node the ID was issued for has left the document. Do not hand the
    // ID to whatever the selector matches at that position now: that is a
    // different element, and acting on it would be a silent retarget.
    throw new CharlotteError(
      CharlotteErrorCode.ELEMENT_NOT_FOUND,
      `Element '${elementId}' not found on page.`,
      `The element that '${elementId}' was issued for is no longer in the document (it was removed or replaced). Re-run charlotte_find with the selector '${domRegistration.selector}' to get a current ID.`,
    );
  }

  // Step 1: Check current map
  let backendNodeId = deps.elementIdGenerator.resolveId(elementId);
  if (backendNodeId !== null) {
    const frameId = deps.elementIdGenerator.resolveFrame(elementId);
    return { page, backendNodeId, frameId };
  }

  // Step 2: Re-render and check again (map was invalidated)
  const freshRepresentation = await renderActivePage(deps, { detail: "minimal" });
  backendNodeId = deps.elementIdGenerator.resolveId(elementId);
  if (backendNodeId !== null) {
    const frameId = deps.elementIdGenerator.resolveFrame(elementId);
    return { page, backendNodeId, frameId };
  }

  // Step 3: Element is genuinely gone — suggest similar
  const similar = deps.elementIdGenerator.findSimilar(elementId, freshRepresentation.interactive);

  const suggestion = similar
    ? `Element '${elementId}' not found. Did you mean '${similar.id}' (${similar.type}: "${similar.label}")?`
    : `Element '${elementId}' not found. Call charlotte_observe to get current page state.`;

  throw new CharlotteError(
    CharlotteErrorCode.ELEMENT_NOT_FOUND,
    `Element '${elementId}' not found on page.`,
    suggestion,
  );
}

/**
 * True when a selector-mode registration belongs to a document that is no
 * longer loaded in its tab (the tab navigated to a new document, or closed).
 * Registrations without a document key are never considered stale.
 */
function isStaleDomRegistration(
  deps: Pick<SessionContext, "pageManager">,
  registration: DomQueryRegistration,
): boolean {
  const registeredDocument = registration.documentKey;
  if (!registeredDocument) return false;
  return !isSameDocument(
    registeredDocument,
    deps.pageManager.getDocumentKey(registeredDocument.tabId),
  );
}

/**
 * True when a selector-mode registration was made against the document the
 * active tab shows now. Registrations without a document key are treated as
 * belonging to the active document (unit tests only; see DomQueryRegistration).
 */
function isDomRegistrationOnActiveDocument(
  deps: Pick<SessionContext, "pageManager">,
  registration: DomQueryRegistration,
): boolean {
  if (!registration.documentKey) return true;
  return isSameDocument(registration.documentKey, deps.pageManager.getDocumentKey());
}

/**
 * True when an element ID is present in the ID map for the active page. A
 * `dom-` ID registered against another tab's document (or a replaced one) is
 * still in the generator's maps, because registrations are session-global and
 * `replaceWith()` re-merges all of them, but it is not on the active page (#299).
 */
export function isElementIdOnActivePage(
  deps: Pick<SessionContext, "pageManager" | "elementIdGenerator">,
  elementId: string,
): boolean {
  if (deps.elementIdGenerator.resolveId(elementId) === null) return false;
  const domRegistration = deps.elementIdGenerator.getDomQueryRegistration(elementId);
  return !domRegistration || isDomRegistrationOnActiveDocument(deps, domRegistration);
}

/**
 * True when the element an ID stands for is on the active page right now.
 *
 * For an accessibility-derived ID this is {@link isElementIdOnActivePage}: the
 * caller renders first, and the fresh ID map says whether the element is there.
 * A selector-mode (`dom-`) ID is different: its registration outlives renders
 * and stays in the map after its element has been removed, so the map alone
 * would report a removed element as present for the rest of the document's
 * life. For those, ask the registered node itself.
 */
export async function isElementPresentOnActivePage(
  deps: SessionContext,
  elementId: string,
): Promise<boolean> {
  if (!isElementIdOnActivePage(deps, elementId)) return false;
  const domRegistration = deps.elementIdGenerator.getDomQueryRegistration(elementId);
  if (!domRegistration) return true;
  return isDomQueryNodeConnected(deps, deps.pageManager.getActivePage(), domRegistration);
}

/**
 * Drop every dom- registration whose document has been replaced (#299). The
 * registrations are global to the session but each is stamped with the tab it
 * came from, so a navigation in a background tab only invalidates that tab's
 * IDs.
 */
function pruneStaleDomQueryIds(
  deps: Pick<SessionContext, "pageManager" | "elementIdGenerator">,
): void {
  deps.elementIdGenerator.dropDomQueryIds((registration) =>
    isStaleDomRegistration(deps, registration),
  );
}

/**
 * True while the node a selector-mode (`dom-`) ID was issued for is still
 * attached to its document.
 *
 * A `dom-` ID used to be re-resolved by re-running its selector and taking the
 * match at the position recorded when it was issued. A match inserted ahead of
 * the original (a prepended row) or removed ahead of it then moved the ID to a
 * different element while the original was still on the page, and the tool
 * acted on the wrong element without an error (#322). The backend node ID is
 * stable for the life of the node, so identity is checked on the node itself;
 * the caller has already established that the document is the same one (#299).
 */
async function isDomQueryNodeConnected(
  deps: SessionContext,
  page: Page,
  registration: DomQueryRegistration,
): Promise<boolean> {
  return (await readDomQueryNodeState(deps, page, registration)) !== null;
}

/** What the page reports about the node a `dom-` ID was issued for. */
export interface DomQueryNodeState {
  /** Rendered with a non-empty box and not hidden by CSS. */
  visible: boolean;
  /** Not `:disabled` and not `aria-disabled="true"`. */
  enabled: boolean;
}

/**
 * Read the live state of the node a `dom-` ID was issued for, or null when the
 * node is no longer attached to its document.
 */
async function readDomQueryNodeState(
  deps: SessionContext,
  page: Page,
  registration: DomQueryRegistration,
): Promise<DomQueryNodeState | null> {
  const objectGroup = "charlotte-dom-id-check";
  let cdpSession: CDPSession | undefined;
  try {
    cdpSession = await deps.cdpSessionManager.getSession(page);
    // Throws when the node no longer exists at all (removed and collected).
    const { object } = await cdpSession.send("DOM.resolveNode", {
      backendNodeId: registration.backendDOMNodeId,
      objectGroup,
    });
    if (!object?.objectId) return null;
    // A node can be removed from the document and still be alive because page
    // script holds a reference to it, so ask the node itself.
    const stateResult = await cdpSession.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: `function() {
        if (this.isConnected !== true) return null;
        var box = this.getBoundingClientRect();
        var shownByCss = typeof this.checkVisibility === "function"
          ? this.checkVisibility({ visibilityProperty: true })
          : true;
        return {
          visible: shownByCss && box.width > 0 && box.height > 0,
          enabled: !this.matches(":disabled") && this.getAttribute("aria-disabled") !== "true",
        };
      }`,
      returnByValue: true,
    });
    const nodeState = stateResult.result?.value as DomQueryNodeState | null | undefined;
    if (!nodeState) return null;
    return { visible: nodeState.visible === true, enabled: nodeState.enabled === true };
  } catch {
    return null;
  } finally {
    await cdpSession?.send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
  }
}

/**
 * Live state for a `dom-` ID on the active page.
 *
 * Returns `undefined` when the ID is not a selector-mode ID (the caller should
 * use the rendered interactive list), and `null` when it is one but its
 * element is not on the active page or has left the document.
 */
export async function readDomQueryElementState(
  deps: SessionContext,
  elementId: string,
): Promise<DomQueryNodeState | null | undefined> {
  const domRegistration = deps.elementIdGenerator.getDomQueryRegistration(elementId);
  if (!domRegistration) return undefined;
  if (!isElementIdOnActivePage(deps, elementId)) return null;
  return readDomQueryNodeState(deps, deps.pageManager.getActivePage(), domRegistration);
}

/**
 * Get the appropriate CDP session for an element.
 * Returns the frame-specific session for iframe elements, or the main page session.
 */
export async function getSessionForElement(
  deps: SessionContext,
  resolved: ResolvedElement,
): Promise<CDPSession> {
  if (resolved.frameId) {
    // Find the frame by ID and get its session
    const allFrames = resolved.page.frames();
    const targetFrame = allFrames.find(
      (f) => deps.cdpSessionManager.getFrameId(f) === resolved.frameId,
    );
    if (targetFrame) {
      return deps.cdpSessionManager.getFrameSession(targetFrame);
    }
    // Fallback to main session if frame not found (frame may have navigated away)
    logger.warn(`Frame ${resolved.frameId} not found, falling back to main session`);
  }
  return deps.cdpSessionManager.getSession(resolved.page);
}

/**
 * Render after an interaction action and attach a delta diff.
 * Captures the pre-action snapshot (latest in store), renders post-action
 * state, and computes a structural diff between them.
 *
 * When the action replaced the document (a different tab, or the same tab
 * after a cross-document commit), the delta collapses to a one-line
 * navigation summary instead of an element-level diff: decision D11 /
 * finding G3. Whether the document changed comes from the browser's commit
 * signal (see PageManager's document tracking), not from the URL's shape, so a
 * query-only page load or a form POST back to the same URL collapses too,
 * while pushState, hash changes and DOM-only updates keep the full diff (#300).
 */
export async function renderAfterAction(deps: SessionContext): Promise<PageRepresentation> {
  const preActionSnapshot = deps.snapshotStore.getLatest();

  const representation = await renderActivePage(deps, { source: "action" });

  if (preActionSnapshot) {
    const postSnapshotId = representation.snapshot_id;
    representation.delta = documentChangedSince(deps, preActionSnapshot, representation.url)
      ? buildNavigationDiff(
          preActionSnapshot.representation,
          representation,
          preActionSnapshot.id,
          postSnapshotId,
        )
      : diffRepresentations(
          preActionSnapshot.representation,
          representation,
          preActionSnapshot.id,
          postSnapshotId,
        );
  }

  return representation;
}

/**
 * True when the active tab no longer shows the document a snapshot was taken
 * from. A snapshot without a document key (renderActivePage always records
 * one; only direct SnapshotStore.push callers omit it) is treated as the same
 * document, which keeps the element-level diff.
 *
 * Fallback: when the active tab has no document tracking, its generation only
 * advances on Charlotte's own navigation tools, so a click that loads a new
 * page would look like the same document. The old URL-shape comparison
 * (origin or path changed) then decides too, as it did before #300.
 */
function documentChangedSince(
  deps: Pick<SessionContext, "pageManager">,
  snapshot: Snapshot,
  currentUrl: string,
): boolean {
  if (!snapshot.documentKey) return false;
  if (!isSameDocument(snapshot.documentKey, deps.pageManager.getDocumentKey())) return true;
  if (deps.pageManager.isDocumentTrackingActive()) return false;
  return isCrossDocumentNavigation(snapshot.representation.url, currentUrl);
}

/**
 * Strip empty/default fields from a PageRepresentation to reduce response size.
 * Returns a cleaned copy — does not mutate the original.
 */
export function stripEmptyFields(representation: PageRepresentation): Record<string, unknown> {
  const cleaned: Record<string, unknown> = { ...representation };

  // When interactive_summary is present (minimal detail), strip the full
  // interactive array and forms from the serialized output. The internal
  // representation keeps them for find/wait_for/differ.
  if (representation.interactive_summary) {
    delete cleaned.interactive;
    delete cleaned.forms;
  } else {
    // Strip empty interactive array
    if (representation.interactive.length === 0) {
      delete cleaned.interactive;
    }
    // Strip empty forms array
    if (representation.forms.length === 0) {
      delete cleaned.forms;
    }
  }

  // Strip empty errors
  const hasConsoleErrors = representation.errors.console.length > 0;
  const hasNetworkErrors = representation.errors.network.length > 0;
  if (!hasConsoleErrors && !hasNetworkErrors) {
    delete cleaned.errors;
  }

  // Strip empty structure fields
  if (cleaned.structure) {
    const structure = { ...(cleaned.structure as Record<string, unknown>) };
    const originalStructure = representation.structure;

    if (originalStructure.landmarks.length === 0) {
      delete structure.landmarks;
    }
    if (originalStructure.headings.length === 0) {
      delete structure.headings;
    }
    if (!originalStructure.content_summary) {
      delete structure.content_summary;
    }

    cleaned.structure = structure;
  }

  // Strip empty iframes
  if (!representation.iframes || representation.iframes.length === 0) {
    delete cleaned.iframes;
  }

  // Strip absent pending_dialog
  if (!cleaned.pending_dialog) {
    delete cleaned.pending_dialog;
  }

  // Strip empty opened_tabs
  if (!representation.opened_tabs || representation.opened_tabs.length === 0) {
    delete cleaned.opened_tabs;
  }

  // Strip absent truncation marker (#188)
  if (!representation.truncation) {
    delete cleaned.truncation;
  }

  return cleaned;
}

/**
 * Degrade an over-large serialized page response (#188).
 *
 * When the compact JSON exceeds `maxBytes`, we drop the heavy fields
 * (`interactive`, `forms`, `structure.full_content`) and return a compact
 * summary instead: landmark/heading counts, the interactive_summary (computed
 * here if the render didn't already produce one), and an explicit truncation
 * marker steering the agent toward `output_file` or a narrower detail level.
 */
function degradeOversizedResponse(
  cleaned: Record<string, unknown>,
  representation: PageRepresentation,
  maxBytes: number,
): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    url: representation.url,
    title: representation.title,
    viewport: representation.viewport,
    snapshot_id: representation.snapshot_id,
    timestamp: representation.timestamp,
    structure: {
      landmarks_count: representation.structure.landmarks.length,
      headings_count: representation.structure.headings.length,
      ...(representation.structure.content_summary
        ? { content_summary: representation.structure.content_summary }
        : {}),
    },
    interactive_count: representation.interactive.length,
    forms_count: representation.forms.length,
    response_truncated: {
      reason: `Full response exceeded ${maxBytes} bytes and was replaced with this summary.`,
      suggestion:
        "Re-run with output_file to write the full page representation to disk, " +
        "use a narrower detail level (minimal, or view: tree), " +
        "or use charlotte_find to fetch specific elements.",
    },
  };

  // Preserve any errors and pending dialog — these are small and high-signal.
  if (cleaned.errors) summary.errors = cleaned.errors;
  if (cleaned.pending_dialog) summary.pending_dialog = cleaned.pending_dialog;
  if (cleaned.truncation) summary.truncation = cleaned.truncation;

  return summary;
}

export interface FormatPageResponseOptions {
  /**
   * Extra top-level keys merged into the serialized payload alongside the
   * stripped page representation (#204). Lets tools like tab_open, dev_serve,
   * and dialog attach their metadata without hand-rolling pretty-printed,
   * unstripped JSON (which roughly doubles token cost).
   */
  extra?: Record<string, unknown>;
  /**
   * Byte ceiling before the response degrades to a compact summary (#188).
   * Pass `deps.config.limits.maxResponseBytes`. Required, so a tool cannot
   * skip the operator's configured ceiling by leaving it out.
   */
  maxResponseBytes: number;
}

/**
 * The stripped page representation, or its compact summary when the stripped
 * form would serialize to more than `maxResponseBytes` (#188). For tools that
 * embed the page inside a larger payload (e.g. the `page` field of
 * `charlotte_wait_for`'s timeout error) instead of returning it at the top
 * level through {@link formatPageResponse}.
 */
export function capPagePayload(
  representation: PageRepresentation,
  maxResponseBytes: number,
): Record<string, unknown> {
  const cleaned = stripEmptyFields(representation);
  if (Buffer.byteLength(JSON.stringify(cleaned), "utf-8") > maxResponseBytes) {
    return degradeOversizedResponse(cleaned, representation, maxResponseBytes);
  }
  return cleaned;
}

/**
 * Format a PageRepresentation as an MCP tool response.
 * Uses compact JSON (no indentation) with empty fields stripped.
 *
 * Enforces a total byte ceiling (#188): if the serialized payload would exceed
 * `maxResponseBytes`, the heavy fields are dropped and a compact summary with a
 * truncation marker + output_file suggestion is returned instead.
 */
export function formatPageResponse(
  representation: PageRepresentation,
  options: FormatPageResponseOptions,
): {
  content: Array<{ type: "text"; text: string }>;
} {
  const { extra, maxResponseBytes } = options;
  const cleaned = stripEmptyFields(representation);
  const payload = { session_id: DEFAULT_SESSION_ID, ...(extra ?? {}), ...cleaned };

  let text = JSON.stringify(payload);
  if (Buffer.byteLength(text, "utf-8") > maxResponseBytes) {
    const degraded = degradeOversizedResponse(cleaned, representation, maxResponseBytes);
    const degradedPayload = { session_id: DEFAULT_SESSION_ID, ...(extra ?? {}), ...degraded };
    text = JSON.stringify(degradedPayload);
  }

  return {
    content: [
      {
        type: "text" as const,
        text,
      },
    ],
  };
}

/**
 * Format an array of interactive elements as an MCP tool response.
 *
 * Wrapped under `elements` (rather than returned as a bare top-level JSON
 * array) so the `session_id` envelope (I2) can sit alongside it — a JSON
 * array cannot carry a named sibling field. This is a deliberate,
 * spec-mandated shape change to `charlotte_find`'s non-selector response,
 * landed together with the rest of the session_id envelope (slice-0.md Step 3).
 */
export function formatElementsResponse(elements: InteractiveElement[]): {
  content: Array<{ type: "text"; text: string }>;
} {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ session_id: DEFAULT_SESSION_ID, elements }),
      },
    ],
  };
}

/**
 * Format a CharlotteError as an MCP tool error response.
 */
export function formatErrorResponse(error: CharlotteError): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ session_id: DEFAULT_SESSION_ID, ...error.toResponse() }),
      },
    ],
    isError: true,
  };
}

/**
 * Wrap a tool handler to catch CharlotteErrors and unexpected errors,
 * returning consistent error responses.
 */
export function handleToolError(error: unknown): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  if (error instanceof CharlotteError) {
    return formatErrorResponse(error);
  }

  const sessionError = new CharlotteError(
    CharlotteErrorCode.SESSION_ERROR,
    `Unexpected error: ${error instanceof Error ? error.message : String(error)}`,
  );
  return formatErrorResponse(sessionError);
}

/** URL schemes a remote (HTTP) client may open, besides `about:blank`. */
const REMOTE_NAVIGABLE_PROTOCOLS = new Set(["http:", "https:", "data:"]);

/**
 * Check a client-supplied URL before Charlotte navigates to it.
 *
 * Over stdio the URL is returned unchanged: the local user owns the machine
 * and may open any scheme. In remote (HTTP) mode only network URLs (`http:`,
 * `https:`), `data:` and `about:blank` are accepted. Everything else is refused
 * before any browser activity: `file:` would hand the client files from the
 * server's disk, `chrome:` pages expose the browser's command line and profile
 * path, and wrappers such as `view-source:` would reach the same documents.
 * Only `about:blank` is allowed among `about:` URLs, because Chromium maps the
 * others (e.g. `about:version`) onto `chrome:` pages.
 *
 * `data:` stays allowed: a `data:` document has an opaque origin, and Chromium
 * refuses its `fetch`, XHR, iframe and navigation attempts on `file:` and
 * `chrome:` URLs (pinned by tests/integration/remote-url-schemes.test.ts).
 *
 * In remote mode the URL is returned in its parsed, serialized form, so the
 * browser receives exactly the URL that was checked. The refusal names only
 * the scheme, never the rest of the URL.
 */
export function checkNavigationUrl(deps: SessionContext, url: string): string {
  if (!deps.config.remoteArtifacts.enabled) return url;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new CharlotteError(
      CharlotteErrorCode.INVALID_ARGUMENT,
      "The URL could not be parsed. In remote (HTTP) mode Charlotte only opens absolute " +
        "http(s) URLs, data: URLs and about:blank.",
      "Pass an absolute URL including its scheme, e.g. https://example.com/.",
    );
  }

  const isAboutBlank = parsedUrl.protocol === "about:" && parsedUrl.pathname === "blank";
  if (!isAboutBlank && !REMOTE_NAVIGABLE_PROTOCOLS.has(parsedUrl.protocol)) {
    throw new CharlotteError(
      CharlotteErrorCode.INVALID_ARGUMENT,
      `'${parsedUrl.protocol}' URLs cannot be opened in remote (HTTP) mode. Charlotte only ` +
        "opens http(s) URLs, data: URLs and about:blank here, so pages on the server's " +
        "filesystem and the browser's internal pages are not reachable.",
      "Navigate to an http:// or https:// URL. To browse local files, run Charlotte " +
        "locally over stdio.",
    );
  }
  return parsedUrl.href;
}

/**
 * True when `candidatePath` is `boundaryDir` itself or lies beneath it.
 * Purely lexical: both paths are normalized with `path.resolve` first, so
 * trailing separators and `.`/`..` segments cannot fool the comparison, and a
 * boundary of `/` works (naive `boundary + path.sep` would yield `//`).
 */
export function isPathWithin(candidatePath: string, boundaryDir: string): boolean {
  const relativePath = path.relative(path.resolve(boundaryDir), path.resolve(candidatePath));
  return (
    relativePath === "" ||
    (relativePath !== ".." &&
      !relativePath.startsWith(".." + path.sep) &&
      !path.isAbsolute(relativePath))
  );
}

/**
 * Resolve symlinks in the longest existing prefix of `absolutePath`, then
 * re-append the segments that do not exist yet. Touches nothing on disk, so it
 * is safe to call BEFORE any `mkdir` (check before act).
 *
 * Returns `null` when the path cannot be resolved safely: a component exists
 * (per `lstat`) yet `realpath` fails, which means a dangling symlink. Creating
 * directories "through" such a link would follow it to wherever it points, so
 * callers must treat `null` as outside any boundary.
 */
export async function realpathOfNearestExistingAncestor(
  absolutePath: string,
): Promise<string | null> {
  let existingPrefix = path.resolve(absolutePath);
  const missingSegments: string[] = [];
  for (;;) {
    try {
      const realPrefix = await fs.realpath(existingPrefix);
      return path.join(realPrefix, ...missingSegments.reverse());
    } catch (error) {
      const errorCode = (error as NodeJS.ErrnoException).code;
      if (errorCode !== "ENOENT" && errorCode !== "ENOTDIR") throw error;
      // The entry itself may exist as a dangling symlink: realpath fails with
      // ENOENT but lstat succeeds. Refuse rather than build a path through it.
      const entryExists = await fs.lstat(existingPrefix).then(
        () => true,
        () => false,
      );
      if (entryExists) return null;
      const parentPath = path.dirname(existingPrefix);
      if (parentPath === existingPrefix) return null;
      missingSegments.push(path.basename(existingPrefix));
      existingPrefix = parentPath;
    }
  }
}

/**
 * Symlink-safe containment check that does not create anything: `targetPath`
 * (which may not exist yet) must resolve, through every existing symlink, to a
 * location within the real location of `boundaryDir`. The lexical check runs
 * too, so `..` escapes are refused even when the filesystem would agree.
 */
export async function isRealPathWithin(targetPath: string, boundaryDir: string): Promise<boolean> {
  if (!isPathWithin(targetPath, boundaryDir)) return false;
  const realBoundary = await realpathOfNearestExistingAncestor(boundaryDir);
  const realTarget = await realpathOfNearestExistingAncestor(targetPath);
  if (realBoundary === null || realTarget === null) return false;
  return isPathWithin(realTarget, realBoundary);
}

/**
 * Resolve an output file path from the `output_file` parameter.
 * If the path is relative, it is resolved against `config.outputDir`
 * (or `allowedWorkspaceRoot`, then cwd, if outputDir is not set). Ensures the
 * parent directory exists.
 *
 * Remote (HTTP) mode refuses `output_file` outright (invariant I8):
 * the file would land on the server, not with the client, and the response
 * would carry an absolute server path.
 *
 * Security: the resolved path must fall within `outputDir` (or
 * `allowedWorkspaceRoot` when outputDir is unset). Containment is verified
 * through symlinks on the nearest existing ancestor BEFORE any directory is
 * created, so a symlinked parent inside the boundary cannot make `mkdir`
 * create directories outside it. The check is repeated after `mkdir` to
 * narrow the race window.
 */
export async function resolveOutputPath(
  outputFile: string,
  config: CharlotteConfig,
): Promise<string> {
  if (config.remoteArtifacts.enabled) {
    throw new CharlotteError(
      CharlotteErrorCode.INVALID_ARGUMENT,
      "output_file is not available in remote (HTTP) mode: it would write to the server's " +
        "filesystem, which the client cannot read.",
      "Omit output_file. Keep responses small with a narrower detail level, a selector, or " +
        "charlotte_find; for screenshots use save: true and fetch with charlotte_screenshot_get.",
    );
  }

  const baseDir = path.resolve(config.outputDir ?? config.allowedWorkspaceRoot ?? process.cwd());
  const resolved = path.resolve(baseDir, outputFile);

  const outsideBoundaryError = () =>
    new CharlotteError(
      CharlotteErrorCode.INVALID_ARGUMENT,
      `Output path '${outputFile}' resolves outside the allowed directory '${baseDir}'.`,
      "Use a relative path or configure output_dir to an appropriate directory.",
    );

  // Lexical check on the full path, then a symlink-aware check on the parent
  // directory (what mkdir will create), both before any side effect. The leaf
  // itself is checked with lstat below so a planted leaf symlink gets its own
  // clearer error.
  if (
    !isPathWithin(resolved, baseDir) ||
    !(await isRealPathWithin(path.dirname(resolved), baseDir))
  ) {
    throw outsideBoundaryError();
  }

  // Ensure baseDir exists (may not have been created yet when set via --output-dir)
  await fs.mkdir(baseDir, { recursive: true });

  // Ensure parent directory exists (validated above, through symlinks).
  await fs.mkdir(path.dirname(resolved), { recursive: true });

  // Re-verify after mkdir: catches a symlink swapped in between check and act.
  const realParent = await fs.realpath(path.dirname(resolved));
  const realResolved = path.join(realParent, path.basename(resolved));
  const realBase = await fs.realpath(baseDir);

  if (!isPathWithin(realResolved, realBase)) {
    throw outsideBoundaryError();
  }

  // Leaf-symlink check: if the output file already exists as a symlink, refuse to follow it.
  // The parent-directory realpath above catches symlinked *parents*, but a pre-planted symlink
  // at the leaf node (e.g. `output.png -> /etc/passwd`) would be followed by `writeFile`.
  // We check via lstat (which does NOT follow symlinks) and reject if the leaf is a symlink.
  try {
    const leafStat = await fs.lstat(realResolved);
    if (leafStat.isSymbolicLink()) {
      throw new CharlotteError(
        CharlotteErrorCode.INVALID_ARGUMENT,
        `Output path '${outputFile}' is a symbolic link. Writing through symlinks is not allowed.`,
        "Remove the symlink or use a different filename.",
      );
    }
  } catch (error) {
    // ENOENT — file does not exist yet, which is the normal case. Re-throw anything else.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  return realResolved;
}

/**
 * Wait for the browser compositor to produce a fresh frame.
 *
 * Puppeteer's page.screenshot() can capture stale compositor frames on SPAs
 * where the initial paint (e.g. a loading spinner) is replaced by framework-
 * rendered content via DOM mutations. The compositor doesn't automatically
 * flush its frame cache after JS-driven DOM updates.
 *
 * Double-rAF ensures:
 *   1st rAF: browser processes pending style/layout changes
 *   2nd rAF: compositor produces a new frame with those changes
 *
 * Fails silently if the page has no JS execution context (e.g. crashed tab,
 * about:blank, PDF) — in that case the screenshot proceeds without the flush,
 * which is the pre-fix behavior.
 */
export async function waitForCompositorFrame(page: Page): Promise<void> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const rafFlush = page.evaluate(() => {
      return new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve());
        });
      });
    });
    // Prevent unhandled rejection if the page navigates or the timeout wins the race.
    rafFlush.catch(() => {});

    const timeout = new Promise<void>((resolve) => {
      timeoutId = setTimeout(resolve, 1000);
    });

    await Promise.race([rafFlush, timeout]);
  } catch {
    // No JS context available — proceed without compositor flush.
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Write text content to a file and return a brief confirmation response.
 */
export async function writeOutputFile(
  filePath: string,
  content: string,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  await fs.writeFile(filePath, content, "utf-8");
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          session_id: DEFAULT_SESSION_ID,
          output_file: filePath,
          size: Buffer.byteLength(content, "utf-8"),
        }),
      },
    ],
  };
}

/**
 * Write binary content to a file and return a brief confirmation response.
 */
export async function writeBinaryOutputFile(
  filePath: string,
  data: Buffer,
): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  await fs.writeFile(filePath, data);
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          session_id: DEFAULT_SESSION_ID,
          output_file: filePath,
          size: data.length,
        }),
      },
    ],
  };
}
