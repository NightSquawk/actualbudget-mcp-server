import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ActualEngine } from "../services/engine.js";
import { formatActualError } from "../services/errors.js";
import { writeMutationBackup } from "../services/backups.js";
import {
  linkTransfer,
  unlinkTransfer,
  type NotesChoice,
  type TransferChangeResult,
  type TransferRow
} from "../services/transfers.js";
import { errorResponse, makeToolResponse } from "./format.js";

function brief(row: TransferRow) {
  return {
    id: row.id,
    account: row.account_name,
    date: row.date,
    amount: row.amount,
    payee: row.payee_name,
    category: row.category,
    transfer_id: row.transfer_id,
    notes: row.notes
  };
}

function present(result: TransferChangeResult) {
  return {
    status: result.status,
    before: { outflow: brief(result.outflow), inflow: brief(result.inflow) },
    planned: result.planned,
    after: result.after ? { outflow: brief(result.after.outflow), inflow: brief(result.after.inflow) } : null,
    warnings: result.warnings
  };
}

async function backup(operation: string, request: unknown, result: TransferChangeResult): Promise<string | null> {
  if (result.status === "dry_run" || result.status === "already_linked") return null;
  return writeMutationBackup({
    operation,
    before: { outflow: result.outflow, inflow: result.inflow },
    request,
    after: result.after
  });
}

/**
 * Registered only by the stdio entry point (src/index.ts), not by
 * registerTools(): the hosted writer (hosted/writer.mjs) pins its write-tool
 * catalog, and these tools have not been reviewed for hosted exposure yet. To
 * expose them there, move this call into tools/index.ts and update that pin.
 */
export function registerTransferTools(server: McpServer, engine: ActualEngine, enableWrite: boolean): void {
  if (!enableWrite) return;

  server.registerTool(
    "actual_link_transfer",
    {
      title: "Link Two Transactions as a Transfer",
      description:
        "Link two existing transactions in different accounts as the two sides of one transfer: the same change as the Actual UI's 'Make transfer'. Use it for bank-imported pairs (checking to savings, card payments), where both sides already exist. Do not use actual_update_transaction to set a transfer payee on such a row, because that inserts a duplicate third row. Each row gets the other account's transfer payee and points at the other. On-budget to on-budget transfers lose their category and show as 'Transfer'. Nothing is deleted; dates, amounts, cleared flags and imported IDs are kept. Both rows end up with one shared memo (keep_notes). Amounts must be exact opposites in different accounts; order does not matter. Run with dry_run=true first to validate. Sensitive edit: call only after explicit human authorization. Before/after are saved to a temp backup file.",
      inputSchema: {
        transaction_id: z.string().describe("One side of the transfer"),
        counterpart_id: z.string().describe("The other side: opposite amount, different account"),
        keep_notes: z
          .enum(["outflow", "inflow", "both"])
          .default("outflow")
          .describe("Memo both rows keep: the side the money left ('outflow', default), the side it reached ('inflow'), or both joined with ' | '"),
        max_date_gap_days: z
          .number()
          .int()
          .min(0)
          .max(31)
          .default(7)
          .describe("Refuse pairs whose dates are further apart than this many days"),
        allow_reconciled: z.boolean().default(false).describe("Allow linking reconciled (locked) transactions"),
        dry_run: z.boolean().default(false).describe("true = validate and return the planned change without writing")
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (params: {
      transaction_id: string;
      counterpart_id: string;
      keep_notes: NotesChoice;
      max_date_gap_days: number;
      allow_reconciled: boolean;
      dry_run: boolean;
    }) => {
      try {
        const result = await engine.write((api) =>
          linkTransfer(api, {
            transactionId: params.transaction_id,
            counterpartId: params.counterpart_id,
            keepNotes: params.keep_notes,
            maxDateGapDays: params.max_date_gap_days,
            allowReconciled: params.allow_reconciled,
            dryRun: params.dry_run
          })
        );
        const backupFile = await backup("actual_link_transfer", params, result);
        return makeToolResponse({ backup_file: backupFile, ...present(result) });
      } catch (error) {
        return errorResponse(formatActualError(error));
      }
    }
  );

  server.registerTool(
    "actual_unlink_transfer",
    {
      title: "Unlink a Transfer Without Deleting Either Side",
      description:
        "Turn a linked transfer back into two ordinary transactions, keeping both rows. This is the safe way to undo actual_link_transfer or the UI's 'Make transfer'. Changing a transfer's payee in the UI or with actual_update_transaction deletes the other side. Pass either side's ID. Optionally give each row an ordinary payee and memo; without a payee, the rows have none. The rows come back uncategorized. Run with dry_run=true first. Sensitive edit: call only after explicit human authorization. Before/after are saved to a temp backup file.",
      inputSchema: {
        transaction_id: z.string().describe("Either side of a linked transfer"),
        outflow_payee_id: z.string().nullable().default(null).describe("Ordinary payee for the side the money left (null = none)"),
        inflow_payee_id: z.string().nullable().default(null).describe("Ordinary payee for the side the money reached (null = none)"),
        outflow_notes: z.string().optional().describe("Memo to restore on the outflow side (default: keep the current one)"),
        inflow_notes: z.string().optional().describe("Memo to restore on the inflow side (default: keep the current one)"),
        dry_run: z.boolean().default(false).describe("true = validate and return the planned change without writing")
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (params: {
      transaction_id: string;
      outflow_payee_id: string | null;
      inflow_payee_id: string | null;
      outflow_notes?: string;
      inflow_notes?: string;
      dry_run: boolean;
    }) => {
      try {
        const result = await engine.write((api) =>
          unlinkTransfer(api, {
            transactionId: params.transaction_id,
            outflowPayeeId: params.outflow_payee_id,
            inflowPayeeId: params.inflow_payee_id,
            outflowNotes: params.outflow_notes,
            inflowNotes: params.inflow_notes,
            dryRun: params.dry_run
          })
        );
        const backupFile = await backup("actual_unlink_transfer", params, result);
        return makeToolResponse({ backup_file: backupFile, ...present(result) });
      } catch (error) {
        return errorResponse(formatActualError(error));
      }
    }
  );
}
