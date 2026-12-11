/**
 * Direct tests for the document-identity primitives (#299, #300): the
 * DocumentKey comparison, PageManager.getDocumentKey, and the raw-CDP commit
 * tracking installed per tab. CDP sessions are plain EventEmitters, which is
 * all `trackDocumentCommits` needs from them (`on`, `off`, and
 * `parentSession()` on the primary session).
 */
import { EventEmitter } from "node:events";
import { describe, it, expect, vi, afterEach } from "vitest";
import { CDPSessionEvent } from "puppeteer";
import type { Page } from "puppeteer";
import { PageManager, isSameDocument } from "../../../src/browser/page-manager.js";
import type { BrowserManager } from "../../../src/browser/browser-manager.js";
import { logger } from "../../../src/utils/logger.js";

type Listener = (...args: unknown[]) => void;

/** A fake primary CDP session whose parent is the tab-target session. */
function createPrimaryClient(tabTargetClient: EventEmitter): EventEmitter {
  return Object.assign(new EventEmitter(), { parentSession: () => tabTargetClient });
}

interface FakeTab {
  page: Page;
  pageListeners: Map<string, Listener>;
  primaryClient: EventEmitter;
  tabTargetClient: EventEmitter;
}

/**
 * Minimal Puppeteer Page stand-in. With `withClient: false` it has no
 * `_client` method, the shape a future Puppeteer without the internal accessor
 * would present.
 */
function createFakeTab({ withClient = true } = {}): FakeTab {
  const pageListeners = new Map<string, Listener>();
  const tabTargetClient = new EventEmitter();
  const primaryClient = createPrimaryClient(tabTargetClient);
  const fakePage: Record<string, unknown> = {
    evaluateOnNewDocument: vi.fn().mockResolvedValue(undefined),
    on: vi.fn((event: string, handler: Listener) => {
      pageListeners.set(event, handler);
    }),
    removeAllListeners: vi.fn(),
    mainFrame: vi.fn(),
    goto: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    url: () => "about:blank",
  };
  if (withClient) {
    fakePage._client = () => primaryClient;
  }
  return { page: fakePage as unknown as Page, pageListeners, primaryClient, tabTargetClient };
}

function createBrowserManager(...pages: Page[]): BrowserManager {
  const newPage = vi.fn();
  for (const page of pages) newPage.mockResolvedValueOnce(page);
  return { newPage } as unknown as BrowserManager;
}

async function openFakeTab(
  pageManager: PageManager,
  options?: { withClient?: boolean },
): Promise<FakeTab & { tabId: string }> {
  const fakeTab = createFakeTab(options);
  const tabId = await pageManager.openTab(createBrowserManager(fakeTab.page));
  return { ...fakeTab, tabId };
}

function emitConsole(fakeTab: FakeTab, text: string): void {
  fakeTab.pageListeners.get("console")!({ type: () => "error", text: () => text });
}

function emitResponse(fakeTab: FakeTab, url: string, requestId: string): void {
  fakeTab.pageListeners.get("response")!({
    url: () => url,
    status: () => 404,
    statusText: () => "Not Found",
    request: () => ({ id: requestId, method: () => "GET", resourceType: () => "document" }),
  });
}

function emitMainFrameCommit(client: EventEmitter, loaderId: string): void {
  client.emit("Page.frameNavigated", { frame: { id: "main-frame", loaderId } });
}

const swappedEvent = CDPSessionEvent.Swapped as unknown as symbol;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("isSameDocument", () => {
  it("is false when either key is null or undefined", () => {
    const key = { tabId: "tab-1", generation: 0 };
    expect(isSameDocument(null, key)).toBe(false);
    expect(isSameDocument(key, null)).toBe(false);
    expect(isSameDocument(undefined, key)).toBe(false);
    expect(isSameDocument(key, undefined)).toBe(false);
    expect(isSameDocument(null, null)).toBe(false);
  });

  it("is false for a different tab with the same generation", () => {
    expect(
      isSameDocument({ tabId: "tab-1", generation: 2 }, { tabId: "tab-2", generation: 2 }),
    ).toBe(false);
  });

  it("is false for the same tab with a different generation", () => {
    expect(
      isSameDocument({ tabId: "tab-1", generation: 2 }, { tabId: "tab-1", generation: 3 }),
    ).toBe(false);
  });

  it("is true when tab and generation both match", () => {
    expect(
      isSameDocument({ tabId: "tab-1", generation: 2 }, { tabId: "tab-1", generation: 2 }),
    ).toBe(true);
  });
});

describe("PageManager.getDocumentKey", () => {
  it("defaults to the active tab", async () => {
    const pageManager = new PageManager();
    await openFakeTab(pageManager);
    const secondTab = await openFakeTab(pageManager);

    expect(pageManager.getDocumentKey()).toEqual({ tabId: secondTab.tabId, generation: 0 });
  });

  it("returns the key for an explicit, non-active tab", async () => {
    const pageManager = new PageManager();
    const firstTab = await openFakeTab(pageManager);
    await openFakeTab(pageManager);
    emitMainFrameCommit(firstTab.primaryClient, "loader-1");

    expect(pageManager.getDocumentKey(firstTab.tabId)).toEqual({
      tabId: firstTab.tabId,
      generation: 1,
    });
  });

  it("returns null for an unknown tab, and when there is no active tab", async () => {
    const pageManager = new PageManager();
    expect(pageManager.getDocumentKey()).toBeNull();
    await openFakeTab(pageManager);
    expect(pageManager.getDocumentKey("tab-does-not-exist")).toBeNull();
  });
});

describe("PageManager document tracking", () => {
  it("a main-frame commit bumps the generation and clears console messages", async () => {
    const pageManager = new PageManager();
    const fakeTab = await openFakeTab(pageManager);
    emitConsole(fakeTab, "boom from the old document");
    expect(pageManager.getConsoleMessages()).toHaveLength(1);

    emitMainFrameCommit(fakeTab.primaryClient, "loader-1");

    expect(pageManager.getDocumentKey()!.generation).toBe(1);
    expect(pageManager.getConsoleMessages()).toEqual([]);
  });

  it("a subframe commit (with parentId) changes nothing", async () => {
    const pageManager = new PageManager();
    const fakeTab = await openFakeTab(pageManager);
    emitConsole(fakeTab, "boom from the main document");

    fakeTab.primaryClient.emit("Page.frameNavigated", {
      frame: { id: "child-frame", parentId: "main-frame", loaderId: "loader-child" },
    });

    expect(pageManager.getDocumentKey()!.generation).toBe(0);
    expect(pageManager.getConsoleMessages().map((message) => message.text)).toEqual([
      "boom from the main document",
    ]);
  });

  it("keeps the new document's own navigation response (request ID = loaderId)", async () => {
    const pageManager = new PageManager();
    const fakeTab = await openFakeTab(pageManager);
    emitResponse(fakeTab, "https://example.com/old-missing.png", "old-request");
    // The navigation response can arrive before the commit it belongs to.
    emitResponse(fakeTab, "https://example.com/new-page", "loader-new");

    emitMainFrameCommit(fakeTab.primaryClient, "loader-new");

    expect(pageManager.getNetworkRequests().map((request) => request.url)).toEqual([
      "https://example.com/new-page",
    ]);
    // The internal request ID is never exposed.
    expect(pageManager.getNetworkRequests()[0]).not.toHaveProperty("requestId");
  });

  it("follows a Swapped session: the swap counts, the old session is ignored, the new one counts", async () => {
    const pageManager = new PageManager();
    const fakeTab = await openFakeTab(pageManager);
    const swappedInClient = createPrimaryClient(fakeTab.tabTargetClient);
    emitConsole(fakeTab, "boom before the swap");

    fakeTab.tabTargetClient.emit(swappedEvent, swappedInClient);
    expect(pageManager.getDocumentKey()!.generation).toBe(1);
    expect(pageManager.getConsoleMessages()).toEqual([]);

    emitMainFrameCommit(fakeTab.primaryClient, "loader-on-old-session");
    expect(pageManager.getDocumentKey()!.generation).toBe(1);
    expect(fakeTab.primaryClient.listenerCount("Page.frameNavigated")).toBe(0);

    emitMainFrameCommit(swappedInClient, "loader-on-new-session");
    expect(pageManager.getDocumentKey()!.generation).toBe(2);
  });

  it("without _client(), logs a warning and leaves tracking off", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const pageManager = new PageManager();
    const fakeTab = await openFakeTab(pageManager, { withClient: false });

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Document tracking unavailable"), {
      tabId: fakeTab.tabId,
    });
    expect(pageManager.isDocumentTrackingActive()).toBe(false);
    // Nothing is listening on the would-be primary session.
    emitMainFrameCommit(fakeTab.primaryClient, "loader-1");
    expect(pageManager.getDocumentKey()!.generation).toBe(0);
  });

  it("stopDocumentTracking (via closeTab) removes the commit and swap listeners", async () => {
    const pageManager = new PageManager();
    const fakeTab = await openFakeTab(pageManager);
    expect(fakeTab.primaryClient.listenerCount("Page.frameNavigated")).toBe(1);
    expect(fakeTab.tabTargetClient.listenerCount(swappedEvent)).toBe(1);

    await pageManager.closeTab(fakeTab.tabId);

    expect(fakeTab.primaryClient.listenerCount("Page.frameNavigated")).toBe(0);
    expect(fakeTab.tabTargetClient.listenerCount(swappedEvent)).toBe(0);
  });

  it("reset() stops tracking on every tab, even if one tab's teardown throws", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const pageManager = new PageManager();
    const brokenTab = await openFakeTab(pageManager);
    const healthyTab = await openFakeTab(pageManager);
    brokenTab.primaryClient.off = () => {
      throw new Error("session already gone");
    };

    expect(() => pageManager.reset()).not.toThrow();

    expect(healthyTab.primaryClient.listenerCount("Page.frameNavigated")).toBe(0);
    expect(healthyTab.tabTargetClient.listenerCount(swappedEvent)).toBe(0);
    expect(pageManager.hasPages()).toBe(false);
  });
});

describe("PageManager untracked-tab fallback", () => {
  it("advanceDocumentIfUntracked bumps the generation of an untracked tab", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const pageManager = new PageManager();
    await openFakeTab(pageManager, { withClient: false });

    pageManager.advanceDocumentIfUntracked();
    pageManager.advanceDocumentIfUntracked();

    expect(pageManager.getDocumentKey()!.generation).toBe(2);
  });

  it("advanceDocumentIfUntracked is a no-op for a tracked tab", async () => {
    const pageManager = new PageManager();
    await openFakeTab(pageManager);
    expect(pageManager.isDocumentTrackingActive()).toBe(true);

    pageManager.advanceDocumentIfUntracked();

    expect(pageManager.getDocumentKey()!.generation).toBe(0);
  });

  it("advanceDocumentIfUntracked ignores an unknown tab", () => {
    const pageManager = new PageManager();
    expect(() => pageManager.advanceDocumentIfUntracked("tab-does-not-exist")).not.toThrow();
    expect(pageManager.isDocumentTrackingActive("tab-does-not-exist")).toBe(false);
  });
});
