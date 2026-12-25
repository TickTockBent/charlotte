import { describe, it, expect, vi } from "vitest";
import { PageManager } from "../../../src/browser/page-manager.js";
import type { BrowserManager } from "../../../src/browser/browser-manager.js";
import type { Page } from "puppeteer";
import type { NavigationDenyInfo } from "../../../src/browser/navigation-guard.js";
import { createDefaultConfig } from "../../../src/types/config.js";

/**
 * Minimal Puppeteer Page stand-in: records `evaluateOnNewDocument` calls and
 * keeps the listeners `wirePageListeners` installs so the popup handler can be
 * triggered by hand.
 */
function createFakePage(url = "about:blank") {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const fakePage = {
    evaluateOnNewDocument: vi.fn().mockResolvedValue(undefined),
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      listeners.set(event, handler);
    }),
    removeAllListeners: vi.fn(),
    mainFrame: vi.fn(),
    goto: vi.fn().mockResolvedValue(undefined),
    bringToFront: vi.fn().mockResolvedValue(undefined),
    // Stands in for a page with an undismissed dialog: anything evaluated in
    // the page never answers. Tab activation must not depend on it.
    evaluate: vi.fn(() => new Promise<never>(() => {})),
    url: () => url,
  };
  return { fakePage, listeners, page: fakePage as unknown as Page };
}

function createFakeBrowserManager(page: Page): BrowserManager {
  return { newPage: vi.fn().mockResolvedValue(page) } as unknown as BrowserManager;
}

describe("PageManager init scripts (issue #18)", () => {
  it("applies config-seeded init scripts to pages opened via openTab", async () => {
    const config = createDefaultConfig();
    config.initScripts = [
      { source: "/scripts/a.js", content: "window.__a = 1" },
      { source: "/scripts/b.js", content: "window.__b = 2" },
    ];
    const pageManager = new PageManager(config);
    const { fakePage, page } = createFakePage();

    await pageManager.openTab(createFakeBrowserManager(page));

    expect(fakePage.evaluateOnNewDocument).toHaveBeenCalledTimes(2);
    expect(fakePage.evaluateOnNewDocument).toHaveBeenNthCalledWith(1, "window.__a = 1");
    expect(fakePage.evaluateOnNewDocument).toHaveBeenNthCalledWith(2, "window.__b = 2");
  });

  it("does not touch evaluateOnNewDocument when no scripts are registered", async () => {
    const pageManager = new PageManager();
    const { fakePage, page } = createFakePage();

    await pageManager.openTab(createFakeBrowserManager(page));

    expect(fakePage.evaluateOnNewDocument).not.toHaveBeenCalled();
  });

  // #310: the browser's focused tab follows Charlotte's active tab. Charlotte
  // only moves focus on its own initiative in a headless browser it launched
  // (`focusTabs`); an explicit tab switch focuses in every mode.
  describe("keeping the focused tab on the active tab", () => {
    const ownedHeadless = { focusTabs: true };

    it("focuses a newly opened tab before navigating it", async () => {
      const pageManager = new PageManager(undefined, undefined, ownedHeadless);
      const { fakePage, page } = createFakePage();

      await pageManager.openTab(createFakeBrowserManager(page), "https://example.com/");

      expect(fakePage.bringToFront).toHaveBeenCalledTimes(1);
      expect(fakePage.goto).toHaveBeenCalledTimes(1);
      // Focus before navigation: the tab is focused even while it loads, the
      // same contract charlotte_navigate has.
      expect(fakePage.bringToFront.mock.invocationCallOrder[0]).toBeLessThan(
        fakePage.goto.mock.invocationCallOrder[0],
      );
    });

    it("never asks the page whether it has focus", async () => {
      // The fake page's evaluate never resolves, as a page behind an
      // undismissed dialog would not. Every activation path must still finish.
      const pageManager = new PageManager(undefined, undefined, ownedHeadless);
      const first = createFakePage();
      const second = createFakePage();
      const firstTabId = await pageManager.openTab(createFakeBrowserManager(first.page));
      const secondTabId = await pageManager.openTab(createFakeBrowserManager(second.page));

      await pageManager.switchTab(firstTabId);
      await pageManager.focusActiveTab();
      await pageManager.switchTab(secondTabId);
      await pageManager.closeTab(secondTabId);

      expect(first.fakePage.evaluate).not.toHaveBeenCalled();
      expect(second.fakePage.evaluate).not.toHaveBeenCalled();
      expect(pageManager.getActiveTabId()).toBe(firstTabId);
    });

    it("never focuses tabs on its own when focusTabs is off (attached or visible browser)", async () => {
      const pageManager = new PageManager(undefined, undefined, { focusTabs: false });
      const { fakePage, page } = createFakePage();

      await pageManager.openTab(createFakeBrowserManager(page), "https://example.com/");
      await pageManager.focusActiveTab();

      // Bookkeeping only: the user's visible tab is never switched.
      expect(fakePage.bringToFront).not.toHaveBeenCalled();
      expect(fakePage.goto).toHaveBeenCalledTimes(1);
    });

    it("does not focus tabs on its own unless told it may", async () => {
      const pageManager = new PageManager();
      const { fakePage, page } = createFakePage();

      await pageManager.openTab(createFakeBrowserManager(page));
      await pageManager.focusActiveTab();

      expect(fakePage.bringToFront).not.toHaveBeenCalled();
    });

    it("switchTab focuses even when focusTabs is off (explicit switch)", async () => {
      const pageManager = new PageManager(undefined, undefined, { focusTabs: false });
      const first = createFakePage();
      const second = createFakePage();
      await pageManager.openTab(createFakeBrowserManager(first.page));
      const secondTabId = await pageManager.openTab(createFakeBrowserManager(second.page));

      await pageManager.switchTab(secondTabId);

      // An explicit tab switch brings the tab to front in every browser
      // mode; the focusTabs gate covers only implicit activations.
      expect(second.fakePage.bringToFront).toHaveBeenCalledTimes(1);
      expect(pageManager.getActiveTabId()).toBe(secondTabId);
    });

    it("closeTab focuses the fallback tab so activeTabId cannot drift from focus", async () => {
      const pageManager = new PageManager(undefined, undefined, ownedHeadless);
      const first = createFakePage();
      const second = createFakePage();
      const firstTabId = await pageManager.openTab(createFakeBrowserManager(first.page));
      const secondTabId = await pageManager.openTab(createFakeBrowserManager(second.page));
      first.fakePage.bringToFront.mockClear();

      await pageManager.closeTab(secondTabId);

      // The remaining (first) tab becomes active and is brought to front.
      expect(first.fakePage.bringToFront).toHaveBeenCalledTimes(1);
      expect(pageManager.getActiveTabId()).toBe(firstTabId);
    });

    it("focuses the fallback tab when the active tab closes itself", async () => {
      const pageManager = new PageManager(undefined, undefined, ownedHeadless);
      const first = createFakePage();
      const second = createFakePage();
      const firstTabId = await pageManager.openTab(createFakeBrowserManager(first.page));
      await pageManager.openTab(createFakeBrowserManager(second.page));
      first.fakePage.bringToFront.mockClear();

      second.listeners.get("close")!();
      await new Promise((resolve) => setImmediate(resolve));

      expect(pageManager.getActiveTabId()).toBe(firstTabId);
      expect(first.fakePage.bringToFront).toHaveBeenCalledTimes(1);
    });

    it("does not reject when the tab can no longer be brought to front", async () => {
      const pageManager = new PageManager(undefined, undefined, ownedHeadless);
      const { fakePage, page } = createFakePage();
      await pageManager.openTab(createFakeBrowserManager(page));
      fakePage.bringToFront.mockRejectedValue(new Error("Target closed"));

      await expect(pageManager.focusActiveTab()).resolves.toBeUndefined();
    });
  });

  it("registerInitScript applies to existing pages and to pages opened afterwards", async () => {
    const pageManager = new PageManager();
    const existingTab = createFakePage();
    await pageManager.openTab(createFakeBrowserManager(existingTab.page));

    await pageManager.registerInitScript("dev_inject#1", "window.__marker = true");

    expect(existingTab.fakePage.evaluateOnNewDocument).toHaveBeenCalledWith(
      "window.__marker = true",
    );
    expect(pageManager.getInitScripts()).toEqual([
      { source: "dev_inject#1", content: "window.__marker = true" },
    ]);

    const laterTab = createFakePage();
    await pageManager.openTab(createFakeBrowserManager(laterTab.page));
    expect(laterTab.fakePage.evaluateOnNewDocument).toHaveBeenCalledWith("window.__marker = true");
  });

  it("applies registered scripts to captured popup pages", async () => {
    const config = createDefaultConfig();
    config.initScripts = [{ source: "/scripts/popup.js", content: "window.__popupInit = 1" }];
    const pageManager = new PageManager(config);
    const opener = createFakePage();
    await pageManager.openTab(createFakeBrowserManager(opener.page));

    const popup = createFakePage("https://example.com/popup");
    opener.listeners.get("popup")!(popup.page);
    // The popup handler applies scripts asynchronously (fire-and-forget).
    await new Promise((resolve) => setImmediate(resolve));

    expect(popup.fakePage.evaluateOnNewDocument).toHaveBeenCalledWith("window.__popupInit = 1");
    expect(pageManager.consumeNewTabs()).toHaveLength(1);
  });

  // #318: a popup takes the browser's focus from the tab Charlotte treats as
  // active. Charlotte brings the active tab back, but only in a browser it may
  // rearrange (one it launched itself, headless).
  describe("re-focusing the active tab after a popup", () => {
    async function openTabAndFirePopup(options?: { focusTabs?: boolean }) {
      const pageManager = new PageManager(createDefaultConfig(), undefined, options);
      const opener = createFakePage();
      await pageManager.openTab(createFakeBrowserManager(opener.page));
      // Opening the tab focuses it; count only what the popup causes.
      opener.fakePage.bringToFront.mockClear();
      const popup = createFakePage("https://example.com/popup");
      opener.listeners.get("popup")!(popup.page);
      await new Promise((resolve) => setImmediate(resolve));
      return { pageManager, opener, popup };
    }

    it("brings the active tab to the front when Charlotte may focus tabs", async () => {
      const { pageManager, opener, popup } = await openTabAndFirePopup({ focusTabs: true });

      expect(opener.fakePage.bringToFront).toHaveBeenCalledTimes(1);
      expect(popup.fakePage.bringToFront).not.toHaveBeenCalled();
      expect(pageManager.getActivePage()).toBe(opener.page);
    });

    it("leaves the browser's focus alone when it may not", async () => {
      const { opener, popup } = await openTabAndFirePopup({ focusTabs: false });

      expect(opener.fakePage.bringToFront).not.toHaveBeenCalled();
      expect(popup.fakePage.bringToFront).not.toHaveBeenCalled();
    });

    it("does not focus tabs unless told it may", async () => {
      const { opener } = await openTabAndFirePopup();

      expect(opener.fakePage.bringToFront).not.toHaveBeenCalled();
    });

    it("re-focuses the active tab, not the opener, when a background tab opens the popup", async () => {
      const pageManager = new PageManager(createDefaultConfig(), undefined, { focusTabs: true });
      const backgroundTab = createFakePage();
      await pageManager.openTab(createFakeBrowserManager(backgroundTab.page));
      const activeTab = createFakePage();
      await pageManager.openTab(createFakeBrowserManager(activeTab.page));
      backgroundTab.fakePage.bringToFront.mockClear();
      activeTab.fakePage.bringToFront.mockClear();

      backgroundTab.listeners.get("popup")!(createFakePage("https://example.com/popup").page);
      await new Promise((resolve) => setImmediate(resolve));

      expect(activeTab.fakePage.bringToFront).toHaveBeenCalledTimes(1);
      expect(backgroundTab.fakePage.bringToFront).not.toHaveBeenCalled();
    });

    it("does not reject when the active tab can no longer be focused", async () => {
      const unhandledRejections: unknown[] = [];
      const recordUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);
      process.on("unhandledRejection", recordUnhandledRejection);
      try {
        const pageManager = new PageManager(createDefaultConfig(), undefined, { focusTabs: true });
        const opener = createFakePage();
        opener.fakePage.bringToFront.mockRejectedValue(new Error("Target closed"));
        await pageManager.openTab(createFakeBrowserManager(opener.page));

        opener.listeners.get("popup")!(createFakePage("https://example.com/popup").page);
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));

        expect(unhandledRejections).toEqual([]);
        expect(pageManager.consumeNewTabs()).toHaveLength(1);
      } finally {
        process.off("unhandledRejection", recordUnhandledRejection);
      }
    });
  });

  it("applies registered scripts to adopted CDP pages", async () => {
    const config = createDefaultConfig();
    config.initScripts = [{ source: "/scripts/adopt.js", content: "window.__adopted = 1" }];
    const pageManager = new PageManager(config);
    const adopted = createFakePage();
    const fakeBrowser = { pages: vi.fn().mockResolvedValue([adopted.page]) };

    await pageManager.adoptExistingPages(fakeBrowser as never);

    expect(adopted.fakePage.evaluateOnNewDocument).toHaveBeenCalledWith("window.__adopted = 1");
  });
});

describe("PageManager.clearErrors", () => {
  const navigationBlock: NavigationDenyInfo = {
    url: "http://169.254.169.254/",
    ip: "169.254.169.254",
    reason: "denied-range",
  };

  it("clears the recorded navigation block when no tab is active", () => {
    // The block is session-level: it must not outlive the navigation attempt
    // it was recorded for just because the active tab has gone away.
    const pageManager = new PageManager(createDefaultConfig());
    pageManager.recordNavigationBlock(navigationBlock);
    expect(pageManager.getLastNavigationBlock()).not.toBeNull();

    pageManager.clearErrors();

    expect(pageManager.getLastNavigationBlock()).toBeNull();
  });

  it("clears the recorded navigation block when a tab is active", async () => {
    const pageManager = new PageManager(createDefaultConfig());
    const { page } = createFakePage();
    await pageManager.openTab(createFakeBrowserManager(page));
    pageManager.recordNavigationBlock(navigationBlock);

    pageManager.clearErrors();

    expect(pageManager.getLastNavigationBlock()).toBeNull();
  });
});
