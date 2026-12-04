import test from "node:test";
import assert from "node:assert/strict";
import { bondStatus, rentDueDate, rentOn, rentPosition, suggestTenancy } from "../dist/index.js";

function receipt(date, amount, narration = "SMITH J RENT") {
  return {
    transactionId: `r${date}`,
    date,
    narration,
    source: "bank",
    taxBasis: "both",
    lines: [
      { accountCode: "2110", accountName: "Rent", amount: -amount, taxType: "NONE", description: narration },
      { accountCode: "090", accountName: "Bank", amount, taxType: "NONE", description: "" },
    ],
  };
}

const weekly = {
  id: "t1", entityId: "e", tenant: "J Smith", start: "2026-01-05", frequency: "weekly",
  rents: [{ from: "2026-01-05", amount: 50_000 }, { from: "2026-02-02", amount: 55_000 }],
  accounts: ["2110"],
};

test("due dates: weekly, fortnightly, and monthly keeping the day or the month's last", () => {
  assert.equal(rentDueDate("2026-01-05", "weekly", 2), "2026-01-19");
  assert.equal(rentDueDate("2026-01-05", "fortnightly", 2), "2026-02-02");
  assert.equal(rentDueDate("2026-01-31", "monthly", 1), "2026-02-28");
  assert.equal(rentDueDate("2026-01-31", "monthly", 2), "2026-03-31");
});

test("the rent in force on a date follows every change", () => {
  assert.equal(rentOn(weekly.rents, "2026-01-26"), 50_000);
  assert.equal(rentOn(weekly.rents, "2026-02-02"), 55_000);
});

test("paid up exactly: no balance, paid to the end of the current week", () => {
  const journals = ["2026-01-05", "2026-01-12", "2026-01-19", "2026-01-26"].map((d) => receipt(d, 50_000));
  journals.push(receipt("2026-02-02", 55_000));
  const p = rentPosition(weekly, journals, "2026-02-04");
  assert.equal(p.totalDue, 4 * 50_000 + 55_000);
  assert.equal(p.balance, 0);
  assert.equal(p.paidTo, "2026-02-08");
});

test("behind: a missed week shows as owed, in weeks of the current rent", () => {
  const journals = ["2026-01-05", "2026-01-12", "2026-01-26"].map((d) => receipt(d, 50_000));
  journals.push(receipt("2026-02-02", 55_000));
  const p = rentPosition(weekly, journals, "2026-02-04");
  assert.equal(p.balance, 50_000);
  assert.equal(p.periodsBehind, 0.9);
  assert.equal(p.paidTo, "2026-02-01");
});

test("in advance: paying ahead shows a negative balance", () => {
  const journals = [receipt("2026-01-05", 150_000)];
  const p = rentPosition(weekly, journals, "2026-01-06");
  assert.equal(p.balance, -100_000);
  assert.equal(p.paidTo, "2026-01-25");
});

test("payer words pick one tenant out of a shared account", () => {
  const journals = [receipt("2026-01-05", 50_000), receipt("2026-01-05", 40_000, "BROWN K RENT")];
  const p = rentPosition({ ...weekly, payer: "smith" }, journals, "2026-01-06");
  assert.equal(p.totalPaid, 50_000);
});

test("GST-registered rent is read as the tenant paid it, GST included", () => {
  const withGst = {
    transactionId: "g", date: "2026-01-05", narration: "SHOP RENT", source: "bank", taxBasis: "both",
    lines: [
      { accountCode: "2100", accountName: "Rent", amount: -100_000, taxType: "OUTPUT2", taxBase: 115_000, description: "" },
      { accountCode: "820", accountName: "GST", amount: -15_000, taxType: "OUTPUT2", description: "" },
      { accountCode: "090", accountName: "Bank", amount: 115_000, taxType: "NONE", description: "" },
    ],
  };
  const shop = { ...weekly, frequency: "monthly", rents: [{ from: "2026-01-05", amount: 115_000 }], accounts: ["2100"] };
  const p = rentPosition(shop, [withGst], "2026-01-10");
  assert.equal(p.balance, 0);
});

test("a tenancy ending mid-period owes only the days up to the end", () => {
  const ended = { ...weekly, rents: [{ from: "2026-01-05", amount: 70_000 }], end: "2026-01-14" };
  const p = rentPosition(ended, [], "2026-03-01");
  // Two periods: a full week, then 3 of 7 days.
  assert.equal(p.totalDue, 70_000 + 30_000);
});

test("bond: a residential bond not lodged within 23 working days is flagged", () => {
  assert.match(bondStatus({ amount: 200_000, paidOn: "2026-01-05" }, true, "2026-03-01"), /must be lodged/);
  assert.match(bondStatus({ amount: 200_000, paidOn: "2026-01-05" }, true, "2026-01-10"), /within 23 working days/);
  assert.match(bondStatus({ amount: 200_000, paidOn: "2026-01-05", lodgedOn: "2026-01-20", reference: "123" }, true, "2026-03-01"), /lodged 2026-01-20/);
  assert.match(bondStatus({ amount: 200_000, paidOn: "2026-01-05" }, false, "2026-06-01"), /held by the landlord/);
});

test("rent paid in advance before the tenancy starts counts toward the first weeks", () => {
  // Two weeks paid on 18 November for a tenancy starting 21 November.
  const t = { ...weekly, start: "2024-11-21", rents: [{ from: "2024-11-21", amount: 56_000 }] };
  const p = rentPosition(t, [receipt("2024-11-18", 112_000)], "2024-11-22");
  assert.equal(p.totalPaid, 112_000);
  assert.equal(p.balance, -56_000);
  assert.equal(p.paidTo, "2024-12-04");
});

test("the first rent runs from the start even if entered with a later date", () => {
  assert.equal(rentOn([{ from: "2024-11-25", amount: 56_000 }], "2024-11-21"), 56_000);
});

test("a line needs every word it gives, and a second line takes a second payer", async () => {
  const { rentReceipts, rentSources } = await import("../dist/index.js");
  const journals = [
    receipt("2026-01-05", 30_000, "SMITH J RENT"),
    receipt("2026-01-05", 20_000, "RIMU K RENT"),
    receipt("2026-01-06", 9_000, "SMITH J POWER SHARE"),
    receipt("2026-01-07", 40_000, "TOTARA M RENT"),
  ];
  const both = {
    ...weekly,
    sources: [
      { accounts: ["2110"], mentioning: "smith, rent" },
      { accounts: ["2110"], mentioning: "rimu" },
    ],
  };
  const got = rentReceipts(both, journals).map((r) => r.amount);
  assert.deepEqual(got, [30_000, 20_000], "Smith's rent and Rimu's, not Smith's power or Totara's rent");
  assert.equal(rentSources(both).length, 2);
});

test("a tenancy saved with 'any of these words' still matches as it did", async () => {
  const { rentReceipts, rentSources } = await import("../dist/index.js");
  const old = { ...weekly, payer: "smith, rimu" };
  assert.equal(rentSources(old).length, 2);
  const journals = [receipt("2026-01-05", 30_000, "SMITH J RENT"), receipt("2026-01-05", 20_000, "RIMU K RENT"), receipt("2026-01-07", 40_000, "TOTARA M RENT")];
  assert.deepEqual(rentReceipts(old, journals).map((r) => r.amount), [30_000, 20_000]);
});

test("a payment matching two lines is counted once", async () => {
  const { rentReceipts } = await import("../dist/index.js");
  const twice = { ...weekly, sources: [{ accounts: ["2110"], mentioning: "smith" }, { accounts: ["2110"], mentioning: "rent" }] };
  assert.deepEqual(rentReceipts(twice, [receipt("2026-01-05", 30_000, "SMITH J RENT")]).map((r) => r.amount), [30_000]);
});

test("rent every four weeks falls due every 28 days, thirteen times a year", async () => {
  const { rentDueDate } = await import("../dist/index.js");
  assert.equal(rentDueDate("2025-04-04", "four-weekly", 1), "2025-05-02");
  assert.equal(rentDueDate("2025-04-04", "four-weekly", 13), "2026-04-03");
});

test("a property's regular rent suggests a tenancy: payer, amount and four-weekly interval", () => {
  const receipts = ["2026-07-01", "2026-07-29", "2026-08-26", "2026-09-23", "2026-10-21"].map((date) => ({ date, amount: 260000, payer: "Beattie" }));
  // A one-off from someone else, and a short payment, change nothing.
  receipts.push({ date: "2026-08-02", amount: 5000, payer: "Plumber refund" });
  receipts.push({ date: "2026-11-18", amount: 130000, payer: "Beattie" });
  const found = suggestTenancy(receipts, "2026-12-04");
  assert.deepEqual(found, { payer: "Beattie", amount: 260000, frequency: "four-weekly", everyDays: 28, first: "2026-07-01", last: "2026-10-21", count: 5 });
});

test("no tenancy is suggested from irregular or too few receipts", () => {
  assert.equal(suggestTenancy([{ date: "2026-11-01", amount: 65000, payer: "A" }, { date: "2026-11-08", amount: 65000, payer: "A" }], "2026-12-04"), null);
  const odd = ["2026-07-01", "2026-07-20", "2026-09-30", "2026-10-02"].map((date) => ({ date, amount: 65000, payer: "B" }));
  assert.equal(suggestTenancy(odd, "2026-12-04"), null);
  // Books not brought up to date: the half year runs to the payer's latest receipt.
  const old = ["2025-01-06", "2025-01-13", "2025-01-20", "2025-01-27"].map((date) => ({ date, amount: 65000, payer: "C" }));
  assert.equal(suggestTenancy(old, "2026-12-04")?.frequency, "weekly");
});
