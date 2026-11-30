import assert from "node:assert/strict";
import test from "node:test";
test("which ledger account a chart's bank row is survives a round trip", async () => {
  const { parseChartOfAccounts, formatChartOfAccounts } = await import("../dist/chart.js");
  const accounts = [
    { code: "", name: "Platinum Card for Business", type: "Bank", taxCode: "No GST",
      description: "", ledgerAccount: "visa-platinum-4003" },
    { code: "", name: "An Old Account", type: "Bank", taxCode: "No GST", description: "",
      ledgerAccount: "none" },
    { code: "400", name: "Advertising", type: "Expense", taxCode: "15% GST on Expenses",
      description: "" },
  ];
  const back = parseChartOfAccounts(formatChartOfAccounts(accounts)).accounts;
  // The same card under two names is one card, and only a person can say so.
  // Losing that on the way through the file would ask them again every time.
  assert.equal(back[0]?.ledgerAccount, "visa-platinum-4003");
  // "Not in this ledger" is an answer, and has to survive as one: dropped, it
  // would read as never having been asked.
  assert.equal(back[1]?.ledgerAccount, "none");
  // An account that is not a bank account carries none of this.
  assert.equal(back[2]?.ledgerAccount, undefined);
});

test("tax codes in other words are read, not taken as standard-rated", async () => {
  const { accountTreatment, unreadTaxCodesIn } = await import("../dist/index.js");
  const a = (taxCode) => ({ code: "1", name: "x", type: "Expense", taxCode, description: "" });
  assert.deepEqual(accountTreatment(a("Out of Scope")), { treatment: "out-of-scope", side: "none" });
  assert.deepEqual(accountTreatment(a("Not reportable")), { treatment: "out-of-scope", side: "none" });
  assert.deepEqual(accountTreatment(a("Non-taxable")), { treatment: "out-of-scope", side: "none" });
  assert.deepEqual(accountTreatment(a("N-T")), { treatment: "out-of-scope", side: "none" });
  assert.deepEqual(accountTreatment(a("FRE")), { treatment: "zero-rated" });
  // "E" and "EXP" read like somebody's own code for expenses: named, not guessed.
  assert.equal(accountTreatment(a("E")), null);
  assert.equal(accountTreatment(a("Exp")), null);
  assert.deepEqual(unreadTaxCodesIn([a("Exp")]), ["Exp"]);
  assert.deepEqual(accountTreatment(a("CAP")), { treatment: "standard", side: "purchases" });
  // What every chart online holds reads as it always has.
  assert.deepEqual(accountTreatment(a("15% GST on Expenses")), { treatment: "standard", side: "purchases" });
  assert.deepEqual(accountTreatment(a("No GST")), { treatment: "out-of-scope", side: "none" });
  assert.deepEqual(accountTreatment(a("Tax Exempt")), { treatment: "exempt", side: "none" });
  // A code saying nothing readable is named; one that says GST is not.
  assert.deepEqual(unreadTaxCodesIn([a("Wibble"), a("GST"), a("GST 15%"), a("No GST"), a(""), a("wibble")]), ["Wibble"]);
});
