import test from "node:test";
import assert from "node:assert/strict";
import {
  annualToMonthly,
  cashFlowFromJournals,
  convertPoToBill,
  leaveBalance,
  matchPoToBill,
  monthlyBudgetVsActual,
  nextPoNumber,
  postInvoice,
  prepaymentApplyJournal,
  prepaymentReceiptJournal,
  prepaymentRemaining,
  profitAndLossByClass,
  terminationLeavePayout,
  unappliedPrepayments,
} from "../dist/index.js";

test("GL Cash Flow (cashFlowFromJournals): separates GST, keeps Transfers in Transit out of Financing, ties cash", () => {
  const journals = [
    // Opening-month sale collected in cash: Dr Bank 115, Cr Sales 100, Cr GST 15
    {
      transactionId: "t1",
      date: "2026-04-10",
      narration: "Cash sale",
      source: "bank",
      taxBasis: "both",
      lines: [
        { accountCode: "bnz-1", accountName: "BNZ Main", amount: 11500, taxType: "NONE", description: "Sale" },
        { accountCode: "200", accountName: "Sales", amount: -10000, taxType: "OUTPUT2", taxBase: -11500, description: "Sale" },
        { accountCode: "820", accountName: "GST", amount: -1500, taxType: "NONE", description: "GST" },
      ],
    },
    // Straddling transfer leaving on 2026-04-30 via Transfers in Transit (899)
    {
      transactionId: "xfer:out",
      date: "2026-04-30",
      narration: "Transfer in transit",
      source: "transfer",
      taxBasis: "both",
      lines: [
        { accountCode: "bnz-1", accountName: "BNZ Main", amount: -5000, taxType: "NONE", description: "Out" },
        { accountCode: "899", accountName: "Transfers in Transit", amount: 5000, taxType: "NONE", description: "Transit" },
      ],
    },
  ];
  const cf = cashFlowFromJournals({
    journals,
    period: { from: "2026-04-01", to: "2026-04-30" },
    banks: new Set(["bnz-1"]),
    typeOf: (c) => (c === "200" ? "Revenue" : "Liability"),
    opening: { asAt: "2026-04-01", accounts: { "bnz-1": 10000 } },
  });
  assert.equal(cf.openingCash, 10000);
  assert.equal(cf.netChange, 6500); // +115 - 50 = +65
  assert.equal(cf.closingCash, 16500);
  const op = cf.sections.find((s) => s.activity === "operating");
  const fin = cf.sections.find((s) => s.activity === "financing");
  assert.equal(fin.lines.length, 0, "Transfers in transit must not appear in Financing");
  assert.equal(op.lines.find((l) => l.label === "GST collected / paid")?.amount, 1500);
  assert.equal(op.lines.find((l) => l.label === "Transfers in transit")?.amount, -5000);
});

test("Customer Prepayments: receipt posts liability + GST, apply clears AR without double GST", () => {
  const prepay = {
    id: "pp-1",
    date: "2026-05-01",
    contact: "Acme Ltd",
    reference: "DEP-01",
    gross: 115000,
    net: 100000,
    tax: 15000,
    taxType: "OUTPUT2",
    bankAccount: "bnz-1",
    applied: [],
  };
  const rec = prepaymentReceiptJournal(prepay);
  assert.equal(rec.lines.reduce((s, l) => s + l.amount, 0), 0);
  assert.equal(rec.lines.find((l) => l.accountCode === "810")?.amount, -100000);
  assert.equal(rec.lines.find((l) => l.accountCode === "820")?.amount, -15000);

  const alloc = { id: "a1", date: "2026-05-15", document: "sales:INV-10", invoiceNumber: "INV-10", amount: 60000 };
  const app = prepaymentApplyJournal(prepay, alloc);
  assert.equal(app.lines.reduce((s, l) => s + l.amount, 0), 0);
  assert.deepEqual(
    app.lines.map((l) => [l.accountCode, l.amount]),
    [
      ["810", 60000],
      ["610", -60000],
    ],
  );
  prepay.applied.push(alloc);
  assert.equal(prepaymentRemaining(prepay), 40000);
  assert.equal(unappliedPrepayments([prepay], "2026-05-31")[0].remaining, 40000);
  // Over-allocating throws
  assert.throws(() =>
    prepaymentApplyJournal(prepay, { ...alloc, id: "a2", amount: 50000 }),
  );
});

test("Line-level Classes & Jobs override whole-document assignment in profitAndLossByClass", () => {
  const bill = {
    number: "BILL-1",
    kind: "purchase",
    contact: "Bunnings",
    reference: "",
    issued: "2026-05-10",
    due: "2026-06-10",
    total: 34500,
    tax: 4500,
    paid: 0,
    outstanding: 34500,
    status: "Awaiting payment",
    lines: [
      { description: "Paint", accountCode: "473", taxType: "15% GST on Expenses", net: 10000, tax: 1500, gross: 11500, className: "17 Rimu", jobId: "J1" },
      { description: "Timber", accountCode: "473", taxType: "15% GST on Expenses", net: 20000, tax: 3000, gross: 23000, className: "4 Matai", jobId: "J2" },
    ],
  };
  const j = postInvoice(bill);
  const byClass = profitAndLossByClass([j], {}, (c) => c === "473", { from: "2026-04-01", to: "2027-03-31" });
  assert.equal(byClass.find((c) => c.name === "17 Rimu")?.byAccount.get("473"), 10000);
  assert.equal(byClass.find((c) => c.name === "4 Matai")?.byAccount.get("473"), 20000);
  const byJob = profitAndLossByClass([j], {}, (c) => c === "473", { from: "2026-04-01", to: "2027-03-31" }, { lineField: "jobId" });
  assert.equal(byJob.find((c) => c.name === "J1")?.byAccount.get("473"), 10000);
  assert.equal(byJob.find((c) => c.name === "J2")?.byAccount.get("473"), 20000);
});

test("Termination leave payout builds exact Holidays Act extra pay from leaveBalance", () => {
  const bal = leaveBalance({
    employeeId: "e1",
    startDate: "2024-04-01",
    asAt: "2026-03-31",
    pays: [{ date: "2025-10-01", gross: 5200000 }],
    taken: [],
    ordinaryWeeklyPay: 100000,
  });
  const payout = terminationLeavePayout(bal);
  assert.ok(payout !== null);
  assert.equal(payout.extraPayKind, "termination");
  assert.equal(payout.gross, bal.owing);
});

test("Purchase Orders: numbering, PO -> Bill conversion, and 3-way line variance matching", () => {
  assert.equal(nextPoNumber([{ number: "PO-0001" }, { number: "PO-0009" }]), "PO-0010");
  const po = {
    number: "PO-0010",
    supplier: "Roast Co",
    reference: "Q-55",
    issued: "2026-05-01",
    deliveryDate: "2026-05-10",
    status: "Approved",
    total: 23000,
    tax: 3000,
    lines: [
      { description: "Green beans", accountCode: "310", taxType: "15% GST on Expenses", quantity: 10, unitPrice: 2000, net: 20000, tax: 3000, gross: 23000, itemCode: "BEAN" },
    ],
  };
  const bill = convertPoToBill(po, { billNumber: "BILL-100", issued: "2026-05-11" });
  assert.equal(bill.kind, "purchase");
  assert.equal(bill.status, "Draft");
  assert.equal(matchPoToBill(po, bill).matched, true);

  // Price/qty discrepancy detected cleanly
  const overBilled = { ...bill, total: 25300, lines: [{ ...bill.lines[0], quantity: 11, gross: 25300 }] };
  const diff = matchPoToBill(po, overBilled);
  assert.equal(diff.matched, false);
  assert.equal(diff.totalVariance, 2300);
  assert.equal(diff.lineVariances[0].billedQty, 11);
});

test("Monthly Budgets: exact cent split and month-by-month + YTD variance", () => {
  // $100.00 (10000c) split across 12 months must sum to exactly 10000c (no rounding drift).
  const months = annualToMonthly(10000);
  assert.equal(months.length, 12);
  assert.equal(months.reduce((s, x) => s + x, 0), 10000);

  const budget = { year: 2026, accounts: { "200": Array(12).fill(100000), "400": Array(12).fill(20000) } };
  const journals = [
    {
      transactionId: "j1",
      date: "2025-04-15", // Month 0 of NZ FY2026 (April 2025)
      narration: "April sales",
      source: "invoice",
      taxBasis: "invoice",
      lines: [
        { accountCode: "610", accountName: "AR", amount: 120000, taxType: "NONE", description: "" },
        { accountCode: "200", accountName: "Sales", amount: -120000, taxType: "NONE", description: "" },
      ],
    },
  ];
  const rows = monthlyBudgetVsActual(budget, journals, {
    yearStart: "2025-04-01",
    isIncome: (c) => c === "200",
    throughMonth: 2,
  });
  const sales = rows.find((r) => r.accountCode === "200");
  assert.equal(sales.actual[0], 120000);
  assert.equal(sales.variance[0], 20000);
  assert.equal(sales.ytdBudget, 200000);
  assert.equal(sales.ytdActual, 120000);
  assert.equal(sales.ytdVariance, -80000);
});
