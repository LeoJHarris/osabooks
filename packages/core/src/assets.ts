import { parseCsvRecords, findHeaderRow, spreadsheetCell } from "./csv.js";
import { ColumnReader } from "./importers/shared.js";
import type { Cents } from "./money.js";
import { parseAmount } from "./money.js";
import type { IsoDate, DateRange } from "./dates.js";
import { parseDate } from "./dates.js";

/**
 * Fixed assets and their depreciation.
 *
 * Depreciation is the one figure in a set of accounts that no bank statement
 * can produce: nothing is paid, and the amount depends on decisions taken when
 * the asset was bought — its cost, the method, the rate. So it comes from an
 * asset register, and this reads the one Xero exports.
 *
 * Two conventions matter, and both were confirmed against a signed schedule
 * rather than assumed:
 *
 *  * **Full month averaging.** An asset bought on the 24th depreciates for the
 *    whole of that month. Months are counted inclusively from the depreciation
 *    start date.
 *
 *  * **An asset disposed of during the year takes no depreciation that year.**
 *    Its remaining book value goes to the disposal instead, where it becomes a
 *    loss on sale, depreciation recovered, or a capital gain. Depreciating it
 *    as well would count the same value twice.
 */

export interface FixedAsset {
  number: string;
  name: string;
  type: string;
  /** `Registered`, `Disposed`, and whatever else the register uses. */
  status: string;
  purchased: IsoDate | null;
  /** When depreciation starts, which can differ from the purchase date. */
  depreciationFrom: IsoDate | null;
  cost: Cents;
  /** Annual rate as a percentage, e.g. 67 for 67%. */
  rate: number;
  method: string;
  averaging: string;
  disposed: IsoDate | null;
  /**
   * Disposed of during a year: depreciation for that year runs to this day
   * (Xero's "All depreciation up to and including"). Absent, the asset takes
   * no depreciation in the year it goes (Xero's "No depreciation", and New
   * Zealand's usual treatment), and what was charged that year is taken back.
   */
  depreciatedTo?: IsoDate;
  /**
   * Where the sale's proceeds were put: the account its invoice or bank line
   * is coded to. Absent, the asset's own cost account, where a sale coded to
   * it leaves them.
   */
  proceedsAccountCode?: string;
  /** Optional explicit depreciation expense account code (overrides fuzzy bestAccountMatch, P4). */
  depreciationAccountCode?: string;
  /** Optional explicit accumulated depreciation contra account code (overrides fuzzy bestAccountMatch, P4). */
  accumulatedDepreciationAccountCode?: string;
  /**
   * New Zealand's Investment Boost: the share of cost, 0.2, deducted in the
   * year the asset is first available for use, as Xero's "20%". Absent or 0 is
   * Xero's "No claim".
   */
  investmentBoost?: number;
}

/** The first day an asset can be available for use and have Investment Boost. */
export const INVESTMENT_BOOST_FROM: IsoDate = "2025-05-22";

/**
 * The Investment Boost an asset takes: its share of cost, once, in the period
 * it is first available for use. Only for an asset first available for use on
 * or after 22 May 2025; the rest of its cost is then depreciated as usual.
 *
 * As Xero does it, the boost is part of the asset's depreciation: it goes
 * through the depreciation journal, and the book value after it is the tax
 * value, so a sale above that value recovers it as depreciation recovered.
 * Whether an asset qualifies (new, or new to New Zealand; not a residential
 * building or land) is for whoever ticks it, as in Xero.
 */
export function investmentBoostOf(asset: Pick<FixedAsset, "investmentBoost" | "cost" | "depreciationFrom">): Cents {
  const share = asset.investmentBoost ?? 0;
  if (!(share > 0) || asset.cost <= 0 || asset.depreciationFrom === null) return 0;
  if (asset.depreciationFrom < INVESTMENT_BOOST_FROM) return 0;
  return Math.round(asset.cost * Math.min(share, 1));
}

export interface AssetImportResult {
  assets: FixedAsset[];
  problems: { message: string; line: number }[];
}

const REQUIRED = ["*AssetName", "*AssetNumber"];

/**
 * Xero's Investment Boost column: "20%", "0.2" or "20" is a 20% boost; empty
 * or "No claim" is none.
 */
function boostCell(text: string): { investmentBoost?: number } {
  const t = text.trim().replace(/%$/, "").trim();
  if (t === "" || /no/i.test(t)) return {};
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0) return {};
  return { investmentBoost: n > 1 ? n / 100 : n };
}

/** Read a Xero fixed-asset export. */
export function parseFixedAssets(text: string): AssetImportResult {
  const records = parseCsvRecords(text);
  const header = findHeaderRow(records, REQUIRED);
  if (!header) {
    return {
      assets: [],
      problems: [{ message: "Not a fixed asset export: required columns missing.", line: 0 }],
    };
  }

  const reader = new ColumnReader(header.columns);
  const assets: FixedAsset[] = [];
  const problems: { message: string; line: number }[] = [];

  for (let i = header.index + 1; i < records.length; i += 1) {
    const record = records[i];
    if (!record) continue;
    const cells = reader.at(record.fields);
    const name = cells.get("*AssetName");
    if (name === "") continue;

    const cost = parseAmount(cells.get("PurchasePrice")) ?? 0;
    const rate = Number(cells.get("Book_Rate"));
    const purchased = parseDate(cells.get("PurchaseDate"));
    const from = parseDate(cells.get("Book_DepreciationStartDate")) ?? purchased;

    if (cost > 0 && from === null) {
      problems.push({ message: `${name}: no depreciation start date`, line: record.line });
    }

    assets.push({
      number: cells.get("*AssetNumber"),
      name,
      type: cells.get("AssetType"),
      status: cells.get("AssetStatus"),
      purchased,
      depreciationFrom: from,
      cost,
      rate: Number.isFinite(rate) ? rate : 0,
      method: cells.get("Book_DepreciationMethod"),
      averaging: cells.get("Book_AveragingMethod"),
      disposed: parseDate(cells.get("DisposalDate")),
      ...boostCell(cells.get("InvestmentBoost")),
    });
  }

  return { assets, problems };
}

export interface DepreciationRow {
  asset: FixedAsset;
  /** Book value at the start of the period. */
  opening: Cents;
  /** Charged in the period. Zero for anything disposed of during it. */
  depreciation: Cents;
  /** Accumulated depreciation at the end of the period. */
  accumulated: Cents;
  /** Book value at the end. Zero once fully written down or disposed of. */
  closing: Cents;
  /** True when the asset left during this period. */
  disposedInPeriod: boolean;
  /** Book value at the moment of disposal, which the disposal is measured against. */
  bookValueAtDisposal: Cents;
  /** The Investment Boost in this period's depreciation, part of it; 0 for most. */
  investmentBoost: Cents;
}

export interface DepreciationSchedule {
  period: DateRange;
  rows: DepreciationRow[];
  /** Rows grouped by asset type, the way a signed schedule presents them. */
  byType: { type: string; rows: DepreciationRow[]; depreciation: Cents; closing: Cents }[];
  totalCost: Cents;
  totalOpening: Cents;
  totalDepreciation: Cents;
  totalClosing: Cents;
  /** Book value written off through disposals in the period. */
  disposedBookValue: Cents;
  /** Investment Boost included in the period's depreciation. */
  totalInvestmentBoost: Cents;
}

/** Whole months from `from` to `to` inclusive, which is what full-month means. */
function monthsInclusive(from: IsoDate, to: IsoDate): number {
  const fy = Number(from.slice(0, 4));
  const fm = Number(from.slice(5, 7));
  const ty = Number(to.slice(0, 4));
  const tm = Number(to.slice(5, 7));
  return (ty - fy) * 12 + (tm - fm) + 1;
}

/** Straight-line depreciation over a number of months, capped at book value. */
function straightLine(cost: Cents, rate: number, months: number, cap: Cents): Cents {
  if (months <= 0 || rate <= 0) return 0;
  return Math.min(cap, Math.round((cost * rate * months) / (100 * 12)));
}

/** Days from `from` to `to` inclusive. */
function daysInclusive(from: IsoDate, to: IsoDate): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
}

/**
 * How the year is shared out. New Zealand's rule is full-month averaging; in
 * Australia the decline in value is worked on the days held, out of 365
 * (ITAA 1997 ss 40-70 and 40-75), including the days up to a disposal.
 */
export interface DepreciationOptions {
  byDays?: boolean;
}

/**
 * A building depreciated over a fixed life with the mid-month convention, as
 * the United States does real property (MACRS, straight line): 27.5 years for
 * a residential rental building, 39 for a nonresidential one. The month it is
 * placed in service, and the month it is sold, each count as half a month.
 */
const FIXED_LIVES: readonly { pattern: RegExp; years: number }[] = [
  { pattern: /27\.5/, years: 27.5 },
  { pattern: /\b39\b/, years: 39 },
];

/** The fixed life a method depreciates over, in years, or undefined for a method worked on a rate. */
export function fixedLifeYears(method: string): number | undefined {
  if (!/mid-?month|macrs/i.test(method)) return undefined;
  return FIXED_LIVES.find((l) => l.pattern.test(method))?.years;
}

/** Whether an asset is depreciated with the mid-month convention. */
export function isMidMonth(asset: Pick<FixedAsset, "method">): boolean {
  return fixedLifeYears(asset.method) !== undefined;
}

/** The yearly rate an asset is charged at: its fixed life's, exactly, or the one recorded. */
function rateOf(asset: FixedAsset): number {
  const years = fixedLifeYears(asset.method);
  return years === undefined ? asset.rate : 100 / years;
}

/**
 * The charge on a base for a stretch of time, capped at what is left. With
 * the mid-month convention, the stretch's first month counts half when it is
 * the month the asset was placed in service, and its last when it is the
 * month it was sold.
 */
function charge(
  base: Cents,
  rate: number,
  from: IsoDate,
  to: IsoDate,
  cap: Cents,
  options: DepreciationOptions,
  midMonth?: { placed: IsoDate; sold: IsoDate | null },
): Cents {
  if (to < from || rate <= 0) return 0;
  if (midMonth !== undefined) {
    const months =
      monthsInclusive(from, to) -
      (from.slice(0, 7) === midMonth.placed.slice(0, 7) ? 0.5 : 0) -
      (midMonth.sold !== null && to.slice(0, 7) === midMonth.sold.slice(0, 7) ? 0.5 : 0);
    return Math.min(cap, Math.max(0, Math.round((base * rate * months) / (100 * 12))));
  }
  if (options.byDays === true) {
    return Math.min(cap, Math.round((base * rate * daysInclusive(from, to)) / (100 * 365)));
  }
  return straightLine(base, rate, monthsInclusive(from, to), cap);
}

/**
 * Whether an asset depreciates on its reducing value rather than its cost.
 *
 * Inland Revenue publishes both a diminishing value and a straight line rate
 * for every kind of asset, and the register says which was chosen. Most small
 * businesses take diminishing value on plant, vehicles and computers, so
 * reading the column matters: applying the straight line formula to a DV rate
 * writes the asset off years early.
 */
/**
 * Written off in full when first available for use: New Zealand's low-value
 * asset deduction (Xero's "Full Depreciation at Purchase").
 */
export function isFullAtPurchase(method: string): boolean {
  return /full\s+depreciation|written\s+off|write.?off|low.?value/i.test(method);
}

/**
 * The most a low-value asset may cost (excluding GST where registered) to be
 * written off when bought, by the date it was acquired: $1,000 from
 * 17 March 2021, $5,000 for the year before, $500 earlier.
 */
export function lowValueLimit(acquired: IsoDate): Cents {
  if (acquired >= "2021-03-17") return 100_000 as Cents;
  if (acquired >= "2020-03-17") return 500_000 as Cents;
  return 50_000 as Cents;
}

function isDiminishing(asset: FixedAsset): boolean {
  const method = asset.method.trim().toLowerCase();
  return method.startsWith("dv") || method.includes("diminish");
}

/**
 * A date shifted back by whole months, keeping the day -- or the month's last
 * day where it has fewer (29 February 2024 less a year is 28 February 2023).
 */
function monthsBefore(date: IsoDate, months: number): IsoDate {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7)) - 1 - months;
  const day = Number(date.slice(8, 10));
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const shifted = new Date(Date.UTC(year, month, Math.min(day, last)));
  return shifted.toISOString().slice(0, 10) as IsoDate;
}

/**
 * What an asset has already depreciated before a period opens.
 *
 * The years are walked, twelve months at a time and anchored on the period
 * being reported, each charged as that year's own schedule charged it:
 * diminishing value on what was left after the year before, straight line on
 * cost. That is what makes the opening value here the closing value of the
 * schedule printed last year. Straight line was once worked as one charge
 * over the whole span, and a sum of rounded yearly charges is not always one
 * rounded charge: about one year in fifteen opened a cent off last year's
 * close, and the posted depreciation and the register disagreed by cents.
 */
function priorDepreciationOf(asset: FixedAsset, from: IsoDate, period: DateRange, options: DepreciationOptions = {}): Cents {
  const dayBefore = (date: IsoDate): IsoDate => {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10) as IsoDate;
  };
  const priorEnd = dayBefore(period.from);
  if (from > priorEnd) return 0;
  // Written off in the year it was bought: nothing is left after it.
  if (isFullAtPurchase(asset.method)) return asset.cost;
  const diminishing = isDiminishing(asset);

  // How many whole years back the first one starts.
  let years = 0;
  while (years < 200 && monthsBefore(period.from, (years + 1) * 12) > from) years += 1;

  let book = asset.cost;
  let accumulated = 0;
  const boost = investmentBoostOf(asset);
  let boosted = false;
  for (let back = years + 1; back >= 1; back -= 1) {
    const start = monthsBefore(period.from, back * 12);
    const end = dayBefore(monthsBefore(period.from, (back - 1) * 12));
    if (end < from) continue;

    // The year it was first available for use: the boost first, then the
    // ordinary charge on what is left.
    if (!boosted) {
      boosted = true;
      book -= boost;
      accumulated += boost;
    }
    const base = diminishing ? book : asset.cost - boost;
    const taken = charge(base, rateOf(asset), from > start ? from : start, end > priorEnd ? priorEnd : end, book, options, midMonthOf(asset, from));
    accumulated += taken;
    book -= taken;
  }
  return accumulated;
}

/** The mid-month convention's dates for an asset that uses it. */
function midMonthOf(asset: FixedAsset, placed: IsoDate): { placed: IsoDate; sold: IsoDate | null } | undefined {
  return isMidMonth(asset) ? { placed, sold: asset.disposed } : undefined;
}

export function depreciationSchedule(
  assets: readonly FixedAsset[],
  period: DateRange,
  options: DepreciationOptions = {},
): DepreciationSchedule {
  const rows: DepreciationRow[] = [];

  for (const asset of assets) {
    const from = asset.depreciationFrom;
    if (from === null || asset.cost < 0) continue;
    // Gone before the period opened: it is on an earlier year's schedule.
    if (asset.disposed !== null && asset.disposed < period.from) continue;
    // Not yet owned: it belongs to a later one.
    if (from > period.to) continue;

    // A draft (Xero's word for an asset not yet registered) is not
    // depreciated: it stays at cost until it is registered.
    if (/^draft$/i.test(asset.status.trim())) {
      rows.push({ asset, opening: asset.cost, depreciation: 0, accumulated: 0, closing: asset.cost, disposedInPeriod: false, bookValueAtDisposal: 0, investmentBoost: 0 });
      continue;
    }

    const priorDepreciation = priorDepreciationOf(asset, from, period, options);
    const opening = asset.cost - priorDepreciation;

    const disposedInPeriod = asset.disposed !== null && asset.disposed <= period.to;

    // Investment Boost, in the period the asset is first available for use:
    // taken before the ordinary charge, which is then on what is left.
    const fullAtPurchase = isFullAtPurchase(asset.method);
    const boost = fullAtPurchase ? 0 : investmentBoostOf(asset);
    const boostNow = from >= period.from ? boost : 0;
    const left = opening - boostNow;

    // Diminishing value charges on what is left, straight line on what it
    // cost less any boost.
    const base = isDiminishing(asset) ? left : asset.cost - boost;
    const start = from > period.from ? from : period.from;
    // New Zealand: an asset disposed of during the year takes no depreciation
    // that year; its book value goes to the disposal instead. Australia: the
    // decline in value runs to the day of disposal, and what is left then goes
    // to the disposal.
    // Either may be overridden for one disposal: depreciation to a chosen day,
    // as Xero's "All depreciation up to and including" (never past the
    // disposal or the period's end).
    const chosenTo =
      disposedInPeriod && asset.depreciatedTo !== undefined && asset.disposed !== null
        ? [asset.depreciatedTo, asset.disposed, period.to].sort()[0]!
        : undefined;
    const mid = midMonthOf(asset, from);
    // Gone in the year it was bought, under New Zealand's no-depreciation rule:
    // no boost either -- its whole cost goes to the disposal.
    const noCharge = disposedInPeriod && chosenTo === undefined && options.byDays !== true && mid === undefined;
    const boostTaken = noCharge ? 0 : boostNow;
    const ordinary = fullAtPurchase
      ? // The whole cost in the period it is first available for use -- unless
        // it went that year too, when the cost goes to the disposal.
        from >= period.from && !noCharge
        ? left
        : 0
      : disposedInPeriod
      ? chosenTo !== undefined
        ? charge(base, rateOf(asset), start, chosenTo, left, options, mid)
        : options.byDays === true || mid !== undefined
          ? // Australia, and real property under the mid-month convention: to the
            // day, or the month, it was sold.
            charge(base, rateOf(asset), start, asset.disposed ?? period.to, left, options, mid)
          : 0
      : charge(base, rateOf(asset), start, period.to, left, options, mid);
    const depreciation = boostTaken + ordinary;

    rows.push({
      asset,
      opening,
      depreciation,
      accumulated: priorDepreciation + depreciation,
      closing: disposedInPeriod ? 0 : opening - depreciation,
      disposedInPeriod,
      bookValueAtDisposal: disposedInPeriod ? opening - depreciation : 0,
      investmentBoost: boostTaken,
    });
  }

  rows.sort(
    (a, b) =>
      a.asset.type.localeCompare(b.asset.type) ||
      (a.asset.purchased ?? "").localeCompare(b.asset.purchased ?? ""),
  );

  const byType: DepreciationSchedule["byType"] = [];
  for (const row of rows) {
    let group = byType.find((g) => g.type === row.asset.type);
    if (!group) {
      group = { type: row.asset.type, rows: [], depreciation: 0, closing: 0 };
      byType.push(group);
    }
    group.rows.push(row);
    group.depreciation += row.depreciation;
    group.closing += row.closing;
  }

  return {
    period,
    rows,
    byType,
    totalCost: rows.reduce((sum, r) => sum + r.asset.cost, 0),
    totalOpening: rows.reduce((sum, r) => sum + r.opening, 0),
    totalDepreciation: rows.reduce((sum, r) => sum + r.depreciation, 0),
    totalClosing: rows.reduce((sum, r) => sum + r.closing, 0),
    disposedBookValue: rows.reduce((sum, r) => sum + r.bookValueAtDisposal, 0),
    totalInvestmentBoost: rows.reduce((sum, r) => sum + r.investmentBoost, 0),
  };
}

/** Render a depreciation schedule as CSV. */
export function formatDepreciationSchedule(schedule: DepreciationSchedule, title: string): string {
  const money = (cents: Cents): string => (cents / 100).toFixed(2);
  const rows: string[][] = [
    [title],
    [`For the period ${schedule.period.from} to ${schedule.period.to}`],
    ["Each asset on its own method, straight line or diminishing value, with full month averaging. Assets disposed of in the period take no depreciation."],
    [],
    ["Type", "Asset", "Number", "Purchased", "Cost", "Rate %", "Opening", "Depreciation",
     "Accum dep", "Closing", "Disposed"],
  ];

  for (const group of schedule.byType) {
    for (const row of group.rows) {
      rows.push([
        row.asset.type, row.asset.name, row.asset.number, row.asset.purchased ?? "",
        money(row.asset.cost), String(row.asset.rate), money(row.opening),
        money(row.depreciation), money(row.accumulated), money(row.closing),
        row.asset.disposed ?? "",
      ]);
    }
    rows.push(["", `Total ${group.type}`, "", "", "", "", "",
               money(group.depreciation), "", money(group.closing), ""]);
    rows.push([]);
  }

  rows.push(["", "Total", "", "", money(schedule.totalCost), "", money(schedule.totalOpening),
             money(schedule.totalDepreciation), "", money(schedule.totalClosing), ""]);
  if (schedule.disposedBookValue !== 0) {
    rows.push([]);
    rows.push([`Book value of assets disposed of in the period: ${money(schedule.disposedBookValue)}`]);
    rows.push(["The gain or loss on each needs its sale price, which the asset register does not carry."]);
  }

  return rows
    .map((row) => row.map(spreadsheetCell).join(","))
    .join("\r\n") + "\r\n";
}
