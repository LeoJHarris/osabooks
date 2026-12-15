import { isProfitAndLossType } from "./account-types.js";
import type { AccountDetailType } from "./chart.js";
import type { DateRange } from "./dates.js";
import type { Cents } from "./money.js";
import type { Transaction } from "./types.js";
import type { PostedJournal } from "./posting.js";
import { isGstControlCode } from "./posting.js";

/**
 * A statement of cash flows, by the direct method, from the bank lines.
 *
 * Every line on the entity's bank accounts is cash in or out, so the
 * statement is those lines grouped by what each was for -- the account it is
 * coded to -- under the three headings the standard uses:
 *
 *  * **Operating**: income and expenses, GST, money owed to and by others,
 *    income tax. What running the entity took in and paid out.
 *  * **Investing**: buying and selling fixed and other long-term assets, and
 *    money lent out.
 *  * **Financing**: borrowing and repaying loans, and the owners' money in and
 *    out -- funds introduced, drawings, shareholder current accounts.
 *
 * A transfer between two of the entity's own accounts is not cash moving at
 * all, so both legs are left out. A transfer to an account outside the set
 * -- another entity's -- is money leaving it, and is financing.
 *
 * Cash at the start is the accounts' opening balances carried to the first
 * day; at the end, that plus every line in the period. The statement adds up
 * by construction, because every line falls under exactly one heading: what
 * it can be wrong about is a line's heading, which is why lines not yet coded
 * are shown on their own rather than guessed.
 */

export type CashFlowActivity = "operating" | "investing" | "financing";

export interface CashFlowLine {
  label: string;
  amount: Cents;
}

export interface CashFlowSection {
  activity: CashFlowActivity;
  title: string;
  lines: CashFlowLine[];
  total: Cents;
}

export interface CashFlowStatement {
  period: DateRange;
  sections: CashFlowSection[];
  /** Lines on these accounts with no account yet, in operating, said apart. */
  uncoded: Cents;
  uncodedCount: number;
  netChange: Cents;
  openingCash: Cents;
  closingCash: Cents;
  /** Whether an opening balance was held for every account; otherwise cash at the start is from nothing. */
  openingKnown: boolean;
}

export interface CashFlowOptions {
  /** Every transaction, with splits already expanded into their parts. */
  transactions: readonly Transaction[];
  codeOf: (transaction: Transaction) => string | null;
  /** The account type the chart gives a code ("Revenue", "Fixed Asset", "Non-current Liability"...). */
  typeOf: (code: string) => string | null;
  /** The account's name, for classing an account whose type is too broad to say. */
  nameOf?: (code: string) => string;
  period: DateRange;
  /** The bank accounts the statement is for: one entity's, or every one. */
  banks: ReadonlySet<string>;
  /** Recorded transfers, each leg's id to the other's. */
  transfers?: Readonly<Record<string, string>>;
  /**
   * Loan accounts among the bank accounts: a home loan or term loan fed in
   * like any account, but borrowing rather than cash. Left out of cash, and
   * money moved to or from one is its repayment or drawdown -- financing.
   */
  loanAccounts?: ReadonlySet<string>;
  /** A bank account's name, for saying which loan. */
  accountName?: (account: string) => string;
  /** Bank balances at the start of the books, by bank account. */
  opening?: { asAt: string; accounts: Readonly<Record<string, Cents>> };
}

/**
 * The heading a coded line goes under: from the account's confirmed sub-type,
 * and otherwise its type alone. Never from its name (P4): what a name says is
 * offered once as a suggestion for the person to confirm (suggestDetailType),
 * and an account nobody has confirmed is counted and said on the report.
 * `_name` is kept so callers need not change.
 */
export function cashFlowActivity(type: string | null, _name = "", detailType?: AccountDetailType): CashFlowActivity {
  if (detailType === "loan_payable" || detailType === "shareholder_current" || detailType === "owner_drawings" || detailType === "owner_capital") {
    return "financing";
  }
  if (detailType === "loan_receivable" || detailType === "accumulated_depreciation") {
    return "investing";
  }
  if (detailType === "depreciation_expense" || detailType === "gst_control" || detailType === "transfers_in_transit") {
    return "operating";
  }
  const t = (type ?? "").trim().toLowerCase();
  if (isProfitAndLossType(t)) return "operating";
  if (/^(fixed asset|non-?current asset)$/.test(t)) return "investing";
  if (/^(non-?current liability|term liability|liability|equity|retained earnings)$/.test(t)) return "financing";
  return "operating";
}

const TITLES: Record<CashFlowActivity, string> = {
  operating: "Cash flows from operating activities",
  investing: "Cash flows from investing activities",
  financing: "Cash flows from financing activities",
};

export function cashFlowStatement(options: CashFlowOptions): CashFlowStatement {
  const loans = options.loanAccounts ?? new Set<string>();
  const { period } = options;
  const banks = new Set([...options.banks].filter((b) => !loans.has(b)));
  const transfers = options.transfers ?? {};
  const byId = new Map(options.transactions.map((t) => [t.id, t]));
  const onBanks = options.transactions.filter((t) => banks.has(t.account));

  // Cash at the start: each account's opening balance, carried forward by the
  // lines between the books' start and the period's.
  const opening = options.opening;
  let openingCash = 0;
  let openingKnown = opening !== undefined;
  for (const bank of banks) {
    const held = opening?.accounts[bank];
    if (held === undefined) openingKnown = openingKnown && !onBanks.some((t) => t.account === bank);
    openingCash += held ?? 0;
  }
  const startFrom = opening?.asAt ?? "";
  for (const t of onBanks) {
    if (t.date < period.from && t.date >= startFrom) openingCash += t.amount;
  }

  const sums = new Map<string, { activity: CashFlowActivity; amount: number }>();
  let uncoded = 0;
  let uncodedCount = 0;
  let inTransit = 0;
  let netChange = 0;
  for (const t of onBanks) {
    if (t.date < period.from || t.date > period.to) continue;
    netChange += t.amount;
    // Split parts carry an id of their own; the transfer is recorded against
    // the bank line they came from.
    const root = String(t.extras?.["splitOf"] ?? t.id);
    const partner = transfers[t.id] ?? transfers[root];
    if (partner !== undefined) {
      const other = byId.get(partner);
      // Between two of these accounts: no cash moved, and the other leg
      // cancels this one. Out to another entity's: money leaving, financing.
      if (other !== undefined && loans.has(other.account)) {
        const key = `Loan repayments and drawdowns: ${options.accountName?.(other.account) ?? other.account}`;
        const held = sums.get(key) ?? { activity: "financing" as const, amount: 0 };
        held.amount += t.amount;
        sums.set(key, held);
        continue;
      }
      if (other !== undefined && banks.has(other.account)) {
        // Unless the other leg falls outside the period -- sent on 31 March,
        // arrived on 1 April -- when this one is cash on its way.
        if (other.date < period.from || other.date > period.to) inTransit += t.amount;
        continue;
      }
      const key = "Transfers to and from other entities' accounts";
      const held = sums.get(key) ?? { activity: "financing" as const, amount: 0 };
      held.amount += t.amount;
      sums.set(key, held);
      continue;
    }
    const code = options.codeOf(t);
    if (code === null || code === "" || code === "(uncoded)") {
      uncoded += t.amount;
      uncodedCount += 1;
      continue;
    }
    const activity = cashFlowActivity(options.typeOf(code), options.nameOf?.(code) ?? code);
    const held = sums.get(code) ?? { activity, amount: 0 };
    held.amount += t.amount;
    sums.set(code, held);
  }

  if (inTransit !== 0) {
    sums.set("Transfers between these accounts, in transit at the period's edge", {
      activity: "operating",
      amount: inTransit,
    });
  }

  const sections: CashFlowSection[] = (["operating", "investing", "financing"] as const).map((activity) => {
    const lines = [...sums.entries()]
      .filter(([, v]) => v.activity === activity && v.amount !== 0)
      .map(([label, v]) => ({ label, amount: v.amount as Cents }))
      // Money in before money out, the largest first within each.
      .sort((a, b) => (b.amount > 0 ? 1 : 0) - (a.amount > 0 ? 1 : 0) || Math.abs(b.amount) - Math.abs(a.amount));
    const total = lines.reduce((s, l) => s + l.amount, 0) + (activity === "operating" ? uncoded : 0);
    return { activity, title: TITLES[activity], lines, total: total as Cents };
  });

  return {
    period,
    sections,
    uncoded: uncoded as Cents,
    uncodedCount,
    netChange: netChange as Cents,
    openingCash: openingCash as Cents,
    closingCash: (openingCash + netChange) as Cents,
    openingKnown,
  };
}

export interface GlCashFlowOptions {
  journals: readonly PostedJournal[];
  period: DateRange;
  /** Cash/bank account codes included in cash equivalents (loan accounts excluded). */
  banks: ReadonlySet<string>;
  loanAccounts?: ReadonlySet<string>;
  typeOf: (code: string) => string | null;
  detailTypeOf?: (code: string) => AccountDetailType | undefined;
  nameOf?: (code: string) => string;
  opening?: { asAt: string; accounts: Readonly<Record<string, Cents>> };
  /**
   * Bank accounts outside `banks` -- another entity's, or loans -- and what
   * they are called. Money moved to or from one is a transfer, not income or
   * a cost: a loan's is financing, and another entity's is between entities.
   */
  otherBanks?: ReadonlyMap<string, string>;
  /**
   * For multi-entity books filtered to one entity: whether a non-bank chart
   * account code belongs to this entity (used by the indirect method to skip
   * other entities' non-cash accrual journals).
   */
  belongsToEntity?: (accountCode: string) => boolean;
}

/**
 * Direct-method Cash Flow Statement derived from posted General Ledger journals.
 *
 * Advantages over raw bank-line filtering:
 * - Separates GST collected/paid onto its own Operating line rather than mixing
 *   GST into revenue and expense rows
 * - Includes cash/till movements posted via `paidOutside`
 * - Places `Transfers in Transit` cleanly under Operating rather than Financing
 * - Strictly ties `openingCash + netChange === closingCash`
 */
export function cashFlowFromJournals(options: GlCashFlowOptions): CashFlowStatement {
  const loans = options.loanAccounts ?? new Set<string>();
  const banks = new Set([...options.banks].filter((b) => !loans.has(b)));
  const { period } = options;

  // The opening balances are what the banks held when these books begin. A
  // period starting before then starts from them too: nothing earlier is in
  // the books to come before them. (Skipping them for a mid-year start left
  // the period opening at nothing, and its closing cash short by all of it.)
  let openingCash = 0;
  let openingKnown = false;
  if (options.opening !== undefined && options.opening.asAt <= period.to) {
    const held = options.opening.accounts;
    for (const [acc, bal] of Object.entries(held)) {
      if (banks.has(acc)) openingCash += bal;
    }
    // Known only when every bank has one: one account's balance says nothing
    // about another's.
    openingKnown = banks.size > 0 && [...banks].every((bank) => held[bank] !== undefined);
  }
  const openAt = options.opening?.asAt;

  const sums = new Map<string, { activity: CashFlowActivity; amount: number }>();
  const spelled = new Map<string, string>();
  let netChange = 0;
  // Bank lines not coded yet post to no account: counted in operating, and
  // said, as the statement from bank lines says them.
  let uncoded = 0;
  let uncodedCount = 0;

  for (const journal of options.journals) {
    if (openAt !== undefined && journal.date < openAt) continue;
    const cashDelta = journal.lines
      .filter((l) => banks.has(l.accountCode))
      .reduce((s, l) => s + l.amount, 0);
    if (cashDelta === 0) continue;

    if (journal.date < period.from) {
      openingCash += cashDelta;
      continue;
    }
    if (journal.date > period.to) continue;

    netChange += cashDelta;

    const counterLines = journal.lines.filter((l) => !banks.has(l.accountCode));
    if (counterLines.some((l) => l.amount !== 0 && l.accountCode.trim() === "")) uncodedCount += 1;
    for (const line of counterLines) {
      if (line.amount === 0) continue;
      if (line.accountCode.trim() === "") {
        uncoded += -line.amount;
        continue;
      }
      // Cash impact of a counter-line is its opposite sign (Cr revenue = +cash, Dr expense = -cash).
      const cashImpact = -line.amount;
      let label: string;
      let activity: CashFlowActivity;
      const detailType = options.detailTypeOf?.(line.accountCode);
      if (detailType === "gst_control" || isGstControlCode(line.accountCode)) {
        label = "GST collected / paid";
        activity = "operating";
      } else if (detailType === "transfers_in_transit") {
        label = "Transfers in transit";
        activity = "operating";
      } else if (loans.has(line.accountCode)) {
        label = options.otherBanks?.get(line.accountCode) ?? options.nameOf?.(line.accountCode) ?? line.accountCode;
        activity = "financing";
      } else if (options.otherBanks?.has(line.accountCode) === true) {
        label = `Transfers with ${options.otherBanks.get(line.accountCode) ?? line.accountCode}`;
        activity = "financing";
      } else {
        label = options.nameOf?.(line.accountCode) ?? line.accountName ?? line.accountCode;
        activity = cashFlowActivity(options.typeOf(line.accountCode), label, detailType);
      }
      // One row for names that differ only in capitals or spacing --
      // "Repairs and maintenance" and "Repairs and Maintenance" across two
      // entities -- under the first spelling met.
      const key = `${activity}|${label.trim().replace(/\s+/g, " ").toLowerCase()}`;
      const spelling = spelled.get(key) ?? label;
      spelled.set(key, spelling);
      const held = sums.get(spelling) ?? { activity, amount: 0 };
      held.amount += cashImpact;
      sums.set(spelling, held);
    }
  }

  const sections: CashFlowSection[] = (["operating", "investing", "financing"] as const).map((activity) => {
    const lines = [...sums.entries()]
      .filter(([, v]) => v.activity === activity && v.amount !== 0)
      .map(([label, v]) => ({ label, amount: v.amount as Cents }))
      .sort((a, b) => (b.amount > 0 ? 1 : 0) - (a.amount > 0 ? 1 : 0) || Math.abs(b.amount) - Math.abs(a.amount));
    const total = lines.reduce((s, l) => s + l.amount, 0) + (activity === "operating" ? uncoded : 0);
    return { activity, title: TITLES[activity], lines, total: total as Cents };
  });

  return {
    period,
    sections,
    uncoded: uncoded as Cents,
    uncodedCount,
    netChange: netChange as Cents,
    openingCash: openingCash as Cents,
    closingCash: (openingCash + netChange) as Cents,
    openingKnown,
  };
}

/**
 * Indirect-method Cash Flow Statement derived from posted General Ledger journals.
 *
 * Starts Operating Activities from accrual Net Profit, adds back non-cash
 * depreciation/amortisation movements, and adjusts for working-capital changes
 * (Accounts Receivable, Accounts Payable, GST, inventory, prepayments, etc.).
 * Investing and Financing activities show the non-operating balance-sheet
 * movements. Because every posted journal balances to zero, Operating +
 * Investing + Financing ties to `closingCash - openingCash` to the exact cent.
 */
export function indirectCashFlowFromJournals(options: GlCashFlowOptions): CashFlowStatement {
  const loans = options.loanAccounts ?? new Set<string>();
  const banks = new Set([...options.banks].filter((b) => !loans.has(b)));
  const { period } = options;

  let openingCash = 0;
  let openingKnown = false;
  if (options.opening !== undefined && options.opening.asAt <= period.to) {
    const held = options.opening.accounts;
    for (const [acc, bal] of Object.entries(held)) {
      if (banks.has(acc)) openingCash += bal;
    }
    openingKnown = banks.size > 0 && [...banks].every((bank) => held[bank] !== undefined);
  }
  const openAt = options.opening?.asAt;

  let netChange = 0;
  let netProfit = 0;
  let depreciationAddBack = 0;
  let uncoded = 0;
  let uncodedCount = 0;

  const workingCapital = new Map<string, number>();
  const investing = new Map<string, number>();
  const financing = new Map<string, number>();
  const spelled = new Map<string, string>();

  const addBucket = (bucket: Map<string, number>, scope: string, label: string, delta: number): void => {
    const key = `${scope}|${label.trim().replace(/\s+/g, " ").toLowerCase()}`;
    const name = spelled.get(key) ?? label;
    spelled.set(key, name);
    bucket.set(name, (bucket.get(name) ?? 0) + delta);
  };

  for (const journal of options.journals) {
    if (openAt !== undefined && journal.date < openAt) continue;

    const cashDelta = journal.lines
      .filter((l) => banks.has(l.accountCode))
      .reduce((s, l) => s + l.amount, 0);

    if (journal.date < period.from) {
      openingCash += cashDelta;
      continue;
    }
    if (journal.date > period.to) continue;

    const touchesBank = journal.lines.some((l) => banks.has(l.accountCode));
    if (!touchesBank && options.belongsToEntity !== undefined) {
      // Skip non-cash journals belonging exclusively to other entities.
      const touchesOtherBank = journal.lines.some((l) => options.otherBanks?.has(l.accountCode) === true);
      const touchesMine = journal.lines.some((l) => l.accountCode.trim() !== "" && options.belongsToEntity!(l.accountCode));
      if (touchesOtherBank || !touchesMine) continue;
    }

    netChange += cashDelta;

    const nonBankLines = journal.lines.filter((l) => !banks.has(l.accountCode));
    if (touchesBank && nonBankLines.some((l) => l.amount !== 0 && l.accountCode.trim() === "")) uncodedCount += 1;

    for (const line of nonBankLines) {
      if (line.amount === 0) continue;
      if (line.accountCode.trim() === "") {
        uncoded += -line.amount;
        continue;
      }
      // Cash impact of any non-bank line is its opposite sign (Cr = +cash, Dr = -cash).
      const cashImpact = -line.amount;

      const detailType = options.detailTypeOf?.(line.accountCode);
      if (detailType === "gst_control" || isGstControlCode(line.accountCode)) {
        addBucket(workingCapital, "wc", "Change in GST", cashImpact);
        continue;
      }
      if (detailType === "transfers_in_transit") {
        addBucket(workingCapital, "wc", "Change in Transfers in transit", cashImpact);
        continue;
      }
      if (loans.has(line.accountCode)) {
        const label = options.otherBanks?.get(line.accountCode) ?? options.nameOf?.(line.accountCode) ?? line.accountCode;
        addBucket(financing, "financing", label, cashImpact);
        continue;
      }
      if (options.otherBanks?.has(line.accountCode) === true) {
        const label = `Transfers with ${options.otherBanks.get(line.accountCode) ?? line.accountCode}`;
        addBucket(financing, "financing", label, cashImpact);
        continue;
      }

      const type = options.typeOf(line.accountCode);
      const label = options.nameOf?.(line.accountCode) ?? line.accountName ?? line.accountCode;
      const activity = cashFlowActivity(type, label, detailType);

      if (isProfitAndLossType(type ?? "") && activity === "operating") {
        netProfit += cashImpact;
      } else if (detailType === "accumulated_depreciation") {
        depreciationAddBack += cashImpact;
      } else if (activity === "operating") {
        addBucket(workingCapital, "wc", `Change in ${label}`, cashImpact);
      } else if (activity === "investing") {
        addBucket(investing, "investing", label, cashImpact);
      } else {
        addBucket(financing, "financing", label, cashImpact);
      }
    }
  }

  const operatingLines: CashFlowLine[] = [];
  operatingLines.push({ label: "Net profit", amount: netProfit as Cents });
  if (depreciationAddBack !== 0) {
    operatingLines.push({ label: "Depreciation & amortisation (non-cash)", amount: depreciationAddBack as Cents });
  }
  const wcLines = [...workingCapital.entries()]
    .filter(([, amount]) => amount !== 0)
    .map(([label, amount]) => ({ label, amount: amount as Cents }))
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
  operatingLines.push(...wcLines);

  const sortSection = (bucket: Map<string, number>): CashFlowLine[] =>
    [...bucket.entries()]
      .filter(([, amount]) => amount !== 0)
      .map(([label, amount]) => ({ label, amount: amount as Cents }))
      .sort((a, b) => (b.amount > 0 ? 1 : 0) - (a.amount > 0 ? 1 : 0) || Math.abs(b.amount) - Math.abs(a.amount));

  const investingLines = sortSection(investing);
  const financingLines = sortSection(financing);

  const operatingTotal = operatingLines.reduce((s, l) => s + l.amount, 0) + uncoded;
  const investingTotal = investingLines.reduce((s, l) => s + l.amount, 0);
  const financingTotal = financingLines.reduce((s, l) => s + l.amount, 0);

  const sections: CashFlowSection[] = [
    { activity: "operating", title: TITLES.operating, lines: operatingLines, total: operatingTotal as Cents },
    { activity: "investing", title: TITLES.investing, lines: investingLines, total: investingTotal as Cents },
    { activity: "financing", title: TITLES.financing, lines: financingLines, total: financingTotal as Cents },
  ];

  return {
    period,
    sections,
    uncoded: uncoded as Cents,
    uncodedCount,
    netChange: netChange as Cents,
    openingCash: openingCash as Cents,
    closingCash: (openingCash + netChange) as Cents,
    openingKnown,
  };
}
