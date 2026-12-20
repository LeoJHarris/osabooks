import assert from "node:assert/strict";
import test from "node:test";
import { accountingPolicies, accountsExemption, associateRows, emptyIr4Inputs, ir4Worksheet } from "../dist/index.js";

const added = (r) => r.profit + r.lines.reduce((s, l) => s + l.amount, 0);

test("the reconciliation runs from the books' profit to box 29, line by line", () => {
  const s = ir4Worksheet({
    income: [
      { code: "200", name: "Sales", amount: 20_000_000 },
      { code: "270", name: "Interest received", amount: 70_000 },
      { code: "290", name: "Share capital", amount: 5_000_000 },
    ],
    expenses: [
      { code: "400", name: "Materials", amount: 12_000_000 },
      { code: "490", name: "Penalties", amount: 40_000 },
      { code: "450", name: "Residential rates", amount: 300_000 },
    ],
    // Classes set rather than left to the defaults, which read names (open) or IR10 mappings (Pro).
    inputs: {
      ...emptyIr4Inputs(),
      classes: { "200": "business", "270": "interest", "290": "notIncome" },
      placements: { "400": "business", "490": "none", "450": "residential" },
      rwtInterest: 30_000, donations: 100_000, lossBroughtForward: 500_000,
    },
  });
  const r = s.reconciliation;
  assert.equal(r.income, 25_070_000);
  assert.equal(r.expenditure, 12_340_000);
  assert.equal(r.profit, 12_730_000);
  assert.equal(r.taxableIncome, s.box.taxableIncome);
  assert.equal(added(r), r.taxableIncome);
  assert.ok(!r.lines.some((l) => l.label === "Other differences"), "every difference is named");
  const say = (re) => r.lines.find((l) => re.test(l.label))?.amount;
  assert.equal(say(/not taxable/), -5_000_000);
  assert.equal(say(/not deductible/), 40_000);
  assert.equal(say(/tax credits/), 30_000);
  assert.equal(say(/ring-fenced/), 300_000);
  assert.equal(say(/donations/), -100_000);
  assert.equal(say(/losses brought forward/), -500_000);
});

test("the reconciliation adds up whatever the inputs", () => {
  let seed = 7;
  const next = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 300; i += 1) {
    const s = ir4Worksheet({
      income: [
        { code: "A", name: "Sales", amount: Math.floor(next() * 9_000_000) },
        { code: "B", name: "Interest received", amount: Math.floor(next() * 300_000) },
        { code: "C", name: "Residential rent", amount: Math.floor(next() * 3_000_000) },
        { code: "D", name: "Gain on sale of property", amount: Math.floor(next() * 1_000_000) },
        { code: "E", name: "Loan from shareholder", amount: Math.floor(next() * 1_000_000) },
      ],
      expenses: [
        { code: "X", name: "Materials", amount: Math.floor(next() * 9_000_000) },
        { code: "Y", name: "Residential repairs", amount: Math.floor(next() * 4_000_000) },
        { code: "Z", name: "Income tax", amount: Math.floor(next() * 500_000) },
      ],
      inputs: {
        ...emptyIr4Inputs(),
        rwtInterest: Math.floor(next() * 90_000), imputationReceived: Math.floor(next() * 300_000),
        overseasTax: Math.floor(next() * 50_000), donations: Math.floor(next() * 200_000),
        lossBroughtForward: Math.floor(next() * 4_000_000), residentialBroughtForward: Math.floor(next() * 1_000_000),
        propertySales: Math.floor(next() * 800_000), brightLine: Math.floor((next() - 0.3) * 500_000),
        taxAdjustment: Math.floor((next() - 0.5) * 400_000), grossBooks: next() < 0.3, continuityBroken: next() < 0.2,
      },
    });
    const r = s.reconciliation;
    assert.equal(added(r), s.box.taxableIncome, `case ${i}`);
    assert.ok(!r.lines.some((l) => l.label === "Other differences"), `case ${i}: unexplained difference`);
  }
});

test("a small company not in a group is exempt; $30,000.01 or a group is not", () => {
  assert.equal(accountsExemption({ income: 3_000_000, expenditure: 2_900_000, inGroup: false }).exempt, true);
  assert.equal(accountsExemption({ income: 3_000_001, expenditure: 100, inGroup: false }).exempt, false);
  assert.equal(accountsExemption({ income: 100, expenditure: 3_000_001, inGroup: false }).exempt, false);
  const group = accountsExemption({ income: 100, expenditure: 100, inGroup: true });
  assert.equal(group.exempt, false);
  assert.match(group.why, /group/);
});

test("the statement of policies says the basis, GST, depreciation and any change", () => {
  const p = accountingPolicies({ companyName: "Kea Ltd", gstRegistered: true, hasAssets: true, investmentBoost: true });
  const all = p.join(" ");
  assert.match(all, /Tax Administration \(Financial Statements\) Order 2014/);
  assert.match(all, /accrual/);
  assert.match(all, /exclusive of GST/);
  assert.match(all, /Investment Boost/);
  assert.match(all, /no changes in accounting policies/);
  const unregistered = accountingPolicies({ companyName: "Kea Ltd", gstRegistered: false, hasAssets: false, investmentBoost: false, changed: "Stock now at cost." }).join(" ");
  assert.match(unregistered, /inclusive of GST/);
  assert.doesNotMatch(unregistered, /Fixed assets/);
  assert.match(unregistered, /Stock now at cost\./);
});

test("associated persons: what is entered, else question 40's remuneration and loans", () => {
  const rows = associateRows({
    shareholders: { "Ana Whitcombe": { remuneration: 4_000_000, loans: 500_000 }, "Rewi Moana": { aimCredits: 100 } },
    associates: { "Ana Whitcombe": { rent: 1_200_000 }, "Whitcombe Family Trust": { interest: 80_000 } },
  });
  assert.deepEqual(rows, [
    { name: "Ana Whitcombe", interest: 0, advances: 500_000, services: 4_000_000, rent: 1_200_000, intangibles: 0 },
    { name: "Whitcombe Family Trust", interest: 80_000, advances: 0, services: 0, rent: 0, intangibles: 0 },
  ]);
});
