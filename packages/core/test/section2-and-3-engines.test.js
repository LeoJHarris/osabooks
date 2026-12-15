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
  depositGstReturned,
  depositPayment,
  depositTax,
  invoiceBalances,
  outsidePaymentJournals,
  postTransaction,
  prepaymentRemaining,
  profitAndLossByClass,
  taxSummary,
  terminationLeavePayout,
  trialBalance,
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
    // Its confirmed sub-type says it is the transit account; its name does not.
    detailTypeOf: (c) => (c === "899" ? "transfers_in_transit" : undefined),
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

test("Customer deposit: the invoice it pays reads as paid, the ledger balances, GST is returned once on either basis", () => {
  // 1,150.00 deposit (1,000 + 150 GST) arrives on a bank line coded to 835 Customer deposits.
  const bankLine = { id: "bl-dep", date: "2026-05-01", amount: 115000, account: "bnz-1", otherParty: "Harbour Cafe", particulars: "", reference: "" };
  const receipt = postTransaction(
    bankLine,
    [{ amount: 115000, code: "835", classification: { treatment: "standard", side: "sales" } }],
    { resolveAccount: (c) => ({ code: c, name: c === "835" ? "Customer deposits" : c }) },
  );
  assert.equal(receipt.lines.find((l) => l.accountCode === "835")?.amount, -100000);
  assert.equal(receipt.lines.find((l) => l.accountCode === "820")?.amount, -depositTax(115000, true));

  const deposit = {
    id: "dep-1",
    date: "2026-05-01",
    contact: "Harbour Cafe",
    reference: "DEP-01",
    gross: 115000,
    tax: depositTax(115000, true),
    net: 115000 - depositTax(115000, true),
    taxType: "OUTPUT2",
    bankAccount: "bnz-1",
    transactionId: "bl-dep",
    liabilityAccount: "835",
  };
  assert.equal(deposit.tax, 15000);

  // Later, INV-10 for 1,495.00 (1,300 + 195 GST).
  let invoice = {
    number: "INV-10",
    kind: "sales",
    contact: "Harbour Cafe",
    reference: "",
    issued: "2026-05-20",
    due: "2026-06-20",
    total: 149500,
    tax: 19500,
    paid: 0,
    outstanding: 149500,
    status: "",
    lines: [{ description: "Catering", accountCode: "200", taxType: "15% GST on Income", net: 130000, tax: 19500, gross: 149500 }],
  };
  const payment = depositPayment(deposit, [invoice], { amount: 115000, owing: 149500, date: "2026-05-20", accountCode: "835" });
  assert.equal(payment.amount, 115000);
  assert.equal(payment.depositTax, 15000);
  invoice = { ...invoice, paidOutside: [payment] };

  // The invoice reads as part paid, owing only what the deposit did not cover.
  const balance = invoiceBalances([invoice], []).get("sales:INV-10");
  assert.equal(balance.remaining, 34500);
  assert.equal(balance.status, "part paid");
  assert.equal(prepaymentRemaining(deposit, [invoice]), 0);
  assert.equal(unappliedPrepayments([deposit], [invoice]).length, 0);
  // Nothing more of the deposit to use.
  assert.throws(() => depositPayment(deposit, [invoice], { amount: 100, owing: 34500, date: "2026-05-21", accountCode: "835" }));

  const control = { code: "610", name: "Accounts Receivable" };
  const used = outsidePaymentJournals(invoice, { control, gst: { code: "820", name: "GST" }, resolveAccount: (c) => ({ code: c, name: c === "835" ? "Customer deposits" : c }) });
  const journals = [receipt, postInvoice(invoice), ...used];
  for (const j of journals) assert.equal(j.lines.reduce((s, l) => s + l.amount, 0), 0, `${j.transactionId} balances`);

  const tb = new Map(trialBalance(journals).rows.map((r) => [r.accountCode, r.balance]));
  assert.equal(tb.get("bnz-1"), 115000);
  assert.equal(tb.get("610"), 34500, "receivable is what the invoice still owes");
  assert.equal(tb.get("835") ?? 0, 0, "the deposits account is cleared");
  assert.equal(tb.get("820"), -19500, "GST account holds the invoice's GST alone");

  // Invoice basis: the sale's GST once.
  const inv = taxSummary(journals, { basis: "invoice" });
  assert.equal(inv.box5, 149500);
  assert.equal(inv.box8, 19500);
  // Payments basis: the deposit's GST once; the rest falls due as the 345.00 is paid.
  const pay = taxSummary(journals, { basis: "payments" });
  assert.equal(pay.box5, 115000);
  assert.equal(pay.box8, 15000);

  // The return worked from bank lines takes the same GST back off.
  assert.deepEqual(
    depositGstReturned([invoice], { from: "2026-05-01", to: "2026-05-31" }).map((r) => [r.gross, r.gst]),
    [[-115000, -15000]],
  );
});

test("Customer deposit used across two invoices: GST shares add to exactly the deposit's", () => {
  const deposit = { id: "d", date: "2026-05-01", contact: "A", reference: "", gross: 100001, tax: depositTax(100001, true), net: 0, taxType: "OUTPUT2", bankAccount: "b", transactionId: "t", liabilityAccount: "835" };
  const doc = (n, total) => ({ number: n, kind: "sales", contact: "A", reference: "", issued: "2026-05-02", due: "2026-05-02", total, tax: 0, paid: 0, outstanding: total, status: "", lines: [] });
  let a = doc("INV-1", 33333);
  const p1 = depositPayment(deposit, [a], { amount: 33333, owing: 33333, date: "2026-05-02", accountCode: "835" });
  a = { ...a, paidOutside: [p1] };
  let b = doc("INV-2", 90000);
  const p2 = depositPayment(deposit, [a, b], { amount: 90000, owing: 90000, date: "2026-05-02", accountCode: "835" });
  assert.equal(p2.amount, 100001 - 33333, "capped at what the deposit has left");
  assert.equal(p1.depositTax + p2.depositTax, deposit.tax);
  b = { ...b, paidOutside: [p2] };
  // A voided invoice gives its part back.
  assert.equal(prepaymentRemaining(deposit, [a, { ...b, status: "Voided" }]), 100001 - 33333);
  // A deposit from before deposits were tied to their bank line cannot be used.
  assert.throws(() => depositPayment({ ...deposit, transactionId: undefined }, [], { amount: 1, owing: 1, date: "2026-05-02", accountCode: "835" }));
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
  // The entitled weeks, and 8% of what was earned since the anniversary with
  // those weeks' pay in it (s 25): more than the balance's own 8%.
  assert.equal(payout.gross, payout.entitledWeeksPay + payout.accrued8PercentPay);
  assert.equal(payout.accrued8PercentPay, Math.round((bal.grossSinceAnniversary + payout.entitledWeeksPay) * 0.08));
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

test("cash flow: accounts whose names differ only in capitals are one row, under the first spelling", () => {
  const bank = (id, code, name, amount) => ({
    transactionId: id, date: "2026-04-10", narration: id, source: "bank", taxBasis: "both",
    lines: [
      { accountCode: "bnz-1", accountName: "BNZ Main", amount: -amount, taxType: "NONE", description: "" },
      { accountCode: code, accountName: name, amount, taxType: "NONE", description: "" },
    ],
  });
  const cf = cashFlowFromJournals({
    journals: [bank("a", "473RL", "Repairs and maintenance", 2000), bank("b", "473KC", "Repairs and Maintenance", 3000)],
    period: { from: "2026-04-01", to: "2026-04-30" },
    banks: new Set(["bnz-1"]),
    typeOf: () => "Expense",
    opening: { asAt: "2026-04-01", accounts: { "bnz-1": 10000 } },
  });
  const op = cf.sections.find((s) => s.activity === "operating");
  assert.deepEqual(op.lines, [{ label: "Repairs and maintenance", amount: -5000 }]);
});
