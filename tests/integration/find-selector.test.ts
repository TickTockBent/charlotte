/**
 * charlotte_find in CSS selector mode, through the real handler:
 * - the other filters (text, role, type, near, within) used to be silently
 *   dropped when `selector` was set;
 * - a broad selector was walked one node at a time, four CDP round-trips per
 *   node, with no ceiling on how many matches were described or returned.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setupMcpHarness, parseToolJson, type McpHarness } from "../helpers/mcp-harness.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/pages");

interface SelectorFindResponse {
  elements?: Array<{ id: string; tag: string; text: string }>;
  elements_count?: number;
  truncation?: { total: number; returned: number; suggestion: string };
  response_truncated?: { reason: string; suggestion: string };
}

interface ErrorPayload {
  error: { code: string; message: string; suggestion?: string };
}

/** Replace the page body with `itemCount` list items. */
async function fillPageWithListItems(harness: McpHarness, itemCount: number): Promise<void> {
  await harness.pageManager.getActivePage().evaluate((count: number) => {
    const list = document.createElement("ul");
    for (let itemIndex = 0; itemIndex < count; itemIndex++) {
      const item = document.createElement("li");
      item.className = "generated-item";
      item.textContent = `Generated item ${itemIndex}`;
      list.appendChild(item);
    }
    document.body.replaceChildren(list);
  }, itemCount);
}

describe("charlotte_find selector mode", () => {
  describe("combined with other filters", () => {
    let harness: McpHarness;

    beforeAll(async () => {
      harness = await setupMcpHarness({ profile: "full", serveDirectory: FIXTURES });
      await harness.callTool("charlotte_navigate", {
        url: `${harness.fixtureServer!.url}/simple.html`,
      });
    });

    afterAll(async () => {
      await harness.teardown();
    });

    it.each([
      ["text", { text: "Home" }],
      ["role", { role: "link" }],
      ["type", { type: "link" }],
      ["near", { near: "btn-0000" }],
      ["within", { within: "btn-0000" }],
    ])("rejects selector together with %s", async (filterName, filterArguments) => {
      const result = await harness.callTool("charlotte_find", {
        selector: "a",
        ...filterArguments,
      });

      expect(result.isError).toBe(true);
      const payload = parseToolJson<ErrorPayload>(result);
      expect(payload.error.code).toBe("INVALID_ARGUMENT");
      expect(payload.error.message).toContain(`selector cannot be combined with ${filterName}`);
    });

    it("names every ignored filter in one error", async () => {
      const result = await harness.callTool("charlotte_find", {
        selector: "a",
        text: "Home",
        type: "link",
      });

      expect(parseToolJson<ErrorPayload>(result).error.message).toContain(
        "selector cannot be combined with text, type",
      );
    });

    it("still accepts selector on its own", async () => {
      const result = await harness.callTool("charlotte_find", { selector: "a" });

      expect(result.isError).toBeFalsy();
      const payload = parseToolJson<SelectorFindResponse>(result);
      expect(payload.elements!.length).toBeGreaterThan(0);
      expect(payload.truncation).toBeUndefined();
    });
  });

  describe("broad selectors", () => {
    let harness: McpHarness;
    let outputDirectory: string;
    const MATCH_LIMIT = 25;
    const GENERATED_ITEM_COUNT = 400;

    beforeAll(async () => {
      outputDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "charlotte-find-selector-"));
      harness = await setupMcpHarness({
        profile: "full",
        serveDirectory: FIXTURES,
        configOverrides: (config) => {
          config.limits.maxInteractiveElements = MATCH_LIMIT;
          config.outputDir = outputDirectory;
        },
      });
      await harness.callTool("charlotte_navigate", {
        url: `${harness.fixtureServer!.url}/simple.html`,
      });
      await fillPageWithListItems(harness, GENERATED_ITEM_COUNT);
    });

    afterAll(async () => {
      await harness.teardown();
      await fs.rm(outputDirectory, { recursive: true, force: true });
    });

    it("returns the first matches in document order and says how many there were", async () => {
      const payload = parseToolJson<SelectorFindResponse>(
        await harness.callTool("charlotte_find", { selector: "li.generated-item" }),
      );

      expect(payload.elements).toHaveLength(MATCH_LIMIT);
      expect(payload.elements!.map((element) => element.text)).toEqual(
        Array.from({ length: MATCH_LIMIT }, (_, itemIndex) => `Generated item ${itemIndex}`),
      );
      expect(payload.truncation).toMatchObject({
        total: GENERATED_ITEM_COUNT,
        returned: MATCH_LIMIT,
      });
      expect(payload.truncation!.suggestion).toContain("narrower selector");
    });

    it("gives the returned matches working element IDs", async () => {
      const payload = parseToolJson<SelectorFindResponse>(
        await harness.callTool("charlotte_find", { selector: "li.generated-item" }),
      );
      const lastReturnedElement = payload.elements!.at(-1)!;

      const clickResult = await harness.callTool("charlotte_click", {
        element_id: lastReturnedElement.id,
      });

      expect(clickResult.isError).toBeFalsy();
    });

    it("writes every match when output_file is given", async () => {
      const result = await harness.callTool("charlotte_find", {
        selector: "li.generated-item",
        output_file: "all-items.json",
      });

      expect(result.isError).toBeFalsy();
      const confirmation = parseToolJson<{ output_file: string }>(result);
      const writtenElements = JSON.parse(await fs.readFile(confirmation.output_file, "utf-8"));
      expect(writtenElements).toHaveLength(GENERATED_ITEM_COUNT);
    });
  });

  describe("response size", () => {
    let harness: McpHarness;

    beforeAll(async () => {
      harness = await setupMcpHarness({
        profile: "full",
        serveDirectory: FIXTURES,
        configOverrides: (config) => {
          config.limits.maxResponseBytes = 500;
        },
      });
      await harness.callTool("charlotte_navigate", {
        url: `${harness.fixtureServer!.url}/simple.html`,
      });
      await fillPageWithListItems(harness, 100);
    });

    afterAll(async () => {
      await harness.teardown();
    });

    it("replaces a response over limits.maxResponseBytes with a summary", async () => {
      const result = await harness.callTool("charlotte_find", { selector: "li.generated-item" });

      expect(result.isError).toBeFalsy();
      const payload = parseToolJson<SelectorFindResponse>(result);
      expect(payload.elements).toBeUndefined();
      expect(payload.elements_count).toBe(100);
      expect(payload.response_truncated!.reason).toContain("500 bytes");
      expect(payload.response_truncated!.suggestion).toContain("output_file");
    });

    it("leaves a response under the limit alone", async () => {
      const payload = parseToolJson<SelectorFindResponse>(
        await harness.callTool("charlotte_find", { selector: "li.generated-item:first-child" }),
      );

      expect(payload.elements).toHaveLength(1);
      expect(payload.response_truncated).toBeUndefined();
    });
  });
});
