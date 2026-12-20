import assert from "node:assert/strict";
import test from "node:test";
import { depreciationSchedule, formatFixedAssets, investmentBoostOf, ir10Summary, parseFixedAssets } from "../dist/index.js";

const asset = (over = {}) => ({
  number: "FA-0001", name: "Espresso machine", type: "Plant", status: "Registered",
  purchased: "2025-07-01", depreciationFrom: "2025-07-01", cost: 1_000_000, rate: 30,
  method: "Diminishing Value", averaging: "Full Month", disposed: null, investmentBoost: 0.2, ...over,
});
const Y26 = { from: "2025-04-01", to: "2026-03-31" };
const Y27 = { from: "2026-04-01", to: "2027-03-31" };

test("diminishing value: 20% up front, then the usual rate on what is left", () => {
  // $10,000: $2,000 boost, then 30% of $8,000 for 9 months, $1,800.
  const [first] = depreciationSchedule([asset()], Y26).rows;
  assert.equal(first.investmentBoost, 200_000);
  assert.equal(first.depreciation, 380_000);
  assert.equal(first.closing, 620_000);
  // The next year opens on that value and has no boost: 30% of $6,200.
  const [second] = depreciationSchedule([asset()], Y27).rows;
  assert.equal(second.opening, 620_000);
  assert.equal(second.investmentBoost, 0);
  assert.equal(second.depreciation, 186_000);
});

test("straight line: the usual rate on cost less the boost", () => {
  const sl = asset({ method: "Straight Line", rate: 20 });
  const [first] = depreciationSchedule([sl], Y26).rows;
  // $2,000 + 20% of $8,000 for 9 months ($1,200).
  assert.equal(first.depreciation, 320_000);
  const [second] = depreciationSchedule([sl], Y27).rows;
  assert.equal(second.opening, 680_000);
  assert.equal(second.depreciation, 160_000);
});

test("a monthly run takes the boost in the month the asset is first used", () => {
  const july = depreciationSchedule([asset()], { from: "2025-07-01", to: "2025-07-31" }).rows[0];
  assert.equal(july.investmentBoost, 200_000);
  // 30% of $8,000 for one month.
  assert.equal(july.depreciation, 220_000);
  const august = depreciationSchedule([asset()], { from: "2025-08-01", to: "2025-08-31" }).rows[0];
  assert.equal(august.investmentBoost, 0);
  assert.equal(august.opening, 780_000);
});

test("no boost before 22 May 2025, without a choice, or on an asset gone in its first year", () => {
  assert.equal(investmentBoostOf(asset({ depreciationFrom: "2025-05-21" })), 0);
  assert.equal(investmentBoostOf(asset({ depreciationFrom: "2025-05-22" })), 200_000);
  assert.equal(investmentBoostOf(asset({ investmentBoost: undefined })), 0);
  const gone = depreciationSchedule([asset({ disposed: "2026-02-01" })], Y26).rows[0];
  assert.equal(gone.depreciation, 0);
  assert.equal(gone.investmentBoost, 0);
  assert.equal(gone.bookValueAtDisposal, 1_000_000);
});

test("sold the next year: the book value after the boost is what the sale is measured against", () => {
  const sold = depreciationSchedule([asset({ disposed: "2026-06-30" })], Y27).rows[0];
  assert.equal(sold.depreciation, 0);
  assert.equal(sold.bookValueAtDisposal, 620_000);
});

test("Xero's Investment Boost column is read and written", () => {
  const [read] = parseFixedAssets(
    "*AssetName,*AssetNumber,AssetStatus,PurchaseDate,PurchasePrice,AssetType,Book_DepreciationStartDate,Book_DepreciationMethod,Book_AveragingMethod,Book_Rate,InvestmentBoost\n" +
      "Desks,FA-0004,Registered,13/12/2026,6300.00,Office Equipment,13/12/2026,Diminishing Value,Full Month,40,20%\n" +
      "Chairs,FA-0005,Registered,13/12/2026,630.00,Office Equipment,13/12/2026,Diminishing Value,Full Month,40,No claim\n",
  ).assets;
  assert.equal(read.investmentBoost, 0.2);
  const again = parseFixedAssets(formatFixedAssets([read, asset({ number: "FA-0009", investmentBoost: undefined })])).assets;
  assert.equal(again[0].investmentBoost, 0.2);
  assert.equal(again[1].investmentBoost, undefined);
});

test("IR10 box 60 is the boost on assets first used in the year", () => {
  const s = ir10Summary({
    yearStarting: "2025-04-01", yearEnding: "2026-03-31", chart: [], journals: [],
    assets: [asset(), asset({ number: "FA-0002", cost: 50_000, investmentBoost: undefined }), asset({ number: "FA-0003", status: "Draft" })],
  });
  assert.equal(s.boxes[60].amount, 200_000);
  const next = ir10Summary({ yearStarting: "2026-04-01", yearEnding: "2027-03-31", chart: [], journals: [], assets: [asset()] });
  assert.equal(next.boxes[60].amount, 0);
});
