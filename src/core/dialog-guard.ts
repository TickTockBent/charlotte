/**
 * Refuse page-dependent tools while a JavaScript dialog is open.
 *
 * An open alert, confirm, prompt or beforeunload dialog stops the page: script
 * does not run, DOM queries are not answered, input is not delivered. A tool
 * that needs any of those does not fail, it waits, and the call stays open
 * until the dialog is handled. The agent cannot handle it, because it is still
 * waiting for the call it made. Before this guard, click, type, select,
 * toggle, hover, drag, scroll, screenshot, selector find, wait_for (past its
 * own timeout) and several session tools all behaved that way.
 *
 * The guard is a check before the handler runs. A dialog that opens during an
 * action is a different case, handled where the action is awaited
 * (`waitForPossibleNavigation`).
 */
import { CharlotteError, CharlotteErrorCode } from "../types/errors.js";
import { formatErrorResponse } from "./tool-helpers.js";
import type { SessionContext, ToolDefinition, ToolResult } from "./types.js";

/** The refusal for `toolName`, or null when no dialog is open on the active tab. */
export function dialogBlockResponse(ctx: SessionContext, toolName: string): ToolResult | null {
  const pendingDialog = ctx.pageManager.getPendingDialogInfo();
  if (!pendingDialog) return null;

  return formatErrorResponse(
    new CharlotteError(
      CharlotteErrorCode.DIALOG_BLOCKING,
      `${toolName} cannot run: a JavaScript ${pendingDialog.type} dialog is open on this page and the page does not respond until it is handled.`,
      "Call charlotte_dialog to accept or dismiss it (enable the dialog tool group with charlotte_tools if charlotte_dialog is not listed), then retry. charlotte_observe shows the dialog as pending_dialog. Navigation and tab tools still work.",
    ),
  );
}

/** Wrap every tool marked `blockedByDialog` so it is refused while a dialog is open. */
export function withDialogGuard(definitions: ToolDefinition[]): ToolDefinition[] {
  return definitions.map((definition) => {
    if (!definition.blockedByDialog) return definition;
    return {
      ...definition,
      async handler(ctx, toolArguments) {
        return dialogBlockResponse(ctx, definition.name) ?? definition.handler(ctx, toolArguments);
      },
    };
  });
}
