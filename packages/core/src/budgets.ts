import type { Cents } from "./money.js";
import type { IsoDate } from "./dates.js";
import type { PostedJournal } from "./posting.js";

/**
 * Monthly Budgets (12-month per-account budget grid & monthly/YTD variance).
 *
 * Extends OsaBooks' annual budgets with exact 12-month buckets aligned to the
 * book's financial year start (e.g. April..March for NZ, July..June for AU,
 * Jan..Dec for US/KR), using largest-remainder integer-cent distribution so
 * the 12 monthly buckets always sum to the exact annual total.
 */

export interface MonthlyBudget {
  /** Financial year ending in this calendar year (e.g. 2026 = Apr 2025..Mar 2026 in NZ). */
  year: number;
  entityId?: string;
  /** Account code -> 12 monthly budget amounts (cents, positive for expected revenue or expense). */
  accounts: Record<string, readonly Cents[]>;
}

/**
 * Split an annual budget into 12 integer-cent monthly buckets whose sum equals
 * `annualCents` exactly (largest-remainder distribution; optional seasonal weights).
 */
export function annualToMonthly(annualCents: Cents, weights?: readonly number[]): Cents[] {
  const w = weights && weights.length === 12 ? weights : Array<number>(12).fill(1);
  const weightSum = w.reduce((s, x) => s + Math.max(0, x), 0);
  if (weightSum <= 0) return Array<Cents>(12).fill(0 as Cents);

  const exact = w.map((x) => (annualCents * Math.max(0, x)) / weightSum);
  const floored = exact.map((v) => Math.trunc(v));
  let remainder = annualCents - floored.reduce((s, v) => s + v, 0);
  const order = exact
    .map((v, i) => ({ i, frac: Math.abs(v - Math.trunc(v)) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);

  const step = remainder >= 0 ? 1 : -1;
  for (let k = 0; k < Math.abs(remainder); k++) {
    floored[order[k % 12]!.i]! += step;
  }
  return floored as Cents[];
}

export interface MonthlyBudgetAccountRow {
  accountCode: string;
  /** 12 monthly buckets: [monthIndex 0..11]. */
  budget: Cents[];
  actual: Cents[];
  variance: Cents[];
  ytdBudget: Cents;
  ytdActual: Cents;
  ytdVariance: Cents;
}

/**
 * Compute month-by-month and YTD budget vs. actual variance across the 12
 * months starting at `yearStart` (YYYY-MM-01).
 *
 * `isIncome(code)` flips credit-negative revenue postings to positive actuals
 * so both income and expense budgets compare cleanly as positive numbers.
 */
export function monthlyBudgetVsActual(
  budget: MonthlyBudget,
  journals: readonly PostedJournal[],
  options: {
    yearStart: IsoDate;
    isIncome: (accountCode: string) => boolean;
    /** Optional inclusive month count (1..12) for YTD totals; defaults to 12. */
    throughMonth?: number;
  },
): MonthlyBudgetAccountRow[] {
  const startYear = Number(options.yearStart.slice(0, 4));
  const startMonth = Number(options.yearStart.slice(5, 7)); // 1..12
  const through = Math.min(12, Math.max(1, options.throughMonth ?? 12));

  const monthIndex = (date: IsoDate): number => {
    const y = Number(date.slice(0, 4));
    const m = Number(date.slice(5, 7));
    return (y - startYear) * 12 + (m - startMonth);
  };

  const actuals = new Map<string, number[]>();
  const ensure = (code: string): number[] => {
    let arr = actuals.get(code);
    if (!arr) {
      arr = Array<number>(12).fill(0);
      actuals.set(code, arr);
    }
    return arr;
  };

  for (const journal of journals) {
    const idx = monthIndex(journal.date);
    if (idx < 0 || idx >= 12) continue;
    for (const line of journal.lines) {
      const code = line.accountCode.trim();
      if (code === "") continue;
      const sign = options.isIncome(code) ? -1 : 1;
      ensure(code)[idx]! += sign * line.amount;
    }
  }

  const codes = [...new Set([...Object.keys(budget.accounts), ...actuals.keys()])].sort();
  const rows: MonthlyBudgetAccountRow[] = [];

  for (const code of codes) {
    const b = Array.from({ length: 12 }, (_, i) => (budget.accounts[code]?.[i] ?? 0) as Cents);
    const a = Array.from({ length: 12 }, (_, i) => (actuals.get(code)?.[i] ?? 0) as Cents);
    const v = Array.from({ length: 12 }, (_, i) => (a[i]! - b[i]!) as Cents);
    const ytdBudget = b.slice(0, through).reduce((s, x) => s + x, 0) as Cents;
    const ytdActual = a.slice(0, through).reduce((s, x) => s + x, 0) as Cents;
    const ytdVariance = (ytdActual - ytdBudget) as Cents;
    if (b.every((x) => x === 0) && a.every((x) => x === 0)) continue;
    rows.push({
      accountCode: code,
      budget: b,
      actual: a,
      variance: v,
      ytdBudget,
      ytdActual,
      ytdVariance,
    });
  }
  return rows;
}
