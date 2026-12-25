/**
 * #323: unit coverage for the control flow of waitForPossibleNavigation with a
 * fake page and fake timers. The real-browser behaviour is covered in
 * tests/integration/navigation-wait.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Page } from "puppeteer";
import { waitForPossibleNavigation } from "../../../src/core/interaction-helpers.js";

interface FakePage {
  page: Page;
  emitter: EventEmitter;
  waitForFunction: ReturnType<typeof vi.fn>;
}

function createFakePage(): FakePage {
  const emitter = new EventEmitter();
  const waitForFunction = vi.fn(async () => undefined);
  const page = {
    on: (eventName: string, handler: () => void) => emitter.on(eventName, handler),
    off: (eventName: string, handler: () => void) => emitter.off(eventName, handler),
    waitForFunction,
  } as unknown as Page;
  return { page, emitter, waitForFunction };
}

function delay(durationMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, durationMs));
}

describe("waitForPossibleNavigation (#323)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for an action that outlasts the detection window", async () => {
    const { page } = createFakePage();
    let actionFinished = false;
    let waitFinished = false;

    const waitPromise = waitForPossibleNavigation(page, async () => {
      await delay(2000);
      actionFinished = true;
    }).then(() => {
      waitFinished = true;
    });

    // Well past the old 500 ms + 50 ms cut-off: still waiting on the action.
    await vi.advanceTimersByTimeAsync(1500);
    expect(actionFinished).toBe(false);
    expect(waitFinished).toBe(false);

    await vi.advanceTimersByTimeAsync(2000);
    await waitPromise;
    expect(actionFinished).toBe(true);
  });

  it("rejects with the action's error when a slow action fails", async () => {
    const { page } = createFakePage();

    const waitPromise = waitForPossibleNavigation(page, async () => {
      await delay(800);
      throw new Error("typed text did not land");
    });
    const rejection = expect(waitPromise).rejects.toThrow("typed text did not land");

    await vi.advanceTimersByTimeAsync(800);
    await rejection;
  });

  it("returns as soon as a dialog opens, without waiting for the blocked action", async () => {
    const { page, emitter } = createFakePage();
    const neverSettlingAction = () => new Promise<void>(() => {});

    const waitPromise = waitForPossibleNavigation(page, neverSettlingAction);
    emitter.emit("dialog");

    await waitPromise;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not wait for a document load when nothing navigated", async () => {
    const { page, waitForFunction } = createFakePage();

    const waitPromise = waitForPossibleNavigation(page, async () => {});
    await vi.advanceTimersByTimeAsync(600);
    await waitPromise;

    expect(waitForFunction).not.toHaveBeenCalled();
  });

  it("waits for the document to load when the action navigated", async () => {
    const { page, emitter, waitForFunction } = createFakePage();

    const waitPromise = waitForPossibleNavigation(page, async () => {
      emitter.emit("framenavigated");
    });
    // No detection-window wait is needed: the navigation was already seen.
    await vi.advanceTimersByTimeAsync(60);
    await waitPromise;

    expect(waitForFunction).toHaveBeenCalledTimes(1);
  });

  it("detects a navigation that commits shortly after the action finishes", async () => {
    const { page, emitter, waitForFunction } = createFakePage();

    const waitPromise = waitForPossibleNavigation(page, async () => {
      // A long action: the detection window must be measured from its end.
      await delay(3000);
    });
    await vi.advanceTimersByTimeAsync(3000);
    await vi.advanceTimersByTimeAsync(200);
    emitter.emit("framenavigated");
    await vi.advanceTimersByTimeAsync(60);
    await waitPromise;

    expect(waitForFunction).toHaveBeenCalledTimes(1);
  });

  it("removes its listeners and clears its timers when it finishes early", async () => {
    const { page, emitter } = createFakePage();

    const waitPromise = waitForPossibleNavigation(page, async () => {
      emitter.emit("framenavigated");
    });
    await vi.advanceTimersByTimeAsync(60);
    await waitPromise;

    expect(emitter.listenerCount("framenavigated")).toBe(0);
    expect(emitter.listenerCount("dialog")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("removes its listeners when the action throws", async () => {
    const { page, emitter } = createFakePage();

    await expect(
      waitForPossibleNavigation(page, async () => {
        throw new Error("click failed");
      }),
    ).rejects.toThrow("click failed");

    expect(emitter.listenerCount("framenavigated")).toBe(0);
    expect(emitter.listenerCount("dialog")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
