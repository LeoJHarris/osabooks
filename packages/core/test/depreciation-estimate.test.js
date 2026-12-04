import assert from "node:assert/strict";
import test from "node:test";
import { depreciationJournals, depreciationStillToPost } from "../dist/index.js";

// A 12,000 asset at 20% straight line from the start of a New Zealand year
// (1 April 2026): 2,400 a year, 200 a month.
const van = {
  number: "FA-1", name: "Van", type: "Motor Vehicles", status: "Registered",
  purchased: "2026-04-01", depreciationFrom: "2026-04-01", cost: 1_200_000, rate: 20,
  method: "Straight Line", averaging: "Full Month", disposed: null,
};
const chart = [
  { code: "416", name: "Depreciation", type: "Expense" },
  { code: "711", name: "Less Accumulated Depreciation on Motor Vehicles", type: "Fixed Asset" },
];
const line = (date) => ({ id: date, date, amount: -100, currency: "NZD", account: "b", otherParty: "", particulars: "", code: "", reference: "", extras: {}, source: { file: "f", line: 1 } });

test("the year's depreciation still to post: posted months plus the estimate are the whole year", () => {
  const today = "2026-11-24";
  const posted = depreciationJournals({ assets: [van], transactions: [line("2026-05-01")], chart, today })
    .flatMap((j) => j.lines)
    .filter((l) => l.accountCode === "416")
    .reduce((s, l) => s + l.amount, 0);
  const estimate = depreciationStillToPost([van], { today, to: "2027-03-31" });
  assert.equal(estimate.to, "2027-03-31");
  assert.ok(estimate.amount > 0, "months are still to come");
  // Whatever the schedule's own rounding, the two add to the year's charge.
  const whole = depreciationJournals({ assets: [van], transactions: [line("2026-05-01")], chart })
    .flatMap((j) => j.lines)
    .filter((l) => l.accountCode === "416")
    .reduce((s, l) => s + l.amount, 0);
  assert.equal(posted + estimate.amount, whole);
});

test("a year in progress with no lines yet is still posted month by month", () => {
  // Only years the bank lines reached were posted once, so the start of a
  // year -- or books brought up to date late -- had no depreciation at all.
  const today = "2026-11-24";
  const posted = depreciationJournals({ assets: [van], transactions: [line("2026-03-01")], chart, today })
    .filter((j) => j.date >= "2026-04-01" && j.lines.some((l) => l.accountCode === "416"));
  assert.equal(posted.length, 7, "April to October, each month ended");
  const estimate = depreciationStillToPost([van], { today, to: "2027-03-31", transactions: [line("2026-03-01")] });
  const withLines = depreciationStillToPost([van], { today, to: "2027-03-31", transactions: [line("2026-05-01")] });
  assert.equal(estimate.amount, withLines.amount, "the same whether or not a line falls in the year");
  // Years before the books begin are still not posted: the opening balances carry them.
  const early = depreciationJournals({ assets: [van], transactions: [line("2026-03-01")], chart, today })
    .filter((j) => j.date < "2025-04-01");
  assert.equal(early.length, 0);
});

test("never past the financial year's end", () => {
  const estimate = depreciationStillToPost([van], { today: "2026-11-24", to: "2027-12-31" });
  assert.equal(estimate.to, "2027-03-31");
  assert.equal(estimate.amount, depreciationStillToPost([van], { today: "2026-11-24", to: "2027-03-31" }).amount);
});

test("nothing for a period already over, or with no assets", () => {
  assert.equal(depreciationStillToPost([van], { today: "2026-11-24", to: "2026-10-31" }).amount, 0);
  assert.equal(depreciationStillToPost([], { today: "2026-11-24", to: "2027-03-31" }).amount, 0);
});

test("a year ending in December, as a United States book's does", () => {
  const usVan = { ...van, purchased: "2026-01-01", depreciationFrom: "2026-01-01" };
  const estimate = depreciationStillToPost([usVan], { today: "2026-11-24", to: "2026-12-31", yearEnd: { endMonth: 12, endDay: 31 } });
  assert.equal(estimate.to, "2026-12-31");
  assert.ok(estimate.amount > 0 && estimate.amount < 1_200_000 * 0.2, "about a month and a half of the year");
});

test("partial-year and future-year P&L periods estimate only months inside [from, to] (Antigravity review H7)", () => {
  const today = "2026-11-24";
  // Future financial year (FY2028): zero estimate for FY2028 P&L.
  assert.equal(depreciationStillToPost([van], { today, from: "2027-04-01", to: "2028-03-31" }).amount, 0);
  // Single future month (December 2026): 1 month (20,000 cents), not Nov + Dec (40,000 cents).
  const decOnly = depreciationStillToPost([van], { today, from: "2026-12-01", to: "2026-12-31" });
  const novAndDec = depreciationStillToPost([van], { today, from: "2026-11-01", to: "2026-12-31" });
  assert.equal(decOnly.amount, 20_000);
  assert.equal(novAndDec.amount, 40_000);
});
