/**
 * #323: waitForPossibleNavigation wraps every interaction that might navigate.
 *
 * It had two timing bugs:
 *
 * 1. Its dialog-detection timer resolved after 500 ms whether or not a dialog
 *    had opened, and that timer was raced against the action. Any action
 *    longer than 500 ms (slow typing, key sequences, drags) lost the race, so
 *    the tool rendered and returned while the action was still running.
 * 2. After `framenavigated` it started a fresh `page.waitForNavigation`, which
 *    waits for a *second* navigation. A page that had already loaded, and any
 *    same-document navigation, ran out the whole 10 s timeout.
 *
 * These tests go through the real tool handlers. The slow-load test forces the
 * other side of (2): a navigation that is still loading must still be waited
 * for.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { setupMcpHarness, parseToolJson, type McpHarness } from "../helpers/mcp-harness.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/pages");

/** Well under the old 10 s stall, well over a loaded CI host's real latency. */
const PROMPT_RESPONSE_BUDGET_MS = 4000;

interface PageResponse {
  url: string;
  title: string;
}

interface FindResponse {
  elements: Array<{ id: string }>;
}

async function findFirstElementId(
  harness: McpHarness,
  findArguments: Record<string, unknown>,
): Promise<string> {
  const found = parseToolJson<FindResponse>(
    await harness.callTool("charlotte_find", findArguments),
  );
  expect(found.elements.length).toBeGreaterThan(0);
  return found.elements[0].id;
}

describe("waitForPossibleNavigation timing (#323)", () => {
  let harness: McpHarness;
  let baseUrl: string;

  beforeAll(async () => {
    harness = await setupMcpHarness({ profile: "full", serveDirectory: FIXTURES });
    baseUrl = harness.fixtureServer!.url;
  });

  afterAll(async () => {
    await harness.teardown();
  });

  it("finishes slow typing that runs past 500 ms before the tool returns", async () => {
    await harness.callTool("charlotte_navigate", { url: `${baseUrl}/cross-nav-a.html` });
    const inputId = await findFirstElementId(harness, { selector: "#scratch-input" });

    // 24 characters at 50 ms each is at least 1.2 s of typing, more than twice
    // the 500 ms window that used to cut the action off.
    const typedText = "slow typing past 500 ms!";
    const typeResult = await harness.callTool("charlotte_type", {
      element_id: inputId,
      text: typedText,
      slowly: true,
    });
    expect(typeResult.isError).toBeFalsy();

    // Read the field the moment the tool returns. Before the fix the response
    // came back about 550 ms in, with roughly 10 characters typed and the rest
    // still arriving.
    const valueWhenToolReturned = await harness.pageManager
      .getActivePage()
      .evaluate(() => (document.querySelector("#scratch-input") as HTMLInputElement).value);
    expect(valueWhenToolReturned).toBe(typedText);
  });

  it("returns promptly after a click whose navigation has already loaded", async () => {
    await harness.callTool("charlotte_navigate", { url: `${baseUrl}/cross-nav-a.html` });
    const linkId = await findFirstElementId(harness, { text: "Go to page B" });

    const startedAt = Date.now();
    const clickResult = await harness.callTool("charlotte_click", { element_id: linkId });
    const elapsedMs = Date.now() - startedAt;

    expect(clickResult.isError).toBeFalsy();
    expect(parseToolJson<PageResponse>(clickResult).title).toBe("Cross Navigation Page B");
    expect(elapsedMs).toBeLessThan(PROMPT_RESPONSE_BUDGET_MS);
  });

  it("returns promptly after a same-document (hash) navigation", async () => {
    await harness.callTool("charlotte_navigate", { url: `${baseUrl}/spa.html` });
    const aboutLinkId = await findFirstElementId(harness, { selector: 'a[data-page="about"]' });

    const startedAt = Date.now();
    const clickResult = await harness.callTool("charlotte_click", { element_id: aboutLinkId });
    const elapsedMs = Date.now() - startedAt;

    expect(clickResult.isError).toBeFalsy();
    expect(parseToolJson<PageResponse>(clickResult).url).toContain("#about");
    expect(elapsedMs).toBeLessThan(PROMPT_RESPONSE_BUDGET_MS);
  });

  describe("a navigation that is still loading", () => {
    /** How long the destination's blocking script takes to arrive. */
    const SLOW_SCRIPT_DELAY_MS = 1500;
    let slowServer: http.Server;
    let slowServerUrl: string;

    beforeAll(async () => {
      slowServer = http.createServer((request, response) => {
        if (request.url === "/start.html") {
          response.writeHead(200, { "content-type": "text/html" });
          response.end(
            '<!DOCTYPE html><html lang="en"><head><title>Start</title></head>' +
              '<body><main><a id="slow-link" href="/slow.html">Go to the slow page</a></main></body></html>',
          );
          return;
        }
        if (request.url === "/slow.html") {
          // The document commits at once (so `framenavigated` fires inside the
          // detection window), but a parser-blocking script holds `load` back.
          response.writeHead(200, { "content-type": "text/html" });
          response.end(
            '<!DOCTYPE html><html lang="en"><head><title>Still loading</title></head>' +
              '<body><main><h1>Slow page</h1></main><script src="/slow.js"></script></body></html>',
          );
          return;
        }
        if (request.url === "/slow.js") {
          setTimeout(() => {
            response.writeHead(200, { "content-type": "text/javascript" });
            response.end('document.title = "Slow page loaded";');
          }, SLOW_SCRIPT_DELAY_MS);
          return;
        }
        response.writeHead(404);
        response.end();
      });
      await new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", resolve));
      slowServerUrl = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
      slowServer.closeAllConnections();
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    });

    it("is waited for until the document has loaded", async () => {
      await harness.callTool("charlotte_navigate", { url: `${slowServerUrl}/start.html` });
      const linkId = await findFirstElementId(harness, { selector: "#slow-link" });

      const startedAt = Date.now();
      const clickResult = await harness.callTool("charlotte_click", { element_id: linkId });
      const elapsedMs = Date.now() - startedAt;

      expect(clickResult.isError).toBeFalsy();
      // The title is only set by the delayed script, so seeing it proves the
      // tool waited for the load rather than rendering the committed-but-
      // unfinished document.
      expect(parseToolJson<PageResponse>(clickResult).title).toBe("Slow page loaded");
      expect(elapsedMs).toBeGreaterThanOrEqual(SLOW_SCRIPT_DELAY_MS);
    });
  });
});
