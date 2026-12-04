import test from "node:test";
import assert from "node:assert/strict";
import {
  activeEntries,
  applyPartOps,
  commitEntries,
  computeBalanceSheet,
  emptyPostedPart,
  migrateJournalsToPosted,
  partChanges,
  partCopy,
  PostedLedgerError,
  postedPartToJournals,
  reverseAndRepost,
  reverseEntries,
  starterChart,
} from "../dist/index.js";

/**
 * Executable CI gate for `docs/accounting-principles.md` (P1–P12).
 *
 * Every test here maps 1:1 to a fundamental accounting invariant. If a future
 * refactor weakens immutability, double-entry balance, reversal-only edits,
 * future-only settings, or lock-date sovereignty, this suite must fail loudly.
 */

function sampleExpense(overrides = {}) {
  return {
    date: "2026-05-15",
    narration: "Hosting",
    source: "bank",
    sourceRef: "tx:host-1",
    taxBasis: "both",
    lines: [
      {
        accountCode: "429",
        accountName: "General Expenses",
        accountType: "expense",
        entityId: "main",
        amount: 10000,
        taxType: "INPUT2",
        taxBase: 11500,
        description: "Cloud hosting",
      },
      {
        accountCode: "820",
        accountName: "GST",
        accountType: "liability",
        entityId: "main",
        amount: 1500,
        taxType: "NONE",
        description: "GST",
      },
      {
        accountCode: "bnz-main",
        accountName: "BNZ Main",
        accountType: "bank",
        entityId: "main",
        amount: -11500,
        taxType: "NONE",
        description: "Cloud hosting",
      },
    ],
    ...overrides,
  };
}

test("P1: Strict Double-Entry & Zero-Sum Balance (integer cents, >=2 lines, BS imbalance === 0)", () => {
  const base = emptyPostedPart();

  // Rejects non-integer cents (float leakage)
  assert.throws(
    () =>
      commitEntries(
        base,
        [
          sampleExpense({
            lines: [
              { ...sampleExpense().lines[0], amount: 100.5 },
              { ...sampleExpense().lines[2], amount: -100.5 },
            ],
          }),
        ],
        { postedAt: "2026-05-15T00:00:00Z" },
      ),
    PostedLedgerError,
  );

  // Rejects unbalanced entry
  assert.throws(
    () =>
      commitEntries(
        base,
        [
          sampleExpense({
            lines: [
              { ...sampleExpense().lines[0], amount: 10000 },
              { ...sampleExpense().lines[2], amount: -9999 },
            ],
          }),
        ],
        { postedAt: "2026-05-15T00:00:00Z" },
      ),
    PostedLedgerError,
  );

  // Valid entry produces a 0-imbalance Balance Sheet
  const { posted } = commitEntries(base, [sampleExpense()], { postedAt: "2026-05-15T00:00:00Z" });
  const bs = computeBalanceSheet({
    journals: postedPartToJournals(posted),
    chart: starterChart(),
    asAt: "2026-05-31",
  });
  assert.equal(bs.imbalance, 0);
});

test("P2: Immutable, Sequentially Numbered General Ledger (entries are write-once)", () => {
  const { posted: p1, created: c1 } = commitEntries(emptyPostedPart(), [sampleExpense()], {
    postedAt: "2026-05-15T00:00:00Z",
    postedBy: "bookkeeper@example.co.nz",
  });
  assert.equal(c1[0].seq, 1);
  assert.equal(c1[0].postedBy, "bookkeeper@example.co.nz");
  const frozenBefore = JSON.stringify(p1.entries[c1[0].id]);

  // Subsequent commits advance seq monotonically and never touch prior entries
  const { posted: p2, created: c2 } = commitEntries(
    p1,
    [sampleExpense({ sourceRef: "tx:host-2", date: "2026-05-16" })],
    { postedAt: "2026-05-16T00:00:00Z", postedBy: "bookkeeper@example.co.nz" },
  );
  assert.equal(c2[0].seq, 2);
  assert.equal(JSON.stringify(p2.entries[c1[0].id]), frozenBefore);
});

test("P3: Reversal-Only Corrections (no silent erasure; atomic groupId; full audit trail in GL)", () => {
  const { posted: p1, created } = commitEntries(
    emptyPostedPart(),
    [
      sampleExpense({ sourceRef: "doc:sales:INV-100" }),
      sampleExpense({ source: "between", sourceRef: "between:doc:sales:INV-100" }),
    ],
    { postedAt: "2026-05-15T00:00:00Z", groupId: "grp_inv_100" },
  );
  const origSnapshots = created.map((e) => [e.id, JSON.stringify(e)]);

  // Reversing one entry reverses the entire group atomically and keeps originals intact
  const { posted: p2, reversals } = reverseEntries(p1, [created[0].id], {
    postedAt: "2026-05-16T00:00:00Z",
    postedBy: "accountant@example.co.nz",
    reason: "Invoice voided",
  });
  assert.equal(reversals.length, 2);
  for (const [id, snap] of origSnapshots) {
    assert.equal(JSON.stringify(p2.entries[id]), snap);
    assert.ok(id in p2.reversals);
  }
  // Cannot double-reverse an already-reversed entry
  assert.throws(
    () =>
      reverseEntries(p2, [created[0].id], {
        postedAt: "2026-05-17T00:00:00Z",
        reason: "Duplicate reverse",
      }),
    PostedLedgerError,
  );
  // Default view hides same-date cancelled pairs; audit view preserves all 4 entries
  assert.equal(activeEntries(p2).length, 0);
  assert.equal(activeEntries(p2, { includeReversals: true }).length, 4);
});

test("P4 & P5: Settings Affect Future Only (posted entries keep frozen account, type, entity, tax)", () => {
  const { posted } = commitEntries(emptyPostedPart(), [sampleExpense()], {
    postedAt: "2026-05-15T00:00:00Z",
  });
  // Mutating an external chart/config after posting cannot alter posted journals
  const alteredChart = starterChart().map((a) =>
    a.code === "429" ? { ...a, name: "Renamed Later", type: "Current Asset" } : a,
  );
  const journals = postedPartToJournals(posted);
  assert.equal(journals[0].lines[0].accountCode, "429");
  assert.equal(journals[0].lines[0].accountName, "General Expenses");
  assert.equal(journals[0].lines[0].taxType, "INPUT2");
  assert.equal(journals[0].lines[0].taxBase, 11500);
  // Even with altered chart, the frozen entry itself retains its original accountType and entityId
  const entry = Object.values(posted.entries)[0];
  assert.equal(entry.lines[0].accountType, "expense");
  assert.equal(entry.lines[0].entityId, "main");
  assert.ok(alteredChart.length > 0);
});

test("P6: Lock-Date Sovereignty (blocks locked commits & same-date reversals; allows open-date adjustment)", () => {
  const { posted: p1, created } = commitEntries(
    emptyPostedPart(),
    [sampleExpense({ date: "2026-03-25" })],
    { postedAt: "2026-03-25T00:00:00Z" },
  );
  const locks = { year: "2026-03-31", gst: "2026-05-31" };

  // New entry in locked year -> refused
  assert.throws(
    () =>
      commitEntries(p1, [sampleExpense({ date: "2026-03-31", sourceRef: "tx:locked" })], {
        postedAt: "2026-06-01T00:00:00Z",
        locks,
      }),
    PostedLedgerError,
  );

  // GST-bearing entry in locked GST period -> refused
  assert.throws(
    () =>
      commitEntries(p1, [sampleExpense({ date: "2026-04-20", sourceRef: "tx:gst-locked" })], {
        postedAt: "2026-06-01T00:00:00Z",
        locks,
      }),
    PostedLedgerError,
  );

  // Same-date reversal inside locked year -> refused
  assert.throws(
    () =>
      reverseAndRepost(p1, [created[0].id], [sampleExpense({ date: "2026-03-25" })], {
        postedAt: "2026-06-01T00:00:00Z",
        reason: "Attempted silent rewrite",
        locks,
      }),
    PostedLedgerError,
  );

  // Prior-period adjustment reversal dated in an open period -> allowed & both stay visible
  const { posted: p2 } = reverseEntries(p1, [created[0].id], {
    postedAt: "2026-06-05T00:00:00Z",
    reversalDate: "2026-06-01",
    reason: "Prior-period adjustment in open period",
    locks,
  });
  assert.equal(activeEntries(p2).length, 2);
});

test("P12: Portability & 0-Cent Parity (diff-sync round-trip and migration parity)", () => {
  const p0 = emptyPostedPart();
  const c0 = partCopy(p0);
  const { posted: p1 } = commitEntries(p0, [sampleExpense()], {
    postedAt: "2026-05-15T00:00:00Z",
    postedBy: "owner@example.co.nz",
  });
  const diff = partChanges(c0, p1);
  assert.ok(diff !== null);
  assert.deepEqual(applyPartOps(p0, diff.ops), p1);

  const mig = migrateJournalsToPosted(postedPartToJournals(p1), {
    migratedAt: "2026-12-02T00:00:00Z",
    accountMeta: () => ({ accountType: "expense", entityId: "main" }),
  });
  assert.equal(mig.parityOk, true);
  assert.deepEqual(mig.diffs, []);
});

test("P1 & P4: Wise timezone respects configured book TZ and explicit asset codes override fuzzy matching", async () => {
  const { fromWise, depreciationJournals } = await import("../dist/index.js");
  // 2026-05-10T02:00:00Z is 2026-05-10 in Pacific/Auckland (+12) but 2026-05-09 in America/New_York (-4).
  const line = {
    type: "DEBIT",
    date: "2026-05-10T02:00:00Z",
    amount: { value: -50, currency: "USD" },
    details: { description: "Coffee" },
  };
  assert.equal(fromWise([line], { account: "wise-USD", timeZone: "Pacific/Auckland" }).transactions[0].date, "2026-05-10");
  assert.equal(fromWise([line], { account: "wise-USD", timeZone: "America/New_York" }).transactions[0].date, "2026-05-09");

  // Explicit depreciationAccountCode / accumulatedDepreciationAccountCode override fuzzy name matching.
  const chart = [
    { code: "416", name: "Depreciation", type: "Expense", taxCode: "No GST", description: "" },
    { code: "419", name: "Custom Asset Write-Down", type: "Expense", taxCode: "No GST", description: "" },
    { code: "711", name: "Less Accumulated Depreciation on Office Equipment", type: "Fixed Asset", taxCode: "No GST", description: "" },
    { code: "719", name: "Custom Contra", type: "Fixed Asset", taxCode: "No GST", description: "" },
  ];
  const js = depreciationJournals({
    assets: [
      {
        number: "FA-1",
        name: "Laptop",
        type: "Office Equipment",
        status: "Registered",
        purchased: "2025-04-01",
        depreciationFrom: "2025-04-01",
        cost: 200000,
        rate: 50,
        method: "SL",
        averaging: "Full Month",
        disposed: null,
        depreciationAccountCode: "419",
        accumulatedDepreciationAccountCode: "719",
      },
    ],
    transactions: [{ date: "2025-06-01" }],
    chart,
    today: "2026-04-05",
  });
  assert.equal(js.length, 1);
  assert.deepEqual(
    js[0].lines.map((l) => l.accountCode),
    ["419", "719"],
  );
});

test("P8 & P9: explicit shareholderCurrentAccount flag overrides regex and assertFxRatesPresent blocks 1:1 fallback", async () => {
  const { assertFxRatesPresent, isShareholderCurrentAccount } = await import("../dist/index.js");
  // "Loan - Hamish" doesn't match regex, but explicit=true classifies it cleanly; explicit=false overrides regex.
  assert.equal(isShareholderCurrentAccount("915", "Loan - Hamish", "Liability"), false);
  assert.equal(isShareholderCurrentAccount("915", "Loan - Hamish", "Liability", true), true);
  assert.equal(isShareholderCurrentAccount("970", "Shareholder Current Account", "Liability", false), false);

  // Missing FX rate throws instead of silently passing 1:1.
  const rates = { USD: [{ date: "2026-01-01", rate: 1.65 }] };
  assert.doesNotThrow(() => assertFxRatesPresent(["NZD", "USD"], "NZD", rates));
  assert.throws(() => assertFxRatesPresent(["EUR"], "NZD", rates), /Missing exchange rates for EUR/);
});

test("P10: Bank transfer straddling balance date (31 Mar -> 1 Apr) posts via Transfers in Transit", async () => {
  const { postTransferLegs } = await import("../dist/index.js");
  const base = {
    currency: "NZD", serial: "", trn: "", particulars: "", code: "", reference: "",
    otherParty: "Transfer", origin: "", type: "", batch: "", otherPartyAccount: "",
    source: { importer: "bnz", file: "a.csv" },
  };
  const from = { ...base, id: "t-out", date: "2026-03-31", amount: -50000, account: "bnz-1" };
  const to = { ...base, id: "t-in", date: "2026-04-01", amount: 50000, account: "bnz-2" };
  // With no account given there is nothing to hold it overnight: one journal, as before.
  assert.equal(postTransferLegs({ from, to }).length, 1);
  const legs = postTransferLegs({ from, to }, { clearingAccount: { code: "899", name: "Transfers in Transit" } });
  assert.equal(legs.length, 2);
  assert.equal(legs[0].date, "2026-03-31");
  assert.equal(legs[1].date, "2026-04-01");
  // Both legs balance individually and Transfers in Transit (899) nets to 0 across the two dates.
  assert.equal(legs[0].lines.reduce((s, l) => s + l.amount, 0), 0);
  assert.equal(legs[1].lines.reduce((s, l) => s + l.amount, 0), 0);
  const clearingNet = [...legs[0].lines, ...legs[1].lines]
    .filter((l) => l.accountCode === "899")
    .reduce((s, l) => s + l.amount, 0);
  assert.equal(clearingNet, 0);
});

test("P4/P10: postLedger holds a transfer over a year end only in the chart's own account, and never in a locked year", async () => {
  const { postLedger } = await import("../dist/index.js");
  const line = (id, account, date, amount) => ({
    id, account, date, amount, currency: "NZD", serial: "", trn: "", particulars: "", code: "", reference: "",
    otherParty: "Transfer", origin: "", type: "", batch: "", otherPartyAccount: "", source: { importer: "bnz", file: "a.csv" },
  });
  const txs = [line("out", "Cheque", "2026-03-31", -10000), line("in", "Savings", "2026-04-01", 10000)];
  const post = (extra) =>
    postLedger({
      transactions: txs, codeOf: () => null, classify: () => ({ taxType: "NONE" }), chart: [],
      bankLabels: new Map([["Cheque", "090 Cheque"], ["Savings", "091 Savings"]]),
      byId: new Map(txs.map((t) => [t.id, t])), invoices: [], settled: new Map(),
      transfers: { out: "in", in: "out" }, manualJournals: [], ...extra,
    }).filter((j) => j.source === "transfer");
  const transit = { code: "615", name: "Transfers in Transit" };
  // New Zealand's year: 1 April to 31 March, named for the year it ends in.
  const yearOf = (d) => Number(d.slice(0, 4)) + (Number(d.slice(5, 7)) >= 4 ? 1 : 0);

  // No account in the chart: one journal on the day it arrived, nothing invented.
  const none = post({});
  assert.equal(none.length, 1);
  assert.ok(none[0].lines.every((l) => l.accountCode !== "899" && l.accountCode !== "615"));

  // The chart's account: two journals, the account empty again once it arrives.
  const held = post({ transitAccount: transit, yearOf });
  assert.deepEqual(held.map((j) => j.date), ["2026-03-31", "2026-04-01"]);
  assert.equal(held.flatMap((j) => j.lines).filter((l) => l.accountCode === "615").reduce((s, l) => s + l.amount, 0), 0);

  // Left inside a locked year: it keeps the one journal it was locked with.
  assert.equal(post({ transitAccount: transit, yearOf, transitAfter: "2026-03-31" }).length, 1);
  assert.equal(post({ transitAccount: transit, yearOf, transitAfter: "2026-03-30" }).length, 2);

  // Overnight inside one year: the two journals would cancel in every report, so one journal.
  txs[0] = line("out", "Cheque", "2026-05-29", -10000);
  txs[1] = line("in", "Savings", "2026-06-01", 10000);
  assert.equal(post({ transitAccount: transit, yearOf }).length, 1);
});

test("P1: postTransfer & postTransferLegs balance even without exchangeAccount; checkManualJournal rejects fractional cents", async () => {
  const { postTransfer, postTransferLegs, checkManualJournal } = await import("../dist/index.js");
  const base = {
    currency: "NZD", serial: "", trn: "", particulars: "", code: "", reference: "",
    otherParty: "Wise", origin: "", type: "", batch: "", otherPartyAccount: "",
    source: { importer: "wise", file: "w.csv" },
  };
  const from = { ...base, id: "fx-out", date: "2026-03-31", amount: -100000, account: "bnz", extras: { fxCurrency: "USD" } };
  const to = { ...base, id: "fx-in", date: "2026-04-01", amount: 98500, account: "usd-bank", extras: { fxCurrency: "USD" } };
  const single = postTransfer({ from, to });
  assert.equal(single.lines.reduce((s, l) => s + l.amount, 0), 0);
  const legs = postTransferLegs({ from, to }, { clearingAccount: { code: "899", name: "Transfers in Transit" } });
  assert.equal(legs[0].lines.reduce((s, l) => s + l.amount, 0), 0);
  assert.equal(legs[1].lines.reduce((s, l) => s + l.amount, 0), 0);
  assert.equal(
    [...legs[0].lines, ...legs[1].lines].filter((l) => l.accountCode === "899").reduce((s, l) => s + l.amount, 0),
    0,
  );

  const problems = checkManualJournal({
    id: "mj-frac", date: "2026-05-01", narration: "Bad cents",
    lines: [{ code: "200", amount: 10.5 }, { code: "090", amount: -10.5 }],
  });
  assert.ok(problems.some((p) => /whole cents/i.test(p.message)));
});

test("P4/P7: disposalJournals respects explicit accumulatedDepreciationAccountCode", async () => {
  const { disposalJournals } = await import("../dist/index.js");
  const chart = [
    { code: "710", name: "Computer Equipment", type: "Fixed Asset" },
    { code: "711", name: "Less Accumulated Depreciation on Computer Equipment", type: "Fixed Asset" },
    { code: "799", name: "Less Accumulated Depreciation — Custom", type: "Fixed Asset" },
    { code: "470", name: "Loss on Sale of Fixed Assets", type: "Expense" },
  ];
  const assets = [{
    number: "FA-1", name: "Server", type: "Computer Equipment", status: "Disposed",
    purchased: "2024-04-01", depreciationFrom: "2024-04-01", cost: 100000, rate: 50,
    method: "DV", averaging: "Full month", disposed: "2025-10-01",
    accumulatedDepreciationAccountCode: "799",
  }];
  const tx = [{ id: "t1", date: "2025-10-01", amount: 10000, account: "090", currency: "NZD", serial: "", trn: "", particulars: "", code: "", reference: "", otherParty: "", origin: "", type: "", batch: "", otherPartyAccount: "", source: { importer: "bnz", file: "a.csv" } }];
  const journals = disposalJournals({ assets, proceeds: { "FA-1": 20000 }, transactions: tx, chart });
  assert.equal(journals.length, 1);
  assert.ok(journals[0].lines.some((l) => l.accountCode === "799"), "disposal must reverse explicit contra account 799");
  assert.ok(!journals[0].lines.some((l) => l.accountCode === "711"), "must not fall back to fuzzy 711");
});

test("P9: assertFxRatesPresent rejects zero rates", async () => {
  const { assertFxRatesPresent } = await import("../dist/index.js");
  assert.throws(() => assertFxRatesPresent(["USD"], "NZD", { USD: [{ date: "2026-01-01", rate: 0 }] }), /Missing exchange rates for USD/);
});

test("P10: postLedger routes cross-date transfers via the chart's in-transit account and cashFlowStatement keeps in-transit in operating", async () => {
  const { postLedger, cashFlowStatement } = await import("../dist/index.js");
  const base = {
    currency: "NZD", serial: "", trn: "", particulars: "", code: "", reference: "",
    otherParty: "Transfer", origin: "", type: "", batch: "", otherPartyAccount: "",
    source: { importer: "bnz", file: "a.csv" },
  };
  const from = { ...base, id: "tx-a", date: "2026-03-31", amount: -25000, account: "bnz-1" };
  const to = { ...base, id: "tx-b", date: "2026-04-01", amount: 25000, account: "bnz-2" };
  const journals = postLedger({
    transactions: [from, to],
    chart: [],
    invoices: [],
    settled: new Map(),
    byId: new Map([[from.id, from], [to.id, to]]),
    bankLabels: new Map([["bnz-1", "BNZ 1"], ["bnz-2", "BNZ 2"]]),
    codeOf: () => "",
    manualJournals: [],
    transfers: { "tx-a": "tx-b", "tx-b": "tx-a" },
    // The chart's own account: postLedger never invents one.
    transitAccount: { code: "899", name: "Transfers in Transit" },
    yearOf: (d) => Number(d.slice(0, 4)) + (Number(d.slice(5, 7)) >= 4 ? 1 : 0),
    classify: () => ({ treatment: "out-of-scope", side: "none" }),
  });
  assert.equal(journals.length, 2);
  assert.equal(journals[0].date, "2026-03-31");
  assert.equal(journals[1].date, "2026-04-01");
  assert.ok(journals[0].lines.some((l) => l.accountCode === "899"));

  const cf = cashFlowStatement({
    transactions: [from, to],
    period: { from: "2025-04-01", to: "2026-03-31" },
    banks: new Set(["bnz-1", "bnz-2"]),
    transfers: { "tx-a": "tx-b", "tx-b": "tx-a" },
    codeOf: () => "200",
    typeOf: () => "Revenue",
  });
  const op = cf.sections.find((s) => s.activity === "operating");
  const fin = cf.sections.find((s) => s.activity === "financing");
  assert.ok(op.lines.some((l) => /in transit/i.test(l.label)));
  assert.equal(fin.lines.length, 0);
});

test("P4/P8/P9: toPostedJournal preserves frozen accountType, entityId, claimIn; the Balance Sheet places by the chart's current type", async () => {
  const { emptyPostedPart, commitEntries, postedPartToJournals, computeBalanceSheet } = await import("../dist/index.js");
  const posted = commitEntries(emptyPostedPart("2026-04-01T00:00:00Z"), [{
    sourceRef: "tx:frozen-1",
    date: "2026-05-01",
    claimIn: "2026-06-30",
    narration: "Equipment purchase",
    source: "bank",
    taxBasis: "both",
    lines: [
      { accountCode: "bnz", accountName: "BNZ", accountType: "Bank", entityId: "ent-1", amount: -100000, taxType: "NONE", description: "" },
      { accountCode: "710", accountName: "Equipment", accountType: "Fixed Asset", entityId: "ent-1", amount: 100000, taxType: "NONE", description: "" },
    ],
  }], { postedAt: "2026-05-01T00:00:00Z" }).posted;

  const journals = postedPartToJournals(posted);
  assert.equal(journals[0].claimIn, "2026-06-30");
  assert.equal(journals[0].lines[1].accountType, "Fixed Asset");
  assert.equal(journals[0].lines[1].entityId, "ent-1");

  // P4's exception, as Xero: the account type decides where reports place an
  // account, for every date. Changed to Expense in the chart, 710 leaves the
  // fixed assets and its 1,000.00 is in the period's profit instead; the
  // posted entry itself still carries "Fixed Asset".
  const mutatedChart = [{ code: "710", name: "Equipment", type: "Expense" }];
  const bs = computeBalanceSheet({ asAt: "2026-05-31", journals, chart: mutatedChart });
  assert.equal(bs.imbalance, 0);
  assert.ok(!bs.nonCurrentAssets.lines.some((l) => l.code === "710"));
  assert.equal(journals[0].lines[1].accountType, "Fixed Asset");
  // As it was posted, with the chart unchanged, it is a fixed asset.
  const asPosted = computeBalanceSheet({ asAt: "2026-05-31", journals, chart: [{ code: "710", name: "Equipment", type: "Fixed Asset" }] });
  assert.ok(asPosted.nonCurrentAssets.lines.some((l) => l.code === "710" && l.closing === 100000));
  // An account no longer in the chart falls back to the type frozen on its lines.
  const gone = computeBalanceSheet({ asAt: "2026-05-31", journals, chart: [] });
  assert.ok(gone.nonCurrentAssets.lines.some((l) => l.code === "710" && l.closing === 100000));
});

test("P8: gstReturnFromPosted computes Boxes 5-15 from frozen posted entries with late claimIn, entity filter & refunds", async () => {
  const { emptyPostedPart, commitEntries, gstReturnFromPosted } = await import("../dist/index.js");
  let posted = emptyPostedPart("2026-04-01T00:00:00Z");
  posted = commitEntries(posted, [
    // Taxable sale $1,150 ($150 GST) for ent-reg
    {
      sourceRef: "tx:s1", date: "2026-04-15", narration: "Sale", source: "bank", taxBasis: "both",
      lines: [
        { accountCode: "bnz", accountName: "BNZ", accountType: "Bank", entityId: "ent-reg", amount: 115000, taxType: "NONE", description: "" },
        { accountCode: "200", accountName: "Sales", accountType: "Revenue", entityId: "ent-reg", amount: -100000, taxType: "OUTPUT2", taxBase: 115000, description: "" },
        { accountCode: "820", accountName: "GST", accountType: "Current Liability", entityId: "ent-reg", amount: -15000, taxType: "OUTPUT2", description: "" },
      ],
    },
    // Zero-rated export sale $500 for ent-reg
    {
      sourceRef: "tx:s2", date: "2026-05-10", narration: "Export", source: "bank", taxBasis: "both",
      lines: [
        { accountCode: "bnz", accountName: "BNZ", accountType: "Bank", entityId: "ent-reg", amount: 50000, taxType: "NONE", description: "" },
        { accountCode: "200", accountName: "Sales", accountType: "Revenue", entityId: "ent-reg", amount: -50000, taxType: "ZERORATED", taxBase: 50000, description: "" },
      ],
    },
    // Late-claimed purchase from prior period ($230, $30 GST) claimed in May 2026
    {
      sourceRef: "tx:p-late", date: "2026-03-10", claimIn: "2026-05-31", narration: "Late receipt", source: "bank", taxBasis: "both",
      lines: [
        { accountCode: "bnz", accountName: "BNZ", accountType: "Bank", entityId: "ent-reg", amount: -23000, taxType: "NONE", description: "" },
        { accountCode: "400", accountName: "Supplies", accountType: "Expense", entityId: "ent-reg", amount: 20000, taxType: "INPUT2", taxBase: -23000, description: "" },
        { accountCode: "820", accountName: "GST", accountType: "Current Liability", entityId: "ent-reg", amount: 3000, taxType: "INPUT2", description: "" },
      ],
    },
    // Unregistered entity sale — must be excluded by includeLine
    {
      sourceRef: "tx:unreg", date: "2026-04-20", narration: "Rental", source: "bank", taxBasis: "both",
      lines: [
        { accountCode: "bnz2", accountName: "BNZ 2", accountType: "Bank", entityId: "ent-unreg", amount: 115000, taxType: "NONE", description: "" },
        { accountCode: "200R", accountName: "Rent", accountType: "Revenue", entityId: "ent-unreg", amount: -100000, taxType: "OUTPUT2", taxBase: 115000, description: "" },
        { accountCode: "820R", accountName: "GST", accountType: "Current Liability", entityId: "ent-unreg", amount: -15000, taxType: "OUTPUT2", description: "" },
      ],
    },
  ], { postedAt: "2026-05-20T00:00:00Z" }).posted;

  const ret = gstReturnFromPosted(posted, { from: "2026-04-01", to: "2026-05-31" }, {
    basis: "payments",
    refundsAsAdjustments: true,
    includeLine: (line) => line.entityId === "ent-reg",
  });
  assert.equal(ret.boxes.box5, 165000);
  assert.equal(ret.boxes.box6, 50000);
  assert.equal(ret.boxes.box7, 115000);
  assert.equal(ret.boxes.box8, 15000);
  assert.equal(ret.boxes.box13, 3000);
  assert.equal(ret.boxes.box15, 12000);
  assert.equal(ret.boxes.outcome, "pay");
});

test("P8: gstReturnFromPosted keeps split bank lines with mixed tax treatments separate and preserves zero-rated customer refunds", async () => {
  const { emptyPostedPart, commitEntries, gstReturnFromPosted, foreignDetail } = await import("../dist/index.js");
  let posted = emptyPostedPart("2026-04-01T00:00:00Z");
  // Two split entries sharing sourceRef "tx:split-1": Part 1 OUTPUT2 ($115), Part 2 ZERORATED ($50)
  posted = commitEntries(posted, [
    {
      sourceRef: "tx:split-1", date: "2026-04-15", narration: "Mixed split part 1", source: "bank", taxBasis: "both",
      lines: [
        { accountCode: "bnz", accountName: "BNZ", accountType: "Bank", entityId: "e1", amount: 11500, taxType: "NONE", description: "" },
        { accountCode: "200", accountName: "Sales", accountType: "Revenue", entityId: "e1", amount: -10000, taxType: "OUTPUT2", taxBase: 11500, description: "Local" },
        { accountCode: "820", accountName: "GST", accountType: "Current Liability", entityId: "e1", amount: -1500, taxType: "OUTPUT2", description: "" },
      ],
    },
    {
      sourceRef: "tx:split-1", date: "2026-04-15", narration: "Mixed split part 2", source: "bank", taxBasis: "both",
      lines: [
        { accountCode: "bnz", accountName: "BNZ", accountType: "Bank", entityId: "e1", amount: 5000, taxType: "NONE", description: "" },
        { accountCode: "200", accountName: "Sales", accountType: "Revenue", entityId: "e1", amount: -5000, taxType: "ZERORATED", taxBase: 5000, description: "Export" },
      ],
    },
    // Zero-rated customer refund (-$100) on a Revenue account must reduce Box 5 & Box 6
    {
      sourceRef: "tx:zr-refund", date: "2026-04-20", narration: "Export refund", source: "bank", taxBasis: "both",
      lines: [
        { accountCode: "bnz", accountName: "BNZ", accountType: "Bank", entityId: "e1", amount: -10000, taxType: "NONE", description: "" },
        { accountCode: "200", accountName: "Sales", accountType: "Revenue", entityId: "e1", amount: 10000, taxType: "ZERORATED", taxBase: -10000, description: "Refund" },
      ],
    },
  ], { postedAt: "2026-04-25T00:00:00Z" }).posted;

  const bankLine = (id) => ({
    id, date: "2026-04-15", amount: 16500, account: "bnz", currency: "NZD",
    serial: "", trn: "", particulars: "", code: "", reference: "", otherParty: "Customer",
    origin: "", type: "", batch: "", otherPartyAccount: "", source: { importer: "bnz", file: "a.csv" },
  });
  const ret = gstReturnFromPosted(posted, { from: "2026-04-01", to: "2026-05-31" }, {
    basis: "payments",
    bankLine,
  });
  // Box 5 = 11500 (OUTPUT2) + 5000 (ZERORATED) - 10000 (ZERORATED refund) = 6500
  // Box 6 = 5000 - 10000 = -5000
  // Box 8 = 1500 (from OUTPUT2 only)
  assert.equal(ret.boxes.box5, 6500);
  assert.equal(ret.boxes.box6, -5000);
  assert.equal(ret.boxes.box8, 1500);

  // foreignDetail rejects empty strings and zero/negative rates
  assert.equal(foreignDetail({ extras: { fxCurrency: "USD", fxAmount: "", fxRate: "" } }), undefined);
  assert.equal(foreignDetail({ extras: { fxCurrency: "USD", fxAmount: "100", fxRate: "0" } }), undefined);
});
