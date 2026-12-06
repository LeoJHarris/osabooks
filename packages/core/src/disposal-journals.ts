import { depreciationSchedule } from "./assets.js";
import type { FixedAsset } from "./assets.js";
import type { Journal } from "./journals.js";
import type { Account } from "./chart.js";
import { financialYear, financialYearOf } from "./dates.js";
import type { FinancialYearOptions } from "./dates.js";
import { bestAccountMatch } from "./depreciation-journals.js";
import { disposalOf } from "./disposal.js";
import type { Cents } from "./money.js";
import { postDisposal } from "./posting.js";
import type { PostedJournal, PostingOptions } from "./posting.js";
import type { Transaction } from "./types.js";

/**
 * Assets that left, posted.
 *
 * An asset register records that something was sold and on what date. It does
 * not record what it fetched, and without that a disposal cannot be posted at
 * all -- the same asset scrapped for nothing and sold for its book value
 * produce entirely different entries. So proceeds are supplied separately, and
 * an asset with none is skipped rather than guessed at.
 *
 * Both halves of the entry are found by name against the asset's own class,
 * the same way the depreciation posting finds them, so a ledger with several
 * classes of asset does not credit one class's depreciation to another's
 * contra account.
 */
export interface DisposalJournalsOptions {
  assets: readonly FixedAsset[];
  /** What each asset fetched, by asset number. Nothing is posted without it. */
  proceeds: Record<string, Cents>;
  /** Only the years the transactions reach are posted. */
  transactions: readonly Transaction[];
  chart: readonly Account[];
  posting?: PostingOptions;
  /** Where the asset and its contra go when the chart names neither. */
  fallbackAssetCode?: string;
  fallbackAccumulatedCode?: string;
  /** The books' year end, 31 March (New Zealand's) where not given. */
  yearEnd?: FinancialYearOptions;
  /** Share the year out by days held, as Australia does, not by whole months. */
  byDays?: boolean;
  /**
   * Financial years the books reach other than through bank lines (invoices,
   * journals, posted depreciation, a sale already happened): disposals in them
   * are posted too.
   */
  alsoYears?: readonly number[];
}

export function disposalJournals(options: DisposalJournalsOptions): PostedJournal[] {
  const { assets, proceeds, transactions, chart } = options;
  if (assets.length === 0 || Object.keys(proceeds).length === 0) return [];

  const yearEnd = options.yearEnd ?? {};
  // The years to look for disposals in: those the bank lines reach, and any
  // the caller says the books reach otherwise. Bank lines alone missed a sale
  // dated in a year no bank file had reached yet (invoices and depreciation
  // already in it): it was saved, and never posted.
  const years = [
    ...new Set([...transactions.map((t) => financialYearOf(t.date, yearEnd)), ...(options.alsoYears ?? [])]),
  ];
  const accumulated = chart.filter((a) => /accumulated depreciation/i.test(a.name));
  const fixed = chart.filter(
    (a) => /fixed asset/i.test(a.type) && !/accumulated depreciation/i.test(a.name),
  );

  const out: PostedJournal[] = [];
  for (const year of years) {
    const schedule = depreciationSchedule(assets, financialYear(year, yearEnd), { byDays: options.byDays === true });
    for (const row of schedule.rows) {
      if (!row.disposedInPeriod) continue;
      const sold = proceeds[row.asset.number];
      if (sold === undefined) continue;
      // Cost nothing and went for nothing: there is nothing to move, and a
      // journal of zeros is no journal at all.
      if (row.asset.cost === 0 && sold === 0) continue;

      const assetAccount = bestAccountMatch(fixed, row.asset.type);
      // Prefer explicit accumulated depreciation account stored on the asset (Principle P4 & P7).
      const explicitContra = row.asset.accumulatedDepreciationAccountCode
        ? chart.find((a) => a.code === row.asset.accumulatedDepreciationAccountCode)
        : undefined;
      const contra = explicitContra ?? bestAccountMatch(accumulated, row.asset.type);
      const outcome = disposalOutcomeAccounts(chart, assetAccount?.code);
      const recovered = outcome.recovered;
      const gain = outcome.gain;
      const loss = outcome.loss;

      const disposal = disposalOf({
        cost: row.asset.cost,
        accumulatedDepreciation: row.asset.cost - row.bookValueAtDisposal,
        proceeds: sold,
      });

      out.push(
        postDisposal(
          {
            assetNumber: row.asset.number,
            assetName: row.asset.name,
            date: row.asset.disposed ?? `${year}-03-31`,
            disposal,
          },
          {
            assetCode: assetAccount?.code ?? options.fallbackAssetCode ?? "730",
            ...(assetAccount?.name ? { assetName: assetAccount.name } : {}),
            accumulatedCode: contra?.code ?? options.fallbackAccumulatedCode ?? "731",
            ...(contra?.name ? { accumulatedName: contra.name } : {}),
            recoveredCode: recovered.code,
            recoveredName: recovered.name,
            capitalGainCode: gain.code,
            capitalGainName: gain.name,
            lossCode: loss.code,
            lossName: loss.name,
          },
          {
            ...(options.posting ?? {}),
            // Where the proceeds were put, where the disposal says and the
            // chart holds it; otherwise the asset's own account, as before.
            ...(row.asset.proceedsAccountCode !== undefined && chart.some((a) => a.code === row.asset.proceedsAccountCode)
              ? {
                  proceedsCode: row.asset.proceedsAccountCode,
                  proceedsName: chart.find((a) => a.code === row.asset.proceedsAccountCode)!.name,
                }
              : {}),
          },
        ),
      );
    }
  }
  return out;
}

/** One of the three accounts a sale's outcome goes to. */
export type DisposalOutcome = "recovered" | "gain" | "loss";

/** New Zealand's codes and names for them, as Xero's chart sets them out. */
const OUTCOME_STANDARD: Record<DisposalOutcome, { code: string; name: string; type: string; pattern: RegExp; not?: RegExp }> = {
  recovered: { code: "300", name: "Depreciation Recovered", type: "Other Income", pattern: /depreciation recovered/i },
  gain: { code: "301", name: "Capital Gain (Loss) on Disposal of Assets", type: "Other Income", pattern: /capital gain|gain on (the )?(sale|disposal)/i },
  loss: { code: "470", name: "Loss on Sale of Fixed Assets", type: "Expense", pattern: /loss on (the )?(sale|disposal)/i, not: /capital gain/i },
};

/**
 * The type a sale's stand-in account is added with, read from its name: what
 * the Assets page's "Add it" gives it, so adding it from elsewhere gives the
 * same. Undefined for a name that is none of the three.
 */
export function disposalStandInType(name: string): string | undefined {
  for (const role of ["loss", "gain", "recovered"] as const) {
    const standard = OUTCOME_STANDARD[role];
    if (standard.pattern.test(name) && !(standard.not?.test(name) ?? false)) return standard.type;
  }
  return undefined;
}

/**
 * Where each part of a sale's outcome goes, for an asset carried in
 * `assetCode`: the chart's own account, or a stand-in where it has none.
 *
 * Only an account that is what it is named for, and that belongs to the
 * asset's own entity (its code's ending, 470KC beside 710KC). A chart without
 * one used to be given the standard code regardless -- on Xero's demo chart
 * 300 is Purchases, so depreciation recovered would have been a purchase, and
 * 470 is not there at all, so a loss had no type and sat among the current
 * assets. Or it went to the chart's one Other Income account, which in books
 * with two entities was the other entity's: the loss moved company, and a loan
 * between the two appeared to balance it.
 *
 * Where there is no such account, an Other Income account of the same entity
 * takes it when there is exactly one; failing that, a stand-in at the standard
 * code with the entity's ending, or the next free code after it where that is
 * taken by something else. A stand-in is not in the chart, so the balance
 * sheet sets it out as not placed, and `disposalAccountsNeeded` names it to
 * be added -- at the same code, so adding it places what is already posted.
 */
export function disposalOutcomeAccounts(
  chart: readonly Account[],
  assetCode: string | undefined,
): Record<DisposalOutcome, { code: string; name: string }> & { standIns: DisposalOutcome[] } {
  const ending = assetCode === undefined ? "" : codeEnding(assetCode);
  const own = (role: DisposalOutcome): Account | undefined => {
    const { pattern, not } = OUTCOME_STANDARD[role];
    return accountLike(chart, pattern, not, assetCode, true);
  };
  const otherIncome = chart.filter((a) => /other income/i.test(a.type) && codeEnding(a.code) === ending);
  const spare = otherIncome.length === 1 && !/capital gain/i.test(otherIncome[0]!.name) ? otherIncome[0] : undefined;
  const gainOnSale = own("gain");
  const recoveredOwn = own("recovered");
  const lossOwn = own("loss");
  // Depreciation recovered and loss on disposal are taxable/deductible, while
  // a capital gain is tax-free in NZ (classified as notIncome on IR4). Neither
  // recovered nor loss may fall back to Capital Gain, and capital gain never
  // falls back to a generic Other Income account.
  const found: Record<DisposalOutcome, Account | undefined> = {
    recovered: recoveredOwn ?? (spare !== undefined && spare !== gainOnSale ? spare : undefined),
    gain: gainOnSale,
    loss: lossOwn ?? (spare !== undefined && spare !== gainOnSale ? spare : undefined),
  };
  const taken = new Set(chart.map((a) => a.code.trim()));
  const standIns: DisposalOutcome[] = [];
  const out = {} as Record<DisposalOutcome, { code: string; name: string }>;
  // Those with their own standard code free first, so a stand-in pushed along
  // by a taken code does not take another's.
  for (const role of ["gain", "loss", "recovered"] as const) {
    const account = found[role];
    if (account !== undefined) {
      out[role] = { code: account.code.trim(), name: account.name };
      continue;
    }
    standIns.push(role);
    const code = freeCode(OUTCOME_STANDARD[role].code, ending, taken);
    taken.add(code);
    out[role] = { code, name: OUTCOME_STANDARD[role].name };
  }
  return { ...out, standIns };
}

/** The standard code with the entity's ending, or the next number up that the chart does not use. */
function freeCode(standard: string, ending: string, taken: ReadonlySet<string>): string {
  let number = Number(standard);
  for (let tries = 0; tries < 100; tries += 1, number += 1) {
    const code = `${number}${ending}`;
    if (!taken.has(code)) return code;
  }
  return `${standard}${ending}`;
}

/**
 * The accounts the chart should have for the disposals the books post, and
 * does not: each with the code and type to add it under. Empty when every
 * disposal's outcome goes to an account the chart holds.
 */
export function disposalAccountsNeeded(
  options: DisposalJournalsOptions,
): { role: DisposalOutcome; code: string; name: string; type: string }[] {
  const held = new Set(options.chart.map((a) => a.code.trim()));
  const out = new Map<string, { role: DisposalOutcome; code: string; name: string; type: string }>();
  for (const journal of disposalJournals(options)) {
    for (const line of journal.lines) {
      const code = line.accountCode.trim();
      if (line.amount === 0 || held.has(code) || out.has(code)) continue;
      const role = (["recovered", "gain", "loss"] as const).find((r) => OUTCOME_STANDARD[r].name === line.accountName);
      if (role === undefined) continue;
      out.set(code, { role, code, name: OUTCOME_STANDARD[role].name, type: OUTCOME_STANDARD[role].type });
    }
  }
  return [...out.values()];
}

/**
 * The letters a code ends in, which name its entity: "KC" in 710KC, "" in 710
 * -- and "" in 1-2000. Everything after the leading digits was taken, which
 * made MYOB's 1-2000 end in "-2000": no other account ever shared it, so a
 * sale's outcome never found the chart's own loss account.
 */
export function codeEnding(code: string): string {
  return /[A-Za-z]+$/.exec(code.trim())?.[0] ?? "";
}

/**
 * The account a name points to, preferring one with the same ending as the
 * asset's own account, so each entity's sale goes to its own. With no such
 * account, the only one there is; with several and none of them its own,
 * nothing, and the usual code is used.
 */
function accountLike(
  chart: readonly Account[],
  pattern: RegExp,
  not: RegExp | undefined,
  assetCode: string | undefined,
  ownEntityOnly = false,
): Account | undefined {
  const found = chart.filter((a) => pattern.test(a.name) && (not === undefined || !not.test(a.name)));
  if (assetCode !== undefined) {
    const same = found.find((a) => codeEnding(a.code) === codeEnding(assetCode));
    if (same !== undefined) return same;
    // Another entity's account is never this asset's: its sale would move company.
    if (ownEntityOnly) return undefined;
  }
  return found.length === 1 ? found[0] : undefined;
}

/**
 * What each disposed asset sold for, worked back from the disposal journals
 * the other system posted.
 *
 * The register does not carry the proceeds, but a disposal journal carries its
 * outcome -- what was recovered, any capital gain, any loss -- and the book
 * value is our own schedule's. So the proceeds are arithmetic on figures
 * somebody already agreed: book value, plus what was recovered, plus any gain,
 * less any loss. Posted, they give back the same three figures.
 *
 * Only a disposal that still stands is read. A disposal redone is in the report
 * three times -- the first, its reversal, and the one that replaced it -- and
 * the first keeps its ordinary narration: only the reversal says "Reversed",
 * and names the journal it undid. On real books the first attempt at one sale
 * had gone to Other Revenue, and reading it gave proceeds of 790.57 for a sale
 * of 1,130.43. So every journal a reversal names is left out, as is the
 * reversal itself, and of what remains the latest is taken.
 *
 * The accounts are found by code or by name -- 300 Depreciation Recovered, 301
 * Capital Gain, 470 Loss on Sale -- which is how Xero's chart sets them out.
 */
export function proceedsFromDisposalJournals(options: {
  assets: readonly FixedAsset[];
  journals: readonly Journal[];
  /** Only disposals in the years the transactions reach are read. */
  transactions: readonly Transaction[];
  yearEnd?: FinancialYearOptions;
  byDays?: boolean;
}): Map<string, Cents> {
  const { assets, journals, transactions } = options;
  const yearEnd = options.yearEnd ?? {};
  const out = new Map<string, Cents>();
  if (assets.length === 0 || journals.length === 0) return out;

  const undone = new Set<string>();
  for (const journal of journals) {
    const named = /reversal of id\s+(\S+)/i.exec(journal.narration);
    if (named?.[1] !== undefined) undone.add(named[1]);
  }
  const standing = journals.filter(
    (j) =>
      /disposal/i.test(j.narration) &&
      !/^\s*reversed:/i.test(j.narration) &&
      !undone.has(j.id),
  );
  if (standing.length === 0) return out;

  const years = [...new Set(transactions.map((t) => financialYearOf(t.date, yearEnd)))];
  for (const year of years) {
    const schedule = depreciationSchedule(assets, financialYear(year, yearEnd), { byDays: options.byDays === true });
    for (const row of schedule.rows) {
      if (!row.disposedInPeriod) continue;
      const number = row.asset.number;
      // The number standing on its own, so FA-0036 is not found in FA-00361.
      const escaped = number.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const names = new RegExp(`(^|[^A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, "i");
      const journal = standing
        .filter((j) => names.test(j.narration))
        .sort(
          (a, b) =>
            b.date.localeCompare(a.date) ||
            b.id.localeCompare(a.id, undefined, { numeric: true }),
        )[0];
      if (journal === undefined) continue;

      let recovered = 0;
      let gain = 0;
      let loss = 0;
      for (const line of journal.lines) {
        if (line.accountCode === "300" || /depreciation recovered/i.test(line.accountName)) {
          recovered -= line.amount;
        } else if (line.accountCode === "301" || /capital gain/i.test(line.accountName)) {
          gain -= line.amount;
        } else if (
          line.accountCode === "470" ||
          /loss on (the )?(sale|disposal)/i.test(line.accountName)
        ) {
          loss += line.amount;
        }
      }
      out.set(number, row.bookValueAtDisposal + recovered + gain - loss);
    }
  }
  return out;
}
