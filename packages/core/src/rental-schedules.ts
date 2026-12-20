import type { Cents } from "./money.js";
import type { IsoDate } from "./dates.js";
import type { Entity } from "./entities.js";
import { ownersOver } from "./entities.js";
import type { ProfitAndLoss, TaxExtra } from "./reports.js";

/**
 * Rental schedules, and the individual return they feed.
 *
 * A rental property's figures reach Inland Revenue twice. First as its own
 * schedule -- the rent, the expenses under the headings the form asks for, and
 * what is left -- and then as each owner's share of that on the owner's IR3. A
 * property owned half each is two people's income, and each returns half of
 * every line rather than half of the answer, because the form asks for the
 * headings and a residential loss is carried forward as deductions, not as a
 * net figure.
 *
 * Residential and other rentals are different questions on the form.
 * Residential rental deductions are ring-fenced: they reduce residential income
 * and nothing else, and what they cannot use is carried to the next year. A
 * commercial property's net rent is ordinary income in "net rents".
 */

/** The expense headings Inland Revenue's rental schedules ask for. */
export type RentalHeading = "rates" | "insurance" | "interest" | "agent" | "repairs" | "other";

export const RENTAL_HEADINGS: readonly { heading: RentalHeading; label: string }[] = [
  { heading: "rates", label: "Rates" },
  { heading: "insurance", label: "Insurance" },
  { heading: "interest", label: "Interest" },
  { heading: "agent", label: "Agent's collection fees" },
  { heading: "repairs", label: "Repairs and maintenance" },
  { heading: "other", label: "Other" },
];

/**
 * Which heading an expense account belongs under, by what it is called.
 *
 * Interest is asked first because "interest rates" is interest, and insurance
 * before agents because a letting agent's insurance excess is insurance.
 * Anything unrecognised is "other", which the form itemises -- so a heading
 * guessed wrongly is visible on the schedule rather than hidden in a total.
 */
export function rentalHeadingFor(name: string): RentalHeading {
  const n = name.toLowerCase();
  if (/interest/.test(n)) return "interest";
  if (/insurance/.test(n)) return "insurance";
  if (/agent|property management|management fees?|letting|collection fees?/.test(n)) return "agent";
  if (/\brates\b|\bwater\b/.test(n)) return "rates";
  if (/repair|maintenance/.test(n)) return "repairs";
  return "other";
}

export interface RentalLine {
  code: string;
  name: string;
  amount: Cents;
}

export interface RentalExpenseLine extends RentalLine {
  heading: RentalHeading;
}

/** One property's income and expenses for a year, before anyone's share. */
export interface RentalSchedule {
  entity: Entity;
  income: RentalLine[];
  expenses: RentalExpenseLine[];
  totalIncome: Cents;
  totalExpenses: Cents;
  net: Cents;
  /** The period the schedule covers, so each owner's share is the one for it. */
  period?: { from: string; to: string } | undefined;
}

/** Whether an entity is a rental property, residential or not. */
export function isRental(entity: Entity): boolean {
  return entity.kind === "residential" || entity.kind === "commercial";
}

/**
 * A property's schedule, from its profit and loss.
 *
 * The report is whatever basis the caller chose; its lines are already net of
 * GST where the entity is registered and gross where it is not, which is what
 * each kind of schedule reports.
 */
export function rentalSchedule(
  entity: Entity,
  report: ProfitAndLoss,
  nameOf: (code: string) => string = (code) => code,
): RentalSchedule {
  const income = report.income
    .filter((line) => line.net !== 0)
    .map((line) => ({ code: line.code, name: nameOf(line.code), amount: line.net }));
  // A report holds an expense as money leaving, so negative; a schedule lists
  // it as the positive amount spent.
  const expenses = report.expenses
    .filter((line) => line.net !== 0)
    .map((line) => {
      const name = nameOf(line.code);
      return { code: line.code, name, amount: -line.net, heading: rentalHeadingFor(name) };
    });
  const byName = (a: RentalLine, b: RentalLine): number => a.name.localeCompare(b.name);
  income.sort(byName);
  expenses.sort(byName);
  const totalIncome = income.reduce((sum, line) => sum + line.amount, 0);
  const totalExpenses = expenses.reduce((sum, line) => sum + line.amount, 0);
  return { entity, income, expenses, totalIncome, totalExpenses, net: totalIncome - totalExpenses, period: report.period };
}

/**
 * How much residential rental interest is deductible, for the year a return
 * is for (the year ending 31 March).
 *
 * From Inland Revenue's interest limitation rules: 80% for the year to 31
 * March 2025 whenever the property was bought or the loan drawn, and 100%
 * from 1 April 2025. Earlier years turn on when the property was acquired and
 * when the money was borrowed, which these books do not hold, so they give
 * null and the schedule says it has not applied a limit rather than guess.
 */
export function residentialInterestDeductible(year: number): number | null {
  if (year >= 2026) return 1;
  if (year === 2025) return 0.8;
  return null;
}

/** One owner's share of one property, as the IR3 schedules set it out. */
export interface OwnerRentalSchedule {
  property: string;
  owner: string;
  percent: number;
  residential: boolean;
  /** Rent, this owner's share. */
  rents: Cents;
  /** Other income the property produced, such as an insurance payout. */
  otherIncome: Cents;
  totalIncome: Cents;
  /** One amount per heading, in the form's order. */
  headings: { heading: RentalHeading; label: string; amount: Cents }[];
  /** What makes up "Other", which the form itemises. */
  other: RentalLine[];
  totalExpenses: Cents;
  netRents: Cents;
  /** Said about this schedule for the owner to read: a limit applied, or not. */
  notes?: string[];
}

/**
 * One owner's share of a property's schedule, or null if they own none of it.
 *
 * Each line is shared and rounded to the cent on its own, as a practitioner's
 * schedule does, so an owner's headings add to their total and two halves add
 * to the whole within a cent.
 */
export function ownerRentalSchedule(
  schedule: RentalSchedule,
  owner: string,
  /**
   * The year the return is for. Given, a residential property's interest is
   * limited as that year's rules say; left out, it is taken in full, as the
   * profit and loss shows it.
   */
  year?: number,
): OwnerRentalSchedule | null {
  // The shares of the period the schedule covers: a change of shares since
  // does not rewrite a year already past.
  const owners =
    schedule.period === undefined
      ? (schedule.entity.owners ?? [])
      : ownersOver(schedule.entity, schedule.period.from, schedule.period.to);
  const share = owners.find((o) => o.name === owner);
  // A share with no usable percentage -- an owner saved before shares were
  // percentages -- is no share at all, rather than NaN on every line of a return.
  if (share === undefined || !Number.isFinite(share.percent) || share.percent <= 0) return null;
  const part = (amount: Cents): Cents => Math.round((amount * share.percent) / 100);

  let rents = 0;
  let otherIncome = 0;
  for (const line of schedule.income) {
    if (/\b(rent|rental|lease|licen[cs]e)/i.test(line.name)) rents += part(line.amount);
    else otherIncome += part(line.amount);
  }

  const totals = new Map<RentalHeading, Cents>();
  const other: RentalLine[] = [];
  for (const line of schedule.expenses) {
    const amount = part(line.amount);
    totals.set(line.heading, (totals.get(line.heading) ?? 0) + amount);
    if (line.heading === "other") other.push({ code: line.code, name: line.name, amount });
  }
  // The interest limitation is a tax rule, not an accounting one: the profit
  // and loss keeps the whole cost, and only the schedule the return is made
  // from is limited.
  const notes: string[] = [];
  const residential = schedule.entity.kind === "residential";
  const interestPaid = totals.get("interest") ?? 0;
  if (residential && year !== undefined && interestPaid !== 0) {
    const share = schedule.entity.interestExempt === true ? 1 : residentialInterestDeductible(year);
    if (share === null) {
      notes.push(
        `${schedule.entity.name}: no interest limit applied for the year to 31 March ${year}. ` +
          "It depends on when the property was bought and the money borrowed; check the " +
          "percentage with Inland Revenue's interest limitation rules.",
      );
    } else if (share < 1) {
      const allowed = Math.round(interestPaid * share);
      totals.set("interest", allowed);
      notes.push(
        `${schedule.entity.name}: ${Math.round(share * 100)}% of the residential interest is ` +
          `deductible for the year to 31 March ${year}, so ${(allowed / 100).toFixed(2)} of ` +
          `${(interestPaid / 100).toFixed(2)} is claimed. A new build or other exempt property ` +
          "can claim it all: mark it exempt on the Entities page.",
      );
    }
  }

  const headings = RENTAL_HEADINGS.map((h) => ({ ...h, amount: totals.get(h.heading) ?? 0 }));
  const totalIncome = rents + otherIncome;
  const totalExpenses = headings.reduce((sum, h) => sum + h.amount, 0);

  return {
    property: schedule.entity.name,
    owner,
    percent: Math.round(share.percent * 100) / 100,
    residential: schedule.entity.kind === "residential",
    rents,
    otherIncome,
    totalIncome,
    headings,
    other,
    totalExpenses,
    netRents: totalIncome - totalExpenses,
    ...(notes.length > 0 ? { notes } : {}),
  };
}

/**
 * An owner's residential properties together, with the ring-fence applied.
 *
 * The properties are a portfolio, which is the default election: a loss on one
 * is used against the others before anything is carried forward. Deductions
 * claimed are what the residential income can absorb; the rest, together with
 * any excess brought forward that could not be used, is carried to next year.
 */
export interface ResidentialPortfolio {
  properties: OwnerRentalSchedule[];
  grossRents: Cents;
  /** Bright-line profits. A sale is not in these books, so it is entered on the return. */
  brightLine: Cents;
  otherIncome: Cents;
  totalIncome: Cents;
  deductions: Cents;
  broughtForward: Cents;
  claimed: Cents;
  netIncome: Cents;
  carriedForward: Cents;
}

export function residentialPortfolio(
  schedules: readonly OwnerRentalSchedule[],
  broughtForward: Cents = 0,
  /** Net bright-line profit, box 22B. A loss is not entered here. */
  brightLine: Cents = 0,
): ResidentialPortfolio {
  const properties = schedules.filter((s) => s.residential);
  const grossRents = properties.reduce((sum, p) => sum + p.rents, 0);
  const otherIncome = properties.reduce((sum, p) => sum + p.otherIncome, 0);
  const profit = Math.max(0, brightLine);
  // Residential deductions can be set against a bright-line profit: it is
  // residential income under the ring-fence (section EL 4).
  const totalIncome = grossRents + profit + otherIncome;
  const deductions = properties.reduce((sum, p) => sum + p.totalExpenses, 0);
  const available = deductions + broughtForward;
  const claimed = Math.min(available, Math.max(totalIncome, 0));
  return {
    properties,
    grossRents,
    brightLine: profit,
    otherIncome,
    totalIncome,
    deductions,
    broughtForward,
    claimed,
    netIncome: totalIncome - claimed,
    carriedForward: available - claimed,
  };
}

/**
 * Income tax rates for an individual, by the year the return is for.
 *
 * As Inland Revenue publishes them (ird.govt.nz, "Tax rates for individuals").
 * A year not listed has no rates here, and the return says so rather than
 * working tax out on a guess.
 */
const INCOME_TAX: Readonly<Record<number, readonly { upTo: number | null; rate: number }[]>> = {
  // The year ended 31 March 2025 straddles the threshold change of 31 July
  // 2024, and Inland Revenue's table for it keeps the new thresholds but
  // blends the *rates* between the old and new ones -- 12.82%, 21.64% and
  // 30.99% on the stretches that moved. This held blended thresholds instead,
  // which is not the same arithmetic: on $100,000 it came to about $350 more
  // tax than Inland Revenue's table. Found by checking against that table.
  2025: [
    { upTo: 14_000, rate: 0.105 },
    { upTo: 15_600, rate: 0.1282 },
    { upTo: 48_000, rate: 0.175 },
    { upTo: 53_500, rate: 0.2164 },
    { upTo: 70_000, rate: 0.3 },
    { upTo: 78_100, rate: 0.3099 },
    { upTo: 180_000, rate: 0.33 },
    { upTo: null, rate: 0.39 },
  ],
  2026: [
    { upTo: 15_600, rate: 0.105 },
    { upTo: 53_500, rate: 0.175 },
    { upTo: 78_100, rate: 0.3 },
    { upTo: 180_000, rate: 0.33 },
    { upTo: null, rate: 0.39 },
  ],
  // The year to 31 March 2027: Inland Revenue's "From 1 April 2025" table,
  // which has not changed.
  2027: [
    { upTo: 15_600, rate: 0.105 },
    { upTo: 53_500, rate: 0.175 },
    { upTo: 78_100, rate: 0.3 },
    { upTo: 180_000, rate: 0.33 },
    { upTo: null, rate: 0.39 },
  ],
  // The year to 31 March 2028: the same bands, which are legislated with no
  // end date. Check each April that no Budget has changed them.
  2028: [
    { upTo: 15_600, rate: 0.105 },
    { upTo: 53_500, rate: 0.175 },
    { upTo: 78_100, rate: 0.3 },
    { upTo: 180_000, rate: 0.33 },
    { upTo: null, rate: 0.39 },
  ],
};

/** ACC earner levy, which PAYE includes and which is not a credit against tax. */
// Including GST, as PAYE deducts it (ird.govt.nz, "ACC earners' levy rates").
// A year missing here meant no levy was taken out of PAYE for it, which
// overstated the tax credit -- 2025 had tax bands and no levy.
const EARNER_LEVY: Readonly<Record<number, { rate: number; maximum: Cents }>> = {
  2025: { rate: 0.016, maximum: 14_228_300 },
  2026: { rate: 0.0167, maximum: 15_279_000 },
  2027: { rate: 0.0175, maximum: 15_664_100 },
  // Published by IRD ahead of the levy year: 1.83%, to $160,244.
  2028: { rate: 0.0183, maximum: 16_024_400 },
};

/** The independent earner tax credit: its full amount, where it starts to abate, and where it ends. */
interface IetcTable {
  from: Cents;
  full: Cents;
  to: Cents;
  amount: Cents;
  abatement: number;
  /**
   * A year the thresholds changed partway through: the earlier settings and
   * the days of the year they applied for. Inland Revenue works each part out
   * on the year's income and weights them by days.
   */
  before?: { full: Cents; to: Cents; days: number; yearDays: number };
}

const IETC: Readonly<Record<number, IetcTable>> = {
  // The year to 31 March 2025: abatement from $44,000 to $48,000 until 30 July
  // 2024 (121 days), then from $66,000 to $70,000 (244 days). Inland
  // Revenue's example: $45,000 for the full year is $476.90.
  2025: {
    from: 2_400_000, full: 6_600_000, to: 7_000_000, amount: 52_000, abatement: 0.13,
    before: { full: 4_400_000, to: 4_800_000, days: 121, yearDays: 365 },
  },
  2026: { from: 2_400_000, full: 6_600_000, to: 7_000_000, amount: 52_000, abatement: 0.13 },
  // Unchanged: Inland Revenue's figures "from July 2024" still apply.
  2027: { from: 2_400_000, full: 6_600_000, to: 7_000_000, amount: 52_000, abatement: 0.13 },
  2028: { from: 2_400_000, full: 6_600_000, to: 7_000_000, amount: 52_000, abatement: 0.13 },
};

/**
 * Which of the yearly tables have nothing for a year.
 *
 * The rates change each April and are added by hand; a year with none held
 * quietly works out no tax or no levy. This names what is missing so a test
 * can fail on it the day a new tax year starts.
 */
export function taxTablesMissing(year: number): string[] {
  return [
    INCOME_TAX[year] === undefined ? "income tax bands" : "",
    EARNER_LEVY[year] === undefined ? "ACC earners' levy" : "",
    IETC[year] === undefined ? "independent earner tax credit" : "",
  ].filter((s) => s !== "");
}

/**
 * Tax on a year's taxable income.
 *
 * Worked on whole dollars, as Inland Revenue does: the cents of taxable income
 * are not taxed.
 */
export function incomeTaxOn(taxableIncome: Cents, year: number): Cents | null {
  const bands = INCOME_TAX[year];
  if (bands === undefined) return null;
  const dollars = Math.max(0, Math.floor(taxableIncome / 100));
  let tax = 0;
  let from = 0;
  for (const band of bands) {
    const top = band.upTo ?? Number.POSITIVE_INFINITY;
    if (dollars > from) tax += (Math.min(dollars, top) - from) * band.rate;
    from = top;
  }
  return Math.round(tax * 100);
}

/** The ACC earner levy within PAYE on these earnings. */
export function earnerLevyOn(earnings: Cents, year: number): Cents {
  const levy = EARNER_LEVY[year];
  if (levy === undefined) return 0;
  // A hair added before flooring, so 3,000,000 x 0.0167 is not 50,099.999...
  return Math.floor(Math.min(earnings, levy.maximum) * levy.rate + 1e-6);
}

/** The independent earner tax credit on this income, for someone eligible. */
/** Whole dollars, as "$70,000". */
function dollarsSaid(cents: Cents): string {
  return `$${Math.round(cents / 100).toLocaleString("en-NZ")}`;
}

export function ietcOn(taxableIncome: Cents, year: number): Cents {
  const table = IETC[year];
  if (table === undefined) return 0;
  const on = (full: Cents, to: Cents): number => {
    if (taxableIncome < table.from || taxableIncome > to) return 0;
    if (taxableIncome <= full) return table.amount;
    return Math.max(0, table.amount - (taxableIncome - full) * table.abatement);
  };
  const before = table.before;
  if (before === undefined) return Math.round(on(table.full, table.to));
  const after = before.yearDays - before.days;
  return Math.round((on(before.full, before.to) * before.days + on(table.full, table.to) * after) / before.yearDays);
}

export interface Ir3Box {
  box: string;
  title: string;
  amount?: Cents;
  text?: string;
  total?: boolean;
}

export interface ProvisionalStandard {
  /** What the figure is worked out from, said plainly because the two differ. */
  basis: "105% of last year" | "110% of the year before" | "both years" | "not due";
  amount: Cents;
  /**
   * Each instalment, in whole dollars: three, or two for a six-monthly GST
   * filer. Each is what is due by its date less what earlier ones asked for,
   * so they add up to the year's amount.
   */
  instalments: Cents[];
  why: string;
}

/**
 * Provisional tax instalments on the standard option, as section RC 10 works
 * them: by each date, the year's amount times the share of instalments due so
 * far, in whole dollars, less what the earlier instalments asked for.
 *
 * $10,001 in three is 3,333, 3,334 and 3,334 -- not two thirds rounded down
 * and the odd dollars left to the last, which put up to a dollar on the wrong
 * instalment.
 */
export function provisionalInstalments(amount: Cents, count: number): Cents[] {
  const dollars = Math.max(0, Math.floor(amount / 100));
  const out: Cents[] = [];
  let before = 0;
  for (let i = 1; i <= count; i += 1) {
    const upTo = Math.floor((dollars * i) / count);
    out.push(((upTo - before) * 100) as Cents);
    before = upTo;
  }
  return out;
}

/**
 * The dates provisional tax instalments fall due for a 31 March balance date,
 * the year named by the 31 March it ends on: 28 August, 15 January and 7 May;
 * a six-monthly GST filer pays two, with its returns, on 28 October and 7 May.
 * A date on a weekend or public holiday can be met on the next working day.
 */
export function provisionalDueDates(year: number, count: 2 | 3 = 3): IsoDate[] {
  return count === 2
    ? [`${year - 1}-10-28`, `${year}-05-07`]
    : [`${year - 1}-08-28`, `${year}-01-15`, `${year}-05-07`];
}

/**
 * Next year's provisional tax under the standard option, both ways round.
 *
 * The usual way is 105% of last year's residual income tax -- and that stays
 * the rule when last year's return is filed late. Inland Revenue: "This
 * includes if you file your return after any of your provisional tax dates."
 * Only a tax agent's extension of time changes it: while last year's return
 * is still unfiled under an extension, an instalment is 110% of the year
 * before instead. It used to apply that to anybody whose return was not in,
 * which asked somebody filing their own return for the wrong amount.
 *
 * Once that return is filed partway through the year, the instalments still
 * to come are 105% of it less what the earlier ones asked for at 110% of the
 * year before (IR289's table). They used to be worked as if the whole year
 * had been at 105%.
 *
 * Whole dollars, as Inland Revenue states them, and only once residual income
 * tax passes $5,000 -- below that, provisional tax is not due at all.
 */
export function provisionalStandardOption(options: {
  /** Last year's residual income tax, once that return is filed. */
  lastYear: Cents | null;
  /** The year before it, for while last year's return is still outstanding. */
  yearBefore?: Cents;
  /** False while last year's return has not been filed. */
  lastYearFiled?: boolean;
  /** A tax agent's extension of time for last year's return. */
  extensionOfTime?: boolean;
  /**
   * Under an extension of time, the first instalment whose date last year's
   * return was filed by (1 to the number of instalments), or "after" for one
   * filed after the last. Absent, it is taken as filed before the first.
   */
  lastYearFiledBy?: number | "after";
  /** Two for a six-monthly GST filer, who pays with its GST returns; otherwise three. */
  instalmentCount?: 2 | 3;
}): ProvisionalStandard {
  const filed = options.lastYearFiled !== false;
  const count = options.instalmentCount ?? 3;
  const wholeDollars = (cents: number): Cents => Math.floor(cents / 100) * 100;
  const split = (amount: Cents): Cents[] => provisionalInstalments(amount, count);

  const underExtension = !filed && options.extensionOfTime === true;
  const filedBy =
    options.extensionOfTime === true && filed && options.lastYearFiledBy !== undefined
      ? options.lastYearFiledBy === "after"
        ? count
        : Math.min(Math.max(1, Math.floor(options.lastYearFiledBy)), count)
      : 1;

  // Filed partway through the year under an extension: the instalments before
  // it are on the year before, the rest on last year.
  if (filedBy > 1 && options.lastYear !== null && options.lastYear > 500_000) {
    const latest = wholeDollars(options.lastYear * 1.05) / 100;
    const before = options.yearBefore !== undefined && options.yearBefore > 500_000
      ? wholeDollars(options.yearBefore * 1.1) / 100
      : null;
    const out: Cents[] = [];
    let asked = 0;
    for (let i = 1; i <= count; i += 1) {
      let upTo: number;
      if (i < filedBy) {
        // The year before at $5,000 or less: nothing is due on it.
        upTo = before === null ? 0 : Math.floor((before * i) / count);
      } else if (i === count) {
        upTo = latest;
      } else if (before === null) {
        // What is left is split evenly over the instalments still due.
        upTo = Math.floor((latest * (i - filedBy + 1)) / (count - filedBy + 1));
      } else {
        upTo = Math.floor((latest * i) / count);
      }
      const due = Math.max(0, upTo - asked);
      out.push((due * 100) as Cents);
      asked += due;
    }
    const amount = out.reduce((sum, c) => sum + c, 0) as Cents;
    return {
      basis: "both years",
      amount,
      instalments: out,
      why:
        "Last year's return was filed under a tax agent's extension of time after the first instalment, so " +
        "the instalments before it are on 110% of the year before and the rest bring the year to 105% of last year.",
    };
  }

  if (!underExtension && options.lastYear !== null && options.lastYear > 500_000) {
    const amount = wholeDollars(options.lastYear * 1.05);
    return {
      basis: "105% of last year",
      amount,
      instalments: split(amount),
      why: "Last year's residual income tax plus 5%, the standard option.",
    };
  }

  if (underExtension && options.yearBefore !== undefined && options.yearBefore > 500_000) {
    const amount = wholeDollars(options.yearBefore * 1.1);
    return {
      basis: "110% of the year before",
      amount,
      instalments: split(amount),
      why:
        "Last year's return is not filed yet under a tax agent's extension of time, so the " +
        "standard option is 110% of the year before it until it is.",
    };
  }

  return {
    basis: "not due",
    amount: 0,
    instalments: [],
    why:
      filed && options.lastYear !== null && options.lastYear <= 500_000
        ? "Residual income tax of $5,000 or less: provisional tax is not due."
        : "Not enough is known yet to work out provisional tax.",
  };
}

export interface Ir3ReturnOptions {
  owner: string;
  /** The year the return is for, labelled by the year it ends in. */
  year: number;
  /** Income that never reaches these books: salary, interest, dividends, PIE. */
  extras: readonly TaxExtra[];
  /** This owner's share of every rental, from `ownerRentalSchedule`. */
  rentals: readonly OwnerRentalSchedule[];
  /** Residential deductions carried forward from last year's return. */
  residentialBroughtForward?: Cents;
  /** Provisional tax paid for the year, from the owner's Inland Revenue account. */
  provisionalTaxPaid?: Cents;
  /**
   * Net bright-line profit on residential land sold in the year, box 22B. A
   * sale is not in these books, so it is entered. A loss is kept out of the
   * return and noted, as the IR3 guide says.
   */
  brightLine?: Cents;
  /** Two for a six-monthly GST filer, who pays provisional tax with its GST returns. */
  provisionalInstalments?: 2 | 3;
  /**
   * Whether the owner can have the independent earner tax credit.
   *
   * Receiving New Zealand Super, a main benefit or Working for Families rules
   * it out, and none of those are in the books -- so it is asked, and assumed
   * only where nobody has said.
   */
  ietcEligible?: boolean;
  /**
   * Months of the year the credit is ruled out, 0 to 12.
   *
   * Inland Revenue works the credit out on whole months: any month in which
   * the person receives Working for Families, New Zealand Super, a main
   * benefit or a veteran's pension -- even for a day -- loses that month's
   * credit, and only that month's. A single yes-or-no for the year got a
   * part-year wrong in one direction or the other.
   */
  ietcMonthsOut?: number;
  /**
   * This owner's share of each sole trader business's net profit for the
   * year: box 24, self-employed income. A loss is negative, and not
   * ring-fenced as a residential rental's is.
   */
  selfEmployed?: readonly { business: string; net: Cents }[];
}

export interface Ir3Return {
  owner: string;
  year: number;
  boxes: Ir3Box[];
  residential: ResidentialPortfolio;
  /** Commercial and other non-residential rentals, whose net is "net rents". */
  otherRentals: OwnerRentalSchedule[];
  taxableIncome: Cents;
  /** Null for a year whose tax rates are not held here. */
  taxOnIncome: Cents | null;
  residualIncomeTax: Cents | null;
  /** Negative is a refund. Null until provisional tax paid is known. */
  refundOrToPay: Cents | null;
  /** Next year's provisional tax, where residual income tax makes it due. */
  nextYearProvisional: Cents | null;
  /** The standard option's three instalments of it. */
  instalments: Cents[];
  notes: string[];
}

/**
 * An individual's income tax return, as the IR3 is filed.
 *
 * Box numbers are the 2026 form's. What the books know -- each rental share --
 * is combined with what only a summary of earnings or a certificate knows:
 * salary and PAYE, interest and RWT, dividends and their credits, PIE income.
 * Where a figure depends on something not in the books, the return says what
 * it assumed.
 */
export function ir3Return(options: Ir3ReturnOptions): Ir3Return {
  const { owner, year } = options;
  const mine = options.extras.filter((e) => e.owner === owner && e.year === year);
  const sum = (list: readonly TaxExtra[], pick: (e: TaxExtra) => Cents): Cents =>
    list.reduce((total, e) => total + pick(e), 0);
  const of = (category: TaxExtra["category"]): TaxExtra[] => mine.filter((e) => e.category === category);

  const salary = of("salary");
  const earnings = sum(salary, (e) => e.gross);
  const paye = sum(salary, (e) => e.credits);
  const levy = earnings > 0 ? Math.min(paye, earnerLevyOn(earnings, year)) : 0;
  const taxDeductions = paye - levy;

  const interest = of("interest");
  const grossInterest = sum(interest, (e) => e.gross);
  const interestRwt = sum(interest, (e) => e.credits);

  const dividends = of("dividends");
  const grossDividends = sum(dividends, (e) => e.gross);
  const dividendRwt = sum(dividends, (e) => e.credits);
  const imputation = sum(dividends, (e) => e.imputation ?? 0);

  const pie = of("pie");
  const other = of("other");
  const otherIncome = sum(other, (e) => e.gross);
  const otherCredits = sum(other, (e) => e.credits);

  const mineRentals = options.rentals.filter((r) => r.owner === owner);
  const residential = residentialPortfolio(mineRentals, options.residentialBroughtForward ?? 0, options.brightLine ?? 0);
  const otherRentals = mineRentals.filter((r) => !r.residential);
  const netRents = otherRentals.reduce((total, r) => total + r.netRents, 0);

  const selfEmployed = (options.selfEmployed ?? []).reduce((total, b) => total + b.net, 0);
  const taxableIncome =
    earnings + grossInterest + grossDividends + residential.netIncome + netRents + selfEmployed + otherIncome;
  const taxOnIncome = incomeTaxOn(taxableIncome, year);
  const notes: string[] = [];
  // What each rental schedule had to say -- an interest limit applied, or one it
  // could not work out -- belongs with the return it was made for.
  for (const rental of options.rentals) notes.push(...(rental.notes ?? []));
  if (taxOnIncome === null) notes.push(`No income tax rates are held for ${year}, so no tax is worked out.`);
  if ((options.brightLine ?? 0) < 0) {
    notes.push(
      `The bright-line loss of $${(-(options.brightLine ?? 0) / 100).toFixed(2)} is left out of box 22B, as the guide ` +
        "says: keep a record of it, to set against a bright-line profit or other residential land income later.",
    );
  }
  // A year can have income tax bands here without the other two tables. Both
  // would then come out as nothing, which on a return reads as a figure rather
  // than as a gap -- so the gap is named.
  if (taxOnIncome !== null && earnings > 0 && EARNER_LEVY[year] === undefined) {
    notes.push(
      `No ACC earner levy rate is held for ${year}, so none is separated out of the PAYE credit.`,
    );
  }
  if (taxOnIncome !== null && IETC[year] === undefined) {
    notes.push(
      `No independent earner tax credit thresholds are held for ${year}, so none is claimed.`,
    );
  }

  const eligible = options.ietcEligible !== false;
  const monthsOut = Math.min(12, Math.max(0, Math.round(options.ietcMonthsOut ?? 0)));
  const fullYear = eligible && taxOnIncome !== null ? ietcOn(taxableIncome, year) : 0;
  // The year's entitlement, for the months it is not ruled out.
  const ietc = Math.round((fullYear * (12 - monthsOut)) / 12);
  if (fullYear > 0 && monthsOut > 0) {
    notes.push(
      `The independent earner tax credit is for ${12 - monthsOut} of 12 months: it is worked ` +
        "out on whole months, and a month with Working for Families, New Zealand Super, a main " +
        "benefit or a veteran's pension loses that month's credit.",
    );
  }
  // Out of its income range, the choice of eligible or not changes nothing:
  // said, so "assume eligible" is not read as a claim.
  const range = IETC[year];
  if (eligible && taxOnIncome !== null && range !== undefined && (taxableIncome < range.from || taxableIncome > range.to)) {
    notes.push(
      `No independent earner tax credit: it is for taxable income from ${dollarsSaid(range.from)} to ` +
        `${dollarsSaid(range.to)}, and this is ${taxableIncome > range.to ? "over" : "under"} that.`,
    );
  }
  if (ietc > 0 && options.ietcEligible === undefined && options.ietcMonthsOut === undefined) {
    notes.push(
      "The independent earner tax credit is included on the assumption nothing rules it out: " +
        "not New Zealand Super, a main benefit or Working for Families.",
    );
  }

  const taxPaid = taxDeductions + interestRwt + dividendRwt + otherCredits;
  const taxPayable = taxOnIncome === null ? null : Math.max(0, taxOnIncome - imputation - ietc);
  const residualIncomeTax = taxPayable === null ? null : taxPayable - taxPaid;
  const refundOrToPay =
    residualIncomeTax === null || options.provisionalTaxPaid === undefined
      ? null
      : residualIncomeTax - options.provisionalTaxPaid;

  const standard = provisionalStandardOption({ lastYear: residualIncomeTax, instalmentCount: options.provisionalInstalments ?? 3 });
  const nextYearProvisional = standard.basis === "not due" ? null : standard.amount;
  const instalments = standard.instalments;
  if (nextYearProvisional !== null) {
    notes.push(
      "That is the standard option: this year's residual income tax plus 5%, even if " +
        "the return is filed after an instalment date. Only with a tax agent's extension " +
        "of time, while this return is unfiled, is an instalment 110% of the year before " +
        "instead. Under $60,000 of residual income tax, use-of-money interest on the " +
        "standard option runs only from the day after the terminal tax date.",
    );
  }

  const box = (id: string, title: string, amount: Cents, total = false): Ir3Box =>
    ({ box: id, title, amount, ...(total ? { total } : {}) });
  const boxes: Ir3Box[] = [
    box("11A", "Total PAYE withheld", paye),
    box("11B", "Total gross earnings", earnings),
    box("11C", "Total income not liable for earner levy", 0),
    box("11E", "Total tax deductions", taxDeductions),
    box("13A", "Total RWT on interest", interestRwt),
    box("13B", "Total gross interest", grossInterest),
    box("14", "Total dividend imputation credits", imputation),
    box("14A", "Total dividend RWT", dividendRwt),
    box("14B", "Total gross dividends", grossDividends),
    box("21A", "Total tax paid", taxPaid),
    { box: "22", title: "Residential income indicator", text: residential.properties.length > 0 || residential.brightLine > 0 ? "P" : "" },
    box("22A", "Gross residential rental income", residential.grossRents),
    box("22B", "Net bright-line profit", residential.brightLine),
    box("22C", "Other residential income", residential.otherIncome),
    box("22D", "Total residential income", residential.totalIncome),
    box("22E", "Residential rental deductions", residential.deductions),
    box("22F", "Excess residential rental deductions brought forward", residential.broughtForward),
    box("22G", "Residential rental deductions claimed", residential.claimed),
    box("22H", "Net residential income", residential.netIncome),
    box("22I", "Excess residential rental deductions carried forward", residential.carriedForward),
    box("23", "Net rents", netRents),
    box("24", "Self-employed income", selfEmployed),
    box("27", "Other income", otherIncome),
    box("29", "Total other expenses", 0),
    box("31A", "Amount of loss brought forward", 0),
    box("31B", "Amount of loss claimed this year", 0),
    box("32", "Taxable income", taxableIncome, true),
    { box: "33A", title: "Are you entitled to IETC?", text: ietc > 0 ? "Yes" : "No" },
    box("33", "IETC amount claimed", ietc),
    box("35A", "Total PIE deductions", sum(pie, (e) => e.credits)),
    box("35B", "Total PIE income", sum(pie, (e) => e.gross)),
    ...(taxOnIncome === null ? [] : [box("36", "Tax on taxable income", taxOnIncome)]),
    ...(residualIncomeTax === null ? [] : [box("36A", "Residual income tax", residualIncomeTax, true)]),
    ...(refundOrToPay === null ? [] : [box("36B", "Refund or tax to pay", refundOrToPay)]),
    ...(nextYearProvisional === null ? [] : [box("39B", `${year + 1} Provisional tax payable`, nextYearProvisional)]),
  ];

  return {
    owner,
    year,
    boxes,
    residential,
    otherRentals,
    taxableIncome,
    taxOnIncome,
    residualIncomeTax,
    refundOrToPay,
    nextYearProvisional,
    instalments,
    notes,
  };
}

/**
 * What an owner's return needs that the books cannot know, per owner and year.
 *
 * Provisional tax paid is on the owner's Inland Revenue account, which can
 * hold transfers in from other years; last year's excess residential
 * deductions are on last year's return; and whether the independent earner
 * tax credit applies turns on benefits these books never see.
 */
export interface Ir3Details {
  owner: string;
  year: number;
  provisionalTaxPaid?: Cents;
  ietcEligible?: boolean;
  /** Months the independent earner credit is ruled out, 0 to 12. */
  ietcMonthsOut?: number;
  residentialBroughtForward?: Cents;
  /** Net bright-line profit for the year (a loss is negative), box 22B. */
  brightLine?: Cents;
}
