/**
 * A JavaScript dialog left open stops its page: script does not run, DOM
 * queries go unanswered, input is not delivered. Tools that need any of those
 * used to wait for the page instead of failing, so the call never returned and
 * the agent could not reach charlotte_dialog to clear it.
 *
 * These tests leave an alert open and check that every page-dependent tool is
 * refused at once with DIALOG_BLOCKING, that the tools an agent needs to get
 * out still work, and that the refused tools work again once the dialog is
 * handled.
 */
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { charlotteTools } from "../../src/core/index.js";
import { parseToolJson, setupMcpHarness, type McpHarness } from "../helpers/mcp-harness.js";
import { pollUntil } from "../helpers/poll.js";

const FIXTURES_DIRECTORY = path.resolve(import.meta.dirname, "../fixtures/pages");

/** Well under the 6 s+ these calls used to hang for; a refusal takes milliseconds. */
const REFUSAL_BUDGET_MS = 2000;

interface ElementIds {
  button: string;
  textInput: string;
  select: string;
  checkbox: string;
  form: string;
  domQuery: string;
}

interface ErrorPayload {
  error?: { code?: string; message?: string; suggestion?: string };
}

describe("tools while a JavaScript dialog is open", () => {
  let harness: McpHarness;
  let elementIds: ElementIds;

  async function openAlert(): Promise<void> {
    await harness.pageManager.getActivePage().evaluate(() => {
      setTimeout(() => alert("still here"), 0);
    });
    await pollUntil(() => harness.pageManager.getPendingDialogInfo() !== null, {
      message: "the alert never opened",
    });
  }

  beforeAll(async () => {
    harness = await setupMcpHarness({ profile: "full", serveDirectory: FIXTURES_DIRECTORY });
    await harness.callTool("charlotte_navigate", {
      url: `${harness.fixtureServer!.url}/form.html`,
    });

    const observed = parseToolJson<{
      interactive: Array<{ id: string; type: string }>;
      forms: Array<{ id: string }>;
    }>(await harness.callTool("charlotte_observe", { detail: "full" }));
    const firstIdOfType = (elementType: string): string => {
      const match = observed.interactive.find((element) => element.type === elementType);
      if (!match) throw new Error(`form.html has no ${elementType}`);
      return match.id;
    };
    const domQueryResult = parseToolJson<{ elements: Array<{ id: string }> }>(
      await harness.callTool("charlotte_find", { selector: "input" }),
    );
    elementIds = {
      button: firstIdOfType("button"),
      textInput: firstIdOfType("text_input"),
      select: firstIdOfType("select"),
      checkbox: firstIdOfType("checkbox"),
      form: observed.forms[0].id,
      domQuery: domQueryResult.elements[0].id,
    };

    await openAlert();
  });

  afterAll(async () => {
    await harness.teardown();
  });

  const pageDependentCalls: Array<[string, string, () => Record<string, unknown>]> = [
    ["charlotte_find", "by selector", () => ({ selector: "input" })],
    ["charlotte_find", "by text", () => ({ text: "Submit" })],
    ["charlotte_screenshot", "", () => ({})],
    ["charlotte_click", "", () => ({ element_id: elementIds.button })],
    ["charlotte_click", "on a dom- ID", () => ({ element_id: elementIds.domQuery })],
    ["charlotte_click_at", "", () => ({ x: 5, y: 5 })],
    ["charlotte_type", "", () => ({ element_id: elementIds.textInput, text: "abc" })],
    ["charlotte_select", "", () => ({ element_id: elementIds.select, value: "x" })],
    ["charlotte_toggle", "", () => ({ element_id: elementIds.checkbox })],
    ["charlotte_submit", "", () => ({ form_id: elementIds.form })],
    [
      "charlotte_fill_form",
      "",
      () => ({ fields: [{ element_id: elementIds.textInput, value: "abc" }] }),
    ],
    ["charlotte_scroll", "", () => ({ direction: "down" })],
    ["charlotte_hover", "", () => ({ element_id: elementIds.button })],
    [
      "charlotte_drag",
      "",
      () => ({ source_id: elementIds.button, target_id: elementIds.textInput }),
    ],
    ["charlotte_key", "", () => ({ key: "Tab" })],
    ["charlotte_key", "on an element", () => ({ key: "Tab", element_id: elementIds.textInput })],
    [
      "charlotte_upload",
      "",
      () => ({
        element_id: elementIds.textInput,
        paths: [path.join(FIXTURES_DIRECTORY, "form.html")],
      }),
    ],
    ["charlotte_wait_for", "text", () => ({ text: "nothing-like-this", timeout: 1000 })],
    ["charlotte_wait_for", "selector", () => ({ selector: "#nope", timeout: 1000 })],
    ["charlotte_wait_for", "js", () => ({ js: "window.nope === 1", timeout: 1000 })],
    [
      "charlotte_wait_for",
      "element state",
      () => ({ element_id: elementIds.domQuery, state: "removed", timeout: 1000 }),
    ],
    ["charlotte_evaluate", "", () => ({ expression: "1 + 1" })],
    ["charlotte_set_headers", "", () => ({ headers: { "X-Dialog-Test": "1" } })],
    ["charlotte_viewport", "", () => ({ width: 1000, height: 700 })],
    ["charlotte_network", "", () => ({ offline: false })],
    ["charlotte_dev_audit", "", () => ({})],
    ["charlotte_dev_inject", "", () => ({ css: "body{}" })],
  ];

  it.each(pageDependentCalls)(
    "%s %s is refused with DIALOG_BLOCKING instead of hanging",
    async (toolName, _variant, buildArguments) => {
      const startedAt = Date.now();
      const result = await harness.callTool(toolName, buildArguments());
      const elapsedMs = Date.now() - startedAt;

      const payload = parseToolJson<ErrorPayload>(result);
      expect(result.isError).toBe(true);
      expect(payload.error?.code).toBe("DIALOG_BLOCKING");
      expect(payload.error?.message).toContain("alert");
      expect(payload.error?.suggestion).toContain("charlotte_dialog");
      expect(elapsedMs).toBeLessThan(REFUSAL_BUDGET_MS);
    },
    REFUSAL_BUDGET_MS + 3000,
  );

  it("still lets the agent see the dialog and look around", async () => {
    const observed = parseToolJson<{ pending_dialog?: { type: string; message: string } }>(
      await harness.callTool("charlotte_observe", {}),
    );
    expect(observed.pending_dialog).toMatchObject({ type: "alert", message: "still here" });

    for (const [toolName, toolArguments] of [
      ["charlotte_tabs", {}],
      ["charlotte_get_cookies", {}],
      ["charlotte_set_cookies", { cookies: [{ name: "probe", value: "1", domain: "127.0.0.1" }] }],
      ["charlotte_console", {}],
      ["charlotte_requests", {}],
      ["charlotte_diff", {}],
    ] as Array<[string, Record<string, unknown>]>) {
      const result = await harness.callTool(toolName, toolArguments);
      const responseText = JSON.stringify(result.content);
      expect(responseText, toolName).not.toContain("DIALOG_BLOCKING");
    }
    expect(harness.pageManager.getPendingDialogInfo()).not.toBeNull();
  }, 20000);

  it("runs the refused tools again once the dialog is handled", async () => {
    const dialogResult = await harness.callTool("charlotte_dialog", { accept: true });
    expect(dialogResult.isError).toBeFalsy();
    expect(harness.pageManager.getPendingDialogInfo()).toBeNull();

    const evaluated = await harness.callTool("charlotte_evaluate", { expression: "1 + 1" });
    expect(evaluated.isError).toBeFalsy();
    expect(JSON.stringify(evaluated.content)).not.toContain("DIALOG_BLOCKING");

    const typed = await harness.callTool("charlotte_type", {
      element_id: elementIds.textInput,
      text: "abc",
    });
    expect(typed.isError).toBeFalsy();
  });

  it("lets navigation tools leave a page whose dialog is still open", async () => {
    await openAlert();
    const navigated = await harness.callTool("charlotte_navigate", {
      url: `${harness.fixtureServer!.url}/simple.html`,
    });
    expect(JSON.stringify(navigated.content)).not.toContain("DIALOG_BLOCKING");
  }, 20000);
});

describe("which tools are refused while a dialog is open", () => {
  // A new tool has to be put on one of these two lists. That is the point:
  // someone decides, per tool, whether it needs the page to respond.
  const refusedWhileDialogOpen = [
    "charlotte_click",
    "charlotte_click_at",
    "charlotte_dev_audit",
    "charlotte_dev_inject",
    "charlotte_drag",
    "charlotte_evaluate",
    "charlotte_fill_form",
    "charlotte_find",
    "charlotte_hover",
    "charlotte_key",
    "charlotte_network",
    "charlotte_screenshot",
    "charlotte_scroll",
    "charlotte_select",
    "charlotte_set_headers",
    "charlotte_submit",
    "charlotte_toggle",
    "charlotte_type",
    "charlotte_upload",
    "charlotte_viewport",
    "charlotte_wait_for",
  ];
  const allowedWhileDialogOpen = [
    "charlotte_back",
    "charlotte_clear_cookies",
    "charlotte_configure",
    "charlotte_console",
    "charlotte_dev_serve",
    "charlotte_dialog",
    "charlotte_diff",
    "charlotte_forward",
    "charlotte_get_cookies",
    "charlotte_navigate",
    "charlotte_observe",
    "charlotte_reload",
    "charlotte_requests",
    "charlotte_screenshot_delete",
    "charlotte_screenshot_get",
    "charlotte_screenshots",
    "charlotte_set_cookies",
    "charlotte_tab_close",
    "charlotte_tab_open",
    "charlotte_tab_switch",
    "charlotte_tabs",
  ];

  it("has a decision for every tool", () => {
    const flagged = charlotteTools
      .filter((definition) => definition.blockedByDialog)
      .map((definition) => definition.name)
      .sort();
    const unflagged = charlotteTools
      .filter((definition) => !definition.blockedByDialog)
      .map((definition) => definition.name)
      .sort();
    expect(flagged).toEqual(refusedWhileDialogOpen);
    expect(unflagged).toEqual(allowedWhileDialogOpen);
  });
});
