import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPayRun,
  calculatePayLine,
  depreciationSchedule,
  employerDeductionsByMonth,
  employerDeductionsDue,
  employerKiwiSaverAge,
  esctEstimate,
  esctLastYear,
  isFullAtPurchase,
  lowValueLimit,
} from "../dist/index.js";

const worker = (over = {}) => ({
  id: "e1", name: "Mere Test", irdNumber: "048125360", taxCode: "M", payFrequency: "weekly",
  kiwiSaverRate: 0.035, kiwiSaverEmployerRate: 0.035, esctRate: 0, bankAccount: "", annualSalary: 5_200_000, ...over,
});
const run = (payDate, employees, history = []) =>
  buildPayRun({
    employerIrd: "49091850", periodStart: payDate, periodEnd: payDate, payDate, employees,
    inputs: employees.map((e) => ({ employeeId: e.id })), history,
  });

test("employer KiwiSaver: compulsory from 16 (18 before 1 April 2026) to 64", () => {
  assert.equal(employerKiwiSaverAge("2009-06-01", "2026-05-01"), null, "16 from April 2026");
  assert.equal(employerKiwiSaverAge("2009-06-01", "2026-03-20"), "under 18", "16 before April 2026");
  assert.equal(employerKiwiSaverAge("2011-06-01", "2026-05-01"), "under 16");
  assert.equal(employerKiwiSaverAge("1961-05-01", "2026-05-01"), "65 or over", "65 on the payday");
  assert.equal(employerKiwiSaverAge("1961-05-02", "2026-05-01"), null, "65 tomorrow");
  assert.equal(employerKiwiSaverAge(undefined, "2026-05-01"), null, "no date of birth: as before");
});

test("at 65 no employer contribution unless ticked; the employee's own deduction goes on", () => {
  const old = worker({ details: { dateOfBirth: "1960-01-01" } });
  const r = run("2026-05-05", [old]);
  assert.equal(r.lines[0].kiwiSaverEmployer, 0);
  assert.equal(r.lines[0].esct, 0);
  assert.ok(r.lines[0].kiwiSaverEmployee > 0);
  assert.ok(r.notes.some((n) => /Mere Test: 65 or over, so no employer KiwiSaver/.test(n)));
  const kept = run("2026-05-05", [{ ...old, kiwiSaverEmployerVoluntary: true }]);
  assert.equal(kept.lines[0].kiwiSaverEmployer, 3_500);
  assert.ok(kept.notes.some((n) => /voluntary and is being paid/.test(n)));
});

test("ESCT rate: set, else typed threshold, else last year's pay in these books, else this pay", () => {
  // $1,000 a week: $52,000 + $1,820 a year estimated, 17.5%.
  const est = calculatePayLine(worker(), 100_000, 2027);
  assert.equal(est.esctFrom, "estimate");
  assert.equal(est.esctRateUsed, 0.175);
  // Last year this person earned $70,000: 30%.
  const last = calculatePayLine(worker(), 100_000, 2027, { esctLastYear: 7_000_000 });
  assert.equal(last.esctFrom, "last-year");
  assert.equal(last.esctRateUsed, 0.3);
  assert.equal(last.esct, 1_050, "30% of $35");
  // A typed threshold wins over the books.
  const typed = calculatePayLine(worker({ esctThreshold: 1_500_000, esctThresholdYear: 2027 }), 100_000, 2027, { esctLastYear: 7_000_000 });
  assert.equal(typed.esctFrom, "threshold");
  assert.equal(typed.esctRateUsed, 0.105);
  const set = calculatePayLine(worker({ esctRate: 0.33, esctThreshold: 1_500_000 }), 100_000, 2027);
  assert.equal(set.esctFrom, "set");
  assert.equal(set.esctRateUsed, 0.33);
});

test("last year's pay counts only for somebody these books paid all of last year", () => {
  const e = worker();
  const lastYear = run("2025-11-04", [e]);
  // FY2026 pays only: not known to be the whole year.
  assert.equal(esctLastYear(e, 2027, [lastYear]), undefined);
  // Started before last year: last year's gross plus employer contributions.
  assert.equal(esctLastYear({ ...e, startDate: "2024-02-01" }, 2027, [lastYear]), lastYear.lines[0].gross + lastYear.lines[0].kiwiSaverEmployer);
  // Or paid in the year before that.
  const earlier = run("2025-02-04", [e]);
  assert.equal(esctLastYear(e, 2027, [earlier, lastYear]), lastYear.lines[0].gross + lastYear.lines[0].kiwiSaverEmployer);
  // And it reaches the pay run.
  const now = run("2026-06-02", [e], [earlier, lastYear]);
  assert.equal(now.lines[0].esctFrom, "last-year");
});

test("a typed threshold amount counts only for the tax year it was typed for", () => {
  const stale = calculatePayLine(worker({ esctThreshold: 1_500_000, esctThresholdYear: 2026 }), 100_000, 2027, { esctLastYear: 7_000_000 });
  assert.equal(stale.esctFrom, "last-year");
  assert.equal(stale.esctRateUsed, 0.3);
});

test("ESCT estimate: start date to 31 March, as Inland Revenue's examples", () => {
  // Payroll calculations specification 4.21.2, example one: weekly $380 plus
  // $13.30 from 17 July 2027: $14,495.91 on its 258 days, 10.5%. Counting
  // both days it is 259, 2028 having a 29 February: $14,552.10, still 10.5%.
  assert.equal(esctEstimate(39_330, "weekly", 2028, "2027-07-17"), 1_455_210);
  // Example two: started the year before, $878 plus $30.73 a fortnight from
  // 1 April, a whole year: $23,691.88 on 365 days, 17.5%. The year to 31
  // March 2028 has 366: $23,756.79, still 17.5%.
  assert.equal(esctEstimate(90_873, "fortnightly", 2028, "2027-03-15"), 2_375_679);
  assert.equal(esctEstimate(90_873, "fortnightly", 2027, "2026-03-15"), Math.floor((90_873 / 14) * 365));
  // IR335: $70,000 a year plus 3.5% monthly from 1 August, about $48,300 --
  // 17.5%, where a full year's ($72,450) would have been 30%.
  const matthew = esctEstimate(603_750, "monthly", 2026, "2025-08-01");
  assert.ok(Math.abs(matthew - 4_830_000) < 10_000, String(matthew));
  // No start date, or one before this year: the whole year.
  assert.equal(esctEstimate(70_000, "weekly", 2027), esctEstimate(70_000, "weekly", 2027, "2019-01-01"));
  // A part-year starter is no longer pushed up a band by a full year's pay.
  const late = calculatePayLine(worker({ startDate: "2026-12-01" }), 150_000, 2027, { esctEstimateFrom: "2026-12-01" });
  // $1,552.50 a week for 121 days is about $26,836: 17.5%, not the 30% a full year would give.
  assert.equal(late.esctRateUsed, 0.175);
});

test("the estimated rate is kept for the year, whatever the pay does", () => {
  const e = worker({ startDate: "2026-05-01" });
  const first = run("2026-05-05", [e]);
  assert.equal(first.lines[0].esctFrom, "estimate");
  assert.equal(first.lines[0].esctRateUsed, 0.175);
  // A pay rise to $3,000 a week later in the year: still 17.5%.
  const later = buildPayRun({
    employerIrd: "49091850", periodStart: "2026-09-01", periodEnd: "2026-09-01", payDate: "2026-09-01",
    employees: [e], inputs: [{ employeeId: e.id, grossOverride: 300_000 }], history: [first],
  });
  assert.equal(later.lines[0].esctRateUsed, 0.175);
  // Worked out afresh the next tax year.
  const nextYear = buildPayRun({
    employerIrd: "49091850", periodStart: "2027-05-04", periodEnd: "2027-05-04", payDate: "2027-05-04",
    employees: [e], inputs: [{ employeeId: e.id, grossOverride: 300_000 }], history: [first],
  });
  assert.notEqual(nextYear.lines[0].esctRateUsed, 0.175);
});

test("deductions due: monthly on the 20th, or twice a month for $500,000 and over", () => {
  assert.equal(employerDeductionsDue("2026-05"), "2026-06-20");
  assert.equal(employerDeductionsDue("2026-12"), "2027-01-20");
  assert.equal(employerDeductionsDue("2026-05", 1), "2026-05-20");
  assert.equal(employerDeductionsDue("2026-05", 2), "2026-06-05");
  assert.equal(employerDeductionsDue("2026-12", 2), "2027-01-15");
  const e = worker();
  const runs = [run("2026-05-12", [e]), run("2026-05-19", [e]), run("2026-05-26", [e])];
  const monthly = employerDeductionsByMonth(runs);
  assert.deepEqual(monthly.map((m) => [m.month, m.half, m.due, m.runs]), [["2026-05", undefined, "2026-06-20", 3]]);
  const twice = employerDeductionsByMonth(runs, true);
  assert.deepEqual(twice.map((m) => [m.month, m.half, m.due, m.runs]), [["2026-05", 1, "2026-05-20", 1], ["2026-05", 2, "2026-06-05", 2]]);
  assert.equal(twice.reduce((s, m) => s + m.total, 0), monthly[0].total);
});

const tool = (over = {}) => ({
  number: "FA-0009", name: "Drill", type: "Tools", status: "Registered",
  purchased: "2026-06-10", depreciationFrom: "2026-06-10", cost: 89_000, rate: 0,
  method: "Full Depreciation at Purchase", averaging: "Full Month", disposed: null, ...over,
});

test("a low-value asset is written off in full in the year it is bought, and nothing after", () => {
  const [y27] = depreciationSchedule([tool()], { from: "2026-04-01", to: "2027-03-31" }).rows;
  assert.equal(y27.depreciation, 89_000);
  assert.equal(y27.closing, 0);
  const [y28] = depreciationSchedule([tool()], { from: "2027-04-01", to: "2028-03-31" }).rows;
  assert.deepEqual([y28.opening, y28.depreciation, y28.closing], [0, 0, 0]);
  // Monthly: all in the month it arrived.
  const june = depreciationSchedule([tool()], { from: "2026-06-01", to: "2026-06-30" }).rows[0];
  const july = depreciationSchedule([tool()], { from: "2026-07-01", to: "2026-07-31" }).rows[0];
  assert.deepEqual([june.depreciation, july.depreciation], [89_000, 0]);
  // Gone the same year: the cost goes to the disposal.
  const [sold] = depreciationSchedule([tool({ disposed: "2026-12-01" })], { from: "2026-04-01", to: "2027-03-31" }).rows;
  assert.equal(sold.depreciation, 0);
  assert.equal(sold.bookValueAtDisposal, 89_000);
  // An Investment Boost tick on it changes nothing.
  const [boosted] = depreciationSchedule([tool({ investmentBoost: 0.2 })], { from: "2026-04-01", to: "2027-03-31" }).rows;
  assert.deepEqual([boosted.depreciation, boosted.investmentBoost], [89_000, 0]);
});

test("the low-value limit by date bought, and Xero's name for the method", () => {
  assert.equal(lowValueLimit("2026-06-10"), 100_000);
  assert.equal(lowValueLimit("2021-03-17"), 100_000);
  assert.equal(lowValueLimit("2020-06-01"), 500_000);
  assert.equal(lowValueLimit("2019-06-01"), 50_000);
  assert.ok(isFullAtPurchase("Full Depreciation at Purchase"));
  assert.ok(!isFullAtPurchase("Diminishing Value"));
  assert.ok(!isFullAtPurchase("No Depreciation"));
});
