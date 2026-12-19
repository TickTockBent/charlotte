import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "puppeteer";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { setupHttpHarness, type HttpHarness } from "../helpers/http-harness.js";
import { parseToolJson } from "../helpers/mcp-harness.js";
import { pollUntil } from "../helpers/poll.js";

/**
 * Over HTTP, Charlotte only opens network URLs.
 *
 * A remote client must not be able to read the server's files or the
 * browser's internal pages. `charlotte_navigate` and `charlotte_tab_open`
 * therefore refuse every URL that is not http(s), `data:` or `about:blank`,
 * before any browser activity, and `charlotte_dev_serve` (which serves a server
 * directory) is refused outright.
 *
 * The second half pins the browser's side of the boundary: a page Charlotte
 * did open (an http page, `about:blank`, a `data:` page) must not be able to
 * pull a `file:` or `chrome:` document into a tab by any renderer-initiated
 * route. Chromium refuses all of them today; each test waits for the refusal
 * signal (a "Not allowed to load local resource" console message, or a failed
 * navigation) so it cannot pass without the attempt having been made, then
 * checks that no tab shows the document and observe returns none of its text.
 */

const FIXTURES_DIR = path.resolve(import.meta.dirname, "../fixtures/pages");
const SECRET_MARKER = "server-local-secret-5e0c9b";
const REFUSED_URLS = [
  "file:///etc/hostname",
  "chrome://version",
  "view-source:file:///etc/hostname",
];

interface ToolErrorPayload {
  error: { code: string; message: string; suggestion?: string };
}

function errorPayload(result: CallToolResult): ToolErrorPayload {
  expect(result.isError).toBe(true);
  return parseToolJson<ToolErrorPayload>(result);
}

function resultText(result: CallToolResult): string {
  return JSON.stringify(result.content ?? []);
}

/** URL schemes a document in a Charlotte-managed tab may have over HTTP. */
function isNetworkDocumentUrl(url: string): boolean {
  return (
    url.startsWith("http://") ||
    url.startsWith("https://") ||
    url.startsWith("data:") ||
    url === "about:blank" ||
    // Chromium's own error page for a failed navigation (e.g. an unsafe redirect).
    url.startsWith("chrome-error://chromewebdata/")
  );
}

async function historyUrls(page: Page): Promise<string[]> {
  const session = await page.createCDPSession();
  try {
    const history = (await session.send("Page.getNavigationHistory")) as {
      entries: Array<{ url: string }>;
    };
    return history.entries.map((entry) => entry.url);
  } finally {
    await session.detach().catch(() => {});
  }
}

describe("HTTP mode refuses non-network URLs (guard on, no private carve-outs)", () => {
  let harness: HttpHarness;

  beforeAll(async () => {
    harness = await setupHttpHarness({ profile: "browse", navigationGuardAllowlist: [] });
  });

  afterAll(async () => {
    await harness?.teardown();
  });

  for (const refusedUrl of [...REFUSED_URLS, "about:version", "javascript:void(0)"]) {
    it(`charlotte_navigate refuses ${refusedUrl} without loading it`, async () => {
      const activePage = harness.pageManager.getActivePage();
      const urlBefore = activePage.url();

      const result = await harness.callTool("charlotte_navigate", {
        url: refusedUrl,
        detail: "full",
      });

      const payload = errorPayload(result);
      expect(payload.error.code).toBe("INVALID_ARGUMENT");
      expect(payload.error.message).toContain("remote (HTTP) mode");
      expect(resultText(result)).not.toContain("/etc/hostname");
      expect(harness.pageManager.getActivePage().url()).toBe(urlBefore);
    });

    it(`charlotte_tab_open refuses ${refusedUrl} without opening a tab`, async () => {
      const tabCountBefore = (await harness.pageManager.listTabs()).length;

      const result = await harness.callTool("charlotte_tab_open", { url: refusedUrl });

      const payload = errorPayload(result);
      expect(payload.error.code).toBe("INVALID_ARGUMENT");
      expect(resultText(result)).not.toContain("/etc/hostname");
      expect((await harness.pageManager.listTabs()).length).toBe(tabCountBefore);
    });
  }

  it("refuses an unparseable URL with INVALID_ARGUMENT", async () => {
    const result = await harness.callTool("charlotte_navigate", { url: "not a url" });
    expect(errorPayload(result).error.code).toBe("INVALID_ARGUMENT");
  });

  it("still opens about:blank and data: URLs", async () => {
    const blank = await harness.callTool("charlotte_navigate", { url: "about:blank" });
    expect(blank.isError).toBeFalsy();

    const dataPage = await harness.callTool("charlotte_navigate", {
      url: "data:text/html,<title>inline</title><h1>Inline page</h1>",
      detail: "full",
    });
    expect(dataPage.isError).toBeFalsy();
    expect(resultText(dataPage)).toContain("Inline page");

    const blankTab = await harness.callTool("charlotte_tab_open", {});
    expect(blankTab.isError).toBeFalsy();
  });

  it("leaves no non-network entry in history for back/forward/reload to revisit", async () => {
    for (const tab of await harness.pageManager.listTabs()) {
      await harness.callTool("charlotte_tab_switch", { tab_id: tab.id });
      const urls = await historyUrls(harness.pageManager.getActivePage());
      expect(urls.filter((url) => !isNetworkDocumentUrl(url))).toEqual([]);
    }
  });
});

describe("HTTP mode refuses charlotte_dev_serve", () => {
  let harness: HttpHarness;

  beforeAll(async () => {
    harness = await setupHttpHarness({ profile: "develop", navigationGuardAllowlist: [] });
  });

  afterAll(async () => {
    await harness?.teardown();
  });

  it("refuses with INVALID_ARGUMENT, serves nothing and echoes no server path", async () => {
    const urlBefore = harness.pageManager.getActivePage().url();

    const result = await harness.callTool("charlotte_dev_serve", {
      path: FIXTURES_DIR,
      watch: false,
    });

    const payload = errorPayload(result);
    expect(payload.error.code).toBe("INVALID_ARGUMENT");
    expect(payload.error.message).toContain("remote (HTTP) mode");
    expect(resultText(result)).not.toContain(FIXTURES_DIR);
    expect(harness.ctx.devModeState?.isServing()).toBe(false);
    expect(harness.pageManager.getActivePage().url()).toBe(urlBefore);
  });

  it("refuses a path that does not exist the same way, without probing the filesystem", async () => {
    const result = await harness.callTool("charlotte_dev_serve", {
      path: "/definitely/not/a/real/dir",
    });
    const payload = errorPayload(result);
    expect(payload.error.code).toBe("INVALID_ARGUMENT");
    expect(payload.error.message).not.toContain("does not exist");
  });
});

describe("HTTP mode: pages cannot reach file: or chrome: documents themselves", () => {
  let harness: HttpHarness;
  let originServer: http.Server;
  let origin = "";
  let secretDirectory = "";
  let secretFileUrl = "";
  const recentConsoleText: string[] = [];

  const pageBodies: Record<string, () => string> = {
    "/plain": () => "<p>plain</p>",
    "/link-file": () => `<a id="go" href="${secretFileUrl}">go</a>`,
    "/link-file-blank": () => `<a id="go" target="_blank" href="${secretFileUrl}">go</a>`,
    "/link-chrome": () => '<a id="go" href="chrome://version">go</a>',
    "/form-file": () =>
      `<form action="${secretFileUrl}" method="get"><button id="go" type="submit">go</button></form>`,
    "/iframe-file": () => `<iframe src="${secretFileUrl}"></iframe>`,
    "/iframe-chrome": () => '<iframe src="chrome://version"></iframe>',
    "/meta-file": () => `<meta http-equiv="refresh" content="0;url=${secretFileUrl}"><p>m</p>`,
    "/meta-chrome": () => '<meta http-equiv="refresh" content="0;url=chrome://version"><p>m</p>',
  };

  beforeAll(async () => {
    secretDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "charlotte-url-schemes-"));
    const secretFilePath = path.join(secretDirectory, "secret.txt");
    await fs.writeFile(secretFilePath, SECRET_MARKER);
    secretFileUrl = `file://${secretFilePath}`;

    originServer = http.createServer((request, response) => {
      const redirectTargets: Record<string, string> = {
        "/redirect-file": secretFileUrl,
        "/redirect-chrome": "chrome://version",
        "/redirect-view-source": `view-source:${secretFileUrl}`,
      };
      const redirectTarget = redirectTargets[request.url ?? ""];
      if (redirectTarget) {
        response.writeHead(302, { location: redirectTarget });
        response.end();
        return;
      }
      const body = pageBodies[request.url ?? ""];
      response.writeHead(body ? 200 : 404, { "content-type": "text/html" });
      response.end(`<html><body>${body ? body() : "not found"}</body></html>`);
    });
    await new Promise<void>((resolve) => originServer.listen(0, "127.0.0.1", () => resolve()));
    const address = originServer.address() as { port: number };
    origin = `http://127.0.0.1:${address.port}`;

    // The guard stays on; loopback is carved out only so the test origin is
    // reachable, as an operator would carve out an intranet range.
    harness = await setupHttpHarness({
      profile: "browse",
      navigationGuardAllowlist: ["127.0.0.0/8"],
    });
  });

  afterAll(async () => {
    await harness?.teardown();
    originServer?.closeAllConnections();
    await new Promise<void>((resolve) => originServer?.close(() => resolve()));
    await fs.rm(secretDirectory, { recursive: true, force: true }).catch(() => {});
  });

  /** Open `url` in the single managed tab and start collecting its console text. */
  async function openOrigin(url: string): Promise<Page> {
    for (const tab of (await harness.pageManager.listTabs()).slice(1)) {
      await harness.callTool("charlotte_tab_close", { tab_id: tab.id });
    }
    const opened = await harness.callTool("charlotte_navigate", { url });
    expect(opened.isError).toBeFalsy();
    const page = harness.pageManager.getActivePage();
    recentConsoleText.length = 0;
    page.removeAllListeners("console");
    page.on("console", (message) => recentConsoleText.push(message.text()));
    return page;
  }

  async function waitForLocalResourceRefusal(blockedUrlPrefix: string): Promise<void> {
    await pollUntil(
      () =>
        recentConsoleText.some(
          (text) =>
            text.includes("Not allowed to load local resource") && text.includes(blockedUrlPrefix),
        ),
      { timeout: 10000, message: `no local-resource refusal seen for ${blockedUrlPrefix}` },
    );
  }

  /** No managed tab shows a non-network document, and observe returns none of its text. */
  async function expectNoLocalDocumentReached(): Promise<void> {
    for (const tab of await harness.pageManager.listTabs()) {
      expect(isNetworkDocumentUrl(tab.url)).toBe(true);
    }
    for (const frame of harness.pageManager.getActivePage().frames()) {
      expect(frame.url().startsWith("file:")).toBe(false);
      expect(frame.url().startsWith("chrome:")).toBe(false);
    }
    const observed = await harness.callTool("charlotte_observe", { detail: "full" });
    expect(resultText(observed)).not.toContain(SECRET_MARKER);
    expect(resultText(observed)).not.toContain("Command Line");
  }

  const clickVectors = [
    { label: "a link click to file:", route: "/link-file", refused: "file:" },
    { label: "a target=_blank link to file:", route: "/link-file-blank", refused: "file:" },
    { label: "a link click to chrome://version", route: "/link-chrome", refused: "chrome:" },
    { label: "a form submit to file:", route: "/form-file", refused: "file:" },
  ];
  for (const vector of clickVectors) {
    it(`blocks ${vector.label}`, async () => {
      const page = await openOrigin(`${origin}${vector.route}`);
      await page.click("#go");
      await waitForLocalResourceRefusal(vector.refused);
      await expectNoLocalDocumentReached();
    });
  }

  const scriptVectors = [
    { label: "location.href = file:", script: "location.href = SECRET", refused: "file:" },
    {
      label: "location.href = chrome://version",
      script: 'location.href = "chrome://version"',
      refused: "chrome:",
    },
    {
      label: "location.href = view-source:file:",
      script: 'location.href = "view-source:" + SECRET',
      refused: "view-source:",
    },
    { label: "window.open(file:)", script: "window.open(SECRET)", refused: "file:" },
    {
      label: "window.open(chrome://version)",
      script: 'window.open("chrome://version")',
      refused: "chrome:",
    },
  ];
  for (const vector of scriptVectors) {
    it(`blocks ${vector.label} from an http page`, async () => {
      const page = await openOrigin(`${origin}/plain`);
      await page.evaluate(
        (script, secretUrl) => new Function("SECRET", script)(secretUrl),
        vector.script,
        secretFileUrl,
      );
      await waitForLocalResourceRefusal(vector.refused);
      await expectNoLocalDocumentReached();
    });
  }

  for (const vector of [
    { label: "an iframe of a file: URL", route: "/iframe-file", refused: "file:" },
    { label: "an iframe of chrome://version", route: "/iframe-chrome", refused: "chrome:" },
    { label: "a meta refresh to file:", route: "/meta-file", refused: "file:" },
    { label: "a meta refresh to chrome://version", route: "/meta-chrome", refused: "chrome:" },
  ]) {
    it(`blocks ${vector.label}`, async () => {
      harness.config.includeIframes = true;
      try {
        await openOrigin(`${origin}/plain`);
        await harness.pageManager.getActivePage().goto(`${origin}${vector.route}`);
        await waitForLocalResourceRefusal(vector.refused);
        await expectNoLocalDocumentReached();
      } finally {
        harness.config.includeIframes = false;
      }
    });
  }

  for (const route of ["/redirect-file", "/redirect-chrome", "/redirect-view-source"]) {
    it(`fails an HTTP 302 from ${route} without loading the target`, async () => {
      await openOrigin(`${origin}/plain`);
      const result = await harness.callTool("charlotte_navigate", {
        url: `${origin}${route}`,
        detail: "full",
      });
      expect(errorPayload(result).error.code).toBe("NAVIGATION_FAILED");
      expect(resultText(result)).not.toContain(SECRET_MARKER);
      await expectNoLocalDocumentReached();
    });
  }

  it("blocks location.href = file: from about:blank", async () => {
    const page = await openOrigin("about:blank");
    await page.evaluate((secretUrl) => {
      location.href = secretUrl;
    }, secretFileUrl);
    await waitForLocalResourceRefusal("file:");
    await expectNoLocalDocumentReached();
  });

  it("gives a data: page no way to read a file: URL (fetch, XHR, iframe, navigation)", async () => {
    harness.config.includeIframes = true;
    try {
      const page = await openOrigin("about:blank");
      const dataPageHtml =
        `<html><body><iframe src="${secretFileUrl}"></iframe><pre id="out">pending</pre>` +
        `<script>fetch(${JSON.stringify(secretFileUrl)}).then(r => r.text())` +
        `.then(t => { document.getElementById("out").textContent = "read:" + t; })` +
        `.catch(() => { document.getElementById("out").textContent = "fetch refused"; });` +
        `</script></body></html>`;
      await page.goto(`data:text/html,${encodeURIComponent(dataPageHtml)}`);
      await waitForLocalResourceRefusal("file:");
      await pollUntil(
        async () => (await page.$eval("#out", (element) => element.textContent)) !== "pending",
        { message: "data: page fetch never settled" },
      );
      expect(await page.$eval("#out", (element) => element.textContent)).toBe("fetch refused");

      const xhrOutcome = await page.evaluate((secretUrl) => {
        try {
          const request = new XMLHttpRequest();
          request.open("GET", secretUrl, false);
          request.send();
          return `read:${request.responseText}`;
        } catch {
          return "xhr refused";
        }
      }, secretFileUrl);
      expect(xhrOutcome).toBe("xhr refused");

      recentConsoleText.length = 0;
      await page.evaluate((secretUrl) => {
        location.href = secretUrl;
      }, secretFileUrl);
      await waitForLocalResourceRefusal("file:");
      await expectNoLocalDocumentReached();
    } finally {
      harness.config.includeIframes = false;
    }
  });

  it("an http page cannot fetch a file: URL", async () => {
    const page = await openOrigin(`${origin}/plain`);
    const fetchOutcome = await page.evaluate(async (secretUrl) => {
      try {
        return `read:${await (await fetch(secretUrl)).text()}`;
      } catch {
        return "fetch refused";
      }
    }, secretFileUrl);
    expect(fetchOutcome).toBe("fetch refused");
  });

  it("leaves no non-network entry in history after all of the above", async () => {
    for (const tab of await harness.pageManager.listTabs()) {
      await harness.callTool("charlotte_tab_switch", { tab_id: tab.id });
      const urls = await historyUrls(harness.pageManager.getActivePage());
      expect(urls.filter((url) => !isNetworkDocumentUrl(url))).toEqual([]);
    }
  });
});
