/**
 * #322: a selector-mode (`dom-`) ID stands for the element it was issued for.
 *
 * The ID used to be re-resolved on every use by re-running its selector and
 * taking the match at the position recorded when it was issued. Inserting or
 * removing an earlier match shifted every later position, so the ID moved to
 * a different element while the original was still on the page, and the tool
 * acted on the wrong element without reporting anything.
 *
 * Every row in the fixture has an identical "Archive" button, so the only
 * thing that tells the rows apart is which node the ID resolves to. Each test
 * reads the row name the clicked button recorded.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import * as path from "node:path";
import { setupMcpHarness, parseToolJson, type McpHarness } from "../helpers/mcp-harness.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/pages");
const ARCHIVE_BUTTON_SELECTOR = "#items li.pending button";

interface FindResponse {
  elements: Array<{ id: string; text: string }>;
}

interface ErrorPayload {
  error: { code: string; message: string; suggestion?: string };
}

describe("selector-mode element IDs keep pointing at their element (#322)", () => {
  let harness: McpHarness;
  let fixtureUrl: string;

  beforeAll(async () => {
    harness = await setupMcpHarness({ profile: "full", serveDirectory: FIXTURES });
    fixtureUrl = `${harness.fixtureServer!.url}/dom-id-list.html`;
  });

  afterAll(async () => {
    await harness.teardown();
  });

  beforeEach(async () => {
    const navigation = await harness.callTool("charlotte_navigate", { url: fixtureUrl });
    expect(navigation.isError).toBeFalsy();
  });

  /** IDs for the Archive buttons of rows Alpha, Bravo and Charlie, in that order. */
  async function findArchiveButtonIds(): Promise<string[]> {
    const found = parseToolJson<FindResponse>(
      await harness.callTool("charlotte_find", { selector: ARCHIVE_BUTTON_SELECTOR }),
    );
    expect(found.elements).toHaveLength(3);
    return found.elements.map((element) => element.id);
  }

  async function clickPageButton(buttonId: string): Promise<void> {
    // Driven from the page, not through a tool, so the list changes without
    // Charlotte rendering or re-registering anything in between.
    await harness.pageManager.getActivePage().evaluate((id: string) => {
      document.getElementById(id)!.click();
    }, buttonId);
  }

  async function readLastArchivedRow(): Promise<string> {
    return harness.pageManager
      .getActivePage()
      .evaluate(() => document.getElementById("last-archived")!.textContent ?? "");
  }

  it("still targets its row after a new match is inserted ahead of it", async () => {
    const [alphaButtonId] = await findArchiveButtonIds();

    await clickPageButton("add-top");
    const clickResult = await harness.callTool("charlotte_click", { element_id: alphaButtonId });

    expect(clickResult.isError).toBeFalsy();
    // Position 0 now holds the new row's button; the ID was issued for Alpha's.
    expect(await readLastArchivedRow()).toBe("Alpha");
  });

  it("still targets its row after an earlier match is removed", async () => {
    const [, bravoButtonId] = await findArchiveButtonIds();

    await clickPageButton("remove-first");
    const clickResult = await harness.callTool("charlotte_click", { element_id: bravoButtonId });

    expect(clickResult.isError).toBeFalsy();
    // Position 1 now holds Charlie's button.
    expect(await readLastArchivedRow()).toBe("Bravo");
  });

  it("keeps working when its element stops matching the selector but is still there", async () => {
    const [, bravoButtonId] = await findArchiveButtonIds();

    // Bravo's row loses the `pending` class, so the selector now matches only
    // Alpha and Charlie. The button itself has not gone anywhere.
    await clickPageButton("mark-done");
    const clickResult = await harness.callTool("charlotte_click", { element_id: bravoButtonId });

    expect(clickResult.isError).toBeFalsy();
    expect(await readLastArchivedRow()).toBe("Bravo");
  });

  it("fails with ELEMENT_NOT_FOUND once its element is removed", async () => {
    const [alphaButtonId] = await findArchiveButtonIds();

    await clickPageButton("remove-first");
    const clickResult = await harness.callTool("charlotte_click", { element_id: alphaButtonId });

    expect(clickResult.isError).toBe(true);
    const payload = parseToolJson<ErrorPayload>(clickResult);
    expect(payload.error.code).toBe("ELEMENT_NOT_FOUND");
    expect(payload.error.suggestion).toContain(ARCHIVE_BUTTON_SELECTOR);
    // It used to click whatever was at position 0, which is now Bravo's button.
    expect(await readLastArchivedRow()).toBe("none");
  });

  it("fails with ELEMENT_NOT_FOUND once the list is rebuilt from new nodes", async () => {
    const [alphaButtonId] = await findArchiveButtonIds();

    await clickPageButton("rebuild");
    const clickResult = await harness.callTool("charlotte_click", { element_id: alphaButtonId });

    expect(clickResult.isError).toBe(true);
    expect(parseToolJson<ErrorPayload>(clickResult).error.code).toBe("ELEMENT_NOT_FOUND");
    expect(await readLastArchivedRow()).toBe("none");

    // The suggested recovery works: the selector gives a current ID.
    const [currentAlphaButtonId] = await findArchiveButtonIds();
    const retryResult = await harness.callTool("charlotte_click", {
      element_id: currentAlphaButtonId,
    });
    expect(retryResult.isError).toBeFalsy();
    expect(await readLastArchivedRow()).toBe("Alpha");
  });

  it("keeps working across the renders that interactions trigger", async () => {
    const [alphaButtonId, bravoButtonId, charlieButtonId] = await findArchiveButtonIds();

    for (const [buttonId, rowName] of [
      [charlieButtonId, "Charlie"],
      [alphaButtonId, "Alpha"],
      [bravoButtonId, "Bravo"],
      [alphaButtonId, "Alpha"],
    ]) {
      const clickResult = await harness.callTool("charlotte_click", { element_id: buttonId });
      expect(clickResult.isError).toBeFalsy();
      expect(await readLastArchivedRow()).toBe(rowName);
    }
  });

  // wait_for's "exists" and "removed" used to consult only the ID map, and a
  // dom- registration stays in that map after its element is removed. So
  // "removed" never came true for a dom- ID, and "exists" stayed true.
  describe("charlotte_wait_for with a dom- ID", () => {
    it("state 'removed' resolves once the element is removed", async () => {
      const [alphaButtonId] = await findArchiveButtonIds();

      // Remove Alpha's row shortly after the wait has started polling.
      await harness.pageManager.getActivePage().evaluate(() => {
        setTimeout(() => document.getElementById("remove-first")!.click(), 300);
      });
      const waitResult = await harness.callTool("charlotte_wait_for", {
        element_id: alphaButtonId,
        state: "removed",
        timeout: 5000,
      });

      expect(waitResult.isError).toBeFalsy();
    });

    it("state 'removed' still times out while the element is there", async () => {
      const [alphaButtonId] = await findArchiveButtonIds();

      const waitResult = await harness.callTool("charlotte_wait_for", {
        element_id: alphaButtonId,
        state: "removed",
        timeout: 400,
      });

      expect(waitResult.isError).toBe(true);
      expect(parseToolJson<ErrorPayload>(waitResult).error.code).toBe("TIMEOUT");
    });

    it("state 'exists' resolves for an element that is there", async () => {
      const [alphaButtonId] = await findArchiveButtonIds();

      const waitResult = await harness.callTool("charlotte_wait_for", {
        element_id: alphaButtonId,
        state: "exists",
        timeout: 2000,
      });

      expect(waitResult.isError).toBeFalsy();
    });

    // The other four states used to be read from the rendered interactive
    // list, where a dom- ID never appears: "hidden" and "disabled" came true
    // at once for any element, "visible" and "enabled" never did.
    async function waitForState(elementId: string, state: string, timeout: number) {
      return harness.callTool("charlotte_wait_for", { element_id: elementId, state, timeout });
    }

    it("states 'visible' and 'enabled' resolve for a shown, enabled element", async () => {
      const [alphaButtonId] = await findArchiveButtonIds();

      expect((await waitForState(alphaButtonId, "visible", 2000)).isError).toBeFalsy();
      expect((await waitForState(alphaButtonId, "enabled", 2000)).isError).toBeFalsy();
    });

    it("states 'hidden' and 'disabled' time out for a shown, enabled element", async () => {
      const [alphaButtonId] = await findArchiveButtonIds();

      for (const state of ["hidden", "disabled"]) {
        const waitResult = await waitForState(alphaButtonId, state, 400);
        expect(waitResult.isError, state).toBe(true);
        expect(parseToolJson<ErrorPayload>(waitResult).error.code).toBe("TIMEOUT");
      }
    });

    it("follows the element when it is hidden and shown again", async () => {
      const [alphaButtonId] = await findArchiveButtonIds();
      await clickPageButton("toggle-hide-alpha");

      expect((await waitForState(alphaButtonId, "hidden", 2000)).isError).toBeFalsy();
      expect((await waitForState(alphaButtonId, "visible", 400)).isError).toBe(true);

      await clickPageButton("toggle-hide-alpha");
      expect((await waitForState(alphaButtonId, "visible", 2000)).isError).toBeFalsy();
    });

    it("follows the element when it is disabled and enabled again", async () => {
      const [alphaButtonId] = await findArchiveButtonIds();
      await clickPageButton("toggle-disable-alpha");

      expect((await waitForState(alphaButtonId, "disabled", 2000)).isError).toBeFalsy();
      expect((await waitForState(alphaButtonId, "enabled", 400)).isError).toBe(true);

      await clickPageButton("toggle-disable-alpha");
      expect((await waitForState(alphaButtonId, "enabled", 2000)).isError).toBeFalsy();
    });

    it("treats a removed element as hidden and disabled, not visible or enabled", async () => {
      const [alphaButtonId] = await findArchiveButtonIds();
      await clickPageButton("remove-first");

      expect((await waitForState(alphaButtonId, "hidden", 2000)).isError).toBeFalsy();
      expect((await waitForState(alphaButtonId, "disabled", 2000)).isError).toBeFalsy();
      expect((await waitForState(alphaButtonId, "visible", 400)).isError).toBe(true);
    });

    it("state 'exists' times out for an element that has been removed", async () => {
      const [alphaButtonId] = await findArchiveButtonIds();
      await clickPageButton("remove-first");

      const waitResult = await harness.callTool("charlotte_wait_for", {
        element_id: alphaButtonId,
        state: "exists",
        timeout: 400,
      });

      expect(waitResult.isError).toBe(true);
      expect(parseToolJson<ErrorPayload>(waitResult).error.code).toBe("TIMEOUT");
    });
  });
});
