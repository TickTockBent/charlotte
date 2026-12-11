/**
 * The fallback for a tab without document tracking (#299, #300): when
 * Puppeteer's primary CDP session (`page._client()`) is unavailable, the
 * generation only advances on Charlotte's navigation tools, and
 * renderAfterAction falls back to the URL-shape comparison it used before
 * #300. A tracked tab never consults the URL.
 */
import { EventEmitter } from "node:events";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Page } from "puppeteer";
import { PageManager } from "../../../src/browser/page-manager.js";
import type { BrowserManager } from "../../../src/browser/browser-manager.js";
import { ElementIdGenerator } from "../../../src/renderer/element-id-generator.js";
import type { RendererPipeline } from "../../../src/renderer/renderer-pipeline.js";
import { SnapshotStore } from "../../../src/state/snapshot-store.js";
import { createDefaultConfig } from "../../../src/types/config.js";
import type { SessionContext } from "../../../src/core/types.js";
import type { PageRepresentation } from "../../../src/types/page-representation.js";
import { renderActivePage, renderAfterAction } from "../../../src/core/tool-helpers.js";
import { logger } from "../../../src/utils/logger.js";

const COLLAPSED_MARKER = "page replaced; element-level diff omitted";

function createRepresentation(url: string, buttonLabel: string): PageRepresentation {
  return {
    url,
    title: "Fallback Page",
    viewport: { width: 1440, height: 900 },
    snapshot_id: 0,
    timestamp: new Date().toISOString(),
    structure: { landmarks: [], headings: [], content_summary: "" },
    interactive: [
      {
        id: `btn-${buttonLabel}`,
        type: "button",
        label: buttonLabel,
        bounds: { x: 0, y: 0, w: 10, h: 10 },
        state: { enabled: true, visible: true },
      },
    ],
    forms: [],
    errors: { console: [], network: [] },
  };
}

interface FallbackHarness {
  deps: SessionContext;
  primaryClient: EventEmitter;
  /** The representation the next render returns. */
  setNextRender(url: string, buttonLabel: string): void;
}

async function createHarness({ withClient }: { withClient: boolean }): Promise<FallbackHarness> {
  const tabTargetClient = new EventEmitter();
  const primaryClient = Object.assign(new EventEmitter(), {
    parentSession: () => tabTargetClient,
  });
  const fakePage: Record<string, unknown> = {
    evaluateOnNewDocument: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    removeAllListeners: vi.fn(),
    mainFrame: vi.fn(),
    url: () => "about:blank",
    viewport: () => null,
  };
  if (withClient) fakePage._client = () => primaryClient;

  const pageManager = new PageManager();
  await pageManager.openTab({
    newPage: vi.fn().mockResolvedValue(fakePage as unknown as Page),
  } as unknown as BrowserManager);

  let nextRepresentation = createRepresentation("https://example.com/a", "First");
  const rendererPipeline = {
    render: vi.fn(async () => structuredClone(nextRepresentation)),
  } as unknown as RendererPipeline;

  const deps = {
    pageManager,
    rendererPipeline,
    elementIdGenerator: new ElementIdGenerator(),
    snapshotStore: new SnapshotStore(),
    config: createDefaultConfig(),
  } as unknown as SessionContext;

  return {
    deps,
    primaryClient,
    setNextRender(url, buttonLabel) {
      nextRepresentation = createRepresentation(url, buttonLabel);
    },
  };
}

beforeEach(() => {
  // The untracked tab logs a warning by design; keep test output quiet.
  vi.spyOn(logger, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("untracked tab: renderAfterAction falls back to the URL shape", () => {
  it("collapses the delta when an action changes the path", async () => {
    const harness = await createHarness({ withClient: false });
    harness.setNextRender("https://example.com/a", "First");
    await renderActivePage(harness.deps, { source: "action" });

    harness.setNextRender("https://example.com/b", "Second");
    const afterClick = await renderAfterAction(harness.deps);

    expect(afterClick.delta!.summary).toContain(COLLAPSED_MARKER);
  });

  it("keeps the element-level diff for a query-only change (the pre-#300 behavior)", async () => {
    const harness = await createHarness({ withClient: false });
    harness.setNextRender("https://example.com/list?p=1", "First");
    await renderActivePage(harness.deps, { source: "action" });

    harness.setNextRender("https://example.com/list?p=2", "Second");
    const afterClick = await renderAfterAction(harness.deps);

    expect(afterClick.delta!.summary).not.toContain(COLLAPSED_MARKER);
    expect(afterClick.delta!.changes.length).toBeGreaterThan(0);
  });

  it("collapses when a navigation tool advanced the generation, even at the same URL", async () => {
    const harness = await createHarness({ withClient: false });
    harness.setNextRender("https://example.com/a", "First");
    await renderActivePage(harness.deps, { source: "action" });

    harness.deps.pageManager.advanceDocumentIfUntracked();
    harness.setNextRender("https://example.com/a", "Second");
    const afterAction = await renderAfterAction(harness.deps);

    expect(afterAction.delta!.summary).toContain(COLLAPSED_MARKER);
  });

  it("a navigation tool's advance invalidates dom- IDs from the previous document", async () => {
    const harness = await createHarness({ withClient: false });
    const documentKey = harness.deps.pageManager.getDocumentKey();
    harness.deps.elementIdGenerator.registerDomQueryId("dom-abc123", {
      backendDOMNodeId: 42,
      frameId: null,
      selector: "button",
      matchIndex: 0,
      documentKey,
    });

    harness.deps.pageManager.advanceDocumentIfUntracked();
    await renderActivePage(harness.deps, { source: "action" });

    expect(harness.deps.elementIdGenerator.getDomQueryRegistration("dom-abc123")).toBeNull();
    expect(harness.deps.elementIdGenerator.resolveId("dom-abc123")).toBeNull();
  });
});

describe("tracked tab: the commit signal decides, never the URL", () => {
  it("keeps the element-level diff for a path change with no commit", async () => {
    const harness = await createHarness({ withClient: true });
    expect(harness.deps.pageManager.isDocumentTrackingActive()).toBe(true);
    harness.setNextRender("https://example.com/a", "First");
    await renderActivePage(harness.deps, { source: "action" });

    // e.g. pushState to a new path: same document, different path.
    harness.setNextRender("https://example.com/b", "Second");
    const afterClick = await renderAfterAction(harness.deps);

    expect(afterClick.delta!.summary).not.toContain(COLLAPSED_MARKER);
  });

  it("collapses for a query-only change when a main-frame commit happened", async () => {
    const harness = await createHarness({ withClient: true });
    harness.setNextRender("https://example.com/list?p=1", "First");
    await renderActivePage(harness.deps, { source: "action" });

    harness.primaryClient.emit("Page.frameNavigated", {
      frame: { id: "main-frame", loaderId: "loader-2" },
    });
    harness.setNextRender("https://example.com/list?p=2", "Second");
    const afterClick = await renderAfterAction(harness.deps);

    expect(afterClick.delta!.summary).toContain(COLLAPSED_MARKER);
  });
});
