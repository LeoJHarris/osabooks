import assert from "node:assert/strict";
import test from "node:test";
import { bookProblems, bookProblemsFingerprint } from "../dist/index.js";

const account = (code, name, type, taxCode = "No GST") => ({ code, name, type, taxCode, description: "" });
let n = 0;
const journal = (date, source, ...lines) => ({
  transactionId: `j${++n}`, date, narration: "private narration", source, taxBasis: "both",
  lines: lines.map(([accountCode, amount, accountName = accountCode]) => ({ accountCode, accountName, amount, taxType: "NONE", description: "private" })),
});

const CHART = [
  account("1-1100", "Cheque Account", "Bank"),
  account("1-1200", "Trade Debtors", "Accounts Receivable"),
  account("4-1000", "Sales", "Revenue", "15% GST on Income"),
  account("3-8000", "Retained Earnings", "Retained Earnings"),
];

test("books with nothing wrong have nothing to say", () => {
  const problems = bookProblems({
    chart: CHART,
    journals: [journal("2025-05-01", "invoice", ["1-1200", 11500], ["4-1000", -11500])],
    bankAccounts: ["bank-1"],
  });
  assert.deepEqual(problems, []);
});

test("an invoice posted to a 610 the chart does not hold is named, with what posted it", () => {
  // The fallback this was written for: a MYOB-numbered chart, and the
  // receivable sent to Xero's 610.
  const problems = bookProblems({
    chart: CHART,
    journals: [
      journal("2025-05-01", "invoice", ["610", 11500, "Accounts Receivable"], ["4-1000", -11500]),
      journal("2025-06-01", "invoice", ["610", 2300, "Accounts Receivable"], ["4-1000", -2300]),
    ],
  });
  assert.equal(problems.length, 1);
  const [one] = problems;
  assert.equal(one.kind, "missing-account");
  assert.equal(one.key, "missing-account:610");
  assert.equal(one.code, "610");
  assert.equal(one.name, "Accounts Receivable");
  assert.deepEqual(one.sources, ["invoice"]);
  assert.equal(one.count, 2);
  assert.equal(one.amount, 13800);
  assert.equal(one.from, "2025-05-01");
  assert.equal(one.to, "2025-06-01");
  assert.match(one.said, /610 Accounts Receivable, which is not in the chart/);
});

test("a bank line under the bank account's own id is not a missing account", () => {
  const problems = bookProblems({
    chart: CHART,
    journals: [journal("2025-05-01", "bank", ["acc_9f3e2", 5000, "Cheque"], ["4-1000", -5000])],
    bankAccounts: new Set(["acc_9f3e2"]),
  });
  assert.deepEqual(problems, []);
});

test("an account with no type, or a type no report knows, is named", () => {
  const chart = [...CHART, account("5-1000", "Mystery", ""), account("6-1000", "Odd", "Wibble"), account("6-2000", "Odder", "wibble")];
  const problems = bookProblems({
    chart,
    journals: [journal("2025-05-01", "manual", ["5-1000", 100], ["6-1000", 50], ["1-1100", -150])],
  });
  assert.deepEqual(problems.map((p) => p.key), ["no-type:5-1000", "unknown-type:wibble"]);
  const unknown = problems.find((p) => p.kind === "unknown-type");
  assert.equal(unknown.count, 2, "both accounts of that type, whatever its case");
  assert.deepEqual(unknown.accounts, ["6-1000 Odd", "6-2000 Odder"]);
});

test("a tax code nothing reads is named; one that says GST is not", () => {
  const chart = [...CHART, account("6-3000", "Fees", "Expense", "Wibble"), account("6-4000", "Rent", "Expense", "GST")];
  const problems = bookProblems({ chart, journals: [] });
  assert.deepEqual(problems.map((p) => p.key), ["unread-tax-code:wibble"]);
  assert.deepEqual(problems[0].accounts, ["6-3000 Fees"]);
});

test("a journal that does not balance is a fault of the app, and comes first", () => {
  const problems = bookProblems({
    chart: CHART,
    journals: [
      journal("2025-05-01", "invoice", ["610", 100], ["4-1000", -100]),
      journal("2025-05-02", "payroll", ["1-1100", 100], ["4-1000", -90]),
    ],
  });
  assert.equal(problems[0].kind, "unbalanced-journal");
  assert.equal(problems[0].count, 1);
  assert.deepEqual(problems[0].sources, ["payroll"]);
  assert.equal(problems[0].amount, 10);
});

test("nothing private goes into a problem: no narrations or line descriptions", () => {
  const problems = bookProblems({
    chart: [...CHART, account("6-3000", "Fees", "Expense", "Wibble")],
    journals: [journal("2025-05-01", "invoice", ["610", 100, "Accounts Receivable"], ["4-1000", -90])],
  });
  assert.ok(problems.length >= 2);
  assert.doesNotMatch(JSON.stringify(problems), /private/);
});

test("the fingerprint changes with what is wrong, not with ordinary amounts", () => {
  const one = bookProblems({ chart: CHART, journals: [journal("2025-05-01", "invoice", ["610", 100], ["4-1000", -100])] });
  const more = bookProblems({ chart: CHART, journals: [journal("2025-05-01", "invoice", ["610", 999], ["4-1000", -999])] });
  const two = bookProblems({
    chart: CHART,
    journals: [journal("2025-05-01", "invoice", ["610", 100], ["4-1000", -100]), journal("2025-05-02", "bill", ["800", -100], ["4-1000", 100])],
  });
  assert.equal(bookProblemsFingerprint(one), bookProblemsFingerprint(more));
  assert.notEqual(bookProblemsFingerprint(one), bookProblemsFingerprint(two));
});

test("a sale's stand-in carries the type it is added with; anything else carries none", () => {
  const problems = bookProblems({
    chart: CHART,
    journals: [
      journal("2027-01-15", "disposal", ["470", 45000, "Loss on Sale of Fixed Assets"], ["1-1100", -45000]),
      journal("2027-01-16", "disposal", ["301", -2000, "Capital Gain (Loss) on Disposal of Assets"], ["1-1100", 2000]),
      journal("2027-01-17", "disposal", ["300", -1000, "Depreciation Recovered"], ["1-1100", 1000]),
      // The same name, posted by something other than a sale: not known.
      journal("2027-01-18", "journal", ["471", 500, "Loss on Sale of Fixed Assets"], ["1-1100", -500]),
    ],
    bankAccounts: [],
  });
  const typeOf = (code) => problems.find((p) => p.code === code)?.type;
  assert.equal(typeOf("470"), "Expense");
  assert.equal(typeOf("301"), "Other Income");
  assert.equal(typeOf("300"), "Other Income");
  assert.equal(typeOf("471"), undefined);
});
