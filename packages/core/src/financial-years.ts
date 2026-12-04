import { computeBalanceSheet } from "./balance-sheet.js";
import type { OpeningBalances } from "./balance-sheet.js";
import { financialYear, financialYearOf } from "./dates.js";
import type { FinancialYearOptions, IsoDate } from "./dates.js";
import type { Cents } from "./money.js";
import type { PostedJournal } from "./posting.js";
import type { Account } from "./chart.js";
import { canonicalType, isProfitAndLossType } from "./account-types.js";
import type { Transaction } from "./types.js";

/**
 * Where every account stood at each year end, from whatever is known.
 *
 * Three sources, in order of authority, because they disagree and the order
 * decides which is believed:
 *
 *  1. **Balances imported per year.** A trial balance export carries a column
 *     per year end, and those are somebody's signed figures. Nothing derived
 *     should overwrite them.
 *  2. **The opening balances in force.** The position the ledger opens from.
 *  3. **Rolled forward.** For every later year the transactions reach, the
 *     balance sheet computed to that year end.
 *
 * A year covered by (1) or (2) is never recomputed by (3): an imported figure
 * is evidence and a derived one is arithmetic over whatever has been coded so
 * far, which part way through a year is not the same thing at all.
 */
export interface FinancialYearBalances {
  year: number;
  asAt: IsoDate;
  /** Debit positive, credit negative, keyed by account code. */
  accounts: Record<string, Cents>;
  source?: string;
  /** True where these came from an import rather than from the postings. */
  isOpening: boolean;
  editable: boolean;
}

export interface FinancialYearBalancesOptions {
  openingBalances?: OpeningBalances;
  transactions: readonly Transaction[];
  chart: readonly Account[];
  journals: readonly PostedJournal[];
  /** The books' year end: 31 March, New Zealand's, where not given. */
  yearEnd?: FinancialYearOptions;
  /**
   * Where each entity's profit is closed to, for books of several entities:
   * its own retained earnings. Without it, all of it goes to the chart's one
   * retained earnings account, which puts the rentals' profit in the
   * company's. `undefined` (a line with no entity) means that account.
   */
  retainedFor?: (entityId: string | undefined) => string | undefined;
  /**
   * Whose each line of a journal is, as the entity reports decide it. Without
   * it, the entity the line was posted with.
   */
  ownersOf?: (journal: PostedJournal) => readonly (string | undefined)[];
}

/**
 * A balance stated on the first day of a year (1 April, in New Zealand) is the
 * *opening* of that year.
 *
 * A trial balance column headed 1 April 2025 is the position the 2026 year
 * begins from, not a position within it, so it labels the year before the one
 * the ordinary rule would give.
 */
function yearOfBalanceDate(date: IsoDate, yearEnd: FinancialYearOptions): number {
  // The day after a year end opens the next year: it is the year before's position.
  if (date === financialYear(financialYearOf(date, yearEnd), yearEnd).from) return financialYearOf(date, yearEnd) - 1;
  return financialYearOf(date, yearEnd);
}

export function financialYearBalances(
  options: FinancialYearBalancesOptions,
): FinancialYearBalances[] {
  const { openingBalances: held, transactions, chart, journals } = options;
  const yearEnd = options.yearEnd ?? {};
  const endOf = (year: number): IsoDate => financialYear(year, yearEnd).to;
  const result = new Map<number, FinancialYearBalances>();

  // 1. Imported columns, one per year end.
  if (held?.byDate) {
    for (const [date, accounts] of Object.entries(held.byDate)) {
      if (Object.keys(accounts).length === 0) continue;
      const year = yearOfBalanceDate(date, yearEnd);
      result.set(year, {
        year,
        asAt: endOf(year),
        accounts,
        ...(held.source !== undefined ? { source: held.source } : {}),
        isOpening: true,
        editable: true,
      });
    }
  }

  // 2. The opening balances in force, which win over an imported column for
  //    the same year: they are what the ledger is actually opening from.
  if (held && Object.keys(held.accounts).length > 0) {
    const year = yearOfBalanceDate(held.asAt, yearEnd);
    result.set(year, {
      year,
      asAt: endOf(year),
      accounts: held.accounts,
      ...(held.source !== undefined ? { source: held.source } : {}),
      isOpening: true,
      editable: true,
    });
  }

  // 3. Rolled forward for every later year the transactions reach.
  const openingYear = held ? yearOfBalanceDate(held.asAt, yearEnd) : null;
  const years = [...new Set(transactions.map((t) => financialYearOf(t.date, yearEnd)))].sort((a, b) => a - b);

  // The profit each entity has made from the opening balances to a day, from
  // the income and expense lines each journal line was posted to it with.
  const typeOf = new Map(chart.map((a) => [a.code.trim(), a.type]));
  const profitByEntity = (to: IsoDate): Map<string | undefined, Cents> => {
    const out = new Map<string | undefined, Cents>();
    for (const journal of journals) {
      if (journal.date > to || (held !== undefined && journal.date < held.asAt)) continue;
      const owners = options.ownersOf?.(journal);
      for (const [i, line] of journal.lines.entries()) {
        // The chart's type first, as the reports place it; the type frozen on
        // the line only for an account the chart no longer has.
        const type = typeOf.get(line.accountCode.trim()) || line.accountType;
        if (type === undefined || !isProfitAndLossType(type)) continue;
        const owner = owners !== undefined ? owners[i] : line.entityId;
        // A profit is a credit balance, so it is the lines' sum turned over,
        // as the balance sheet's own profit for the period is.
        out.set(owner, (out.get(owner) ?? 0) - line.amount);
      }
    }
    return out;
  };

  for (const year of years) {
    if (openingYear !== null && year <= openingYear && result.has(year)) continue;

    const asAt: IsoDate = endOf(year);
    const sheet = computeBalanceSheet({
      asAt,
      ...(held ? { openingBalances: held } : {}),
      journals,
      chart,
    });

    // Presented signs flipped back to posting signs: a balance sheet is
    // written with liabilities positive, and these are balances, not a report.
    const accounts: Record<string, Cents> = {};
    for (const line of [...sheet.currentAssets.lines, ...sheet.nonCurrentAssets.lines]) {
      if (line.closing !== 0) accounts[line.code] = line.closing;
    }
    for (const line of [...sheet.currentLiabilities.lines, ...sheet.nonCurrentLiabilities.lines]) {
      if (line.closing !== 0) accounts[line.code] = -line.closing;
    }
    for (const line of sheet.equity.lines) {
      if (line.code !== "" && line.closing !== 0) accounts[line.code] = -line.closing;
    }

    // The year's own profit has not been closed off to retained earnings yet,
    // so it is added there: without it the balances do not add up to a
    // position, they add up to a position less this year's trading.
    if (sheet.profitForPeriod !== 0) {
      // The chart's own retained earnings: by its type (Xero's 960 is typed
      // Retained Earnings, not Equity), then an equity account named for it.
      // 960 only for a chart with neither.
      const retained =
        chart.find((a) => canonicalType(a.type) === "retained earnings")?.code.trim() ??
        chart.find((a) => canonicalType(a.type) === "equity" && /retained/i.test(a.name))?.code.trim() ??
        "960";
      // Each entity's own share, where the books say where each goes and the
      // shares add up to the whole; otherwise all of it in the one account.
      const shares = options.retainedFor === undefined ? null : profitByEntity(asAt);
      const whole = shares === null ? null : [...shares.values()].reduce((sum, v) => sum + v, 0);
      if (shares !== null && whole === sheet.profitForPeriod) {
        for (const [entityId, profit] of shares) {
          const code = options.retainedFor?.(entityId) ?? retained;
          accounts[code] = (accounts[code] ?? 0) - profit;
        }
      } else {
        accounts[retained] = (accounts[retained] ?? 0) - sheet.profitForPeriod;
      }
    }

    if (Object.keys(accounts).length > 0) {
      result.set(year, { year, asAt, accounts, isOpening: false, editable: false });
    }
  }

  return [...result.values()].sort((a, b) => a.year - b.year);
}
