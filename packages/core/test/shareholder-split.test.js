import test from "node:test";
import assert from "node:assert/strict";
import { shareholderSchedule, splitByShareholding } from "../dist/index.js";

const schedule = {
  from: "2025-04-01",
  to: "2026-03-31",
  opening: 5_821_132,
  introduced: 230_505,
  drawings: 2_089_339,
  closing: 3_962_298,
  movements: [],
  overdrawn: false,
};

test("halves add back to the whole, as the IR4 shows them", () => {
  const [a, b] = splitByShareholding(schedule, [
    { name: "A", percent: 50 },
    { name: "B", percent: 50 },
  ]);
  assert.equal(a.closing + b.closing, schedule.closing);
  assert.equal(a.opening + b.opening, schedule.opening);
  assert.equal(a.drawings + b.drawings, schedule.drawings);
  assert.ok(Math.abs(a.closing - 1_981_149) <= 1);
});

test("uneven shares, and none at all", () => {
  const parts = splitByShareholding(schedule, [
    { name: "A", percent: 60 },
    { name: "B", percent: 40 },
  ]);
  assert.equal(parts[0].opening, Math.round(schedule.opening * 0.6));
  assert.equal(parts.reduce((s, p) => s + p.closing, 0), schedule.closing);
  assert.deepEqual(splitByShareholding(schedule, []), []);
});

test("each shareholder's own current account is theirs in full; only the joint account is split", () => {
  // 910 is the joint loan from the directors; 921 is Ana's own account, 922 Tom's.
  const chart = [
    { code: "910", name: "Loan from Director", type: "Current Liability" },
    { code: "921", name: "Current account: Ana", type: "Current Liability" },
    { code: "922", name: "Current account: Tom", type: "Current Liability" },
  ];
  const journals = [
    // Ana paid an 862.50 bill for the company: credit to her own account.
    { date: "2025-06-01", narration: "Bill paid by Ana", lines: [{ accountCode: "300", amount: 86_250 }, { accountCode: "921", amount: -86_250 }] },
    // Tom took 157.50 out: debit to his own account.
    { date: "2025-07-01", narration: "Tom", lines: [{ accountCode: "922", amount: 15_750 }, { accountCode: "090", amount: -15_750 }] },
  ];
  const schedule = shareholderSchedule({
    from: "2025-04-01", to: "2026-03-31", journals, chart,
    openingBalances: { asAt: "2025-04-01", accounts: { "910": -1_500_000 } },
    accounts: { introducedCodes: ["910", "921", "922"], drawingsCodes: [] },
  });
  const [ana, tom] = splitByShareholding(schedule, [{ name: "Ana", percent: 50 }, { name: "Tom", percent: 50 }], { 921: "Ana", 922: " tom " });
  // Opening 15,000 shared; Ana's 862.50 hers alone; Tom's 157.50 out his alone.
  assert.equal(ana.opening, 750_000);
  assert.equal(ana.introduced, 86_250);
  assert.equal(ana.drawings, 0);
  assert.equal(ana.closing, 836_250);
  assert.equal(tom.introduced, 0);
  assert.equal(tom.drawings, 15_750);
  assert.equal(tom.closing, 734_250);
  assert.equal(ana.closing + tom.closing, schedule.closing);
  // Without owners, the old even split, still adding to the whole.
  const [a, b] = splitByShareholding(schedule, [{ name: "Ana", percent: 50 }, { name: "Tom", percent: 50 }]);
  assert.equal(a.closing + b.closing, schedule.closing);
  assert.equal(a.introduced, 43_125);
});

test("an own account overdrawn shows the shareholder owing, though the joint account is in credit", () => {
  const schedule = shareholderSchedule({
    from: "2025-04-01", to: "2026-03-31", chart: [],
    journals: [{ date: "2025-07-01", narration: "Tom", lines: [{ accountCode: "922", amount: 900_000 }, { accountCode: "090", amount: -900_000 }] }],
    openingBalances: { asAt: "2025-04-01", accounts: { "910": -1_000_000 } },
    accounts: { introducedCodes: ["910", "922"], drawingsCodes: [] },
  });
  const [ana, tom] = splitByShareholding(schedule, [{ name: "Ana", percent: 50 }, { name: "Tom", percent: 50 }], { 922: "Tom" });
  assert.equal(schedule.overdrawn, false);
  assert.equal(ana.closing, 500_000);
  assert.equal(tom.closing, -400_000);
});
