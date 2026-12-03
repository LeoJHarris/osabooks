import assert from "node:assert/strict";
import test from "node:test";
import { gstReturn, gstReturnFromPosted, migrateJournalsToPosted, postLedger } from "../dist/index.js";

/**
 * A GST return worked from the posted General Ledger must be the return the
 * live coding gives, to the cent: the boxes Xero would file. Each case posts
 * the same bank lines both ways and compares every box and every listed line.
 */

const line = (id, date, amount, code, extra = {}) => ({
  id, date, amount, currency: "NZD", serial: "", trn: "", particulars: code, code: "", reference: "",
  otherParty: `Party ${id}`, origin: "", type: "", batch: "", otherPartyAccount: "", account: "Cheque",
  occurrence: 0, extras: {}, source: { importer: "bnz", file: "a.csv" }, ...extra,
});

// What each code is on the return, the same for the live return and the posting.
const TREATMENT = {
  "200": { side: "sales", treatment: "standard" },
  "201": { side: "sales", treatment: "zero-rated" },
  "429": { side: "purchases", treatment: "standard" },
  "430": { side: "purchases", treatment: "zero-rated" },
  "820": { side: "imports", treatment: "standard" },
  "880": { side: "none", treatment: "out-of-scope" },
};
const chart = [
  { code: "200", name: "Sales", type: "Revenue", taxCode: "", description: "" },
  { code: "201", name: "Export sales", type: "Revenue", taxCode: "", description: "" },
  { code: "429", name: "General expenses", type: "Expense", taxCode: "", description: "" },
  { code: "430", name: "Zero-rated supplies", type: "Expense", taxCode: "", description: "" },
  { code: "820", name: "GST", type: "Current Liability", taxCode: "", description: "" },
  { code: "880", name: "Drawings", type: "Equity", taxCode: "", description: "" },
];

function bothWays(txs, period, options = {}) {
  const claimIn = options.claimIn ?? {};
  const resolve = (t) => TREATMENT[t.particulars];
  const live = gstReturn(txs, period, {
    resolve,
    claimIn: (t) => claimIn[t.id] ?? null,
    basis: "payments",
    rounding: options.rounding ?? "per-line",
    refundsAsAdjustments: options.refundsAsAdjustments ?? true,
    ...(options.sharePercent !== undefined ? { sharePercent: options.sharePercent } : {}),
  });

  const journals = postLedger({
    transactions: txs,
    codeOf: (t) => t.particulars,
    classify: resolve,
    chart,
    bankLabels: new Map([["Cheque", "090 Cheque"]]),
    byId: new Map(txs.map((t) => [t.id, t])),
    invoices: [],
    settled: new Map(),
    transfers: {},
    manualJournals: [],
    gstAccount: { code: "820", name: "GST" },
  });
  const { posted, parityOk } = migrateJournalsToPosted(journals, {
    migratedAt: "2026-12-03T00:00:00Z",
    accountMeta: () => ({ accountType: "other", entityId: "" }),
    sourceRefFor: (j) => (j.source === "bank" ? `tx:${j.transactionId}` : j.transactionId),
    claimInFor: (j) => claimIn[j.transactionId],
  });
  assert.equal(parityOk, true);
  const byId = new Map(txs.map((t) => [t.id, t]));
  const fromPosted = gstReturnFromPosted(posted, period, {
    basis: "payments",
    rounding: options.rounding ?? "per-line",
    refundsAsAdjustments: options.refundsAsAdjustments ?? true,
    ...(options.sharePercent !== undefined ? { sharePercent: options.sharePercent } : {}),
    bankLine: (id) => byId.get(id),
  });
  return { live, fromPosted };
}

const listed = (lines) => lines.map((l) => `${l.transaction.id} ${l.classification.side} ${l.amount}`).sort();

function assertSame(live, fromPosted) {
  assert.deepEqual(fromPosted.boxes, live.boxes);
  assert.deepEqual(listed(fromPosted.lines), listed(live.lines));
  assert.deepEqual(listed(fromPosted.lateClaims), listed(live.lateClaims));
  assert.deepEqual(fromPosted.refundsMoved, live.refundsMoved);
}

const period = { from: "2026-05-01", to: "2026-06-30" };

test("a period of sales and purchases with half cents agrees to the cent, Box 5 worked back as Xero does", () => {
  const txs = [
    line("s1", "2026-05-03", 110000, "200"),
    line("s2", "2026-05-09", 3333, "200"),
    line("s3", "2026-05-17", 1001, "200"),
    line("s4", "2026-06-02", 77777, "200"),
    line("z1", "2026-06-05", 50000, "201"),
    line("p1", "2026-05-04", -2875, "429"),
    line("p2", "2026-05-20", -18401, "429"),
    line("p3", "2026-06-11", -999, "429"),
    line("zp", "2026-06-12", -4000, "430"),
    line("im", "2026-06-15", -6123, "820"),
    line("d1", "2026-06-20", -20000, "880"),
  ];
  const { live, fromPosted } = bothWays(txs, period);
  assertSame(live, fromPosted);
  // The per-line rounding is in force: Box 7 is not simply Box 5 less Box 6 of the raw sales.
  assert.equal(fromPosted.boxes.box5, fromPosted.boxes.box7 + fromPosted.boxes.box6);
  // Lines are listed with the bank line's own payee.
  assert.ok(fromPosted.lines.some((l) => l.transaction.otherParty === "Party s1"));
});

test("a period of net refunds moves them to Box 13 and Box 9 the same way", () => {
  const txs = [
    line("s1", "2026-05-03", 11500, "200"),
    line("r1", "2026-05-09", -46000, "200"),
    line("p1", "2026-05-04", -2300, "429"),
    line("r2", "2026-05-20", 6900, "429"),
  ];
  const { live, fromPosted } = bothWays(txs, period);
  assert.ok(live.refundsMoved !== undefined);
  assertSame(live, fromPosted);
});

test("a late claim lands in its claim period only, as an adjustment", () => {
  const txs = [
    line("s1", "2026-05-03", 11500, "200"),
    line("old", "2026-03-10", -23000, "429"),
    line("olds", "2026-04-10", 4600, "200"),
  ];
  const claimIn = { old: "2026-06-30", olds: "2026-06-30" };
  const here = bothWays(txs, period, { claimIn });
  assert.equal(here.live.lateClaims.length, 2);
  assertSame(here.live, here.fromPosted);
  const before = bothWays(txs, { from: "2026-03-01", to: "2026-04-30" }, { claimIn });
  assertSame(before.live, before.fromPosted);
  assert.equal(before.fromPosted.lateClaims.length, 0);
});

test("a filer's share, and the form's rounding elsewhere, agree as well", () => {
  const txs = [
    line("s1", "2026-05-03", 110001, "200"),
    line("s2", "2026-05-09", 3333, "200"),
    line("p1", "2026-05-04", -2875, "429"),
    line("p2", "2026-06-11", -999, "429"),
  ];
  const shared = bothWays(txs, period, { sharePercent: 50 });
  assertSame(shared.live, shared.fromPosted);
  const form = bothWays(txs, period, { rounding: "form", refundsAsAdjustments: false });
  assertSame(form.live, form.fromPosted);
});

test("an invoice taxed at a rate worded another country's way is still on the posted return", async () => {
  const { postInvoice, taxTypeFromRate } = await import("../dist/index.js");
  assert.equal(taxTypeFromRate("10% VAT on Income", "sales"), "OUTPUT2");
  assert.equal(taxTypeFromRate("10% VAT on Expenses", "purchase"), "INPUT2");
  const invoice = {
    kind: "sales", number: "INV-1", contact: "Customer", issued: "2026-05-10", due: "2026-05-20", status: "Awaiting Payment",
    total: 1100, lines: [{ accountCode: "401", description: "Coffee", gross: 1100, net: 1000, tax: 100, taxType: "Some rate nobody named" }],
  };
  const journal = postInvoice(invoice);
  const taxed = journal.lines.filter((l) => l.taxBase !== undefined);
  assert.deepEqual(taxed.map((l) => [l.taxType, l.taxBase]), [["OUTPUT2", 1100]]);
});

test("a converted bank line keeps its own currency, amount and rate through posting and reading back", async () => {
  const { postTransaction, fromPostedJournal, toPostedJournal, commitEntries, emptyPostedPart, activeEntries } = await import("../dist/index.js");
  const usd = line("u1", "2026-05-03", -16000, "429", {
    extras: { fxCurrency: "USD", fxAmount: "-10000", fxRate: "1.6" },
  });
  const journal = postTransaction(usd, [{ amount: -16000, code: "429", classification: { side: "purchases", treatment: "standard" } }]);
  const bank = journal.lines.find((l) => l.accountCode === "Cheque");
  assert.deepEqual(bank.fx, { currency: "USD", amount: -10000, rate: 1.6 });
  const draft = fromPostedJournal(journal, { sourceRef: "tx:u1", accountMeta: () => ({ accountType: "bank", entityId: "" }) });
  const { posted } = commitEntries({ ...emptyPostedPart(), migratedAt: "2026-12-03T00:00:00Z" }, [draft], { postedAt: "2026-12-03T00:00:00Z" });
  const back = toPostedJournal(activeEntries(posted)[0]);
  assert.deepEqual(back.lines.find((l) => l.accountCode === "Cheque").fx, { currency: "USD", amount: -10000, rate: 1.6 });
  // A line in the books' own currency carries none.
  const nzd = postTransaction(line("n1", "2026-05-03", -1000, "429"), [{ amount: -1000, code: "429", classification: { side: "purchases", treatment: "standard" } }]);
  assert.equal(nzd.lines.find((l) => l.accountCode === "Cheque").fx, undefined);
});
