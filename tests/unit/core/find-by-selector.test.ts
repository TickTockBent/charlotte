import { describe, it, expect, vi } from "vitest";
import type { Page } from "puppeteer";
import { findBySelector } from "../../../src/core/observation.js";
import { ElementIdGenerator } from "../../../src/renderer/element-id-generator.js";
import type { SessionContext } from "../../../src/core/types.js";

/**
 * Build a fake Puppeteer page whose CDP session returns two querySelectorAll
 * matches, where `DOM.describeNode` fails for the first node and succeeds for
 * the second. This mirrors a pseudo-element or otherwise undescribable node
 * sitting ahead of a real match (#220).
 */
function createPageWithFailingFirstMatch(): { page: Page; describeNodeCalls: number[] } {
  const describeNodeCalls: number[] = [];
  const cdpSession = {
    send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      switch (method) {
        case "DOM.getDocument":
          return { root: { nodeId: 1 } };
        case "DOM.querySelectorAll":
          return { nodeIds: [10, 11] };
        case "DOM.describeNode": {
          const nodeId = params?.nodeId as number;
          describeNodeCalls.push(nodeId);
          if (nodeId === 10) {
            throw new Error("Could not find node with given id");
          }
          return { node: { backendNodeId: 211, nodeName: "BUTTON" } };
        }
        case "DOM.resolveNode":
          return { object: { objectId: "obj-211" } };
        case "Runtime.callFunctionOn":
          return { result: { value: "Second button" } };
        case "DOM.getBoxModel":
          return { model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } };
        case "Runtime.releaseObjectGroup":
          return {};
        default:
          throw new Error(`Unexpected CDP method ${method}`);
      }
    }),
    detach: vi.fn(async () => {}),
  };
  const page = { createCDPSession: vi.fn(async () => cdpSession) } as unknown as Page;
  return { page, describeNodeCalls };
}

describe("findBySelector match-index bookkeeping (#220)", () => {
  it("records the raw querySelectorAll position even when an earlier match fails describeNode", async () => {
    const { page, describeNodeCalls } = createPageWithFailingFirstMatch();
    const elementIdGenerator = new ElementIdGenerator();
    const documentKey = { tabId: "tab-1", generation: 3 };
    const deps = {
      elementIdGenerator,
      pageManager: { getDocumentKey: () => documentKey },
    } as unknown as SessionContext;

    const { elements: results, totalMatches } = await findBySelector(page, deps, "button");

    expect(describeNodeCalls).toEqual([10, 11]);
    expect(totalMatches).toBe(2);
    expect(results).toHaveLength(1);
    expect(results[0].tag).toBe("button");
    expect(results[0].bounds).toEqual({ x: 0, y: 0, w: 10, h: 10 });

    const registration = elementIdGenerator.getDomQueryRegistration(results[0].id);
    expect(registration).not.toBeNull();
    // Re-resolution indexes nodeIds[matchIndex] directly, so the surviving
    // element must be registered at its raw position (1), not the count of
    // successful matches so far (0).
    expect(registration!.matchIndex).toBe(1);
    expect(registration!.backendDOMNodeId).toBe(211);
    expect(registration!.selector).toBe("button");
    // Stamped with the document the selector ran against (#299).
    expect(registration!.documentKey).toEqual(documentKey);
  });
});

/**
 * A fake page whose selector matches `matchCount` nodes (node IDs 100, 101, …)
 * and whose CDP responses arrive after `responseDelayMs(nodeId)` milliseconds,
 * so tests can observe how many per-node lookups are in flight at once and in
 * what order they finish.
 */
function createPageWithManyMatches(
  matchCount: number,
  responseDelayMs: (nodeId: number) => number = () => 1,
) {
  const sentMethods: string[] = [];
  const describedNodeIds: number[] = [];
  let describeCallsInFlight = 0;
  let maximumDescribeCallsInFlight = 0;
  const wait = (durationMs: number) => new Promise((resolve) => setTimeout(resolve, durationMs));

  const cdpSession = {
    send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      sentMethods.push(method);
      const nodeId = params?.nodeId as number;
      switch (method) {
        case "DOM.getDocument":
          return { root: { nodeId: 1 } };
        case "DOM.querySelectorAll":
          return { nodeIds: Array.from({ length: matchCount }, (_, index) => 100 + index) };
        case "DOM.describeNode": {
          describedNodeIds.push(nodeId);
          describeCallsInFlight += 1;
          maximumDescribeCallsInFlight = Math.max(
            maximumDescribeCallsInFlight,
            describeCallsInFlight,
          );
          await wait(responseDelayMs(nodeId));
          describeCallsInFlight -= 1;
          return { node: { backendNodeId: 1000 + nodeId, nodeName: "LI" } };
        }
        case "DOM.resolveNode":
          return { object: { objectId: `object-${nodeId}` } };
        case "Runtime.callFunctionOn":
          return {
            result: { value: `Item ${(params?.objectId as string).replace("object-", "")}` },
          };
        case "DOM.getBoxModel":
          return { model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } };
        case "Runtime.releaseObjectGroup":
          return {};
        default:
          throw new Error(`Unexpected CDP method ${method}`);
      }
    }),
    detach: vi.fn(async () => {}),
  };
  const page = { createCDPSession: vi.fn(async () => cdpSession) } as unknown as Page;
  const deps = {
    elementIdGenerator: new ElementIdGenerator(),
    pageManager: { getDocumentKey: () => ({ tabId: "tab-1", generation: 1 }) },
  } as unknown as SessionContext;
  return {
    page,
    deps,
    cdpSession,
    sentMethods,
    describedNodeIds,
    getMaximumDescribeCallsInFlight: () => maximumDescribeCallsInFlight,
  };
}

describe("findBySelector batching and limits", () => {
  it("describes matches concurrently instead of one node at a time", async () => {
    const fake = createPageWithManyMatches(120);

    const { elements } = await findBySelector(fake.page, fake.deps, "li");

    expect(elements).toHaveLength(120);
    // The old loop awaited each node's calls before starting the next node,
    // so this was always 1.
    expect(fake.getMaximumDescribeCallsInFlight()).toBeGreaterThan(1);
    // Bounded: no more than one batch is in flight at a time.
    expect(fake.getMaximumDescribeCallsInFlight()).toBeLessThanOrEqual(50);
  });

  it("returns and registers matches in document order whatever order responses arrive in", async () => {
    // Later nodes answer first.
    const fake = createPageWithManyMatches(10, (nodeId) => (110 - nodeId) * 3);

    const { elements } = await findBySelector(fake.page, fake.deps, "li");

    expect(elements.map((element) => element.text)).toEqual(
      Array.from({ length: 10 }, (_, index) => `Item ${100 + index}`),
    );
    const matchIndexes = elements.map(
      (element) => fake.deps.elementIdGenerator.getDomQueryRegistration(element.id)!.matchIndex,
    );
    expect(matchIndexes).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("describes only the first maxMatches matches and reports the total", async () => {
    const fake = createPageWithManyMatches(500);

    const { elements, totalMatches } = await findBySelector(fake.page, fake.deps, "li", 7);

    expect(totalMatches).toBe(500);
    expect(elements).toHaveLength(7);
    expect([...fake.describedNodeIds].sort((a, b) => a - b)).toEqual([
      100, 101, 102, 103, 104, 105, 106,
    ]);
  });

  it("releases the remote objects it resolved and detaches the session", async () => {
    const fake = createPageWithManyMatches(3);

    await findBySelector(fake.page, fake.deps, "li");

    expect(fake.cdpSession.send).toHaveBeenCalledWith("Runtime.releaseObjectGroup", {
      objectGroup: "charlotte-find-by-selector",
    });
    expect(fake.sentMethods.at(-1)).toBe("Runtime.releaseObjectGroup");
    expect(fake.cdpSession.detach).toHaveBeenCalledTimes(1);
  });
});
