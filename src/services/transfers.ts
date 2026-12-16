import type * as ActualApi from "@actual-app/api";

/**
 * Link and unlink existing transactions as the two sides of one transfer.
 *
 * Actual stores a transfer as two transactions that point at each other via
 * `transfer_id`, each carrying the *other* account's transfer payee. The
 * public API only creates transfers by giving one row a transfer payee, which
 * makes the engine insert a brand-new counterpart (transfer.addTransfer). For
 * bank-imported pairs, where both sides already exist, that leaves the real
 * counterpart behind as a duplicate.
 *
 * The desktop UI's "Make transfer" action instead sends one
 * `transactions-batch-update` that sets payee + transfer_id on both rows. The
 * engine then runs updateTransfer for each side, which re-syncs payee, amount
 * and notes onto the counterpart and clears the category when both accounts
 * share a budget status. linkTransfer() sends that same batch through the
 * engine handle (`api.internal`), so the result matches the UI: nothing is
 * deleted, and dates, amounts, cleared flags and imported_ids are untouched.
 * Sending both rows in one batch also avoids a half-linked row (a transfer
 * payee without a transfer_id), which the next update of that row, e.g. a
 * bank sync, would turn into a duplicate via addTransfer.
 *
 * One deliberate difference from the UI: in a single batch, each side's
 * updateTransfer copies its notes onto the other, so the UI swaps the two
 * memos. linkTransfer() writes the chosen memo to both rows instead.
 *
 * unlinkTransfer() clears transfer_id on both sides in one batch and gives
 * each row an ordinary payee (or none), so the engine's onUpdate takes no
 * transfer branch and nothing is deleted. Changing a transfer's payee in the
 * UI or with actual_update_transaction instead runs removeTransfer, which
 * deletes the other side.
 */

type Api = typeof ActualApi;
type EngineHandle = { send: (name: string, args?: unknown) => Promise<unknown> };

export type TransferRow = {
  id: string;
  account: string;
  account_name: string | null;
  account_offbudget: boolean;
  date: string;
  amount: number;
  payee: string | null;
  payee_name: string | null;
  payee_transfer_acct: string | null;
  notes: string | null;
  category: string | null;
  transfer_id: string | null;
  schedule: string | null;
  imported_id: string | null;
  cleared: boolean;
  reconciled: boolean;
  is_parent: boolean;
  is_child: boolean;
};

export type NotesChoice = "outflow" | "inflow" | "both";

export type LinkTransferOptions = {
  transactionId: string;
  counterpartId: string;
  keepNotes: NotesChoice;
  maxDateGapDays: number;
  allowReconciled: boolean;
  dryRun: boolean;
};

export type UnlinkTransferOptions = {
  transactionId: string;
  outflowPayeeId: string | null;
  inflowPayeeId: string | null;
  outflowNotes?: string;
  inflowNotes?: string;
  dryRun: boolean;
};

export type RowUpdate = {
  id: string;
  payee: string | null;
  transfer_id: string | null;
  notes?: string | null;
};

export type TransferChangeResult = {
  status: "linked" | "already_linked" | "unlinked" | "dry_run";
  /** Rows as they were before the change. */
  outflow: TransferRow;
  inflow: TransferRow;
  planned: RowUpdate[];
  after: { outflow: TransferRow; inflow: TransferRow } | null;
  warnings: string[];
};

const ROW_SELECT = [
  "id",
  "account",
  { account_name: "account.name" },
  { account_offbudget: "account.offbudget" },
  "date",
  "amount",
  "payee",
  { payee_name: "payee.name" },
  { payee_transfer_acct: "payee.transfer_acct" },
  "notes",
  "category",
  "transfer_id",
  "schedule",
  "imported_id",
  "cleared",
  "reconciled",
  "is_parent",
  "is_child"
];

/** Fields that linking or unlinking must never change. */
const PRESERVED_FIELDS = ["account", "date", "amount", "imported_id", "cleared", "reconciled"] as const;

function engineHandle(api: Api): EngineHandle {
  // `internal` is a getter on the CommonJS exports that only returns the
  // handle after init(). Importing the package as an ES module freezes
  // CommonJS named exports at load time (null here), so read the getter
  // through `default`, the live exports object, before trying the named one.
  const live = api as unknown as {
    default?: { internal?: EngineHandle | null };
    internal?: EngineHandle | null;
  };
  const handle = live.default?.internal ?? live.internal ?? null;
  if (!handle || typeof handle.send !== "function") {
    throw new Error(
      "The Actual engine handle (api.internal) is unavailable in this @actual-app/api version, so transfers cannot be linked or unlinked through the API."
    );
  }
  return handle;
}

async function readRows(api: Api, ids: string[]): Promise<Map<string, TransferRow>> {
  const query = api
    .q("transactions")
    .filter({ id: { $oneof: ids } })
    .select(ROW_SELECT)
    .options({ splits: "all" });
  const { data } = (await api.aqlQuery(query)) as { data: TransferRow[] };
  return new Map(data.map((row) => [row.id, row]));
}

async function readPair(api: Api, firstId: string, secondId: string): Promise<[TransferRow, TransferRow]> {
  const rows = await readRows(api, [firstId, secondId]);
  const first = rows.get(firstId);
  const second = rows.get(secondId);
  if (!first) throw new Error(`Transaction ${firstId} was not found (wrong ID, or deleted).`);
  if (!second) throw new Error(`Transaction ${secondId} was not found (wrong ID, or deleted).`);
  return [first, second];
}

/**
 * Re-read a pair until `done` holds. The batch handler is awaited, so this
 * normally passes on the first read; the retries only absorb engine timing.
 */
async function settlePair(
  api: Api,
  firstId: string,
  secondId: string,
  done: (first: TransferRow, second: TransferRow) => boolean
): Promise<[TransferRow, TransferRow]> {
  let pair = await readPair(api, firstId, secondId);
  for (let i = 0; i < 20 && !done(...pair); i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    pair = await readPair(api, firstId, secondId);
  }
  return pair;
}

async function transferPayeeId(api: Api, accountId: string): Promise<string> {
  const query = api.q("payees").filter({ transfer_acct: accountId }).select(["id"]);
  const { data } = (await api.aqlQuery(query)) as { data: Array<{ id: string }> };
  if (data.length !== 1) {
    throw new Error(`Expected exactly one transfer payee for account ${accountId}, found ${data.length}.`);
  }
  return data[0].id;
}

async function assertOrdinaryPayee(api: Api, payeeId: string): Promise<void> {
  const query = api.q("payees").filter({ id: payeeId }).select(["id", "transfer_acct"]);
  const { data } = (await api.aqlQuery(query)) as { data: Array<{ id: string; transfer_acct: string | null }> };
  if (data.length === 0) throw new Error(`Payee ${payeeId} was not found.`);
  if (data[0].transfer_acct) {
    throw new Error(`Payee ${payeeId} is a transfer payee; give unlinked rows an ordinary payee, or none.`);
  }
}

function dayNumber(date: string): number {
  return Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
}

function byDirection(a: TransferRow, b: TransferRow): { outflow: TransferRow; inflow: TransferRow } {
  return a.amount < 0 ? { outflow: a, inflow: b } : { outflow: b, inflow: a };
}

function pickNotes(outflow: string | null, inflow: string | null, choice: NotesChoice): string | null {
  const out = outflow?.trim() ? outflow : null;
  const into = inflow?.trim() ? inflow : null;
  if (choice === "inflow") return into ?? out;
  if (choice === "both" && out && into && out !== into) return `${out} | ${into}`;
  return out ?? into;
}

function drift(before: TransferRow, after: TransferRow): string[] {
  return PRESERVED_FIELDS.filter((field) => before[field] !== after[field]).map(
    (field) => `${after.id} ${field} changed from ${JSON.stringify(before[field])} to ${JSON.stringify(after[field])}`
  );
}

export async function linkTransfer(api: Api, options: LinkTransferOptions): Promise<TransferChangeResult> {
  if (options.transactionId === options.counterpartId) {
    throw new Error("transaction_id and counterpart_id must be two different transactions.");
  }
  const [first, second] = await readPair(api, options.transactionId, options.counterpartId);
  const { outflow, inflow } = byDirection(first, second);
  const warnings: string[] = [];

  if (outflow.transfer_id === inflow.id && inflow.transfer_id === outflow.id) {
    return { status: "already_linked", outflow, inflow, planned: [], after: null, warnings };
  }

  const problems: string[] = [];
  for (const row of [first, second]) {
    if (row.is_parent || row.is_child) {
      problems.push(`${row.id} is part of a split transaction; link split lines in the Actual UI.`);
    }
    if (row.transfer_id) {
      problems.push(`${row.id} is already a transfer (linked to ${row.transfer_id}); unlink it first.`);
    } else if (row.payee_transfer_acct) {
      problems.push(`${row.id} has a transfer payee but no linked counterpart; repair it in the Actual UI first.`);
    }
    if (row.schedule) {
      problems.push(`${row.id} is attached to a schedule; link it in the Actual UI instead.`);
    }
    if (row.reconciled && !options.allowReconciled) {
      problems.push(`${row.id} is reconciled; pass allow_reconciled=true to link it anyway.`);
    }
  }
  if (first.account === second.account) {
    problems.push("Both transactions are in the same account; a transfer needs two different accounts.");
  }
  if (first.amount === 0 || first.amount + second.amount !== 0) {
    problems.push(`Amounts must be exact, non-zero opposites (got ${first.amount} and ${second.amount} minor units).`);
  }
  const gap = Math.abs(dayNumber(first.date) - dayNumber(second.date));
  if (gap > options.maxDateGapDays) {
    problems.push(`The dates are ${gap} days apart, more than max_date_gap_days (${options.maxDateGapDays}).`);
  }
  if (problems.length > 0) {
    throw new Error(`Cannot link these transactions. ${problems.join(" ")}`);
  }

  const sameBudgetStatus = outflow.account_offbudget === inflow.account_offbudget;
  if (!sameBudgetStatus) {
    const onBudget = outflow.account_offbudget ? inflow : outflow;
    warnings.push(
      `This transfer crosses the on-budget/off-budget boundary, so Actual keeps a category on the on-budget side (${onBudget.id}${onBudget.category ? "" : ", currently uncategorized; give it one"}).`
    );
  }

  const notes = pickNotes(outflow.notes, inflow.notes, options.keepNotes);
  const [payeeForOutflow, payeeForInflow] = await Promise.all([
    transferPayeeId(api, inflow.account),
    transferPayeeId(api, outflow.account)
  ]);
  const planned: RowUpdate[] = [
    { id: outflow.id, payee: payeeForOutflow, transfer_id: inflow.id, notes },
    { id: inflow.id, payee: payeeForInflow, transfer_id: outflow.id, notes }
  ];
  if (options.dryRun) {
    return { status: "dry_run", outflow, inflow, planned, after: null, warnings };
  }

  await engineHandle(api).send("transactions-batch-update", { updated: planned });

  const [outAfter, inAfter] = await settlePair(
    api,
    outflow.id,
    inflow.id,
    (o, i) => o.transfer_id === inflow.id && i.transfer_id === outflow.id
  );
  const failures = [...drift(outflow, outAfter), ...drift(inflow, inAfter)];
  if (outAfter.transfer_id !== inflow.id || inAfter.transfer_id !== outflow.id) {
    failures.push("transfer_id does not point at the counterpart on both sides");
  }
  if (outAfter.payee !== payeeForOutflow || inAfter.payee !== payeeForInflow) {
    failures.push("the transfer payees were not applied to both sides");
  }
  if (outAfter.notes !== notes || inAfter.notes !== notes) {
    failures.push("the notes differ from the planned value");
  }
  if (sameBudgetStatus && (outAfter.category !== null || inAfter.category !== null)) {
    failures.push("the category was not cleared");
  }
  if (failures.length > 0) {
    throw new Error(
      `The link was sent but verification failed: ${failures.join("; ")}. Inspect ${outflow.id} and ${inflow.id} before retrying; actual_unlink_transfer undoes a link without deleting either row.`
    );
  }
  return { status: "linked", outflow, inflow, planned, after: { outflow: outAfter, inflow: inAfter }, warnings };
}

export async function unlinkTransfer(api: Api, options: UnlinkTransferOptions): Promise<TransferChangeResult> {
  const start = (await readRows(api, [options.transactionId])).get(options.transactionId);
  if (!start) throw new Error(`Transaction ${options.transactionId} was not found (wrong ID, or deleted).`);
  if (!start.transfer_id) throw new Error(`Transaction ${start.id} is not a transfer (it has no transfer_id).`);

  const [first, second] = await readPair(api, start.id, start.transfer_id);
  if (second.transfer_id !== first.id) {
    throw new Error(`The counterpart ${second.id} does not point back at ${first.id}; repair this pair in the Actual UI.`);
  }
  if (first.is_parent || first.is_child || second.is_parent || second.is_child) {
    throw new Error("Transfers involving split transactions cannot be unlinked with this tool; use the Actual UI.");
  }
  if (options.outflowPayeeId) await assertOrdinaryPayee(api, options.outflowPayeeId);
  if (options.inflowPayeeId) await assertOrdinaryPayee(api, options.inflowPayeeId);

  const { outflow, inflow } = byDirection(first, second);
  const planned: RowUpdate[] = [
    {
      id: outflow.id,
      payee: options.outflowPayeeId,
      transfer_id: null,
      ...(options.outflowNotes !== undefined ? { notes: options.outflowNotes } : {})
    },
    {
      id: inflow.id,
      payee: options.inflowPayeeId,
      transfer_id: null,
      ...(options.inflowNotes !== undefined ? { notes: options.inflowNotes } : {})
    }
  ];
  if (options.dryRun) {
    return { status: "dry_run", outflow, inflow, planned, after: null, warnings: [] };
  }

  await engineHandle(api).send("transactions-batch-update", { updated: planned });

  // readPair throws if either row was deleted, which is exactly the failure to catch.
  const [outAfter, inAfter] = await settlePair(
    api,
    outflow.id,
    inflow.id,
    (o, i) => o.transfer_id === null && i.transfer_id === null
  );
  const failures = [...drift(outflow, outAfter), ...drift(inflow, inAfter)];
  if (outAfter.transfer_id !== null || inAfter.transfer_id !== null) {
    failures.push("transfer_id is still set");
  }
  if (outAfter.payee !== options.outflowPayeeId || inAfter.payee !== options.inflowPayeeId) {
    failures.push("the replacement payees were not applied");
  }
  for (const [row, wanted] of [
    [outAfter, options.outflowNotes],
    [inAfter, options.inflowNotes]
  ] as const) {
    if (wanted !== undefined && row.notes !== wanted) failures.push(`${row.id} notes were not restored`);
  }
  if (failures.length > 0) {
    throw new Error(`The unlink was sent but verification failed: ${failures.join("; ")}. Inspect ${outflow.id} and ${inflow.id}.`);
  }
  return { status: "unlinked", outflow, inflow, planned, after: { outflow: outAfter, inflow: inAfter }, warnings: [] };
}
