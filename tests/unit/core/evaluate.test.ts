/**
 * Unit coverage for charlotte_evaluate's result truncation and its error
 * paths, with a fake page. Real-browser behaviour is covered in
 * tests/integration/evaluate.test.ts and size-api.test.ts.
 */
import { describe, it, expect, vi } from "vitest";
import { evaluateTools, truncateToBytes } from "../../../src/core/evaluate.js";
import type { SessionContext } from "../../../src/core/types.js";
import { createDefaultConfig } from "../../../src/types/config.js";

const TRUNCATION_MARKER = "…[truncated]";
const MARKER_BYTES = Buffer.byteLength(TRUNCATION_MARKER, "utf-8");

function withoutMarker(truncated: string): string {
  expect(truncated.endsWith(TRUNCATION_MARKER)).toBe(true);
  return truncated.slice(0, -TRUNCATION_MARKER.length);
}

describe("truncateToBytes", () => {
  it("keeps as much ASCII as fits and appends the marker", () => {
    const truncated = truncateToBytes("a".repeat(1000), 100);

    expect(Buffer.byteLength(truncated, "utf-8")).toBe(100);
    expect(withoutMarker(truncated)).toBe("a".repeat(100 - MARKER_BYTES));
  });

  it("cuts multi-byte text on a character boundary", () => {
    // Each character is 3 bytes in UTF-8.
    const text = "漢".repeat(1000);
    const maxBytes = 101;
    const kept = withoutMarker(truncateToBytes(text, maxBytes));

    expect(text.startsWith(kept)).toBe(true);
    expect(kept).not.toContain("\uFFFD");
    const keptBytes = Buffer.byteLength(kept, "utf-8");
    expect(keptBytes).toBeLessThanOrEqual(maxBytes - MARKER_BYTES);
    // Maximal: one more character would not have fitted.
    expect(keptBytes + 3).toBeGreaterThan(maxBytes - MARKER_BYTES);
  });

  it("never splits a surrogate pair", () => {
    // Each emoji is one surrogate pair: 2 UTF-16 units, 4 bytes in UTF-8.
    const text = "😀".repeat(1000);

    for (let maxBytes = MARKER_BYTES; maxBytes < MARKER_BYTES + 12; maxBytes++) {
      const kept = withoutMarker(truncateToBytes(text, maxBytes));
      expect(kept.isWellFormed()).toBe(true);
      expect(kept).not.toContain("\uFFFD");
      expect(kept.length % 2).toBe(0);
      expect(Buffer.byteLength(kept, "utf-8")).toBeLessThanOrEqual(maxBytes - MARKER_BYTES);
    }
  });

  it("returns only the marker when the budget is smaller than the marker", () => {
    expect(truncateToBytes("some text", 3)).toBe(TRUNCATION_MARKER);
  });

  it("truncates megabytes of multi-byte text at the default cap without stalling", () => {
    // The old implementation dropped one character per iteration and measured
    // the whole remaining string each time: about 170,000 scans of a string
    // several hundred kilobytes long for this input, which took tens of
    // seconds. One pass takes a few milliseconds.
    const maxBytes = 256_000;
    const text = "漢字😀".repeat(200_000);

    const startedAt = performance.now();
    const truncated = truncateToBytes(text, maxBytes);
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1000);
    const kept = withoutMarker(truncated);
    expect(text.startsWith(kept)).toBe(true);
    expect(kept.isWellFormed()).toBe(true);
    const totalBytes = Buffer.byteLength(truncated, "utf-8");
    expect(totalBytes).toBeLessThanOrEqual(maxBytes);
    expect(totalBytes).toBeGreaterThan(maxBytes - 4);
  });
});

describe("charlotte_evaluate error handling", () => {
  const evaluateTool = evaluateTools[0];

  interface FakeSession {
    send: ReturnType<typeof vi.fn>;
    detach: ReturnType<typeof vi.fn>;
  }

  function createDeps(overrides: {
    ensureConnected?: () => Promise<void>;
    getActivePage?: () => unknown;
    session?: FakeSession;
  }): SessionContext {
    const session = overrides.session;
    return {
      browserManager: {
        ensureConnected: overrides.ensureConnected ?? (async () => {}),
      },
      pageManager: {
        hasPages: () => true,
        getActivePage:
          overrides.getActivePage ?? (() => ({ createCDPSession: async () => session })),
      },
      config: createDefaultConfig(),
    } as unknown as SessionContext;
  }

  function parseError(result: Awaited<ReturnType<typeof evaluateTool.handler>>) {
    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    return JSON.parse(content[0].text) as {
      session_id: string;
      error: { code: string; message: string };
    };
  }

  it("returns a structured error when the browser cannot be reached", async () => {
    const deps = createDeps({
      ensureConnected: async () => {
        throw new Error("browser is gone");
      },
    });

    const payload = parseError(await evaluateTool.handler(deps, { expression: "1" }));

    expect(payload.session_id).toBeDefined();
    expect(payload.error.code).toBe("SESSION_ERROR");
    expect(payload.error.message).toContain("browser is gone");
  });

  it("returns a structured error when there is no active page", async () => {
    const deps = createDeps({
      getActivePage: () => {
        throw new Error("no active tab");
      },
    });

    const payload = parseError(await evaluateTool.handler(deps, { expression: "1" }));

    expect(payload.error.code).toBe("SESSION_ERROR");
    expect(payload.error.message).toContain("no active tab");
  });

  it("returns the evaluation result even if detaching the CDP session fails", async () => {
    const session: FakeSession = {
      send: vi.fn(async () => ({ result: { type: "number", value: 2 } })),
      detach: vi.fn(async () => {
        throw new Error("Session closed. Most likely the page has been closed.");
      }),
    };

    const result = await evaluateTool.handler(createDeps({ session }), { expression: "1 + 1" });

    expect(result.isError).toBeFalsy();
    const content = result.content as Array<{ type: string; text: string }>;
    expect(JSON.parse(content[0].text).value).toBe(2);
    expect(session.detach).toHaveBeenCalledTimes(1);
  });

  it("reports TIMEOUT and swallows the late CDP rejection when the fallback timer wins", async () => {
    vi.useFakeTimers();
    const unhandledRejections: unknown[] = [];
    const recordUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);
    process.on("unhandledRejection", recordUnhandledRejection);
    try {
      let rejectEvaluation: (error: Error) => void = () => {};
      const session: FakeSession = {
        send: vi.fn(
          () =>
            new Promise((_, reject) => {
              rejectEvaluation = reject;
            }),
        ),
        // Detaching is what makes the still-pending Runtime.evaluate reject.
        detach: vi.fn(async () => {
          rejectEvaluation(new Error("Target closed"));
        }),
      };

      const resultPromise = evaluateTool.handler(createDeps({ session }), {
        expression: "while (true) {}",
        timeout: 100,
      });
      await vi.advanceTimersByTimeAsync(700);
      const payload = parseError(await resultPromise);

      expect(payload.error.code).toBe("TIMEOUT");
      expect(payload.error.message).toContain("100ms");

      // Give Node a turn of the event loop to report an unhandled rejection.
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandledRejections).toEqual([]);
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", recordUnhandledRejection);
    }
  });
});
