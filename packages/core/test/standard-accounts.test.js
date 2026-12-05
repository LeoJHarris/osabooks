import test from "node:test";
import assert from "node:assert/strict";
import {
  accountKey,
  canonicalCodeFor,
  codeIn,
  isAccountCode,
  matchAccountName,
  resolveAccount,
  splitAccountLabel,
  standardAccounts,
  starterChart,
  suggestSuffix,
  suffixedCode,
} from "../dist/index.js";
import { rentalHeadingFor } from "../dist/rental-schedules.js";

test("a code may carry an entity's suffix, and is read whole", () => {
  assert.deepEqual(splitAccountLabel("Rates and water - 420MS"), { code: "420MS", name: "Rates and water" });
  assert.deepEqual(splitAccountLabel("420MS Rates and water"), { code: "420MS", name: "Rates and water" });
  assert.deepEqual(splitAccountLabel("Rates - 420"), { code: "420", name: "Rates" });
  assert.deepEqual(splitAccountLabel("420MS"), { code: "420MS", name: "420MS" });
  // A name straight after the digits is still a name, as before.
  assert.deepEqual(splitAccountLabel("420Mount"), { code: "420", name: "Mount" });
  assert.deepEqual(splitAccountLabel("Motor Vehicle >1K"), { code: "", name: "Motor Vehicle >1K" });
  assert.equal(codeIn("Rates - 420MS"), "420MS");
  assert.equal(codeIn("Rates - 420"), "420");
  assert.equal(isAccountCode("420MS"), true);
  assert.equal(isAccountCode("420ms"), false);
  assert.equal(isAccountCode("420ABCD"), false);
});

test("420MS is never taken for another entity's 420", () => {
  const chart = [
    { code: "420", name: "Rates", type: "Expense", taxCode: "No GST", description: "" },
    { code: "420MS", name: "Rates", type: "Expense", taxCode: "No GST", description: "" },
  ];
  assert.equal(resolveAccount("Rates - 420MS", chart)?.code, "420MS");
  assert.equal(resolveAccount("Rates - 420", chart)?.code, "420");
  assert.equal(accountKey("Rates - 420MS"), "420MS");
  const known = ["Rates - 420", "Rates - 420MS"];
  assert.equal(canonicalCodeFor("420", known), "Rates - 420");
  assert.equal(canonicalCodeFor("420MS", known), "Rates - 420MS");
  assert.equal(matchAccountName("420MS Rates", known), "Rates - 420MS");
});

test("a residential rental's accounts, suffixed, with no GST", () => {
  const set = standardAccounts("residential", { suffix: "MS", gstRegistered: false });
  const byName = Object.fromEntries(set.map((a) => [a.name, a]));
  assert.equal(byName["Rent received"].code, "200MS");
  assert.equal(byName["Rates and water"].code, "420MS");
  assert.ok(set.every((a) => a.taxCode === "No GST"));
  assert.ok(set.every((a) => /^\d{3}MS$/.test(a.code)));
  assert.equal(new Set(set.map((a) => a.code)).size, set.length);
  assert.equal(byName["GST"], undefined);
});

test("rental expenses land under the schedule's headings by name", () => {
  const heading = (name) =>
    rentalHeadingFor(standardAccounts("residential").find((a) => a.name === name).name);
  assert.equal(heading("Rates and water"), "rates");
  assert.equal(heading("Insurance"), "insurance");
  assert.equal(heading("Interest"), "interest");
  assert.equal(heading("Property management fees"), "agent");
  assert.equal(heading("Repairs and maintenance"), "repairs");
  assert.equal(heading("Legal fees"), "other");
  assert.equal(heading("Travel"), "other");
  const pm = standardAccounts("residential").find((a) => a.name === "Held by property manager");
  assert.equal(pm.type, "Current Asset");
});

test("a registered commercial rental charges and claims GST, and keeps interest out of it", () => {
  const set = standardAccounts("commercial", { gstRegistered: true });
  const tax = (name) => set.find((a) => a.name === name).taxCode;
  assert.equal(tax("Rent received"), "15% GST on Income");
  assert.equal(tax("Repairs and maintenance"), "15% GST on Expenses");
  assert.equal(tax("Interest"), "No GST");
  assert.ok(set.some((a) => a.name === "GST"));
  assert.ok(!standardAccounts("commercial", { gstRegistered: false }).some((a) => a.name === "GST"));
});

test("a person gets income, spending and income tax paid; a business the standard chart", () => {
  assert.deepEqual(
    standardAccounts("personal").map((a) => `${a.code} ${a.name}`),
    [
      "200 Personal income",
      "270 Interest received",
      "400 Personal spending",
      "625 Income tax paid",
      "626 Resident withholding tax deducted",
      "970 Owner's equity",
    ],
  );
  assert.equal(standardAccounts("business").length, starterChart().length);
  assert.ok(standardAccounts("business", { suffix: "AR" }).every((a) => a.code.endsWith("AR")));
});

test("a suffix comes from the name and is never one already taken", () => {
  assert.equal(suggestSuffix("Totara Street"), "TS");
  assert.equal(suggestSuffix("Ana & Tom joint"), "ATJ");
  assert.equal(suggestSuffix("Kowhai"), "KO");
  assert.equal(suggestSuffix("Totara Street", new Set(["TS"])), "TO");
  assert.equal(suffixedCode("420", "MS"), "420MS");
  assert.equal(suffixedCode("420AB", "MS"), "420AB");
  assert.equal(suffixedCode("", "MS"), "");
});

test("an account is never filed under another entity's account of the same name", async () => {
  const { labelForChartAccount, chartTreatments } = await import("../dist/index.js");
  const rimu = { code: "200RS", name: "Rent received", type: "Revenue", taxCode: "15% GST on Income", description: "" };
  const totara = { code: "200TS", name: "Rent received", type: "Revenue", taxCode: "No GST", description: "" };
  // Only the other rental's has been coded to, so only its label is known.
  const known = ["Rent received - 200TS"];
  assert.equal(labelForChartAccount(rimu, known), "Rent received - 200RS");
  const overrides = { t1: { code: "Rent received - 200TS", note: "", at: "2026-01-01" } };
  const map = chartTreatments([totara, rimu], undefined, overrides);
  assert.deepEqual(map.get("Rent received - 200RS"), { treatment: "standard", side: "sales" });
  assert.deepEqual(map.get("Rent received - 200TS"), { treatment: "out-of-scope", side: "none" });
  // A name with no code still finds its account.
  assert.equal(labelForChartAccount({ ...rimu, code: "" }, ["Rent received"]), "Rent received");
});

test("a partnership's chart: no income tax or directors, and an account each for every partner", () => {
  const codes = (list) => list.map((a) => a.code);
  const company = standardAccounts("business", { structure: "company" });
  assert.ok(codes(company).includes("505") && codes(company).includes("910"));
  const firm = standardAccounts("business", { structure: "partnership", partners: ["Ana", "Tom"], suffix: "AT" });
  assert.ok(!codes(firm).includes("505AT"), "no income tax expense");
  assert.ok(!codes(firm).includes("830AT"), "no income tax owing");
  assert.ok(!codes(firm).includes("970AT") && !codes(firm).includes("980AT"), "no single owner's equity");
  assert.equal(firm.find((a) => a.code === "910AT")?.name, "Loans from partners");
  assert.deepEqual(
    firm.filter((a) => /^9[5-8][12]AT$/.test(a.code)).map((a) => `${a.code} ${a.name}`),
    [
      "951AT Ana: capital introduced", "961AT Ana: share of profit", "971AT Ana: private share of expenses", "981AT Ana: drawings",
      "952AT Tom: capital introduced", "962AT Tom: share of profit", "972AT Tom: private share of expenses", "982AT Tom: drawings",
    ],
  );
  assert.ok(firm.every((a) => !/^9[5-8][12]AT$/.test(a.code) || a.type === "Equity"));
  assert.equal(new Set(codes(firm)).size, firm.length, "no code twice");
  const unnamed = standardAccounts("business", { structure: "partnership" });
  assert.ok(unnamed.some((a) => a.name === "Partner 2: drawings"));
  const sole = standardAccounts("business", { structure: "sole-trader" });
  assert.equal(sole.find((a) => a.code === "910")?.name, "Loan from owner");
  assert.ok(codes(sole).includes("980"), "a sole trader keeps owner drawings");
});

test("a partnership abroad: the country's own owner accounts go, and partners take its numbering", () => {
  const codes = (list) => list.map((a) => a.code);
  const us = standardAccounts("business", { structure: "partnership", partners: ["Ana", "Tom"], country: "us" });
  assert.ok(!codes(us).includes("3000") && !codes(us).includes("3100"), "no single owner's equity");
  assert.equal(us.find((a) => a.code === "2710")?.name, "Loans from partners");
  assert.deepEqual(
    us.filter((a) => /: /.test(a.name)).map((a) => `${a.code} ${a.name}`),
    [
      "3110 Ana: capital introduced", "3120 Ana: share of profit", "3130 Ana: private share of expenses", "3140 Ana: drawings",
      "3210 Tom: capital introduced", "3220 Tom: share of profit", "3230 Tom: private share of expenses", "3240 Tom: drawings",
    ],
  );
  assert.equal(new Set(codes(us)).size, us.length, "no code twice");
  const many = standardAccounts("business", { structure: "partnership", partners: "ABCDEFGHIJ".split(""), country: "us" });
  assert.equal(new Set(codes(many)).size, many.length, "no code twice, however many partners");
  assert.ok(codes(many).includes("3900"), "retained earnings is still its own");
  const usSole = standardAccounts("business", { structure: "sole-trader", country: "us" });
  assert.ok(codes(usSole).includes("3000") && codes(usSole).includes("3100"));
  assert.equal(usSole.find((a) => a.code === "2710")?.name, "Loan from owner");

  const au = standardAccounts("business", { structure: "partnership", partners: ["Ana", "Tom"], country: "au" });
  assert.ok(!codes(au).includes("880") && !codes(au).includes("881"), "no single owner's equity");
  assert.ok(codes(au).includes("951") && codes(au).includes("982"));
  assert.equal(new Set(codes(au)).size, au.length, "no code twice");
});

test("a Korean partnership has an account each for its partners, in the equity range, and no single owner's", async () => {
  const { standardAccounts } = await import("../dist/index.js");
  const chart = standardAccounts("business", { country: "kr", structure: "partnership", partners: ["Ji-woo", "Min"], gstRegistered: true });
  const equity = chart.filter((a) => /equity/i.test(a.type)).map((a) => a.code);
  assert.ok(!equity.includes("331") && !equity.includes("338"), "the single owner's capital and drawings go");
  for (const code of ["341", "351", "361", "391", "342", "352", "362", "392"]) assert.ok(equity.includes(code), `partner account ${code}`);
  assert.ok(chart.every((a) => !/^9[5-8]\d$/.test(a.code) || !/equity/i.test(a.type)), "none among the non-operating 900s");
  const codes = chart.map((a) => a.code);
  assert.equal(new Set(codes).size, codes.length, "no code twice");
});

test("a New Zealand company gets Share Capital and a shareholder current account", async () => {
  const { standardAccounts } = await import("../dist/index.js");
  const company = standardAccounts("business", { structure: "company", country: "nz" });
  const capital = company.find((a) => a.code === "950");
  assert.equal(capital?.name, "Share Capital");
  assert.equal(capital?.type, "Equity");
  assert.equal(company.find((a) => a.code === "910")?.name, "Shareholder Current Account");
  // Not for a sole trader, whose 910 is the owner's loan.
  const sole = standardAccounts("business", { structure: "sole-trader", country: "nz" });
  assert.equal(sole.some((a) => a.code === "950"), false);
  assert.equal(sole.find((a) => a.code === "910")?.name, "Loan from owner");
});
