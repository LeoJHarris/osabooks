import assert from "node:assert/strict";
import test from "node:test";
import {
  accountsNeedingDetailType,
  detailTypesForAccountType,
  formatChartOfAccounts,
  parseChartOfAccounts,
  starterChartFor,
  suggestDetailType,
} from "../dist/index.js";

test("every account gets a suggested sub-type: by standard code, then by name, else Standard", () => {
  const s = (code, name, type) => suggestDetailType({ code, name, type });
  assert.equal(s("711", "Less Accumulated Depreciation on Office Equipment", "Fixed Asset"), "accumulated_depreciation");
  assert.equal(s("765", "Accumulated Depreciation - Vehicles", "Fixed Asset"), "accumulated_depreciation");
  assert.equal(s("877", "Funds in transit", "Current Asset"), "transfers_in_transit");
  assert.equal(s("905", "Bank loan - BNZ", "Current Liability"), "loan_payable");
  assert.equal(s("620", "Loan to Tui Ridge", "Current Asset"), "loan_receivable");
  assert.equal(s("881", "Owner Drawings", "Equity"), "owner_drawings");
  assert.equal(s("416", "Depreciation", "Expense"), "depreciation_expense");
  assert.equal(s("200", "Sales", "Revenue"), "standard");
  assert.equal(s("404", "Bank Fees", "Expense"), "standard");
  // Only a sub-type the type allows: "Mortgage interest" is an expense, not a loan.
  assert.equal(s("437", "Mortgage interest", "Expense"), "standard");
});

test("Standard is offered for every type, first", () => {
  for (const type of ["Revenue", "Expense", "Fixed Asset", "Current Liability", "Equity", "Bank"]) {
    assert.equal(detailTypesForAccountType(type)[0].value, "standard", type);
  }
});

test("a Xero chart's sub-types are left for a person to confirm; nothing is filled in unseen", () => {
  const xero = "*Code,*Name,*Type,*Tax Code,Description\n711,Less Accumulated Depreciation on Office Equipment,Fixed Asset,No GST,\n200,Sales,Revenue,15% GST on Income,\n";
  const chart = parseChartOfAccounts(xero).accounts;
  assert.deepEqual(chart.map((a) => a.detailType), [undefined, undefined]);
  assert.equal(accountsNeedingDetailType(chart).length, 2);
});

test("confirmed sub-types, Standard included, survive the chart file; a blank stays unconfirmed", () => {
  const chart = [
    { code: "200", name: "Sales", type: "Revenue", taxCode: "", description: "", detailType: "standard" },
    { code: "765", name: "Accumulated Depreciation - Vehicles", type: "Fixed Asset", taxCode: "", description: "", detailType: "accumulated_depreciation" },
    { code: "404", name: "Bank Fees", type: "Expense", taxCode: "", description: "" },
  ];
  const back = parseChartOfAccounts(formatChartOfAccounts(chart)).accounts;
  assert.deepEqual(back.map((a) => a.detailType), ["standard", "accumulated_depreciation", undefined]);
  assert.deepEqual(accountsNeedingDetailType(back).map((a) => a.code), ["404"]);
});

test("the charts this app ships have nothing left to confirm", () => {
  for (const country of ["nz", "au", "us", "kr"]) {
    assert.deepEqual(accountsNeedingDetailType(starterChartFor(country)), [], country);
  }
});
