import { CDPSessionEvent } from "puppeteer";
import type { Page, Dialog, Browser, CDPSession, Protocol } from "puppeteer";
import type { BrowserManager } from "./browser-manager.js";
import type { CDPSessionManager } from "./cdp-session.js";
import type { PendingDialog } from "../types/page-representation.js";
import { createDefaultConfig } from "../types/config.js";
import type { CharlotteConfig, InitScript } from "../types/config.js";
import { CharlotteError, CharlotteErrorCode } from "../types/errors.js";
import { logger } from "../utils/logger.js";
import type { NavigationDenyInfo } from "./navigation-guard.js";

export interface TabInfo {
  id: string;
  url: string;
  title: string;
  active: boolean;
}

export interface ConsoleMessage {
  level: string;
  text: string;
  timestamp: string;
}

export interface NetworkRequest {
  url: string;
  method: string;
  status: number;
  statusText: string;
  resourceType: string;
  timestamp: string;
}

/**
 * Identity of one document in one tab (#299, #300). `generation` increments on
 * every cross-document main-frame commit in that tab, and on nothing else:
 * same-document navigations (pushState, replaceState, hash changes) and
 * subframe navigations leave it unchanged. Two keys are the same document
 * exactly when both fields match.
 */
export interface DocumentKey {
  tabId: string;
  generation: number;
}

/** True when both keys are present and name the same document in the same tab. */
export function isSameDocument(
  firstKey: DocumentKey | null | undefined,
  secondKey: DocumentKey | null | undefined,
): boolean {
  if (!firstKey || !secondKey) return false;
  return firstKey.tabId === secondKey.tabId && firstKey.generation === secondKey.generation;
}

const MAX_CONSOLE_MESSAGES = 1000;
const MAX_NETWORK_REQUESTS = 1000;

/**
 * A recorded network response plus the CDP request ID, which is kept only so a
 * document commit can tell the new document's own navigation response apart
 * from the previous document's traffic. Never exposed by the public getters.
 */
interface RecordedNetworkRequest extends NetworkRequest {
  requestId: string | null;
}

interface ManagedPage {
  id: string;
  page: Page;
  consoleMessages: ConsoleMessage[];
  networkRequests: RecordedNetworkRequest[];
  pendingDialog: Dialog | null;
  pendingDialogInfo: PendingDialog | null;
  /** See {@link DocumentKey}. Starts at 0 and only ever increments. */
  documentGeneration: number;
  /**
   * True once `trackDocumentCommits` has installed its commit listener. False
   * when Puppeteer's primary session was unavailable; see
   * {@link PageManager.advanceDocumentIfUntracked} for that fallback.
   */
  documentTrackingActive: boolean;
  /** Removes the raw CDP listeners installed by `trackDocumentCommits`. */
  stopDocumentTracking: () => void;
}

function createManagedPage(id: string, page: Page): ManagedPage {
  return {
    id,
    page,
    consoleMessages: [],
    networkRequests: [],
    pendingDialog: null,
    pendingDialogInfo: null,
    documentGeneration: 0,
    documentTrackingActive: false,
    stopDocumentTracking: () => {},
  };
}

/**
 * The CDP session Puppeteer itself uses for the page's primary target.
 *
 * `Page._client()` is Puppeteer-internal (absent from its public types), but it
 * is the only session whose events are dispatched in the same synchronous order
 * as the ones Puppeteer turns into `console` and `response` events. A separate
 * `createCDPSession()` session would have its own message stream, so a commit
 * seen there could be ordered after the new document's first console message.
 * Returns null if a future Puppeteer drops the method. Document tracking is
 * then off for that tab (with a warning) rather than crashing it, and Charlotte
 * degrades to its pre-#299 behavior there:
 * - Console and network errors reset only when `charlotte_navigate` or
 *   `charlotte_reload` clears them, so a click, submit or page-initiated
 *   navigation still carries the previous page's errors.
 * - The document generation advances only when `charlotte_navigate`,
 *   `charlotte_back`, `charlotte_forward` or `charlotte_reload` succeeds (see
 *   `advanceDocumentIfUntracked`), so `dom-` IDs survive a navigation that
 *   any other tool or the page itself caused.
 * - `renderAfterAction` decides "page replaced" from the URL's origin and path
 *   (`isCrossDocumentNavigation`), so a query-only page load or a same-URL form
 *   POST gets an element-level diff again (#300).
 */
function getPrimaryClient(page: Page): CDPSession | null {
  const clientAccessor = (page as unknown as { _client?: unknown })._client;
  if (typeof clientAccessor !== "function") return null;
  const client = (clientAccessor as () => unknown).call(page);
  return client && typeof (client as CDPSession).on === "function" ? (client as CDPSession) : null;
}

/**
 * The tab-target session above a page's primary session, which emits
 * Puppeteer's internal `CDPSessionEvent.Swapped` when a prerendered page is
 * activated and the primary target is replaced. Internal API, so null when
 * unavailable.
 */
function getTabTargetClient(primaryClient: CDPSession): CDPSession | null {
  const parentAccessor = (primaryClient as unknown as { parentSession?: unknown }).parentSession;
  if (typeof parentAccessor !== "function") return null;
  const parent = (parentAccessor as () => unknown).call(primaryClient);
  return parent && typeof (parent as CDPSession).on === "function" ? (parent as CDPSession) : null;
}

/** Puppeteer's internal swap event symbol (prerender activation), or null. */
function getSwappedEventName(): symbol | null {
  const swapped = (CDPSessionEvent as unknown as Record<string, unknown>).Swapped;
  return typeof swapped === "symbol" ? swapped : null;
}

/**
 * Puppeteer's internal CDP request ID for a response's request, or null.
 * For a navigation request it equals the CDP `loaderId` of the document it
 * loads, which is how a commit recognises its own navigation response.
 */
function getRequestId(request: unknown): string | null {
  const requestId = (request as { id?: unknown }).id;
  return typeof requestId === "string" ? requestId : null;
}

let nextTabIdCounter = 1;

function generateTabId(): string {
  return `tab-${nextTabIdCounter++}`;
}

export class PageManager {
  private pages = new Map<string, ManagedPage>();
  private activeTabId: string | null = null;
  private config: CharlotteConfig;
  /** Tab IDs of pages opened by popups since the last drain. */
  private newTabQueue: string[] = [];

  private cdpSessionManager?: CDPSessionManager;

  /**
   * Scripts applied to every managed page via `evaluateOnNewDocument` so they
   * run on each new document before page JS (issue #18). Seeded from
   * `config.initScripts` at construction; extended at runtime by
   * {@link registerInitScript}. Entries live for the process lifetime.
   */
  private initScripts: InitScript[] = [];

  /**
   * The most recent navigation refusal recorded by the SSRF filtering proxy
   * (D15), or null. The proxy fronts every target, so this is a single
   * session-level field (not per-tab): it is cleared at the start of each
   * navigation via {@link clearErrors} and read immediately after a `page.goto`
   * failure by the navigate tool to raise a NAVIGATION_BLOCKED error. Because it
   * is only read when a navigation throws, a stale value left by a background
   * subresource denial can never turn a successful navigation into a false block.
   */
  private lastNavigationBlock: NavigationDenyInfo | null = null;

  /**
   * Whether Charlotte may change which tab the browser shows on its own
   * initiative. True only when Charlotte launched the browser itself and it is
   * headless: nobody is looking at it, so the browser's focused tab should
   * simply follow Charlotte's active tab. When attached to someone else's
   * browser, or running headed, switching the visible tab unasked would pull
   * it out from under the person using it.
   */
  private readonly focusTabs: boolean;

  constructor(
    config?: CharlotteConfig,
    cdpSessionManager?: CDPSessionManager,
    options?: { focusTabs?: boolean },
  ) {
    // Accept optional config; callers without config get a permissive default
    this.config = config ?? createDefaultConfig();
    this.cdpSessionManager = cdpSessionManager;
    this.focusTabs = options?.focusTabs ?? false;
    this.initScripts = [...(this.config.initScripts ?? [])];
  }

  /**
   * Register a script to run on every new document in every tab for the rest
   * of the session. Applied immediately to all currently managed pages (it
   * takes effect on their next navigation) and to every page opened later.
   */
  async registerInitScript(source: string, content: string): Promise<void> {
    const script: InitScript = { source, content };
    this.initScripts.push(script);
    await Promise.all(
      [...this.pages.values()].map(async (managedPage) => {
        try {
          await managedPage.page.evaluateOnNewDocument(content);
        } catch (error) {
          logger.warn(`Failed to apply init script ${source} to ${managedPage.id}`, {
            error: (error as Error).message,
          });
        }
      }),
    );
    logger.info(`Registered init script ${source}`, { total: this.initScripts.length });
  }

  /** Read-only view of the registered init scripts (for tests/diagnostics). */
  getInitScripts(): readonly InitScript[] {
    return this.initScripts;
  }

  /**
   * Apply every registered init script to a page. Called once per page when
   * it enters management (openTab, popup capture, CDP adoption). Popups are
   * new targets and do not inherit the opener's scripts, so they need this
   * too (see the caveat in {@link registerPopupPage}).
   */
  private async applyInitScripts(page: Page): Promise<void> {
    if (this.initScripts.length === 0) return;
    for (const script of this.initScripts) {
      await page.evaluateOnNewDocument(script.content);
    }
    logger.info(`Applied ${this.initScripts.length} init scripts`, {
      sources: this.initScripts.map((script) => script.source),
    });
  }

  /**
   * Wire up event listeners on a managed page: console, network, dialog,
   * framenavigated, popup, and close. Shared by openTab() and the popup handler.
   */
  private wirePageListeners(managedPage: ManagedPage): void {
    const { page, id: tabId } = managedPage;

    // Collect all console messages
    page.on("console", (msg) => {
      if (managedPage.consoleMessages.length >= MAX_CONSOLE_MESSAGES) {
        managedPage.consoleMessages.shift();
      }
      managedPage.consoleMessages.push({
        level: msg.type(),
        text: msg.text(),
        timestamp: new Date().toISOString(),
      });
    });

    // Collect all network responses
    page.on("response", (response) => {
      if (managedPage.networkRequests.length >= MAX_NETWORK_REQUESTS) {
        managedPage.networkRequests.shift();
      }
      managedPage.networkRequests.push({
        requestId: getRequestId(response.request()),
        url: response.url(),
        method: response.request().method(),
        status: response.status(),
        statusText: response.statusText(),
        resourceType: response.request().resourceType(),
        timestamp: new Date().toISOString(),
      });
    });

    // Handle JavaScript dialogs (alert, confirm, prompt, beforeunload)
    page.on("dialog", async (dialog) => {
      try {
        const dialogType = dialog.type() as PendingDialog["type"];
        const autoDismiss = this.config.dialogAutoDismiss;

        logger.info("Dialog appeared", { tabId, type: dialogType, message: dialog.message() });

        // Auto-dismiss logic
        if (
          autoDismiss === "accept_all" ||
          (autoDismiss === "accept_alerts" && dialogType === "alert")
        ) {
          await dialog.accept();
          return;
        }
        if (autoDismiss === "dismiss_all") {
          await dialog.dismiss();
          return;
        }

        // Queue for manual handling
        managedPage.pendingDialog = dialog;
        managedPage.pendingDialogInfo = {
          type: dialogType,
          message: dialog.message(),
          ...(dialogType === "prompt" ? { default_value: dialog.defaultValue() } : {}),
          timestamp: new Date().toISOString(),
        };
      } catch (error) {
        logger.warn("Dialog handler failed", { tabId, error });
      }
    });

    this.trackDocumentCommits(managedPage);

    // Clear stale dialog references on main-frame navigation only.
    // Subframe navigations (iframes, ads, embeds) must not wipe dialog state.
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) {
        managedPage.pendingDialog = null;
        managedPage.pendingDialogInfo = null;
      }
    });

    // Clean up stale frame session cache entries when a frame detaches.
    // Fires for individual iframe removal AND for all child frames on full-page navigation.
    if (this.cdpSessionManager) {
      page.on("framedetached", (frame) => {
        try {
          const frameId = this.cdpSessionManager!.getFrameId(frame);
          this.cdpSessionManager!.removeFrameSession(frameId);
        } catch {
          // Frame may already be destroyed — ignore errors in cleanup
        }
      });
    }

    // Capture popups (target="_blank" links, window.open()) as managed tabs
    page.on("popup", (popupPage) => {
      if (popupPage) {
        this.registerPopupPage(popupPage);
      }
    });

    // Auto-clean when a page closes itself (window.close(), site-initiated)
    page.on("close", () => {
      managedPage.stopDocumentTracking();
      if (this.cdpSessionManager) {
        this.cdpSessionManager.clearPageFrameSessions(page);
      }
      if (this.pages.has(tabId)) {
        this.pages.delete(tabId);
        logger.info(`Tab ${tabId} closed by page`);
        if (this.activeTabId === tabId) {
          // Site-initiated close: same sync-to-fallback as closeTab, but
          // this runs in a synchronous event handler, so activation is
          // fire-and-forget. That is safe: activateTab never rejects, and it
          // sets activeTabId before its first await.
          const remaining = this.pages.keys().next();
          this.activeTabId = remaining.done ? null : remaining.value;
          const fallback = this.activeTabId ? this.pages.get(this.activeTabId) : undefined;
          if (this.activeTabId && fallback) {
            void this.activateTab(this.activeTabId, fallback.page);
          }
        }
      }
    });
  }

  /**
   * Reset per-document state whenever the tab commits a new main-frame
   * document (#299, #300), however the navigation started: a Charlotte tool, a
   * link click, a form submit, `location.href`, a meta refresh, or a reload.
   *
   * The signal is the raw CDP `Page.frameNavigated` event on Puppeteer's own
   * primary session, filtered to the main frame (no `parentId`). Chromium sends
   * it once per committed cross-document navigation and never for same-document
   * ones, which arrive as `Page.navigatedWithinDocument` instead. Puppeteer's
   * page-level `framenavigated` event is not usable here: it fires for both.
   *
   * The handler runs synchronously in CDP message order, and a document cannot
   * run script or start subresource loads before it commits. So everything the
   * new document logs or loads is recorded after the reset, and survives it.
   * Its own navigation response can arrive before the commit; that entry is
   * kept by matching its request ID against the commit's `loaderId`.
   */
  private trackDocumentCommits(managedPage: ManagedPage): void {
    const primaryClient = getPrimaryClient(managedPage.page);
    if (!primaryClient) {
      logger.warn(
        "Document tracking unavailable: Puppeteer no longer exposes the page's primary CDP session. Falling back to tool-driven resets: errors and dom- IDs reset only on charlotte_navigate/back/forward/reload, and the navigation delta is decided by URL origin and path.",
        { tabId: managedPage.id },
      );
      return;
    }

    let boundClient: CDPSession = primaryClient;
    const onFrameNavigated = (event: Protocol.Page.FrameNavigatedEvent): void => {
      if (event.frame.parentId) return; // Subframe navigation: not a new main document.
      this.handleDocumentCommit(managedPage, event.frame.loaderId);
    };
    boundClient.on("Page.frameNavigated", onFrameNavigated);
    managedPage.documentTrackingActive = true;

    // Prerender activation (speculation rules) swaps in a different primary
    // target instead of committing a navigation on the current one. Follow the
    // swap so later commits are still seen, and count the activation itself as
    // a new document.
    const tabTargetClient = getTabTargetClient(primaryClient);
    const swappedEventName = getSwappedEventName();
    const onSwapped = (newClient: unknown): void => {
      if (!newClient || typeof (newClient as CDPSession).on !== "function") return;
      boundClient.off("Page.frameNavigated", onFrameNavigated);
      boundClient = newClient as CDPSession;
      boundClient.on("Page.frameNavigated", onFrameNavigated);
      this.handleDocumentCommit(managedPage, null);
    };
    const swapEmitter = tabTargetClient as unknown as {
      on(event: symbol, handler: (payload: unknown) => void): void;
      off(event: symbol, handler: (payload: unknown) => void): void;
    } | null;
    if (swapEmitter && swappedEventName) {
      swapEmitter.on(swappedEventName, onSwapped);
    }

    managedPage.stopDocumentTracking = () => {
      managedPage.documentTrackingActive = false;
      boundClient.off("Page.frameNavigated", onFrameNavigated);
      if (swapEmitter && swappedEventName) {
        swapEmitter.off(swappedEventName, onSwapped);
      }
    };
  }

  /**
   * A new main-frame document committed in this tab: bump its generation and
   * drop the previous document's console messages and network responses.
   * `loaderId` is the committed document's CDP loader ID (null for a prerender
   * activation, where it is not known); a recorded response whose request ID
   * matches it is the new document's own navigation response and is kept.
   *
   * Deliberately leaves `lastNavigationBlock` alone: that is session-level and
   * cleared per navigation attempt by {@link clearErrors} (D14).
   */
  private handleDocumentCommit(managedPage: ManagedPage, loaderId: string | null): void {
    managedPage.documentGeneration++;
    managedPage.consoleMessages = [];
    managedPage.networkRequests = loaderId
      ? managedPage.networkRequests.filter((entry) => entry.requestId === loaderId)
      : [];
  }

  /**
   * The document currently loaded in a tab (the active tab by default), or
   * null when that tab doesn't exist. Compare keys with {@link isSameDocument}.
   */
  getDocumentKey(tabId?: string): DocumentKey | null {
    const resolvedTabId = tabId ?? this.activeTabId;
    if (!resolvedTabId) return null;
    const managedPage = this.pages.get(resolvedTabId);
    if (!managedPage) return null;
    return { tabId: resolvedTabId, generation: managedPage.documentGeneration };
  }

  /**
   * True when the tab (the active tab by default) has document tracking, i.e.
   * its generation follows the browser's commit signal. False for an unknown
   * tab, and for a tab whose primary CDP session was unavailable.
   */
  isDocumentTrackingActive(tabId?: string): boolean {
    const resolvedTabId = tabId ?? this.activeTabId;
    if (!resolvedTabId) return false;
    return this.pages.get(resolvedTabId)?.documentTrackingActive ?? false;
  }

  /**
   * Fallback for a tab without document tracking: called by navigate, back,
   * forward and reload after a successful navigation, it advances the tab's
   * generation so its `dom-` IDs are invalidated (the pre-#299 behavior of
   * `clearDomQueryIds()` in those tools). A no-op for a tracked tab, whose
   * generation already advanced on the real commit, and for an unknown tab.
   */
  advanceDocumentIfUntracked(tabId?: string): void {
    const resolvedTabId = tabId ?? this.activeTabId;
    if (!resolvedTabId) return;
    const managedPage = this.pages.get(resolvedTabId);
    if (!managedPage || managedPage.documentTrackingActive) return;
    managedPage.documentGeneration++;
  }

  /**
   * Register a popup page as a managed tab. Called by the popup event handler.
   */
  private registerPopupPage(popupPage: Page): void {
    const popupTabId = generateTabId();
    const managedPopup = createManagedPage(popupTabId, popupPage);

    this.wirePageListeners(managedPopup);
    // The popup handler is synchronous; apply scripts best-effort in the
    // background. Known limitation: Puppeteer resumes a new popup target
    // (Runtime.runIfWaitingForDebugger) before it emits `popup`, so the
    // popup's *initial* document has usually already started by now and
    // misses the scripts; every document after it is covered.
    void this.applyInitScripts(popupPage).catch((error: unknown) => {
      logger.warn(`Failed to apply init scripts to popup ${popupTabId}`, {
        error: (error as Error).message,
      });
    });
    // No per-page guard install: the SSRF guard is the network-layer filtering
    // proxy (D15), which already fronts every target including this popup's
    // initial request. See src/browser/filtering-proxy.ts.
    this.pages.set(popupTabId, managedPopup);
    this.newTabQueue.push(popupTabId);

    logger.info(`Captured popup as ${popupTabId}`, { url: popupPage.url() });

    this.refocusActiveTabAfterPopup();
  }

  /**
   * Chrome shows a new popup in front of the tab that opened it. Charlotte
   * keeps the opener as its active tab (the popup is reported in
   * `opened_tabs` and the agent switches to it if it wants to), so without
   * this the tab Charlotte acts on is left hidden and unfocused: its
   * `document.hasFocus()` is false, its `visibilityState` is "hidden", and
   * timers and animation frames in it are throttled (#318).
   *
   * Bring the active tab back to the front. That is the active tab, not
   * necessarily the opener: a background tab can open a popup too.
   */
  private refocusActiveTabAfterPopup(): void {
    // The popup handler is synchronous, so this runs in the background; the
    // helper never rejects.
    void this.focusActiveTab();
  }

  /**
   * Drain the new-tab queue. Returns tab IDs of pages opened by popups since
   * the last call, then clears the queue (single-consumption semantics).
   */
  consumeNewTabs(): string[] {
    if (this.newTabQueue.length === 0) return [];
    const tabs = [...this.newTabQueue];
    this.newTabQueue = [];
    return tabs;
  }

  /**
   * Make tabId the active tab and focus it in the browser window. Single
   * choke point for every path that changes the active tab (switchTab,
   * openTab, the two close fallbacks, CDP adoption), so activeTabId can
   * never drift from the focused tab: with tabs alpha, bravo and charlie
   * active, closing charlie used to leave Charlotte on alpha while Chrome
   * focused bravo.
   *
   * Focus is only taken when Charlotte owns a headless browser (see
   * focusTabs). Explicit switches (switchTab) pass explicit: true and focus
   * regardless: bringing the tab to front is the user-visible point of that
   * call, in every browser mode.
   *
   * The tab is brought to front without first asking whether it already has
   * focus. `document.hasFocus()` has to run in the page, and a page with an
   * undismissed dialog never answers, which would hang navigate, tab switch
   * and tab close on exactly the pages an agent most needs to leave.
   * `bringToFront()` is a browser-level call: it returns with a dialog open
   * and costs nothing on a tab that is already in front.
   *
   * Never rejects, so callers in synchronous event handlers can fire it
   * without awaiting.
   */
  private async activateTab(tabId: string, page: Page, explicit = false): Promise<void> {
    this.activeTabId = tabId;
    if (!explicit && !this.focusTabs) return;
    // Nothing is awaited between setting activeTabId and issuing the call, so
    // activations reach the browser in the order they were made: a caller
    // that does not await (the site-close and popup handlers) cannot land
    // after a later switchTab and undo it.
    try {
      await page.bringToFront();
    } catch (error) {
      // The page may be crashed or already closing; the activeTabId
      // bookkeeping above is the part that matters.
      logger.debug("Could not bring tab to front", {
        tabId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Bring the active tab to front (owned headless browsers only). Used by
   * tools that operate on the active tab, so the tab is focused even while a
   * navigation is still loading, and after a popup has taken the front.
   * Never rejects.
   */
  async focusActiveTab(): Promise<void> {
    const managedPage = this.activeTabId ? this.pages.get(this.activeTabId) : undefined;
    if (managedPage) {
      await this.activateTab(this.activeTabId!, managedPage.page);
    }
  }

  async openTab(browserManager: BrowserManager, url?: string): Promise<string> {
    const page = await browserManager.newPage();
    await this.applyInitScripts(page);
    const tabId = generateTabId();

    const managedPage = createManagedPage(tabId, page);

    this.wirePageListeners(managedPage);

    this.pages.set(tabId, managedPage);

    // Make the new tab the active, focused tab before navigation starts
    // (owned headless browsers only), so focus-based consumers see the
    // right page.
    await this.activateTab(tabId, page);

    if (url) {
      await page.goto(url, { waitUntil: "load" });
    }

    logger.info(`Opened tab ${tabId}`, { url });
    return tabId;
  }

  /**
   * Adopt pages already open in a connected browser.
   * Called once after puppeteer.connect() in CDP mode.
   */
  async adoptExistingPages(browser: Browser): Promise<void> {
    const existingPages = await browser.pages();
    if (existingPages.length === 0) {
      logger.info("No existing pages to adopt");
      return;
    }

    for (const page of existingPages) {
      await this.applyInitScripts(page);
      const tabId = generateTabId();
      const managedPage = createManagedPage(tabId, page);

      this.wirePageListeners(managedPage);
      this.pages.set(tabId, managedPage);

      // First adopted page becomes active. Adoption only happens when
      // attached to an existing browser, where focusTabs is false, so this
      // records the active tab and never changes what that browser shows.
      if (!this.activeTabId) {
        await this.activateTab(tabId, page);
      }
    }

    logger.info(`Adopted ${existingPages.length} existing page(s)`);
  }

  async switchTab(tabId: string): Promise<Page> {
    const managedPage = this.pages.get(tabId);
    if (!managedPage) {
      throw new CharlotteError(CharlotteErrorCode.SESSION_ERROR, `Tab '${tabId}' not found`);
    }

    await this.activateTab(tabId, managedPage.page, true);
    return managedPage.page;
  }

  async closeTab(tabId: string): Promise<void> {
    const managedPage = this.pages.get(tabId);
    if (!managedPage) {
      throw new CharlotteError(CharlotteErrorCode.SESSION_ERROR, `Tab '${tabId}' not found`);
    }

    if (this.cdpSessionManager) {
      this.cdpSessionManager.clearPageFrameSessions(managedPage.page);
    }
    managedPage.page.removeAllListeners("console");
    managedPage.page.removeAllListeners("response");
    managedPage.page.removeAllListeners("dialog");
    managedPage.page.removeAllListeners("framenavigated");
    managedPage.page.removeAllListeners("framedetached");
    managedPage.page.removeAllListeners("popup");
    managedPage.page.removeAllListeners("close");
    managedPage.stopDocumentTracking();

    // Remove from the map FIRST so cleanup always completes, even if the
    // underlying connection is dead. page.close() throws on a crashed browser;
    // if we awaited it before deleting, the tab could never be removed and the
    // server would wedge until restart (#201).
    this.pages.delete(tabId);

    if (this.activeTabId === tabId) {
      // Switch to the first remaining tab and focus it, so activeTabId and
      // the browser's focused tab stay in sync (Chrome picks its own
      // fallback tab, which may be a different one).
      const remaining = this.pages.keys().next();
      this.activeTabId = remaining.done ? null : remaining.value;
      const fallback = this.activeTabId ? this.pages.get(this.activeTabId) : undefined;
      if (this.activeTabId && fallback) {
        await this.activateTab(this.activeTabId, fallback.page);
      }
    }

    try {
      await managedPage.page.close();
    } catch (error) {
      logger.warn(`page.close() failed for ${tabId} (already gone?)`, { error });
    }

    logger.info(`Closed tab ${tabId}`);
  }

  /**
   * Drop all per-session state. Called by BrowserManager's onDisconnected hook
   * when the browser transport drops (crash/kill/remote disconnect): the cached
   * Page objects are bound to the dead connection and every operation on them
   * throws, so we clear them and let the next ensureReady() open a fresh blank
   * tab against the relaunched browser (#201).
   */
  reset(): void {
    const tabCount = this.pages.size;
    // Detach each tab's raw CDP commit listeners before dropping the tab, as
    // close() and closeTab() do. One failure (e.g. a dead session) must not
    // leave the remaining tabs' listeners attached.
    for (const managedPage of this.pages.values()) {
      try {
        managedPage.stopDocumentTracking();
      } catch (error: unknown) {
        logger.debug("Failed to stop document tracking during reset", {
          tabId: managedPage.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.pages.clear();
    this.activeTabId = null;
    this.newTabQueue = [];
    this.lastNavigationBlock = null;
    if (this.cdpSessionManager) {
      this.cdpSessionManager.clearAll();
    }
    logger.warn(`PageManager reset: cleared ${tabCount} dead tab(s) after browser disconnect`);
  }

  async listTabs(): Promise<TabInfo[]> {
    const tabs: TabInfo[] = [];
    for (const [id, managedPage] of this.pages) {
      // A single dead/crashed page must not take down the whole tab list:
      // page.title() rejects on a lost connection. Fall back gracefully (#202).
      let url: string;
      try {
        url = managedPage.page.url();
      } catch {
        url = "about:blank";
      }
      let title: string;
      if (managedPage.pendingDialog) {
        // page.title() runs in the page, and a page with an undismissed
        // dialog never answers: listing tabs (and closing one, which lists
        // the rest) would hang until the dialog was handled.
        title = "(unavailable: dialog open)";
      } else {
        try {
          title = await managedPage.page.title();
        } catch {
          title = "(unavailable)";
        }
      }
      tabs.push({
        id,
        url,
        title,
        active: id === this.activeTabId,
      });
    }
    return tabs;
  }

  getActivePage(): Page {
    if (!this.activeTabId) {
      throw new CharlotteError(
        CharlotteErrorCode.SESSION_ERROR,
        "No active tab. Open a tab first.",
      );
    }

    const managedPage = this.pages.get(this.activeTabId);
    if (!managedPage) {
      throw new CharlotteError(
        CharlotteErrorCode.SESSION_ERROR,
        "Active tab not found. This is a bug.",
      );
    }

    return managedPage.page;
  }

  getActiveTabId(): string {
    if (!this.activeTabId) {
      throw new CharlotteError(CharlotteErrorCode.SESSION_ERROR, "No active tab");
    }
    return this.activeTabId;
  }

  /** Return only error/warn console messages (for PageRepresentation.errors). */
  getConsoleErrors(): Array<{ level: string; text: string }> {
    if (!this.activeTabId) return [];
    const managedPage = this.pages.get(this.activeTabId);
    if (!managedPage) return [];
    return managedPage.consoleMessages
      .filter((m) => m.level === "error" || m.level === "warn")
      .map(({ level, text }) => ({ level, text }));
  }

  /** Return only HTTP error responses (status >= 400, for PageRepresentation.errors). */
  getNetworkErrors(): Array<{
    url: string;
    status: number;
    statusText: string;
  }> {
    if (!this.activeTabId) return [];
    const managedPage = this.pages.get(this.activeTabId);
    if (!managedPage) return [];
    return managedPage.networkRequests
      .filter((r) => r.status >= 400)
      .map(({ url, status, statusText }) => ({ url, status, statusText }));
  }

  /** Return all console messages, optionally filtered by level. */
  getConsoleMessages(level?: string): ConsoleMessage[] {
    if (!this.activeTabId) return [];
    const managedPage = this.pages.get(this.activeTabId);
    if (!managedPage) return [];
    if (level && level !== "all") {
      return managedPage.consoleMessages.filter((m) => m.level === level);
    }
    return [...managedPage.consoleMessages];
  }

  /** Return all network requests, optionally filtered. */
  getNetworkRequests(): NetworkRequest[] {
    if (!this.activeTabId) return [];
    const managedPage = this.pages.get(this.activeTabId);
    if (!managedPage) return [];
    return managedPage.networkRequests.map(({ requestId: _requestId, ...request }) => request);
  }

  clearConsoleMessages(): void {
    if (!this.activeTabId) return;
    const managedPage = this.pages.get(this.activeTabId);
    if (managedPage) {
      managedPage.consoleMessages = [];
    }
  }

  clearNetworkRequests(): void {
    if (!this.activeTabId) return;
    const managedPage = this.pages.get(this.activeTabId);
    if (managedPage) {
      managedPage.networkRequests = [];
    }
  }

  clearErrors(): void {
    // Cleared per navigation so a NAVIGATION_BLOCKED raised for one navigation
    // can never be attributed to a later one (D14). Session-level, independent
    // of the active tab, since the browser-level guard covers every target, so
    // it is reset before the active-tab guard below.
    this.lastNavigationBlock = null;
    if (!this.activeTabId) return;
    const managedPage = this.pages.get(this.activeTabId);
    if (managedPage) {
      managedPage.consoleMessages = [];
      managedPage.networkRequests = [];
    }
  }

  /**
   * Record a navigation refusal from the SSRF filtering proxy (D15). Called from
   * the proxy's `onDeny` (wired through BrowserManager); the navigate tool reads
   * it via
   * {@link getLastNavigationBlock} after a `page.goto` failure.
   */
  recordNavigationBlock(info: NavigationDenyInfo): void {
    this.lastNavigationBlock = info;
    logger.warn("Navigation blocked by SSRF guard", info);
  }

  /**
   * The SSRF guard's most recent refusal, or null (D15). The navigate tool reads
   * this after a `page.goto` failure to turn a proxy refusal (HTTP 403 →
   * `ERR_PROXY_CONNECTION_FAILED`-class, or a denied CONNECT →
   * `ERR_TUNNEL_CONNECTION_FAILED`) into a legible NAVIGATION_BLOCKED error.
   */
  getLastNavigationBlock(): NavigationDenyInfo | null {
    return this.lastNavigationBlock;
  }

  getPendingDialogInfo(): PendingDialog | null {
    if (!this.activeTabId) return null;
    const managedPage = this.pages.get(this.activeTabId);
    return managedPage?.pendingDialogInfo ?? null;
  }

  getPendingDialog(): Dialog | null {
    if (!this.activeTabId) return null;
    const managedPage = this.pages.get(this.activeTabId);
    return managedPage?.pendingDialog ?? null;
  }

  clearPendingDialog(): void {
    if (!this.activeTabId) return;
    const managedPage = this.pages.get(this.activeTabId);
    if (managedPage) {
      managedPage.pendingDialog = null;
      managedPage.pendingDialogInfo = null;
    }
  }

  hasPages(): boolean {
    return this.pages.size > 0;
  }
}
