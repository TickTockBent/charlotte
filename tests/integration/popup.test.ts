import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import * as http from "node:http";
import * as path from "node:path";
import * as os from "node:os";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { BrowserManager } from "../../src/browser/browser-manager.js";
import { resolveTestNoSandbox } from "../helpers/sandbox-env.js";
import { PageManager } from "../../src/browser/page-manager.js";
import { CDPSessionManager } from "../../src/browser/cdp-session.js";
import { RendererPipeline } from "../../src/renderer/renderer-pipeline.js";
import { ElementIdGenerator } from "../../src/renderer/element-id-generator.js";
import { SnapshotStore } from "../../src/state/snapshot-store.js";
import { ArtifactStore } from "../../src/state/artifact-store.js";
import { createDefaultConfig } from "../../src/types/config.js";
import type { ToolDependencies } from "../../src/core/tool-helpers.js";
import { renderActivePage } from "../../src/core/tool-helpers.js";
import { waitForPossibleNavigation } from "../../src/core/interaction.js";
import { pollUntil } from "../helpers/poll.js";

const FIXTURES_DIR = path.resolve(import.meta.dirname, "../fixtures/pages");

describe("Popup tab capture", () => {
  let browserManager: BrowserManager;
  let pageManager: PageManager;
  let cdpSessionManager: CDPSessionManager;
  let elementIdGenerator: ElementIdGenerator;
  let rendererPipeline: RendererPipeline;
  let deps: ToolDependencies;
  let server: http.Server;
  let baseUrl: string;
  let artifactDirectory: string;

  beforeAll(async () => {
    // HTTP server required — target="_blank" doesn't work with file:// URLs
    server = http.createServer((req, res) => {
      const requestedPath = req.url === "/" ? "/popup.html" : req.url!;
      const filePath = path.join(FIXTURES_DIR, requestedPath);
      try {
        const content = fs.readFileSync(filePath, "utf-8");
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(content);
      } catch {
        res.writeHead(404);
        res.end("Not found");
      }
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    browserManager = new BrowserManager(undefined, { noSandbox: resolveTestNoSandbox() });
    await browserManager.launch();
    pageManager = new PageManager();
    await pageManager.openTab(browserManager);
    cdpSessionManager = new CDPSessionManager();
    elementIdGenerator = new ElementIdGenerator();
    rendererPipeline = new RendererPipeline(cdpSessionManager, elementIdGenerator);
    const config = createDefaultConfig();
    artifactDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), "charlotte-popup-test-"));
    const artifactStore = new ArtifactStore(artifactDirectory);
    await artifactStore.initialize();
    deps = {
      browserManager,
      pageManager,
      cdpSessionManager,
      rendererPipeline,
      elementIdGenerator,
      snapshotStore: new SnapshotStore(config.snapshotDepth),
      artifactStore,
      config,
    };
  });

  afterAll(async () => {
    await browserManager.close();
    server.close();
    await fsp.rm(artifactDirectory, { recursive: true, force: true }).catch(() => {});
  });

  beforeEach(async () => {
    // Navigate to the popup fixture and drain any stale new-tab events
    const page = pageManager.getActivePage();
    await page.goto(`${baseUrl}/popup.html`, { waitUntil: "load" });
    pageManager.consumeNewTabs();
  });

  it("captures target=_blank link clicks as new tabs", async () => {
    const page = pageManager.getActivePage();

    // Use evaluate to click — Puppeteer's page.click on target="_blank" links
    // waits for a navigation event that never fires on the current page
    const baselineTabCount = (await pageManager.listTabs()).length;
    await page.evaluate(() => {
      document.getElementById("blank-link")!.click();
    });
    // Poll on tab count (non-draining) until the popup tab is registered.
    await pollUntil(async () => (await pageManager.listTabs()).length > baselineTabCount, {
      message: "popup tab was never registered",
    });

    const newTabs = pageManager.consumeNewTabs();
    expect(newTabs.length).toBe(1);

    const tabs = await pageManager.listTabs();
    const popupTab = tabs.find((t) => t.id === newTabs[0]);
    expect(popupTab).toBeDefined();
    expect(popupTab!.url).toContain("/simple.html");
  });

  it("captures window.open() popups as new tabs", async () => {
    const page = pageManager.getActivePage();

    // Use evaluate to trigger window.open — page.click("#window-open") hangs
    // because Puppeteer waits for navigation that never happens on the current page
    const baselineTabCount = (await pageManager.listTabs()).length;
    await page.evaluate(() => {
      document.getElementById("window-open")!.click();
    });
    await pollUntil(async () => (await pageManager.listTabs()).length > baselineTabCount, {
      message: "window.open popup tab was never registered",
    });

    const newTabs = pageManager.consumeNewTabs();
    expect(newTabs.length).toBe(1);

    const tabs = await pageManager.listTabs();
    const popupTab = tabs.find((t) => t.id === newTabs[0]);
    expect(popupTab).toBeDefined();
    expect(popupTab!.url).toContain("/simple.html");
  });

  it("surfaces opened_tabs in renderActivePage response", async () => {
    const page = pageManager.getActivePage();

    // Use evaluate to click — page.click on target="_blank" links hangs
    const baselineTabCount = (await pageManager.listTabs()).length;
    await page.evaluate(() => {
      document.getElementById("blank-link")!.click();
    });
    await pollUntil(async () => (await pageManager.listTabs()).length > baselineTabCount, {
      message: "opened tab was never registered",
    });

    // Render should include opened_tabs (drains the queue)
    const representation = await renderActivePage(deps, { source: "action" });
    expect(representation.opened_tabs).toBeDefined();
    expect(representation.opened_tabs!.length).toBe(1);

    // Subsequent render should NOT include opened_tabs (single-consumption)
    const representation2 = await renderActivePage(deps, { source: "action" });
    expect(representation2.opened_tabs).toBeUndefined();
  });

  it("does not report opened_tabs for same-tab navigation", async () => {
    const page = pageManager.getActivePage();

    // Click through evaluate, like the tests above: by now earlier tests have
    // opened popups, so this tab is in the background, where Puppeteer's
    // page.click never resolves. That used to go unnoticed because
    // waitForPossibleNavigation abandoned any action after 500 ms (#323), so
    // this test passed without the link ever being clicked.
    await waitForPossibleNavigation(page, async () => {
      await page.evaluate(() => {
        document.getElementById("same-tab-link")!.click();
      });
    });

    expect(page.url()).toContain("/simple.html");
    const newTabs = pageManager.consumeNewTabs();
    expect(newTabs.length).toBe(0);
  });

  it("auto-cleans tabs when page closes itself", async () => {
    const page = pageManager.getActivePage();

    // Open a popup via window.open and capture a reference
    const baselineTabCount = (await pageManager.listTabs()).length;
    await page.evaluate(() => {
      (window as unknown as Record<string, unknown>)._popup = window.open("about:blank", "_blank");
    });
    await pollUntil(async () => (await pageManager.listTabs()).length > baselineTabCount, {
      message: "popup tab was never registered",
    });

    const newTabs = pageManager.consumeNewTabs();
    expect(newTabs.length).toBe(1);
    const popupTabId = newTabs[0];

    const tabsBefore = await pageManager.listTabs();
    const popupTabExists = tabsBefore.some((t) => t.id === popupTabId);
    expect(popupTabExists).toBe(true);

    // Close the popup from the opener
    await page.evaluate(() => {
      ((window as unknown as Record<string, unknown>)._popup as Window).close();
    });

    // Tab should be auto-removed once the close event is processed
    await pollUntil(async () => !(await pageManager.listTabs()).some((t) => t.id === popupTabId), {
      message: "popup tab was not auto-removed after close",
    });
  });
});
