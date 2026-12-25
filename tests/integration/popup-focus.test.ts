/**
 * #318: a popup must not leave Charlotte's active tab hidden.
 *
 * Chrome shows a popup in front of the tab that opened it. Charlotte keeps the
 * opener as its active tab, so the tab it acts on used to be left unfocused
 * and hidden: `document.hasFocus()` false, `visibilityState` "hidden", timers
 * throttled. The opener is now brought back to the front, so Charlotte's
 * active tab and the browser's focused tab agree.
 *
 * The harness launches its own headless browser, which is the only mode in
 * which Charlotte re-focuses a tab on its own initiative.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import * as path from "node:path";
import type { Page } from "puppeteer";
import { setupMcpHarness, parseToolJson, type McpHarness } from "../helpers/mcp-harness.js";
import { pollUntil } from "../helpers/poll.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/pages");

interface FindResponse {
  elements: Array<{ id: string }>;
}

interface PageResponse {
  opened_tabs?: string[];
}

interface FocusState {
  hasFocus: boolean;
  visibilityState: string;
}

function readFocusState(page: Page): Promise<FocusState> {
  return page.evaluate(() => ({
    hasFocus: document.hasFocus(),
    visibilityState: document.visibilityState as string,
  }));
}

describe("the active tab keeps focus when a page opens a popup (#318)", () => {
  let harness: McpHarness;
  let fixtureUrl: string;

  beforeAll(async () => {
    harness = await setupMcpHarness({ profile: "full", serveDirectory: FIXTURES });
    fixtureUrl = `${harness.fixtureServer!.url}/popup.html`;
  });

  afterAll(async () => {
    await harness.teardown();
  });

  beforeEach(async () => {
    // Close popups left by the previous test so each starts with one tab.
    const openerTabId = harness.pageManager.getActiveTabId();
    for (const tab of await harness.pageManager.listTabs()) {
      if (tab.id !== openerTabId) await harness.callTool("charlotte_tab_close", { tab_id: tab.id });
    }
    const navigation = await harness.callTool("charlotte_navigate", { url: fixtureUrl });
    expect(navigation.isError).toBeFalsy();
  });

  async function clickBySelector(selector: string): Promise<PageResponse> {
    const found = parseToolJson<FindResponse>(
      await harness.callTool("charlotte_find", { selector }),
    );
    expect(found.elements).toHaveLength(1);
    const clickResult = await harness.callTool("charlotte_click", {
      element_id: found.elements[0].id,
    });
    expect(clickResult.isError).toBeFalsy();
    return parseToolJson<PageResponse>(clickResult);
  }

  for (const [label, selector] of [
    ["window.open", "#window-open"],
    ['a target="_blank" link', "#blank-link"],
  ] as const) {
    it(`keeps the opener active, focused and visible after ${label}`, async () => {
      const openerTabId = harness.pageManager.getActiveTabId();
      const openerPage = harness.pageManager.getActivePage();

      const clickResponse = await clickBySelector(selector);

      // The popup is captured and reported, and the opener is still active.
      expect(clickResponse.opened_tabs).toHaveLength(1);
      expect(harness.pageManager.getActiveTabId()).toBe(openerTabId);

      // The re-focus is issued when the popup is captured; give Chrome a
      // moment to apply it, then require that it holds.
      await pollUntil(async () => (await readFocusState(openerPage)).hasFocus, {
        timeout: 5000,
        message: "timed out waiting for opener to regain focus",
      });
      expect(await readFocusState(openerPage)).toEqual({
        hasFocus: true,
        visibilityState: "visible",
      });
    });
  }

  it("moves focus to the popup when the agent switches to it", async () => {
    const openerPage = harness.pageManager.getActivePage();
    const clickResponse = await clickBySelector("#window-open");
    const popupTabId = clickResponse.opened_tabs![0];

    const switchResult = await harness.callTool("charlotte_tab_switch", { tab_id: popupTabId });
    expect(switchResult.isError).toBeFalsy();

    const popupPage = harness.pageManager.getActivePage();
    expect(popupPage).not.toBe(openerPage);
    await pollUntil(async () => (await readFocusState(popupPage)).hasFocus, {
      timeout: 5000,
      message: "timed out waiting for popup to take focus after tab_switch",
    });
    expect((await readFocusState(openerPage)).visibilityState).toBe("hidden");
  });
});
