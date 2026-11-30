import assert from "node:assert/strict";
import test from "node:test";
import {
  classFromType, computeBalanceSheet, gstSideForType, isCostType, isIncomeType, isKnownType, knownTypes,
  canonicalType, isLiabilityType, placeOfType, plClassForType, sectionForType, unknownTypesIn,
} from "../dist/index.js";

const account = (code, name, type) => ({ code, name, type, taxCode: "No GST", description: "" });
const journal = (date, ...lines) => ({
  transactionId: `j-${date}-${lines[0][0]}`, date, narration: "", source: "manual", taxBasis: "both",
  lines: lines.map(([accountCode, amount]) => ({ accountCode, accountName: accountCode, amount, taxType: "NONE", description: "" })),
});

// Every type Xero writes into a chart export, its own system accounts included.
const XERO_TYPES = [
  "Revenue", "Sales", "Other Income", "Direct Costs", "Expense", "Overhead", "Depreciation",
  "Bank", "Accounts Receivable", "Current Asset", "Inventory", "Prepayment", "Fixed Asset", "Non-current Asset",
  "Accounts Payable", "Current Liability", "Liability", "Unpaid Expense Claims", "Historical", "Rounding", "Tracking",
  "Non-current Liability", "Equity", "Retained Earnings", "GST",
  "Bank Revaluations", "Unrealised Currency Gains", "Realised Currency Gains",
];

test("every type Xero writes is placed, its currency accounts included", () => {
  for (const type of XERO_TYPES) assert.ok(isKnownType(type), type);
  for (const type of ["Bank Revaluations", "Unrealised Currency Gains", "Realised Currency Gains"]) {
    assert.deepEqual(placeOfType(type), { statement: "profit-and-loss", place: "operatingExpenses" }, type);
    assert.equal(sectionForType(type), "expenses");
    assert.equal(plClassForType(type), "operatingExpenses");
    assert.equal(classFromType(type), "Expense");
  }
});

test("Unpaid Expense Claims is a liability, never an expense, whatever its name says", () => {
  assert.equal(isCostType("Unpaid Expense Claims"), false);
  assert.equal(isIncomeType("Unpaid Expense Claims"), false);
  assert.equal(sectionForType("Unpaid Expense Claims"), null);
  assert.equal(classFromType("Unpaid Expense Claims"), "Liability");
  assert.equal(gstSideForType("Unpaid Expense Claims"), undefined);
});

test("a type nothing knows is not guessed at", () => {
  for (const type of ["From the rules", "Motor Vehicles", "Expensive things", ""]) {
    assert.equal(placeOfType(type), null, type);
    assert.equal(isCostType(type), false, type);
  }
  assert.deepEqual(
    unknownTypesIn([account("1", "a", "Expense"), account("2", "b", "From the rules"), account("3", "c", "from the rules"), account("4", "d", "")]),
    ["From the rules"],
  );
  assert.ok(knownTypes().includes("realised currency gains"));
});

test("an exchange loss on a Xero chart's 499 keeps the balance sheet balanced and reaches the profit", () => {
  const chart = [account("090", "Bank", "Bank"), account("800", "Accounts Payable", "Accounts Payable"), account("499", "Realised Currency Gains", "Realised Currency Gains")];
  // A bill of 608.30 paid with 625.00: 16.70 lost on exchange.
  const sheet = computeBalanceSheet({
    asAt: "2027-03-31",
    chart,
    journals: [
      journal("2026-06-01", ["090", 100000], ["800", -100000]),
      journal("2026-07-01", ["800", 60830], ["499", 1670], ["090", -62500]),
    ],
    bankAccounts: [],
  });
  assert.equal(sheet.imbalance, 0);
  assert.equal(sheet.profitForPeriod, -1670);
  assert.deepEqual(sheet.notPlaced, []);
});

test("an account of no known type, or missing from the chart, is set out named and the sheet still balances", () => {
  const chart = [account("090", "Bank", "Bank"), account("960", "Retained Earnings", "Retained Earnings"), account("910", "Odd one", "From the rules")];
  const sheet = computeBalanceSheet({
    asAt: "2027-03-31",
    chart,
    journals: [
      journal("2026-06-01", ["090", 50000], ["960", -50000]),
      journal("2026-07-01", ["910", 1500], ["090", -1500]),
      // A loss on sale posted to 470, which the chart does not hold.
      journal("2026-08-01", ["470", 150000], ["960", -150000]),
    ],
    bankAccounts: ["kea-bank-1"],
  });
  assert.equal(sheet.imbalance, 0);
  assert.deepEqual(sheet.notPlaced.map((l) => [l.code, l.inChart, l.closing]), [["470", false, 150000], ["910", true, 1500]]);
  const shown = sheet.currentAssets.lines.filter((l) => l.notPlaced === true).map((l) => l.name);
  assert.deepEqual(shown, ["470 (not placed: not in the chart)", "Odd one (not placed: set its type)"]);
});

test("a bank line posted under its own id is still the bank, not an account missing from the chart", () => {
  const sheet = computeBalanceSheet({
    asAt: "2027-03-31",
    chart: [account("960", "Retained Earnings", "Retained Earnings")],
    journals: [journal("2026-06-01", ["02-0900-0000090-000", 50000], ["960", -50000])],
    bankAccounts: [],
  });
  assert.deepEqual(sheet.notPlaced, []);
  assert.equal(sheet.currentAssets.total, 50000);
});

test("a non-current asset and a prepayment are on the balance sheet, where they used to be left off", () => {
  const chart = [account("090", "Bank", "Bank"), account("960", "Retained Earnings", "Retained Earnings"),
    account("750", "Shares in another company", "Non-current Asset"), account("625", "Prepaid insurance", "Prepayment")];
  const sheet = computeBalanceSheet({
    asAt: "2027-03-31",
    chart,
    journals: [journal("2026-06-01", ["750", 30000], ["625", 1200], ["090", 8800], ["960", -40000])],
  });
  assert.equal(sheet.imbalance, 0);
  assert.equal(sheet.nonCurrentAssets.total, 30000);
  assert.equal(sheet.currentAssets.total, 10000);
});

test("other programs' names for the types are read as the types they mean", () => {
  const cases = [
    ["Other Expense", "profit-and-loss", "operatingExpenses"],
    ["Expenses", "profit-and-loss", "operatingExpenses"],
    ["Other Current Assets", "balance-sheet", "current-asset"],
    ["Accounts receivable (A/R)", "balance-sheet", "current-asset"],
    ["Accounts payable (A/P)", "balance-sheet", "current-liability"],
    ["Fixed Assets", "balance-sheet", "non-current-asset"],
    ["Other Assets", "balance-sheet", "non-current-asset"],
    ["Long-term liabilities", "balance-sheet", "non-current-liability"],
    ["Long Term Liabilities", "balance-sheet", "non-current-liability"],
    ["Non current liability", "balance-sheet", "non-current-liability"],
    ["Credit Card", "balance-sheet", "current-liability"],
    ["Owner's Equity", "balance-sheet", "equity"],
    ["  current   asset ", "balance-sheet", "current-asset"],
    ["Stock", "balance-sheet", "current-asset"],
  ];
  for (const [type, statement, place] of cases) {
    assert.deepEqual(placeOfType(type), { statement, place }, type);
  }
  assert.deepEqual(unknownTypesIn([{ type: "Other Expense" }, { type: "Long-term liabilities" }, { type: "Wibble" }]), ["Wibble"]);
});

test("a type is named as the list names it, for checks of one type", () => {
  assert.equal(canonicalType("Fixed Assets"), "fixed asset");
  assert.equal(canonicalType("Owner's Equity"), "equity");
  assert.equal(canonicalType("BANK"), "bank");
  assert.equal(canonicalType("Accounts Receivable (A/R)"), "accounts receivable");
  assert.equal(canonicalType(" Wibble "), "wibble", "an unknown type still compares");
  assert.equal(isLiabilityType("Other Current Liabilities"), true);
  assert.equal(isLiabilityType("Long Term Liabilities"), true);
  assert.equal(isLiabilityType("Accounts Payable"), false);
  assert.equal(isLiabilityType("Liability"), true);
});

test("an account typed in another program's words is on the statements, not left out", () => {
  const chart = [
    account("1000", "Cheque", "Bank"),
    account("4000", "Sales", "Income"),
    account("6000", "Bank fees", "Other Expense"),
    account("2500", "Bank loan", "Long Term Liabilities"),
    account("3000", "Capital", "Owner's Equity"),
  ];
  const sheet = computeBalanceSheet({
    chart,
    asAt: "2026-03-31",
    journals: [
      journal("2025-05-01", ["1000", 100000], ["2500", -100000]),
      journal("2025-06-01", ["1000", 20000], ["4000", -20000]),
      journal("2025-07-01", ["6000", 500], ["1000", -500]),
    ],
    bankAccounts: ["1000"],
  });
  assert.equal(sheet.notPlaced.length, 0);
  assert.equal(sheet.imbalance, 0);
  assert.equal(sheet.nonCurrentLiabilities.lines.some((l) => l.code === "2500"), true);
  assert.equal(sheet.profitForPeriod, 19500);
});
