import test from "node:test";
import assert from "node:assert/strict";
import {
  cashFlowFromJournals,
  commitEntries,
  depositPayment,
  emptyPostedPart,
  entriesMatchDrafts,
  fromPostedJournal,
  gstReturn,
  invoiceTaxShares,
  jobProfits,
  leaveBalance,
  outsidePaymentJournals,
  outsideSales,
  postInvoice,
  postTransaction,
  postedPartToJournals,
  profitAndLossByClass,
  settledGst,
  taxSummary,
  terminationLeavePayout,
  trialBalance,
} from "../dist/index.js";

const meta = () => ({ accountType: "expense", entityId: "" });

test("a line's own class and job survive the persisted General Ledger", () => {
  const bill = {
    number: "B-1",
    kind: "purchase",
    contact: "Timber Co",
    reference: "",
    issued: "2026-05-01",
    due: null,
    total: 34500,
    tax: 4500,
    paid: 0,
    outstanding: 34500,
    status: "Approved",
    lines: [
      { description: "Framing", accountCode: "473", taxType: "15% GST on Expenses", net: 10000, tax: 1500, gross: 11500, className: "17 Rimu", jobId: "J1" },
      { description: "Timber", accountCode: "473", taxType: "15% GST on Expenses", net: 20000, tax: 3000, gross: 23000, className: "4 Matai", jobId: "J2" },
    ],
  };
  const journal = postInvoice(bill);
  const draft = fromPostedJournal(journal, { sourceRef: "doc:purchase:B-1", accountMeta: meta });
  const { posted, created } = commitEntries(emptyPostedPart(), [draft], { postedAt: "2026-05-02T00:00:00Z" });
  const [back] = postedPartToJournals(posted);
  const tagged = back.lines.filter((l) => l.jobId !== undefined).map((l) => [l.className, l.jobId, l.amount]);
  assert.deepEqual(tagged, [
    ["17 Rimu", "J1", 10000],
    ["4 Matai", "J2", 20000],
  ]);
  // A change of job alone is a change to what was posted.
  const moved = { ...journal, lines: journal.lines.map((l) => (l.jobId === "J1" ? { ...l, jobId: "J2" } : l)) };
  const redraft = fromPostedJournal(moved, { sourceRef: "doc:purchase:B-1", accountMeta: meta });
  assert.equal(entriesMatchDrafts(created, [draft]), true);
  assert.equal(entriesMatchDrafts(created, [redraft]), false);
});

test("job profits and the P&L by job count a line's own job, by the job's label", () => {
  const held = {
    jobs: [
      { id: "J1", name: "Rimu St", customer: "" },
      { id: "J2", name: "Matai Rd", customer: "Smith" },
    ],
    assigned: {},
  };
  const bill = {
    number: "B-2",
    kind: "purchase",
    contact: "Timber Co",
    reference: "",
    issued: "2026-05-01",
    due: null,
    total: 34500,
    tax: 4500,
    paid: 0,
    outstanding: 34500,
    status: "Approved",
    lines: [
      { description: "Framing", accountCode: "473", taxType: "15% GST on Expenses", net: 10000, tax: 1500, gross: 11500, jobId: "J1" },
      { description: "Timber", accountCode: "473", taxType: "15% GST on Expenses", net: 20000, tax: 3000, gross: 23000, jobId: "J2" },
    ],
  };
  const journals = [postInvoice(bill)];
  const profits = jobProfits(journals, held, (code) => (code === "473" ? "cost" : null));
  assert.equal(profits.find((p) => p.job.id === "J1")?.costs, 10000);
  assert.equal(profits.find((p) => p.job.id === "J2")?.costs, 20000);
  const labels = new Map([["J1", "Rimu St"], ["J2", "Matai Rd (Smith)"]]);
  const byJob = profitAndLossByClass(journals, {}, (c) => c === "473", { from: "2026-04-01", to: "2027-03-31" }, {
    lineField: "jobId",
    lineLabel: (id) => labels.get(id) ?? id,
  });
  assert.equal(byJob.find((c) => c.name === "Rimu St")?.byAccount.get("473"), 10000);
  assert.equal(byJob.find((c) => c.name === "Matai Rd (Smith)")?.byAccount.get("473"), 20000);
});

test("final holiday pay: the 8% takes in the last period's pay and the leave paid out (Holidays Act s 25)", () => {
  // Two anniversaries in, nothing taken: 8 weeks owed, and $10,400 earned
  // since the last anniversary.
  const bal = leaveBalance({
    employeeId: "e1",
    startDate: "2024-04-01",
    asAt: "2026-06-30",
    pays: [{ date: "2026-05-15", gross: 1040000 }],
    taken: [],
    ordinaryWeeklyPay: 100000,
  });
  assert.equal(bal.annualWeeks, 8);
  const payout = terminationLeavePayout(bal, { finalPeriodGross: 200000 });
  assert.ok(payout !== null);
  const entitled = Math.round(8 * bal.weeklyRate);
  assert.equal(payout.entitledWeeksPay, entitled);
  // 8% of (10,400 + 2,000 final period + the entitled payout).
  assert.equal(payout.accrued8PercentPay, Math.round((1040000 + 200000 + entitled) * 0.08));
  assert.equal(payout.gross, entitled + payout.accrued8PercentPay);
  // More than the balance alone said was owing, which left both out.
  assert.ok(payout.gross > bal.owing);
});

test("a deposit paying a mixed-rate invoice returns its GST once, on either basis", () => {
  // $500 no-GST + $650 with 15% GST ($84.78): a $1,150 deposit with GST pays it.
  const sale = {
    number: "INV-77",
    kind: "sales",
    contact: "Harbour Cafe",
    reference: "",
    issued: "2026-03-10",
    due: "2026-03-20",
    total: 115000,
    tax: 8478,
    paid: 0,
    outstanding: 115000,
    status: "Approved",
    lines: [
      { description: "Hire", accountCode: "200", taxType: "No GST", net: 50000, tax: 0, gross: 50000 },
      { description: "Coffee", accountCode: "200", taxType: "15% GST on Income", net: 56522, tax: 8478, gross: 65000 },
    ],
  };
  const deposit = {
    id: "dep-1",
    date: "2026-03-01",
    contact: "Harbour Cafe",
    reference: "D1",
    gross: 115000,
    tax: 15000,
    net: 100000,
    taxType: "OUTPUT2",
    bankAccount: "bnz",
    transactionId: "t-dep",
    liabilityAccount: "835",
  };
  const received = postTransaction(
    { id: "t-dep", account: "bnz", date: "2026-03-01", amount: 115000, otherParty: "Harbour Cafe", particulars: "", code: "", reference: "" },
    [{ amount: 115000, code: "835", classification: { treatment: "standard", side: "sales" } }],
    { resolveAccount: (code) => ({ code, name: code === "835" ? "Customer deposits" : code }) },
  );
  const payment = depositPayment(deposit, [sale], { amount: 115000, owing: 115000, date: "2026-03-10", accountCode: "835" });
  const paidSale = { ...sale, paidOutside: [payment] };
  const journals = [
    received,
    postInvoice(paidSale),
    ...outsidePaymentJournals(paidSale, {
      control: { code: "610", name: "Accounts Receivable" },
      gst: { code: "820", name: "GST" },
      resolveAccount: (code) => ({ code, name: code === "835" ? "Customer deposits" : code }),
    }),
  ];
  const gst = (basis) => {
    const s = taxSummary(journals, { basis });
    return s.box8 - s.box12;
  };
  assert.equal(gst("invoice"), 8478);
  assert.equal(gst("payments"), 8478);
  // And the books balance, with the deposit and the receivable both cleared.
  const balances = new Map(trialBalance(journals).rows.map((r) => [r.accountCode, r.balance]));
  assert.equal(balances.get("835") ?? 0, 0);
  assert.equal(balances.get("610") ?? 0, 0);
  assert.equal(balances.get("820"), -8478, "GST account holds the invoice's GST alone");
});

test("GL cash flow: a mid-year start opens at its balances; loans and other entities' banks are transfers", () => {
  const journals = [
    {
      transactionId: "t1",
      date: "2026-08-10",
      narration: "Sale",
      source: "bank",
      taxBasis: "both",
      lines: [
        { accountCode: "bnz", accountName: "BNZ", amount: 11500, taxType: "NONE", description: "" },
        { accountCode: "200", accountName: "Sales", amount: -10000, taxType: "OUTPUT2", taxBase: -11500, description: "" },
        { accountCode: "820", accountName: "GST", amount: -1500, taxType: "NONE", description: "" },
      ],
    },
    {
      transactionId: "t2",
      date: "2026-09-01",
      narration: "Loan repayment",
      source: "between",
      taxBasis: "both",
      lines: [
        { accountCode: "bnz", accountName: "BNZ", amount: -50000, taxType: "NONE", description: "" },
        { accountCode: "home-loan", accountName: "home-loan", amount: 50000, taxType: "NONE", description: "" },
      ],
    },
    {
      transactionId: "t3",
      date: "2026-09-05",
      narration: "To the trust",
      source: "between",
      taxBasis: "both",
      lines: [
        { accountCode: "bnz", accountName: "BNZ", amount: -20000, taxType: "NONE", description: "" },
        { accountCode: "trust-acct", accountName: "trust-acct", amount: 20000, taxType: "NONE", description: "" },
      ],
    },
  ];
  const statement = cashFlowFromJournals({
    journals,
    period: { from: "2026-04-01", to: "2027-03-31" },
    banks: new Set(["bnz", "kiwi"]),
    loanAccounts: new Set(["home-loan"]),
    otherBanks: new Map([["home-loan", "Home loan"], ["trust-acct", "Trust account"]]),
    typeOf: (code) => (code === "200" ? "Revenue" : null),
    opening: { asAt: "2026-07-01", accounts: { bnz: 100000 } },
  });
  // Books starting 1 July: the period opens at what the bank held then.
  assert.equal(statement.openingCash, 100000);
  assert.equal(statement.closingCash, 100000 + 11500 - 50000 - 20000);
  // Only one of the two banks has an opening balance.
  assert.equal(statement.openingKnown, false);
  const financing = statement.sections.find((s) => s.activity === "financing");
  assert.deepEqual(
    financing.lines.map((l) => [l.label, l.amount]).sort(),
    [
      ["Home loan", -50000],
      ["Transfers with Trust account", -20000],
    ],
  );
});

// ---------------------------------------------------------------------------
// Zero-rated sales paid for: Box 5 and Box 6 on the payments basis, whichever
// way the money came in.

const exportSale = (lines, total, tax) => ({
  number: "INV-90",
  kind: "sales",
  contact: "Tokyo Imports",
  reference: "",
  issued: "2026-05-01",
  due: "2026-05-20",
  total,
  tax,
  paid: 0,
  outstanding: total,
  status: "Approved",
  lines,
});
const zeroLine = { description: "Export", accountCode: "200", taxType: "Zero Rated", net: 100000, tax: 0, gross: 100000 };
const taxedLine = { description: "Local", accountCode: "200", taxType: "15% GST on Income", net: 20000, tax: 3000, gross: 23000 };
const exemptLine = { description: "Interest", accountCode: "270", taxType: "No GST", net: 10000, tax: 0, gross: 10000 };

test("invoiceTaxShares: taxed, zero-rated and the rest; a bill has no zero-rated share", () => {
  const mixed = exportSale([zeroLine, taxedLine, exemptLine], 133000, 3000);
  const shares = invoiceTaxShares(mixed);
  assert.ok(Math.abs(shares.taxable - 23000 / 133000) < 1e-9);
  assert.ok(Math.abs(shares.zeroRated - 100000 / 133000) < 1e-9);
  assert.equal(invoiceTaxShares({ ...mixed, kind: "purchase" }).zeroRated, 0);
});

test("a wholly zero-rated sale paid outside the bank is in Box 5 and Box 6 (journals and the bank-line return)", () => {
  const sale = { ...exportSale([zeroLine], 100000, 0), paidOutside: [{ date: "2026-05-10", amount: 100000, accountCode: "Cash" }] };
  const journals = outsidePaymentJournals(sale, { control: { code: "610", name: "Accounts Receivable" } });
  const s = taxSummary(journals, { basis: "payments" });
  assert.equal(s.box5, 100000);
  assert.equal(s.box6, 100000);
  assert.equal(s.box8, 0);
  const others = outsideSales([sale], { from: "2026-05-01", to: "2026-05-31" });
  assert.deepEqual(others.map((o) => [o.gross, o.gst, o.zeroRated]), [[100000, 0, 100000]]);
  const ret = gstReturn([], { from: "2026-05-01", to: "2026-05-31" }, {
    resolve: () => ({ treatment: "out-of-scope", side: "none" }),
    basis: "payments",
    otherSales: others,
  });
  assert.equal(ret.boxes.box5, 100000);
  assert.equal(ret.boxes.box6, 100000);
});

test("a bank line paying a mixed sale divides three ways, the same in the ledger and in the return", () => {
  const sale = exportSale([zeroLine, taxedLine, exemptLine], 133000, 3000);
  const shares = invoiceTaxShares(sale);
  const receipt = { id: "r9", account: "090", date: "2026-05-10", amount: 133000, otherParty: "Tokyo Imports", particulars: "", code: "", reference: "" };
  const journal = postTransaction(receipt, [], {
    settles: { number: sale.number, kind: "sales", taxType: "OUTPUT2", total: sale.total, ...shares },
  });
  const s = taxSummary([journal], { basis: "payments" });
  assert.equal(s.box5, 123000, "taxed 23,000 + zero-rated 100,000; the no-GST part is outside");
  assert.equal(s.box6, 100000);
  assert.equal(s.box8, 3000);
  assert.equal(journal.lines.reduce((sum, l) => sum + l.amount, 0), 0);

  const settled = settledGst([receipt], {}, () => ({ side: "sales", number: sale.number, ...shares }));
  assert.deepEqual(settled.transactions.map((t) => [t.id, t.amount]), [["r9#taxed", 23000], ["r9#zero", 100000], ["r9#untaxed", 10000]]);
  assert.equal(settled.overrides["r9#zero"].treatment, "zero-rated");
  // A bill's payment never takes a zero-rated share.
  const bill = settledGst([{ ...receipt, id: "p9", amount: -50000 }], {}, () => ({ side: "purchases", taxable: 0, zeroRated: 1, number: "B-9" }));
  assert.equal(bill.overrides["p9"].treatment, "exempt");
});

test("a deposit paying a zero-rated sale: Box 6 has the sale, and nothing is handed back", () => {
  const sale = exportSale([zeroLine], 100000, 0);
  const deposit = {
    id: "dep-z", date: "2026-04-20", contact: "Tokyo Imports", reference: "", gross: 100000, tax: 0, net: 100000,
    taxType: "NONE", bankAccount: "090", transactionId: "t-z", liabilityAccount: "835",
  };
  const payment = depositPayment(deposit, [sale], { amount: 100000, owing: 100000, date: "2026-05-01", accountCode: "835" });
  const journals = outsidePaymentJournals({ ...sale, paidOutside: [payment] }, { control: { code: "610", name: "Accounts Receivable" }, gst: { code: "820", name: "GST" } });
  assert.equal(journals.length, 1, "no GST to hand back");
  const s = taxSummary(journals, { basis: "payments" });
  assert.equal(s.box5, 100000);
  assert.equal(s.box6, 100000);
});

test("GL cash flow says uncoded bank lines, in operating", () => {
  const statement = cashFlowFromJournals({
    journals: [
      {
        transactionId: "u1", date: "2026-05-01", narration: "?", source: "bank", taxBasis: "both",
        lines: [
          { accountCode: "bnz", accountName: "BNZ", amount: -4000, taxType: "NONE", description: "" },
          { accountCode: "", accountName: "(uncoded)", amount: 4000, taxType: "NONE", description: "" },
        ],
      },
    ],
    period: { from: "2026-04-01", to: "2027-03-31" },
    banks: new Set(["bnz"]),
    typeOf: () => null,
  });
  assert.equal(statement.uncodedCount, 1);
  assert.equal(statement.uncoded, -4000);
  const operating = statement.sections.find((s) => s.activity === "operating");
  assert.equal(operating.total, -4000);
  assert.equal(operating.lines.length, 0);
  assert.equal(statement.netChange, -4000);
});
