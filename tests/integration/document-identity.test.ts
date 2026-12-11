/**
 * #299 / #300: per-document state follows the browser's document-commit
 * signal, not the tool that happened to cause the navigation or the URL's
 * shape.
 *
 * #299: console/network errors and selector-mode (`dom-`) registrations used
 * to reset only inside navigate/back/forward (and reload, for errors). A click,
 * form submit or page-initiated navigation to a new document carried the old
 * document's errors into the response, and an old `dom-` ID silently
 * re-resolved its selector against the new document.
 *
 * #300: renderAfterAction decided "new document?" by comparing origin and
 * pathname, so a query-only page load (`?p=1` → `?p=2`) or a form POST back to
 * the same URL got an element-level diff instead of the collapsed navigation
 * delta (D11).
 *
 * The negative controls (pushState, hash change, DOM-only mutation, iframe
 * navigation, background tab) pin the other side: same-document changes must
 * NOT reset state or collapse the delta.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { setupMcpHarness, parseToolJson, type McpHarness } from "../helpers/mcp-harness.js";
import { pollUntil } from "../helpers/poll.js";
import type { SnapshotDiff } from "../../src/types/snapshot.js";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures/pages");
const COLLAPSED_MARKER = "page replaced; element-level diff omitted";

interface PageResponse {
  url: string;
  title: string;
  delta?: SnapshotDiff;
  errors?: {
    console: Array<{ level: string; text: string }>;
    network: Array<{ url: string; status: number; statusText: string }>;
  };
}

interface FindResponse {
  elements: Array<{ id: string }>;
}

interface ErrorPayload {
  error: { code: string; message: string; suggestion?: string };
}

describe("document identity (#299, #300)", () => {
  let harness: McpHarness;
  let baseUrl: string;

  beforeAll(async () => {
    harness = await setupMcpHarness({ profile: "full", serveDirectory: FIXTURES });
    baseUrl = harness.fixtureServer!.url;
  });

  afterAll(async () => {
    await harness.teardown();
  });

  async function navigate(url: string): Promise<PageResponse> {
    const result = await harness.callTool("charlotte_navigate", { url });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return parseToolJson<PageResponse>(result);
  }

  async function findIdByText(text: string): Promise<string> {
    const found = parseToolJson<FindResponse>(await harness.callTool("charlotte_find", { text }));
    expect(found.elements.length, `no element with text '${text}'`).toBeGreaterThan(0);
    return found.elements[0].id;
  }

  async function findDomId(selector: string): Promise<string> {
    const found = parseToolJson<FindResponse>(
      await harness.callTool("charlotte_find", { selector }),
    );
    expect(found.elements.length, `selector '${selector}' must match`).toBeGreaterThan(0);
    const domId = found.elements[0].id;
    expect(domId.startsWith("dom-")).toBe(true);
    return domId;
  }

  async function click(elementId: string): Promise<PageResponse> {
    const result = await harness.callTool("charlotte_click", { element_id: elementId });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    return parseToolJson<PageResponse>(result);
  }

  function consoleTexts(response: PageResponse): string[] {
    return (response.errors?.console ?? []).map((entry) => entry.text);
  }

  function networkUrls(response: PageResponse): string[] {
    return (response.errors?.network ?? []).map((entry) => entry.url);
  }

  describe("#299: errors are scoped to the document that produced them", () => {
    it("a click to a clean page drops the previous page's console and network errors", async () => {
      const pageA = await navigate(`${baseUrl}/doc-identity-a.html`);
      expect(consoleTexts(pageA)).toContain("boom from page A");
      expect(networkUrls(pageA)).toContain(`${baseUrl}/doc-identity-a-missing.png`);

      const pageB = await click(await findIdByText("Go to page B"));
      expect(pageB.url).toBe(`${baseUrl}/doc-identity-b.html`);
      expect(pageB.title).toBe("Doc Identity Page B");
      // Page B produces no errors, so the response carries none at all.
      expect(pageB.errors).toBeUndefined();

      // The monitoring buffers were reset too, not just the summary.
      const consoleMessages = harness.pageManager.getConsoleMessages();
      expect(consoleMessages.map((message) => message.text)).not.toContain("boom from page A");
    });

    it("errors the new page produces while loading survive the reset", async () => {
      await navigate(`${baseUrl}/doc-identity-a.html`);

      const pageC = await click(await findIdByText("Go to page C"));
      expect(pageC.url).toBe(`${baseUrl}/doc-identity-c.html`);

      const texts = consoleTexts(pageC);
      expect(texts).toContain("boom from page C head");
      expect(texts).toContain("boom from page C body");
      expect(texts).not.toContain("boom from page A");

      // The image 404 belongs to the load event, but poll the buffer anyway
      // rather than assume the response event beat the render.
      await pollUntil(() =>
        harness.pageManager
          .getNetworkErrors()
          .some((entry) => entry.url === `${baseUrl}/doc-identity-c-missing.png`),
      );
      const networkErrorUrls = harness.pageManager.getNetworkErrors().map((entry) => entry.url);
      expect(networkErrorUrls).not.toContain(`${baseUrl}/doc-identity-a-missing.png`);
    });

    it("navigating to a 404 document still reports the document's own 404", async () => {
      // The navigation response can arrive before the commit that resets the
      // buffers; it must be kept because it belongs to the new document.
      const missing = await navigate(`${baseUrl}/doc-identity-does-not-exist.html`);
      expect(networkUrls(missing)).toContain(`${baseUrl}/doc-identity-does-not-exist.html`);
    });
  });

  describe("#299: dom- IDs are scoped to the document that produced them", () => {
    it("a dom- ID from page A does not resolve on page B even when B matches the selector", async () => {
      await navigate(`${baseUrl}/doc-identity-a.html`);
      // "main a" matches the first link on page A ("Go to page B") and, after
      // the navigation, the first link on page B ("Back to page A").
      const domId = await findDomId("main a");

      const pageB = await click(domId);
      expect(pageB.url).toBe(`${baseUrl}/doc-identity-b.html`);

      const staleClick = await harness.callTool("charlotte_click", { element_id: domId });
      expect(staleClick.isError).toBe(true);
      const payload = parseToolJson<ErrorPayload>(staleClick);
      expect(payload.error.code).toBe("ELEMENT_NOT_FOUND");
      // The stale ID must not have clicked page B's link back to A.
      expect(harness.pageManager.getActivePage().url()).toBe(`${baseUrl}/doc-identity-b.html`);
    });

    it("a page-initiated navigation between tool calls is caught at resolution, before any render", async () => {
      // Every Charlotte tool that renders prunes stale dom- IDs first, so this
      // is the only path to resolveElement's replaced-document branch: the page
      // navigates itself and the very next call resolves the old ID. The test
      // triggers the navigation through page JS (not a Charlotte tool) and
      // waits on the commit, so the window is forced rather than timed.
      await navigate(`${baseUrl}/doc-identity-self-nav.html`);
      // "main a" matches "Go to page B" here and "Back to page A" on page B.
      const domId = await findDomId("main a");
      const documentBefore = harness.pageManager.getDocumentKey();

      const page = harness.pageManager.getActivePage();
      await page.evaluate(() => (window as unknown as { navigateSelf: () => void }).navigateSelf());

      const pageBUrl = `${baseUrl}/doc-identity-b.html`;
      await pollUntil(
        async () => {
          const documentNow = harness.pageManager.getDocumentKey();
          if (!documentNow || documentNow.generation === documentBefore!.generation) return false;
          if (page.url() !== pageBUrl) return false;
          // Page B is fully parsed, so "main a" would match there: a re-run of
          // the selector against the new document would find (and click) it.
          return page.evaluate(() => document.readyState === "complete").catch(() => false);
        },
        { message: "page-initiated navigation to page B never committed" },
      );

      const staleClick = await harness.callTool("charlotte_click", { element_id: domId });
      expect(staleClick.isError, JSON.stringify(staleClick.content)).toBe(true);
      const payload = parseToolJson<ErrorPayload>(staleClick);
      expect(payload.error.code).toBe("ELEMENT_NOT_FOUND");
      expect(payload.error.suggestion).toContain("replaced by a new document");
      expect(payload.error.suggestion).toContain(
        "Re-run charlotte_find with the selector 'main a'",
      );
      // The stale ID must not have clicked page B's link back to A.
      expect(page.url()).toBe(pageBUrl);
    });

    it("charlotte_reload invalidates dom- IDs", async () => {
      await navigate(`${baseUrl}/doc-identity-b.html`);
      const domId = await findDomId("main a");

      const reloadResult = await harness.callTool("charlotte_reload", {});
      expect(reloadResult.isError).toBeFalsy();

      const staleClick = await harness.callTool("charlotte_click", { element_id: domId });
      expect(staleClick.isError).toBe(true);
      expect(parseToolJson<ErrorPayload>(staleClick).error.code).toBe("ELEMENT_NOT_FOUND");
      expect(harness.pageManager.getActivePage().url()).toBe(`${baseUrl}/doc-identity-b.html`);
    });

    it("a navigation in another tab does not invalidate this tab's dom- IDs", async () => {
      await navigate(`${baseUrl}/doc-identity-a.html`);
      const originalTabId = harness.pageManager.getActiveTabId();
      const domId = await findDomId("main a");

      // The new tab commits its own documents while the first tab is untouched.
      const openResult = await harness.callTool("charlotte_tab_open", {
        url: `${baseUrl}/doc-identity-b.html`,
      });
      expect(openResult.isError).toBeFalsy();
      const newTabId = harness.pageManager.getActiveTabId();
      expect(newTabId).not.toBe(originalTabId);

      await harness.callTool("charlotte_tab_switch", { tab_id: originalTabId });
      const clicked = await click(domId);
      expect(clicked.url).toBe(`${baseUrl}/doc-identity-b.html`);

      await harness.callTool("charlotte_tab_close", { tab_id: newTabId });
    });
  });

  describe("#299: a dom- ID from another tab is not on the active page", () => {
    // Both tabs load the same counter page, so tab 1's selector also matches
    // tab 2's button. Re-running it against the active tab would click the
    // wrong tab's button, which is exactly what must not happen.
    const counterPage = () => `${baseUrl}/doc-identity-counter.html`;

    async function readClickCount(page: ReturnType<McpHarness["pageManager"]["getActivePage"]>) {
      return page.evaluate(() => (window as unknown as { clickCount?: number }).clickCount ?? 0);
    }

    async function openSecondTab(): Promise<{
      firstTabId: string;
      secondTabId: string;
      domId: string;
      firstPage: ReturnType<McpHarness["pageManager"]["getActivePage"]>;
      secondPage: ReturnType<McpHarness["pageManager"]["getActivePage"]>;
    }> {
      await navigate(counterPage());
      const firstTabId = harness.pageManager.getActiveTabId();
      const firstPage = harness.pageManager.getActivePage();
      const domId = await findDomId("button");

      const openResult = await harness.callTool("charlotte_tab_open", { url: counterPage() });
      expect(openResult.isError, JSON.stringify(openResult.content)).toBeFalsy();
      const secondTabId = harness.pageManager.getActiveTabId();
      expect(secondTabId).not.toBe(firstTabId);
      const secondPage = harness.pageManager.getActivePage();
      return { firstTabId, secondTabId, domId, firstPage, secondPage };
    }

    it("refuses tab 1's dom- ID while tab 2 is active, then resolves it after switching back", async () => {
      const { firstTabId, secondTabId, domId, firstPage, secondPage } = await openSecondTab();
      try {
        const crossTabClick = await harness.callTool("charlotte_click", { element_id: domId });
        expect(crossTabClick.isError, JSON.stringify(crossTabClick.content)).toBe(true);
        const payload = parseToolJson<ErrorPayload>(crossTabClick);
        expect(payload.error.code).toBe("ELEMENT_NOT_FOUND");
        expect(payload.error.suggestion).toContain(firstTabId);
        expect(payload.error.suggestion).toContain("charlotte_tab_switch");
        expect(await readClickCount(secondPage)).toBe(0);
        expect(await readClickCount(firstPage)).toBe(0);

        // Not pruned: back on tab 1, the same ID resolves to tab 1's button.
        const switchResult = await harness.callTool("charlotte_tab_switch", {
          tab_id: firstTabId,
        });
        expect(switchResult.isError).toBeFalsy();
        await click(domId);
        expect(await readClickCount(firstPage)).toBe(1);
        expect(await readClickCount(secondPage)).toBe(0);
      } finally {
        await harness.callTool("charlotte_tab_close", { tab_id: secondTabId });
        await harness.callTool("charlotte_tab_switch", { tab_id: firstTabId });
      }
    });

    it("charlotte_wait_for does not report tab 1's dom- ID as existing on tab 2", async () => {
      const { firstTabId, secondTabId, domId } = await openSecondTab();
      try {
        const waitResult = await harness.callTool("charlotte_wait_for", {
          element_id: domId,
          state: "exists",
          timeout: 500,
        });
        expect(waitResult.isError, JSON.stringify(waitResult.content)).toBe(true);
        expect(parseToolJson<ErrorPayload>(waitResult).error.code).toBe("TIMEOUT");
      } finally {
        await harness.callTool("charlotte_tab_close", { tab_id: secondTabId });
        await harness.callTool("charlotte_tab_switch", { tab_id: firstTabId });
      }
    });
  });

  describe("#300: any new document gets the collapsed navigation delta", () => {
    it("a query-only full page load (?p=1 → ?p=2) collapses", async () => {
      await navigate(`${baseUrl}/doc-identity-paged.html?p=1`);
      await harness.callTool("charlotte_observe", { detail: "summary" });

      const pageTwo = await click(await findIdByText("More"));
      expect(pageTwo.url).toBe(`${baseUrl}/doc-identity-paged.html?p=2`);
      expect(pageTwo.delta).toBeDefined();
      expect(pageTwo.delta!.summary).toContain(COLLAPSED_MARKER);
      expect(
        pageTwo.delta!.changes.filter(
          (change) =>
            change.type === "added" || change.type === "removed" || change.type === "moved",
        ),
      ).toHaveLength(0);
    });

    it("a form POST that reloads the same URL collapses", async () => {
      // The static fixture server only answers GET, so serve this one page
      // from a tiny server that accepts the form's POST at the same URL.
      const template = await fs.readFile(
        path.join(FIXTURES, "doc-identity-post-self.html"),
        "utf8",
      );
      let submissionCount = 0;
      const postServer = http.createServer((request, response) => {
        if (request.method === "POST") submissionCount++;
        request.resume();
        request.on("end", () => {
          response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          response.end(template.replace("__STATUS__", `Submitted ${submissionCount} times`));
        });
      });
      await new Promise<void>((resolve) => postServer.listen(0, "127.0.0.1", resolve));
      try {
        const port = (postServer.address() as AddressInfo).port;
        const formUrl = `http://127.0.0.1:${port}/comments`;
        await navigate(formUrl);

        const submitted = await click(await findIdByText("Send comment"));
        expect(submissionCount).toBe(1);
        expect(submitted.url).toBe(formUrl);
        expect(submitted.delta).toBeDefined();
        expect(submitted.delta!.summary).toContain(COLLAPSED_MARKER);
        // Same URL and title, so the collapsed delta reports no property
        // changes (no url entry from the URL to itself).
        expect(submitted.delta!.changes).toEqual([]);
      } finally {
        postServer.closeAllConnections();
        await new Promise<void>((resolve) => postServer.close(() => resolve()));
      }
    });
  });

  describe("same-document changes keep the element diff and the document's state", () => {
    const sameDocumentPage = () => `${baseUrl}/doc-identity-same-document.html`;
    const mainPageError = "boom from the same-document page";

    function expectElementDiff(response: PageResponse): void {
      expect(response.delta).toBeDefined();
      expect(response.delta!.summary).not.toContain(COLLAPSED_MARKER);
      expect(response.delta!.changes.length).toBeGreaterThan(0);
    }

    it("pushState", async () => {
      await navigate(sameDocumentPage());
      const domId = await findDomId("#mutate");

      const pushed = await click(await findIdByText("Push state"));
      expect(pushed.url).toBe(`${sameDocumentPage()}?view=pushed`);
      expectElementDiff(pushed);
      expect(consoleTexts(pushed)).toContain(mainPageError);

      // Same document, so the dom- ID still resolves.
      const mutated = await click(domId);
      expectElementDiff(mutated);
    });

    it("hash change", async () => {
      await navigate(sameDocumentPage());
      const hashed = await click(await findIdByText("Jump to details"));
      expect(hashed.url).toBe(`${sameDocumentPage()}#details`);
      expectElementDiff(hashed);
      expect(consoleTexts(hashed)).toContain(mainPageError);
    });

    it("DOM-only mutation", async () => {
      await navigate(sameDocumentPage());
      const mutated = await click(await findIdByText("Mutate DOM"));
      expectElementDiff(mutated);
      expect(consoleTexts(mutated)).toContain(mainPageError);
    });

    it("an iframe navigation does not reset the main document", async () => {
      await navigate(sameDocumentPage());
      const domId = await findDomId("#mutate");

      const framed = await click(await findIdByText("Navigate frame"));
      expect(framed.url).toBe(sameDocumentPage());
      expectElementDiff(framed);
      expect(consoleTexts(framed)).toContain(mainPageError);

      // Still the same main document: the dom- ID keeps working.
      const mutated = await click(domId);
      expectElementDiff(mutated);
    });
  });
});
