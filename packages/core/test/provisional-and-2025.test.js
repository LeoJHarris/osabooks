import assert from "node:assert/strict";
import test from "node:test";
import { ietcOn, incomeTaxOn, ir3Return, provisionalDueDates, provisionalInstalments, provisionalStandardOption } from "../dist/index.js";

/**
 * The two gaps an outside review of this engine found, against the years and
 * rules they belong to.
 */

test("the year ended 31 March 2025 uses Inland Revenue's composite table", () => {
  // 2024-25 straddles the threshold change of 31 July 2024. Inland Revenue's
  // table for it keeps the new thresholds and blends the rates between them.
  // This test used to pin blended *thresholds* (14,533 / 49,833 / 72,700),
  // which is a different calculation, and so pinned a wrong figure. On $60,000:
  //   14,000 at 10.5%   = 1,470.00
  //    1,600 at 12.82%  =   205.12
  //   32,400 at 17.5%   = 5,670.00
  //    5,500 at 21.64%  = 1,190.20
  //    6,500 at 30%     = 1,950.00   total 10,485.32
  assert.equal(incomeTaxOn(6_000_000, 2025), 1_048_532);
  // And on $100,000, where the old table was about $350 too high.
  assert.equal(incomeTaxOn(10_000_000, 2025), 2_322_251);

  // The first band alone, where the old and new thresholds differ most.
  assert.equal(incomeTaxOn(1_000_000, 2025), 105_000);

  // And the year after it is the enacted set, unchanged by this.
  assert.equal(incomeTaxOn(6_000_000, 2026), 1_022_050);
  assert.notEqual(incomeTaxOn(6_000_000, 2025), incomeTaxOn(6_000_000, 2026));
});

test("a year whose levy and credit are not held says so rather than showing nothing", () => {
  const filed = ir3Return({
    owner: "Ana Whitcombe",
    year: 2025,
    extras: [
      {
        owner: "Ana Whitcombe",
        year: 2025,
        category: "salary",
        payer: "Kea Coffee Roasters",
        gross: 9_000_000,
        credits: 1_800_000,
      },
    ],
    rentals: [],
  });
  assert.ok(filed.taxOnIncome !== null, "2025 now has income tax rates");
  // The 2024/25 levy (1.60%) is held now, so PAYE is reduced by it...
  assert.doesNotMatch(filed.notes.join(" "), /No ACC earner levy rate is held for 2025/);
  // ...and that year's independent earner credit too, on the two settings it had.
  assert.doesNotMatch(filed.notes.join(" "), /No independent earner tax credit thresholds are held for 2025/);
});

test("the 2025 independent earner credit weights the two settings by days, as Inland Revenue's example", () => {
  // IRD: $45,000 for the year is ((520 - 130) x 121/365) + (520 x 244/365) = $476.90.
  assert.equal(ietcOn(4_500_000, 2025), 47_690);
  // Under $44,000 both settings give the full $520.
  assert.equal(ietcOn(4_000_000, 2025), 52_000);
  // Over $48,000, only the later 244 days count: 520 x 244/365 = $347.62.
  assert.equal(ietcOn(5_000_000, 2025), 34_762);
  // Over $70,000 there is nothing on either.
  assert.equal(ietcOn(7_000_100, 2025), 0);
});

test("the standard option is 105% of last year, in whole dollars", () => {
  const next = provisionalStandardOption({ lastYear: 1_234_567 });
  assert.equal(next.basis, "105% of last year");
  // 12,345.67 x 1.05 = 12,962.95, stated in whole dollars.
  assert.equal(next.amount, 1_296_200);
  // Section RC 10: each date's share of the year, in whole dollars, less the
  // earlier instalments -- 4,320, 4,321, 4,321, not 4,320, 4,320, 4,322.
  assert.deepEqual(next.instalments, [432_000, 432_100, 432_100]);
  assert.equal(
    next.instalments.reduce((a, b) => a + b, 0),
    next.amount,
    "the instalments add back to the year",
  );
});

test("under an extension of time, until last year's return is filed, it is 110% of the year before", () => {
  const next = provisionalStandardOption({
    lastYear: 1_234_567,
    yearBefore: 1_000_000,
    lastYearFiled: false,
    extensionOfTime: true,
  });
  assert.equal(next.basis, "110% of the year before");
  assert.equal(next.amount, 1_100_000);
  assert.deepEqual(next.instalments, [366_600, 366_700, 366_700]);
  assert.match(next.why, /not filed yet/);
});

test("without an extension of time a late return is still 105% of last year", () => {
  const next = provisionalStandardOption({
    lastYear: 1_234_567,
    yearBefore: 1_000_000,
    lastYearFiled: false,
  });
  assert.equal(next.basis, "105% of last year");
  assert.equal(next.amount, 1_296_200);
});

test("under five thousand dollars, provisional tax is not due at all", () => {
  const under = provisionalStandardOption({ lastYear: 500_000 });
  assert.equal(under.basis, "not due");
  assert.equal(under.amount, 0);
  assert.deepEqual(under.instalments, []);
  assert.match(under.why, /not due/);

  // And with nothing known either way, it does not invent a figure.
  const unknown = provisionalStandardOption({ lastYear: null });
  assert.equal(unknown.basis, "not due");
  assert.equal(unknown.amount, 0);
});

test("a year with no rates at all still refuses to guess", () => {
  assert.equal(incomeTaxOn(6_000_000, 2019), null);
});

test("the year to 31 March 2027 has its rates, levy and credit", () => {
  // Inland Revenue's "From 1 April 2025" bands, unchanged for 2026-27.
  assert.equal(incomeTaxOn(10_000_000, 2027), 2_287_750);
  assert.equal(incomeTaxOn(10_000_000, 2027), incomeTaxOn(10_000_000, 2026));
});

test("a 2027 return takes the 1.75% levy out of PAYE and gives the independent earner credit", () => {
  const filed = ir3Return({
    owner: "Ana Whitcombe",
    year: 2027,
    extras: [
      { owner: "Ana Whitcombe", year: 2027, category: "salary", payer: "Kea Coffee Roasters", gross: 5_000_000, credits: 900_000 },
    ],
    rentals: [],
  });
  const notes = filed.notes.join(" ");
  assert.doesNotMatch(notes, /No ACC earner levy rate is held for 2027/);
  assert.doesNotMatch(notes, /No independent earner tax credit thresholds are held for 2027/);
  // $50,000 is inside the full-credit range: $520, in Box 33.
  assert.equal(filed.boxes.find((b) => b.box === "33")?.amount, 52_000);
});

test("the independent earner credit is lost only for the months ruled out", () => {
  const base = {
    owner: "Ana Whitcombe",
    year: 2027,
    extras: [
      { owner: "Ana Whitcombe", year: 2027, category: "salary", payer: "Kea Coffee Roasters", gross: 5_000_000, credits: 900_000 },
    ],
    rentals: [],
  };
  const credit = (r) => r.boxes.find((b) => b.box === "33")?.amount;
  // Three months of Working for Families: nine months of $520 a year.
  const part = ir3Return({ ...base, ietcMonthsOut: 3 });
  assert.equal(credit(part), 39_000);
  assert.match(part.notes.join(" "), /9 of 12 months/);
  // All twelve out is the same as not eligible.
  assert.equal(credit(ir3Return({ ...base, ietcMonthsOut: 12 })), 0);
  assert.equal(credit(ir3Return({ ...base, ietcEligible: false })), 0);
});

test("instalments are cumulative shares of the year, as section RC 10 works them", () => {
  // $10,001 in three: 3,333, then 6,667 - 3,333, then 10,001 - 6,667.
  assert.deepEqual(provisionalInstalments(1_000_100, 3), [333_300, 333_400, 333_400]);
  assert.deepEqual(provisionalInstalments(1_000_100, 2), [500_000, 500_100]);
  // Cents are not part of an instalment.
  assert.deepEqual(provisionalInstalments(1_000_199, 3), [333_300, 333_400, 333_400]);
});

test("a six-monthly GST filer pays in two instalments, on 28 October and 7 May", () => {
  const next = provisionalStandardOption({ lastYear: 1_234_567, instalmentCount: 2 });
  assert.equal(next.amount, 1_296_200);
  assert.deepEqual(next.instalments, [648_100, 648_100]);
  assert.deepEqual(provisionalDueDates(2027, 2), ["2026-10-28", "2027-05-07"]);
  assert.deepEqual(provisionalDueDates(2027), ["2026-08-28", "2027-01-15", "2027-05-07"]);
});

test("filed under an extension between the first and second dates: the rest catch up to 105% of last year", () => {
  // IR289: 1st = (2 years ago + 10%) / 3; 2nd = (last year + 5%) x 2/3 less the 1st;
  // 3rd = last year + 5% less the 1st and 2nd.
  const next = provisionalStandardOption({
    lastYear: 1_500_000, // 105%: 15,750
    yearBefore: 900_000, // 110%: 9,900
    extensionOfTime: true,
    lastYearFiledBy: 2,
  });
  assert.equal(next.basis, "both years");
  assert.deepEqual(next.instalments, [330_000, 720_000, 525_000]);
  assert.equal(next.amount, 1_575_000);
});

test("filed under an extension between the second and third dates", () => {
  const next = provisionalStandardOption({
    lastYear: 1_500_000,
    yearBefore: 900_000,
    extensionOfTime: true,
    lastYearFiledBy: 3,
  });
  // 1st and 2nd on 110% of the year before (9,900: 3,300 each), the 3rd brings the year to 15,750.
  assert.deepEqual(next.instalments, [330_000, 330_000, 915_000]);
});

test("under an extension, a year before of $5,000 or less asks nothing until last year is filed", () => {
  const next = provisionalStandardOption({
    lastYear: 1_500_000,
    yearBefore: 400_000,
    extensionOfTime: true,
    lastYearFiledBy: 2,
  });
  // Nothing on the 1st; 15,750 split evenly over the 2nd and 3rd.
  assert.deepEqual(next.instalments, [0, 787_500, 787_500]);
});

test("an earlier instalment larger than the catch-up leaves a later one at nothing", () => {
  const next = provisionalStandardOption({
    lastYear: 600_000, // 105%: 6,300
    yearBefore: 2_000_000, // 110%: 22,000
    extensionOfTime: true,
    lastYearFiledBy: 2,
  });
  // 1st 7,333; 2/3 of 6,300 is 4,200, less 7,333, is below nothing; the 3rd is nothing too.
  assert.deepEqual(next.instalments, [733_300, 0, 0]);
});
