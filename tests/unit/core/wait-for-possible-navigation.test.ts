/**
 * #323: unit coverage for the control flow of waitForPossibleNavigation with a
 * fake page and fake timers. The real-browser behaviour is covered in
 * tests/integration/navigation-wait.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Page } from "puppeteer";
import {
  DEFAULT_ACTION_TIMEOUT_MS,
  typingActionTimeoutMs,
  waitForPossibleNavigation,
} from "../../../src/core/interaction-helpers.js";
import { CharlotteError, CharlotteErrorCode } from "../../../src/types/errors.js";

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

/**
 * An action that never settles and opens no dialog used to hold the tool call
 * open until the MCP client gave up. It is now abandoned after a bound that
 * only a stuck action reaches.
 */
describe("waitForPossibleNavigation action timeout", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function neverSettles(): Promise<void> {
    return new Promise<void>(() => {});
  }

  it("rejects with TIMEOUT once an action has been stuck for the default 30 seconds", async () => {
    const { page } = createFakePage();
    let settled = false;

    const waitPromise = waitForPossibleNavigation(page, neverSettles);
    const outcome = waitPromise.then(
      () => {
        settled = true;
        return null;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );

    await vi.advanceTimersByTimeAsync(DEFAULT_ACTION_TIMEOUT_MS - 1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;
    expect(error).toBeInstanceOf(CharlotteError);
    expect((error as CharlotteError).code).toBe(CharlotteErrorCode.TIMEOUT);
    expect((error as CharlotteError).message).toContain("30 seconds");
    expect((error as CharlotteError).suggestion).toContain("charlotte_observe");
  });

  it("does not time out an action that finishes just inside the bound", async () => {
    const { page } = createFakePage();

    const waitPromise = waitForPossibleNavigation(page, () =>
      delay(DEFAULT_ACTION_TIMEOUT_MS - 100),
    );

    await vi.advanceTimersByTimeAsync(DEFAULT_ACTION_TIMEOUT_MS + 2000);
    await expect(waitPromise).resolves.toBeUndefined();
  });

  it("honors a longer bound passed by the caller", async () => {
    const { page } = createFakePage();
    let actionFinished = false;

    const waitPromise = waitForPossibleNavigation(
      page,
      async () => {
        await delay(45000);
        actionFinished = true;
      },
      { actionTimeoutMs: 60000 },
    );

    await vi.advanceTimersByTimeAsync(47000);
    await expect(waitPromise).resolves.toBeUndefined();
    expect(actionFinished).toBe(true);
  });

  it("returns without an error when a dialog opens during a stuck action", async () => {
    const { page, emitter } = createFakePage();

    const waitPromise = waitForPossibleNavigation(page, neverSettles);
    await vi.advanceTimersByTimeAsync(1000);
    emitter.emit("dialog");

    await expect(waitPromise).resolves.toBeUndefined();
    // The timeout timer was cleared with everything else: nothing fires later.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("removes its listeners and timers after timing out", async () => {
    const { page, emitter } = createFakePage();

    const waitPromise = waitForPossibleNavigation(page, neverSettles, { actionTimeoutMs: 500 });
    const rejection = expect(waitPromise).rejects.toMatchObject({
      code: CharlotteErrorCode.TIMEOUT,
    });
    await vi.advanceTimersByTimeAsync(500);
    await rejection;

    expect(emitter.listenerCount("framenavigated")).toBe(0);
    expect(emitter.listenerCount("dialog")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not leave an unhandled rejection when the action fails after the timeout", async () => {
    const { page } = createFakePage();
    const unhandledRejections: unknown[] = [];
    const recordUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);
    process.on("unhandledRejection", recordUnhandledRejection);

    try {
      const waitPromise = waitForPossibleNavigation(
        page,
        async () => {
          await delay(2000);
          throw new Error("target closed");
        },
        { actionTimeoutMs: 500 },
      );
      const rejection = expect(waitPromise).rejects.toMatchObject({
        code: CharlotteErrorCode.TIMEOUT,
      });
      await vi.advanceTimersByTimeAsync(500);
      await rejection;

      // Let the abandoned action fail, then give Node a real turn to report it.
      await vi.advanceTimersByTimeAsync(2000);
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", recordUnhandledRejection);
    }
  });
});

describe("typingActionTimeoutMs", () => {
  it("is the default allowance for a short, full-speed entry", () => {
    expect(typingActionTimeoutMs(1, undefined)).toBeGreaterThanOrEqual(DEFAULT_ACTION_TIMEOUT_MS);
    expect(typingActionTimeoutMs(1, undefined)).toBeLessThan(DEFAULT_ACTION_TIMEOUT_MS + 10);
  });

  it("adds the time slow typing is expected to take", () => {
    // 400 keystrokes at 50 ms is 20 s of typing before any overhead.
    const timeoutMs = typingActionTimeoutMs(400, 50);
    expect(timeoutMs).toBeGreaterThanOrEqual(DEFAULT_ACTION_TIMEOUT_MS + 20000);
    expect(timeoutMs).toBeLessThan(DEFAULT_ACTION_TIMEOUT_MS + 30000);
  });
});
