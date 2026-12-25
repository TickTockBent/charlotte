import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import type { Page } from "puppeteer";
import * as path from "node:path";
import * as os from "node:os";
import * as fs from "node:fs/promises";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { setupMcpHarness, type McpHarness } from "../helpers/mcp-harness.js";
import { pollUntil } from "../helpers/poll.js";

/**
 * `charlotte_navigate` and the tab lifecycle keep `document.hasFocus()` on
 * the tab Charlotte believes it is working on (#310). The unit suites pin
 * the call order against mocks; this suite checks the actual contract
 * through a real two-tab browser: the active tab has focus, a background
 * tab does not, and closing the active tab moves focus to the fallback.
 */
const FIXTURES_DIR = path.resolve(import.meta.dirname, "../fixtures/pages");
const SIMPLE_URL = `file://${path.join(FIXTURES_DIR, "simple.html")}`;
const OTHER_URL = `file://${path.join(FIXTURES_DIR, "popup.html")}`;

function textPayload(result: CallToolResult): Record<string, unknown> {
  const block = (result.content ?? []).find((b) => b.type === "text");
  return JSON.parse((block as { text: string }).text) as Record<string, unknown>;
}

describe("tab focus across the tab lifecycle (#310)", () => {
  let harness: McpHarness;
  let outputDir: string;

  beforeAll(async () => {
    outputDir = await fs.mkdtemp(path.join(os.tmpdir(), "charlotte-tab-focus-"));
    harness = await setupMcpHarness({
      configOverrides: (config) => {
        config.outputDir = outputDir;
      },
    });
  });

  afterAll(async () => {
    await harness?.teardown();
    await fs.rm(outputDir, { recursive: true, force: true }).catch(() => {});
  });

  it("keeps document.hasFocus() on the navigated tab, not a background one", async () => {
    // Tab 1: initial harness tab, active.
    await harness.callTool("charlotte_navigate", { url: SIMPLE_URL });
    const tab1 = harness.pageManager.getActivePage();
    expect(await tab1.evaluate(() => document.hasFocus())).toBe(true);

    // Tab 2: opened via the tool, becomes active and takes focus.
    const opened = await harness.callTool("charlotte_tab_open", { url: SIMPLE_URL });
    const tab2Id = textPayload(opened).tab_id as string;
    const tab2 = harness.pageManager.getActivePage();
    expect(tab2).not.toBe(tab1);
    expect(await tab2.evaluate(() => document.hasFocus())).toBe(true);
    expect(await tab1.evaluate(() => document.hasFocus())).toBe(false);

    // Switch back to tab 1: switchTab focuses it.
    const tabsAfterOpen = textPayload(await harness.callTool("charlotte_tabs", {}));
    const tab1Id = (
      (tabsAfterOpen.tabs ?? []) as Array<{ id: string; active: boolean; url: string }>
    ).find((t) => t.id !== tab2Id)!.id;
    await harness.callTool("charlotte_tab_switch", { tab_id: tab1Id });
    expect(harness.pageManager.getActivePage()).toBe(tab1);
    expect(await tab1.evaluate(() => document.hasFocus())).toBe(true);
    expect(await tab2.evaluate(() => document.hasFocus())).toBe(false);

    // Navigating the active tab keeps focus on it while it loads.
    await harness.callTool("charlotte_navigate", { url: SIMPLE_URL });
    expect(await tab1.evaluate(() => document.hasFocus())).toBe(true);
    expect(await tab2.evaluate(() => document.hasFocus())).toBe(false);

    // Closing the active tab moves both the active pointer and focus to
    // the fallback tab, so activeTabId cannot drift from the focused tab.
    await harness.callTool("charlotte_tab_close", { tab_id: tab1Id });
    expect(harness.pageManager.getActivePage()).toBe(tab2);
    expect(await tab2.evaluate(() => document.hasFocus())).toBe(true);
  });
});

/**
 * Activating a tab must not depend on the page answering. A page with an
 * undismissed dialog answers nothing: an earlier version asked it for
 * `document.hasFocus()` before focusing, and navigate, tab switch and tab
 * close all hung on it. Leaving a page that is stuck behind a dialog is one of
 * the main reasons an agent calls these tools.
 */
describe("tab activation with an undismissed dialog (#310)", () => {
  /** Far below the 30 s test timeout a hang would run into, far above a real call. */
  const PROMPT_RESPONSE_BUDGET_MS = 8000;

  let harness: McpHarness;

  // A browser per test: a tab left with a dialog open would otherwise leak
  // into the next test's tab list and fallback order.
  beforeEach(async () => {
    harness = await setupMcpHarness();
    const navigated = await harness.callTool("charlotte_navigate", { url: SIMPLE_URL });
    expect(navigated.isError).toBeFalsy();
  });

  afterEach(async () => {
    await harness?.teardown();
  });

  async function openTab(): Promise<{ tabId: string; page: Page }> {
    const opened = await harness.callTool("charlotte_tab_open", { url: SIMPLE_URL });
    expect(opened.isError).toBeFalsy();
    return {
      tabId: textPayload(opened).tab_id as string,
      page: harness.pageManager.getActivePage(),
    };
  }

  /** Open an alert on the active tab and leave it up. */
  async function openAlertOnActiveTab(): Promise<void> {
    const page = harness.pageManager.getActivePage();
    await page.evaluate(() => {
      setTimeout(() => alert("still here"), 0);
    });
    await pollUntil(() => harness.pageManager.getPendingDialogInfo() !== null, {
      message: "timed out waiting for the alert to open",
    });
  }

  async function withinBudget<T>(label: string, operation: Promise<T>): Promise<T> {
    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<never>((_, reject) => {
      budgetTimer = setTimeout(
        () => reject(new Error(`${label} did not return within ${PROMPT_RESPONSE_BUDGET_MS} ms`)),
        PROMPT_RESPONSE_BUDGET_MS,
      );
    });
    try {
      return await Promise.race([operation, budget]);
    } finally {
      clearTimeout(budgetTimer);
    }
  }

  it("charlotte_navigate leaves a page that has an alert open", async () => {
    const page = harness.pageManager.getActivePage();
    await openAlertOnActiveTab();

    const navigated = await withinBudget(
      "charlotte_navigate",
      harness.callTool("charlotte_navigate", { url: OTHER_URL }),
    );

    expect(navigated.isError).toBeFalsy();
    expect(page.url()).toBe(OTHER_URL);
  });

  it("charlotte_tab_switch reaches a tab that has an alert open", async () => {
    const blockedTabId = harness.pageManager.getActiveTabId();
    await openAlertOnActiveTab();
    const other = await openTab();
    expect(harness.pageManager.getActiveTabId()).toBe(other.tabId);

    const switched = await withinBudget(
      "charlotte_tab_switch",
      harness.callTool("charlotte_tab_switch", { tab_id: blockedTabId }),
    );

    expect(switched.isError).toBeFalsy();
    expect(harness.pageManager.getActiveTabId()).toBe(blockedTabId);
  });

  it("charlotte_tabs lists a tab that has an alert open", async () => {
    const blockedTabId = harness.pageManager.getActiveTabId();
    await openAlertOnActiveTab();
    const other = await openTab();

    const listed = await withinBudget("charlotte_tabs", harness.callTool("charlotte_tabs", {}));

    expect(listed.isError).toBeFalsy();
    const tabs = textPayload(listed).tabs as Array<{ id: string; title: string; url: string }>;
    expect(tabs.map((tab) => tab.id).sort()).toEqual([blockedTabId, other.tabId].sort());
    const blockedTab = tabs.find((tab) => tab.id === blockedTabId)!;
    expect(blockedTab.title).toBe("(unavailable: dialog open)");
    expect(blockedTab.url).toBe(SIMPLE_URL);
  });

  it("charlotte_tab_close finishes when the fallback tab has an alert open", async () => {
    // Two tabs, so the one behind the alert is the only possible fallback.
    const blockedTabId = harness.pageManager.getActiveTabId();
    await openAlertOnActiveTab();
    const closing = await openTab();

    const closed = await withinBudget(
      "charlotte_tab_close",
      harness.callTool("charlotte_tab_close", { tab_id: closing.tabId }),
    );

    expect(closed.isError).toBeFalsy();
    expect(harness.pageManager.getActiveTabId()).toBe(blockedTabId);
    expect(closing.page.isClosed()).toBe(true);
  });
});
