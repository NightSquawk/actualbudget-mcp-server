// Exercises transfer link/unlink against a throwaway local budget. No sync
// server is involved: init() gets only a temp dataDir, and ACTUAL_* variables
// are cleared first so nothing can reach a real budget.
// Runs against dist/; `npm test` builds first.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const key of Object.keys(process.env)) {
  if (key.startsWith("ACTUAL_")) delete process.env[key];
}

const api = await import("@actual-app/api");
const { linkTransfer, unlinkTransfer } = await import("../dist/services/transfers.js");

const FIELDS = ["id", "account", "date", "amount", "payee", "notes", "category", "transfer_id", "imported_id", "cleared"];
const KEPT = ["account", "date", "amount", "imported_id", "cleared"];
const LINK = { keepNotes: "outflow", maxDateGapDays: 7, allowReconciled: false, dryRun: false };
const acct = {};
let dataDir;
let categoryId;

async function select(filter) {
  const query = api.q("transactions").filter(filter).select(FIELDS).options({ splits: "all" });
  return (await api.aqlQuery(query)).data;
}
const imported = async (importedId) => (await select({ imported_id: importedId }))[0];
const byId = async (id) => (await select({ id }))[0] ?? null;
const countAll = async () => (await select({})).length;

async function transferPayee(accountId) {
  const { data } = await api.aqlQuery(api.q("payees").filter({ transfer_acct: accountId }).select(["id"]));
  return data[0].id;
}

function bank(date, amount, payee_name, imported_id, notes, extra = {}) {
  return { date, amount, payee_name, imported_id, notes, cleared: true, ...extra };
}

function assertKept(before, after) {
  for (const field of KEPT) assert.equal(after[field], before[field], `${field} changed on ${before.id}`);
}

before(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "actual-transfer-test-"));
  // init() returns the engine handle; api.internal is frozen at null under ESM.
  const engine = await api.init({ dataDir });
  const created = await engine.send("create-budget", { budgetName: "transfer-link-test", avoidUpload: true });
  assert.ok(!created?.error, `create-budget failed: ${created?.error}`);

  acct.checking = await api.createAccount({ name: "Checking" }, 0);
  acct.savings = await api.createAccount({ name: "Savings" }, 0);
  acct.card = await api.createAccount({ name: "Card" }, 0);
  acct.brokerage = await api.createAccount({ name: "Brokerage", offbudget: true }, 0);
  const group = await api.createCategoryGroup({ name: "Test" });
  categoryId = await api.createCategory({ name: "Investing", group_id: group });

  await api.importTransactions(acct.checking, [
    bank("2026-08-10", -10000, "Requested Transfer to Savings", "chk-1", "Requested transfer to Savings XXXX9987"),
    bank("2026-08-12", -2500, "Card Payment", "chk-2", "Payment to card ending 4930"),
    bank("2026-08-15", -5000, "Brokerage Deposit", "chk-3", "To brokerage", { category: categoryId }),
    bank("2026-08-20", -7000, "Transfer Out", "chk-4", "Transfer out"),
    bank("2026-08-21", -1200, "Transfer Out", "chk-5", "Second transfer out")
  ]);
  await api.importTransactions(acct.savings, [
    bank("2026-08-10", 10000, "Requested Transfer From Checking", "sav-1", "Requested transfer from Checking XXXX3621"),
    bank("2026-08-20", 6999, "Transfer In", "sav-4", "Off by a cent"),
    bank("2026-09-30", 7000, "Transfer In", "sav-5", "Six weeks later"),
    bank("2026-08-21", 1200, "Transfer In", "sav-6", "")
  ]);
  await api.importTransactions(acct.card, [
    bank("2026-08-13", 2500, "Payment Thank You", "card-2", "AUTOMATIC PAYMENT - THANK", { cleared: false })
  ]);
  await api.importTransactions(acct.brokerage, [bank("2026-08-16", 5000, "Deposit", "brk-3", "Deposit from checking")]);
});

after(async () => {
  await api.shutdown();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

test("dry run validates and plans without writing", async () => {
  const chk = await imported("chk-1");
  const sav = await imported("sav-1");
  const result = await linkTransfer(api, { ...LINK, transactionId: sav.id, counterpartId: chk.id, dryRun: true });
  assert.equal(result.status, "dry_run");
  assert.equal(result.outflow.id, chk.id, "the negative side is the outflow, whatever the argument order");
  assert.deepEqual(
    result.planned.map((update) => update.transfer_id),
    [sav.id, chk.id]
  );
  assert.equal((await byId(chk.id)).transfer_id, null);
  assert.equal((await byId(sav.id)).transfer_id, null);
});

test("links an imported pair in place, like Make transfer", async () => {
  const total = await countAll();
  const chk = await imported("chk-1");
  const sav = await imported("sav-1");
  const result = await linkTransfer(api, { ...LINK, transactionId: sav.id, counterpartId: chk.id });
  assert.equal(result.status, "linked");

  const c = await byId(chk.id);
  const s = await byId(sav.id);
  assert.equal(c.transfer_id, s.id);
  assert.equal(s.transfer_id, c.id);
  assert.equal(c.payee, await transferPayee(acct.savings));
  assert.equal(s.payee, await transferPayee(acct.checking));
  assert.equal(c.notes, "Requested transfer to Savings XXXX9987");
  assert.equal(s.notes, c.notes);
  assert.equal(c.category, null);
  assert.equal(s.category, null);
  assertKept(chk, c);
  assertKept(sav, s);
  assert.equal(await countAll(), total, "no rows added or deleted");
});

test("linking the same pair again is a no-op", async () => {
  const chk = await imported("chk-1");
  const sav = await imported("sav-1");
  const result = await linkTransfer(api, { ...LINK, transactionId: chk.id, counterpartId: sav.id });
  assert.equal(result.status, "already_linked");
});

test("a bank re-import keeps the link and adds nothing", async () => {
  const total = await countAll();
  const before = { chk: await imported("chk-1"), sav: await imported("sav-1") };
  const checking = await api.importTransactions(acct.checking, [
    bank("2026-08-10", -10000, "Requested Transfer to Savings", "chk-1", "Requested transfer to Savings XXXX9987")
  ]);
  const savings = await api.importTransactions(acct.savings, [
    bank("2026-08-10", 10000, "Requested Transfer From Checking", "sav-1", "Requested transfer from Checking XXXX3621")
  ]);
  assert.equal(checking.added.length, 0);
  assert.equal(savings.added.length, 0);

  const c = await imported("chk-1");
  const s = await imported("sav-1");
  assert.equal(c.transfer_id, s.id);
  assert.equal(s.transfer_id, c.id);
  assert.equal(c.payee, before.chk.payee);
  assert.equal(s.payee, before.sav.payee);
  assert.equal(await countAll(), total);
});

test("refuses unsafe pairs", async () => {
  const id = async (key) => (await imported(key)).id;
  const link = async (a, b) => linkTransfer(api, { ...LINK, transactionId: a, counterpartId: b });
  await assert.rejects(link(await id("chk-4"), await id("sav-4")), /exact, non-zero opposites/);
  await assert.rejects(link(await id("chk-4"), await id("sav-5")), /days apart/);
  await assert.rejects(link(await id("chk-2"), await id("chk-4")), /same account/);
  await assert.rejects(link(await id("sav-1"), await id("chk-4")), /already a transfer/);
  await assert.rejects(link(await id("chk-4"), await id("chk-4")), /two different/);
  await assert.rejects(link("no-such-id", await id("chk-4")), /not found/);
});

test("keeps the chosen memo and falls back when that side is blank", async () => {
  const chk = await imported("chk-5");
  const sav = await imported("sav-6");
  const result = await linkTransfer(api, { ...LINK, keepNotes: "inflow", transactionId: chk.id, counterpartId: sav.id });
  assert.equal(result.status, "linked");
  assert.equal((await byId(chk.id)).notes, "Second transfer out");
  assert.equal((await byId(sav.id)).notes, "Second transfer out");
});

test("an on-budget to off-budget link keeps the category and warns", async () => {
  const chk = await imported("chk-3");
  const brk = await imported("brk-3");
  assert.equal(chk.category, categoryId);
  const result = await linkTransfer(api, { ...LINK, transactionId: chk.id, counterpartId: brk.id });
  assert.equal(result.status, "linked");
  assert.equal(result.warnings.length, 1);
  const c = await byId(chk.id);
  assert.equal(c.transfer_id, brk.id);
  assert.equal(c.category, categoryId);
});

test("unlink restores both rows without deleting either, and they can be linked again", async () => {
  const total = await countAll();
  const chk = await imported("chk-2");
  const card = await imported("card-2");
  await linkTransfer(api, { ...LINK, transactionId: card.id, counterpartId: chk.id });
  assert.equal((await byId(card.id)).notes, "Payment to card ending 4930");
  assert.equal((await byId(card.id)).cleared, card.cleared, "cleared flags are per row and survive linking");

  const dry = await unlinkTransfer(api, {
    transactionId: card.id,
    outflowPayeeId: chk.payee,
    inflowPayeeId: card.payee,
    dryRun: true
  });
  assert.equal(dry.status, "dry_run");
  assert.equal((await byId(card.id)).transfer_id, chk.id);

  const result = await unlinkTransfer(api, {
    transactionId: card.id,
    outflowPayeeId: chk.payee,
    inflowPayeeId: card.payee,
    inflowNotes: card.notes,
    dryRun: false
  });
  assert.equal(result.status, "unlinked");
  const c = await byId(chk.id);
  const k = await byId(card.id);
  assert.ok(c && k, "both rows still exist");
  assert.equal(c.transfer_id, null);
  assert.equal(k.transfer_id, null);
  assert.equal(c.payee, chk.payee);
  assert.equal(k.payee, card.payee);
  assert.equal(c.notes, chk.notes);
  assert.equal(k.notes, card.notes);
  assertKept(chk, c);
  assertKept(card, k);
  assert.equal(await countAll(), total);

  const again = await linkTransfer(api, { ...LINK, transactionId: chk.id, counterpartId: card.id });
  assert.equal(again.status, "linked");
});

test("unlink refuses non-transfers and transfer payees", async () => {
  const chk4 = await imported("chk-4");
  await assert.rejects(
    unlinkTransfer(api, { transactionId: chk4.id, outflowPayeeId: null, inflowPayeeId: null, dryRun: true }),
    /not a transfer/
  );
  const chk1 = await imported("chk-1");
  await assert.rejects(
    unlinkTransfer(api, {
      transactionId: chk1.id,
      outflowPayeeId: await transferPayee(acct.card),
      inflowPayeeId: null,
      dryRun: true
    }),
    /transfer payee/
  );
});
