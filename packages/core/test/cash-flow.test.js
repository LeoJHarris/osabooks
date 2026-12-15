import assert from "node:assert/strict";
import test from "node:test";
import {
  cashFlowActivity,
  cashFlowFromJournals,
  cashFlowStatement,
  formatChartOfAccounts,
  indirectCashFlowFromJournals,
  parseChartOfAccounts,
  starterChartFor,
} from "../dist/index.js";

const line = (id, account, date, amount, code) => ({ id, account, date, amount, otherParty: "", code });
const types = {
  "Sales - 200": "Revenue",
  "Rates - 420": "Expense",
  "GST - 820": "Current Liability",
  "Computer Equipment - 720": "Fixed Asset",
  "Loan - 900": "Non-current Liability",
  "Owner Drawings - 980": "Equity",
};

const transactions = [
  line("a", "bank1", "2025-04-10", 100000, "Sales - 200"),
  line("b", "bank1", "2025-05-01", -20000, "Rates - 420"),
  line("c", "bank1", "2025-06-01", -15000, "GST - 820"),
  line("d", "bank1", "2025-07-01", -250000, "Computer Equipment - 720"),
  line("e", "bank1", "2025-08-01", 500000, "Loan - 900"),
  line("f", "bank1", "2025-09-01", -30000, "Owner Drawings - 980"),
  line("g", "bank1", "2025-10-01", -5000, null),
  // A transfer between the entity's own accounts, and one to another entity's.
  line("t1", "bank1", "2025-11-01", -40000, null),
  line("t2", "bank2", "2025-11-01", 40000, null),
  line("x1", "bank1", "2025-12-01", -10000, null),
  line("x2", "other", "2025-12-01", 10000, null),
  // Before the period: carries the opening balance forward.
  line("p", "bank1", "2025-03-15", 7000, "Sales - 200"),
];

const statement = () =>
  cashFlowStatement({
    transactions,
    codeOf: (t) => t.code,
    typeOf: (code) => types[code] ?? null,
    period: { from: "2025-04-01", to: "2026-03-31" },
    banks: new Set(["bank1", "bank2"]),
    transfers: { t1: "t2", t2: "t1", x1: "x2", x2: "x1" },
    opening: { asAt: "2025-03-01", accounts: { bank1: 50000, bank2: 0 } },
  });

test("bank lines fall under operating, investing and financing by their account", () => {
  const s = statement();
  const [operating, investing, financing] = s.sections;
  assert.equal(operating.total, 100000 - 20000 - 15000 - 5000);
  assert.equal(s.uncodedCount, 1);
  assert.equal(investing.total, -250000);
  assert.equal(financing.total, 500000 - 30000 - 10000);
});

test("own transfers drop out, and the statement adds up from opening to closing cash", () => {
  const s = statement();
  assert.equal(s.openingCash, 57000);
  const sum = s.sections.reduce((t, x) => t + x.total, 0);
  assert.equal(sum, s.netChange);
  assert.equal(s.closingCash, s.openingCash + s.netChange);
  assert.equal(s.openingKnown, true);
});

test("a loan or drawings is financing by its confirmed sub-type, whatever type it was given; money lent out is investing", () => {
  assert.equal(cashFlowActivity("Current Liability", "Loan - 900", "loan_payable"), "financing");
  assert.equal(cashFlowActivity("Current Asset", "Loan to Tui Ridge", "loan_receivable"), "investing");
  assert.equal(cashFlowActivity("Equity", "Owner Funds Introduced", "owner_capital"), "financing");
  assert.equal(cashFlowActivity("Expense", "Rates", "standard"), "operating");
});

test("a name alone moves nothing (P4): an unconfirmed or Standard account goes by its type", () => {
  assert.equal(cashFlowActivity("Current Liability", "Loan - 900"), "operating");
  assert.equal(cashFlowActivity("Current Liability", "Loan - 900", "standard"), "operating");
  assert.equal(cashFlowActivity("Expense", "Owner Drawings"), "operating");
  assert.equal(cashFlowActivity("Fixed Asset", "Accumulated Depreciation - Vehicles"), "investing");
});

test("interest is operating, even on a mortgage or a loan", () => {
  // "Mortgage interest" matched "mortgage" and went under financing.
  assert.equal(cashFlowActivity("Expense", "Mortgage interest"), "operating");
  assert.equal(cashFlowActivity("Overhead", "Interest on loan - 437RL"), "operating");
  assert.equal(cashFlowActivity("Revenue", "Interest on loan to Tui Ridge"), "operating");
  assert.equal(cashFlowActivity("Expense", "Owner Drawings", "owner_drawings"), "financing");
});

test("a loan account is not cash: money moved to it is financing, by loan", () => {
  const s = cashFlowStatement({
    transactions: [
      line("r", "bank1", "2025-05-01", 200000, "Sales - 200"),
      line("l1", "bank1", "2025-06-01", -97170, null),
      line("l2", "home-loan", "2025-06-01", 97170, null),
      line("i", "home-loan", "2025-06-30", -50000, "Interest - 437"),
    ],
    codeOf: (t) => t.code,
    typeOf: (code) => types[code] ?? (code === "Interest - 437" ? "Expense" : null),
    period: { from: "2025-04-01", to: "2026-03-31" },
    banks: new Set(["bank1", "home-loan"]),
    loanAccounts: new Set(["home-loan"]),
    accountName: (a) => (a === "home-loan" ? "Home Loan" : a),
    transfers: { l1: "l2", l2: "l1" },
  });
  const financing = s.sections[2];
  assert.equal(financing.lines[0].label, "Loan repayments and drawdowns: Home Loan");
  assert.equal(financing.total, -97170);
  // The loan's own lines -- interest charged to it -- are not cash moving.
  assert.equal(s.netChange, 200000 - 97170);
});

test("indirect cash flow reconciles Net Profit + depreciation + working capital to Direct cash flow to the cent", () => {
  const typeMap = {
    "200": "Revenue",
    "400": "Expense",
    "416": "Depreciation",
    "610": "Current Asset",
    "720": "Fixed Asset",
    "721": "Fixed Asset",
    "800": "Current Liability",
    "820": "Current Liability",
    "900": "Non-current Liability",
    "980": "Equity",
  };
  const nameMap = {
    "200": "Sales",
    "400": "General Expenses",
    "416": "Depreciation",
    "610": "Accounts Receivable",
    "720": "Computer Equipment",
    "721": "Less Accumulated Depreciation on Equipment",
    "800": "Accounts Payable",
    "820": "GST",
    "900": "Bank Loan",
    "980": "Owner Drawings",
  };
  const j = (id, date, lines) => ({
    transactionId: id,
    date,
    narration: id,
    source: "manual",
    lines: lines.map(([accountCode, amount]) => ({
      accountCode,
      accountName: nameMap[accountCode] ?? accountCode,
      amount,
      taxType: "NONE",
    })),
  });

  const journals = [
    // Sales invoice: $100,000 + $15,000 GST = $115,000
    j("inv-1", "2025-05-01", [["610", 11500000], ["200", -10000000], ["820", -1500000]]),
    // Customer pays $92,000 (leaves $23,000 in AR)
    j("pay-1", "2025-06-01", [["bank1", 9200000], ["610", -9200000]]),
    // Supplier bill: $40,000 + $6,000 GST = $46,000
    j("bill-1", "2025-07-01", [["400", 4000000], ["820", 600000], ["800", -4600000]]),
    // Paid supplier $34,500 (leaves $11,500 in AP)
    j("bpay-1", "2025-08-01", [["800", 3450000], ["bank1", -3450000]]),
    // Paid $5,000 GST to IRD (net GST owed increased by $4,000)
    j("gst-1", "2025-09-01", [["820", 500000], ["bank1", -500000]]),
    // Non-cash depreciation: $8,000
    j("dep-1", "2026-03-31", [["416", 800000], ["721", -800000]]),
    // Investing: bought equipment for $12,000 cash
    j("fa-1", "2025-10-01", [["720", 1200000], ["bank1", -1200000]]),
    // Financing: loan drawdown $20,000 and owner drawings $3,000
    j("loan-1", "2025-11-01", [["bank1", 2000000], ["900", -2000000]]),
    j("draw-1", "2025-12-01", [["980", 300000], ["bank1", -300000]]),
  ];

  const opts = {
    journals,
    period: { from: "2025-04-01", to: "2026-03-31" },
    banks: new Set(["bank1"]),
    typeOf: (c) => typeMap[c] ?? null,
    nameOf: (c) => nameMap[c] ?? c,
    detailTypeOf: (c) => (c === "721" ? "accumulated_depreciation" : undefined),
    opening: { asAt: "2025-04-01", accounts: { bank1: 1000000 } },
  };

  const direct = cashFlowFromJournals(opts);
  const indirect = indirectCashFlowFromJournals(opts);

  // Exact 0-cent match on totals and cash balances
  assert.equal(indirect.openingCash, direct.openingCash);
  assert.equal(indirect.netChange, direct.netChange);
  assert.equal(indirect.closingCash, direct.closingCash);
  assert.equal(indirect.sections[0].total, direct.sections[0].total);
  assert.equal(indirect.sections[1].total, direct.sections[1].total);
  assert.equal(indirect.sections[2].total, direct.sections[2].total);

  // Verify exact indirect line breakdown
  const op = new Map(indirect.sections[0].lines.map((l) => [l.label, l.amount]));
  assert.equal(op.get("Net profit"), 5200000);
  assert.equal(op.get("Depreciation & amortisation (non-cash)"), 800000);
  assert.equal(op.get("Change in Accounts Receivable"), -2300000);
  assert.equal(op.get("Change in Accounts Payable"), 1150000);
  assert.equal(op.get("Change in GST"), 400000);
  assert.equal(indirect.sections[0].total, 5250000);
  assert.equal(indirect.sections[1].total, -1200000);
  assert.equal(indirect.sections[2].total, 1700000);
  assert.equal(indirect.closingCash, 6750000);
});

test("detailType decides Cash Flow and round-trips through default COAs", () => {
  // Custom-named accounts without matching keywords
  assert.equal(cashFlowActivity("Current Liability", "ANZ Business Facility"), "operating");
  assert.equal(cashFlowActivity("Current Liability", "ANZ Business Facility", "loan_payable"), "financing");
  assert.equal(cashFlowActivity("Current Asset", "Intercompany Advance"), "operating");
  assert.equal(cashFlowActivity("Current Asset", "Intercompany Advance", "loan_receivable"), "investing");

  // Default charts carry detailType and round-trip cleanly through CSV export/import
  for (const country of ["nz", "au", "us", "kr"]) {
    const chart = starterChartFor(country);
    assert.ok(chart.some((a) => a.detailType === "accumulated_depreciation"), `${country} starter chart has accumulated_depreciation`);
    assert.ok(chart.some((a) => a.detailType === "depreciation_expense"), `${country} starter chart has depreciation_expense`);
    assert.ok(chart.some((a) => a.detailType === "owner_drawings"), `${country} starter chart has owner_drawings`);
    const roundTripped = parseChartOfAccounts(formatChartOfAccounts(chart)).accounts;
    assert.deepEqual(
      roundTripped.map((a) => [a.code, a.detailType]),
      chart.map((a) => [a.code, a.detailType]),
      `${country} detailType round-trips`,
    );
  }
});
