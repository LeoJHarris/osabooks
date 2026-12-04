import type { Cents } from "./money.js";
import type { IsoDate } from "./dates.js";
import type { Account } from "./chart.js";
import type { Journal } from "./journals.js";
import type { PostedJournal, PostedLine } from "./posting.js";
import { isShareholderCurrentAccount } from "./ir10.js";
import { placeOfType } from "./account-types.js";

/**
 * The balance sheet, derived from the postings and nothing else.
 *
 * The version this replaces computed its two halves by different routes: the
 * assets and liabilities from the journals, and the equity from a profit figure
 * handed in from outside. Its `imbalance` field then compared them -- but with
 * nothing tying the two calculations together, a difference between them was
 * exactly what the field could not detect. It read as proof and was not one.
 *
 * Here every figure comes from the same place: opening balances plus journal
 * lines, each account placed by its type in the chart. The profit for the
 * period is the movement on the revenue and expense accounts, so it cannot
 * disagree with the sheet it appears on, and `imbalance` becomes a real check --
 * it is the sum of every line in the ledger, which double entry says is zero.
 *
 * Signs follow the postings: debit positive, credit negative. Liabilities and
 * equity are flipped once, at the point of presentation, so a reader sees the
 * positive figures a balance sheet is written with.
 */

export interface OpeningBalances {
  asAt: IsoDate;
  source?: string;
  /** Debit positive, credit negative, keyed by account code or bank account. */
  accounts: Record<string, Cents>;
  /** Balances for each financial year end date (e.g. "2024-03-31"). */
  byDate?: Record<IsoDate, Record<string, Cents>>;
}

/**
 * Re-key opening balances whose account has since been identified.
 *
 * A trial balance names its bank rows the way the other system does -- "BNZ 01
 * -  Harbour Roastery Account" -- and this ledger numbers them. If it is
 * loaded before anybody has said which is which, those rows are stored under
 * the name, and they sit apart from the account they belong to for ever:
 * reports show both, and neither is right.
 *
 * Saying which is which is a thing people do later, on the chart of accounts,
 * and doing it should settle the figures already loaded rather than leaving a
 * re-import as the only way. So this is applied when a link is made.
 *
 * Amounts are added where a key now resolves to one already present, because
 * two rows becoming the same account is exactly what has just been said. A key
 * that resolves to nothing, or to itself, is left alone.
 */
export function relabelOpeningBalances(
  balances: OpeningBalances,
  resolve: (key: string) => string | undefined,
): { balances: OpeningBalances; moved: string[] } {
  const moved: string[] = [];

  const relabel = (accounts: Record<string, Cents>): Record<string, Cents> => {
    const out: Record<string, Cents> = {};
    for (const [key, amount] of Object.entries(accounts)) {
      const to = resolve(key);
      const target = to === undefined || to === "" ? key : to;
      if (target !== key && !moved.includes(key)) moved.push(key);
      out[target] = (out[target] ?? 0) + amount;
    }
    return out;
  };

  const byDate = balances.byDate;
  return {
    balances: {
      ...balances,
      accounts: relabel(balances.accounts),
      ...(byDate
        ? {
            byDate: Object.fromEntries(
              Object.entries(byDate).map(([date, accounts]) => [date, relabel(accounts)]),
            ),
          }
        : {}),
    },
    moved,
  };
}

export interface BalanceSheetLine {
  code: string;
  name: string;
  opening: Cents;
  movement: Cents;
  closing: Cents;
  /** An account no report could place: its type unknown, or not in the chart. */
  notPlaced?: true;
}

/**
 * An account the sheet could not place by its type. Debit positive, as posted.
 *
 * It is on the sheet all the same -- see `computeBalanceSheet` -- and listed
 * here so the page can say which accounts need a type, and that while they
 * have none the profit may be wrong by them.
 */
export interface NotPlacedLine {
  code: string;
  name: string;
  /** The chart's type for it, or "" when the chart does not hold it. */
  type: string;
  inChart: boolean;
  opening: Cents;
  movement: Cents;
  closing: Cents;
}

export interface BalanceSheetSection {
  title: string;
  lines: BalanceSheetLine[];
  total: Cents;
}

export interface BalanceSheet {
  asAt: IsoDate;
  /** The date the opening figures are stated at, when there are any. */
  openingFrom: IsoDate | null;
  currentAssets: BalanceSheetSection;
  nonCurrentAssets: BalanceSheetSection;
  totalAssets: Cents;
  currentLiabilities: BalanceSheetSection;
  nonCurrentLiabilities: BalanceSheetSection;
  totalLiabilities: Cents;
  netAssets: Cents;
  equity: BalanceSheetSection;
  totalEquity: Cents;
  /** Profit for the period, from the revenue and expense postings. */
  profitForPeriod: Cents;
  /**
   * Net assets less total equity, which double entry says is zero.
   *
   * Anything else means the opening balances do not balance, or a journal does
   * not. The figure is the size of the problem rather than a rounding.
   */
  imbalance: Cents;
  /** Accounts set out on the sheet that nothing could place. Empty when every one has a known type. */
  notPlaced: NotPlacedLine[];
}

type Section =
  | "current-asset"
  | "non-current-asset"
  | "current-liability"
  | "non-current-liability"
  | "equity"
  | "profit-and-loss"
  | "not-placed";

/**
 * Negative zero, turned back into zero.
 *
 * Flipping the sign of nothing gives -0 in JavaScript, which is not equal to 0
 * under Object.is and prints as "-0.00" on a balance sheet. It arrives here
 * whenever a period has no profit, which is not an exotic case.
 */
function flip(amount: Cents): Cents {
  return amount === 0 ? 0 : -amount;
}

/**
 * Which part of the sheet an account belongs to.
 *
 * By the chart's own type, never by the account number: a chart is somebody's
 * own and its numbering is a convention, while the type is what the accounting
 * system already committed to. The types are the one list in account-types.ts.
 *
 * A type nothing knows is "not-placed": set out on the sheet, named, rather
 * than left off it. Left off, its balance went nowhere, and the sheet read out
 * of balance by it with nothing to say which account was the cause.
 */
function sectionFor(type: string, balance: Cents): Section {
  const found = placeOfType(type);
  if (found === null) return "not-placed";
  if (found.statement === "profit-and-loss") return "profit-and-loss";
  switch (found.place) {
    // A bank account overdrawn on the day is money owed: a current liability,
    // as Xero places it.
    case "bank":
      return balance < 0 ? "current-liability" : "current-asset";
    // GST is owed in one direction or the other and crosses between them within
    // a year, so it is placed by where it actually sits on the day.
    case "gst":
      return balance > 0 ? "current-asset" : "current-liability";
    default:
      return found.place;
  }
}

/**
 * A code that reads as a chart code -- 470, 260DPH, 4-1000 -- rather than a
 * bank account's id. A posting to one that the chart does not hold has no
 * type, and is not a bank line.
 */
export function looksLikeChartCode(code: string): boolean {
  return /^\d{1,6}(?:[.-]\d{1,6})?[A-Za-z]{0,8}$/.test(code.trim());
}

export function computeBalanceSheet(options: {
  asAt: IsoDate;
  openingBalances?: OpeningBalances;
  journals: readonly PostedJournal[];
  chart: readonly Account[];
  /**
   * Set a company's shareholder current accounts out as one current liability.
   *
   * A director's loan, their drawings and the funds they put in are one
   * running balance the company owes back, and signed statements print it as
   * "Shareholder Current Accounts" under current liabilities -- whatever types
   * the chart gave the accounts. Left to their types, the loan sat under
   * non-current liabilities and the drawings in equity: the totals the same,
   * but net assets read 23,000 lower than the statements beside them.
   *
   * A test of the account's code where only some of the books are a company's:
   * with a company and its owners' rentals shown together, the rentals' funds
   * introduced and drawings are their owners' equity, and gathered in with
   * the company's they read as money the company owed.
   */
  shareholderCurrentAccounts?: boolean | ((code: string) => boolean);
  /**
   * Show the year's profit inside retained earnings, as the statements do,
   * rather than on a line of its own.
   */
  profitInRetainedEarnings?: boolean;
  /**
   * The retained earnings account the profit is folded into. Left out, the
   * first account of that type; `null`, none: the profit is a line of its
   * own. Books of several entities shown together pass `null`, or the
   * rentals' profit is put in the company's own retained earnings.
   */
  retainedEarningsAccount?: string | null | undefined;
  /**
   * What the uncoded line holding earlier years' profit is called. "Retained
   * earnings" is a company's word; a partnership's or a rental's profit belongs
   * to its owners, so its books say "Owners' equity".
   */
  retainedEarningsLabel?: string | undefined;
  /**
   * The first day of the financial year the sheet is drawn in, for setting
   * the profit out as Xero does: "Current year earnings" from this day, and
   * the profit of earlier years since the opening balances inside retained
   * earnings. Without it, one "Profit for the period" line from the opening
   * balances. Ignored when `profitInRetainedEarnings` folds it all in.
   */
  currentYearFrom?: IsoDate;
  /**
   * The name to show for a line the chart does not name: a bank account, kept
   * under the id its lines are imported by. Without it, the name its postings
   * carry -- and on a day with none, only the id.
   */
  nameFor?: (code: string) => string | undefined;
  /**
   * The books' bank accounts, by the id their lines post under. A posting to a
   * code the chart does not hold is taken as a bank line -- this app posts the
   * bank side against the account itself -- unless it reads as a chart code
   * and is not one of these: then it is an account missing from the chart,
   * and is set out as not placed.
   */
  bankAccounts?: ReadonlySet<string> | readonly string[];
}): BalanceSheet {
  const { asAt, openingBalances, journals, chart } = options;
  const byCode = new Map(chart.map((a) => [a.code, a]));
  const opening = openingBalances?.accounts ?? {};
  const from = openingBalances?.asAt ?? null;

  const openingOf = new Map<string, Cents>(Object.entries(opening));
  const movementOf = new Map<string, Cents>();
  // The same, before the current financial year began: earlier years' profit.
  const earlierOf = new Map<string, Cents>();
  const nameOf = new Map<string, string>();
  // Principle P4: honour frozen accountType from Persisted-GL lines over mutable chart types.
  const frozenTypeOf = new Map<string, string>();
  const yearFrom = options.currentYearFrom;

  for (const journal of journals) {
    if (journal.date > asAt) continue;
    // A journal dated before the opening balances is already inside them, so
    // counting it again would state the opening year twice.
    if (from !== null && journal.date < from) continue;
    const earlier = yearFrom !== undefined && journal.date < yearFrom;
    for (const line of journal.lines) {
      const code = line.accountCode || line.accountName;
      movementOf.set(code, (movementOf.get(code) ?? 0) + line.amount);
      if (earlier) earlierOf.set(code, (earlierOf.get(code) ?? 0) + line.amount);
      if (!nameOf.has(code)) nameOf.set(code, line.accountName || code);
      if (line.accountType && !frozenTypeOf.has(code) && placeOfType(line.accountType) !== null) {
        frozenTypeOf.set(code, line.accountType);
      }
    }
  }

  // Every account either source touches, so nothing is dropped for being
  // absent from one of them.
  const codes = new Set<string>([...openingOf.keys(), ...movementOf.keys()]);
  const sections = new Map<Section, BalanceSheetLine[]>();
  const shareholder = { opening: 0, movement: 0, closing: 0 };
  let profitForPeriod = 0;
  let profitEarlierYears = 0;
  const notPlaced: NotPlacedLine[] = [];

  for (const code of [...codes].sort()) {
    const openingAmount = openingOf.get(code) ?? 0;
    const movement = movementOf.get(code) ?? 0;
    const closing = openingAmount + movement;
    if (openingAmount === 0 && movement === 0) continue;

    const account = byCode.get(code);
    // A posting whose code is not in the chart is a bank line: this app posts
    // the bank side against the account itself, which carries no chart code.
    // It is the only such posting, which is what makes the fallback safe --
    // but for depreciation on an asset type the chart has no contra account
    // for, posted by name: that belongs with the assets it wears down.
    const banks = options.bankAccounts;
    const isBank = banks === undefined ? () => false : Array.isArray(banks) ? (c: string) => (banks as readonly string[]).includes(c) : (c: string) => (banks as ReadonlySet<string>).has(c);
    // The chart's type first, as Xero does: changing an account's type moves
    // it in every report, past years and locked periods included (the person
    // is told so before the change). The type frozen on its posted lines is
    // used only for an account the chart no longer has.
    const frozen = account === undefined || (account.type ?? "") === "" ? frozenTypeOf.get(code) : undefined;
    const missing = frozen === undefined && account === undefined && !/accumulated depreciation/i.test(code) && looksLikeChartCode(code) && !isBank(code);
    const type = missing ? "" : frozen ?? account?.type ?? (/accumulated depreciation/i.test(code) ? "Fixed Asset" : "Bank");
    const gathered = options.shareholderCurrentAccounts;
    if (
      (gathered === true || (typeof gathered === "function" && gathered(code))) &&
      account !== undefined &&
      isShareholderCurrentAccount(code, account.name, type, account.shareholderCurrentAccount)
    ) {
      shareholder.opening += openingAmount;
      shareholder.movement += movement;
      shareholder.closing += closing;
      continue;
    }
    const section = sectionFor(type, closing);
    if (section === "not-placed") {
      notPlaced.push({
        code,
        name: account?.name ?? options.nameFor?.(code) ?? nameOf.get(code) ?? code,
        type: account?.type.trim() ?? "",
        inChart: account !== undefined,
        opening: openingAmount,
        movement,
        closing,
      });
      continue;
    }

    if (section === "profit-and-loss") {
      profitForPeriod += movement;
      profitEarlierYears += earlierOf.get(code) ?? 0;
      continue;
    }

    const line: BalanceSheetLine = {
      code,
      name: account?.name ?? options.nameFor?.(code) ?? nameOf.get(code) ?? code,
      opening: openingAmount,
      movement,
      closing,
    };
    const list = sections.get(section);
    if (list) list.push(line);
    else sections.set(section, [line]);
  }

  // Accounts nothing could place are on the sheet all the same, by which way
  // their balance runs, so the sheet balances and says which they are: a debit
  // among the current assets, a credit among the current liabilities.
  for (const line of notPlaced) {
    const section: Section = line.closing < 0 ? "current-liability" : "current-asset";
    const shown: BalanceSheetLine = {
      code: line.code,
      name: `${line.name} (not placed: ${line.inChart ? "set its type" : "not in the chart"})`,
      opening: line.opening,
      movement: line.movement,
      closing: line.closing,
      notPlaced: true,
    };
    const list = sections.get(section);
    if (list) list.push(shown);
    else sections.set(section, [shown]);
  }

  if (shareholder.opening !== 0 || shareholder.movement !== 0 || shareholder.closing !== 0) {
    const line: BalanceSheetLine = {
      code: "",
      name: "Shareholder current accounts",
      ...shareholder,
    };
    const list = sections.get("current-liability");
    if (list) list.push(line);
    else sections.set("current-liability", [line]);
  }

  /** A section as a reader sees it: liabilities and equity the right way up. */
  const present = (title: string, section: Section, reverse: boolean): BalanceSheetSection => {
    const lines = (sections.get(section) ?? []).map((line) =>
      reverse
        ? { ...line, opening: flip(line.opening), movement: flip(line.movement), closing: flip(line.closing) }
        : line,
    );
    return { title, lines, total: lines.reduce((sum, line) => sum + line.closing, 0) };
  };

  const currentAssets = present("Current assets", "current-asset", false);
  const nonCurrentAssets = present("Non-current assets", "non-current-asset", false);
  const currentLiabilities = present("Current liabilities", "current-liability", true);
  const nonCurrentLiabilities = present("Non-current liabilities", "non-current-liability", true);
  const held = present("Equity", "equity", true);

  const totalAssets = currentAssets.total + nonCurrentAssets.total;
  const totalLiabilities = currentLiabilities.total + nonCurrentLiabilities.total;
  const netAssets = totalAssets - totalLiabilities;

  // The period's result is equity too, and it is the movement on the revenue
  // and expense accounts rather than a figure worked out somewhere else. A
  // credit balance is a profit, so it flips with the rest of equity.
  const profitLine = {
    code: "",
    name: "Profit for the period",
    opening: 0,
    movement: flip(profitForPeriod),
    closing: flip(profitForPeriod),
  };
  const isRetained = (line: BalanceSheetLine): boolean =>
    byCode.get(line.code)?.type.trim().toLowerCase() === "retained earnings";
  const retained =
    options.retainedEarningsAccount === null
      ? undefined
      : options.retainedEarningsAccount !== undefined
        ? held.lines.find((line) => line.code.trim() === options.retainedEarningsAccount)
        : held.lines.find(isRetained);
  // As Xero sets it out: this year's profit on a line of its own, and the
  // profit of earlier years since the opening balances in retained earnings.
  const xeroStyle = (): BalanceSheetLine[] => {
    const earlier = flip(profitEarlierYears);
    const current = flip(profitForPeriod - profitEarlierYears);
    // Left off when there is none, as on the day the books open.
    const currentLine: BalanceSheetLine[] =
      current === 0 ? [] : [{ code: "", name: "Current year earnings", opening: 0, movement: current, closing: current }];
    if (earlier === 0) return [...held.lines, ...currentLine];
    const lines =
      retained === undefined
        ? [...held.lines, { code: "", name: options.retainedEarningsLabel ?? "Retained earnings", opening: 0, movement: earlier, closing: earlier }]
        : held.lines.map((line) =>
            line === retained ? { ...line, movement: line.movement + earlier, closing: line.closing + earlier } : line,
          );
    return [...lines, ...currentLine];
  };
  const equityLines =
    options.profitInRetainedEarnings !== true
      ? yearFrom !== undefined
        ? xeroStyle()
        : [...held.lines, profitLine]
      : retained === undefined
        ? [...held.lines, { ...profitLine, name: options.retainedEarningsLabel ?? "Retained earnings" }]
        : held.lines.map((line) =>
            line === retained
              ? {
                  ...line,
                  movement: line.movement + profitLine.movement,
                  closing: line.closing + profitLine.closing,
                }
              : line,
          );
  const equity: BalanceSheetSection = {
    title: "Equity",
    lines: equityLines,
    total: held.total - profitForPeriod,
  };

  return {
    asAt,
    openingFrom: from,
    currentAssets,
    nonCurrentAssets,
    totalAssets,
    currentLiabilities,
    nonCurrentLiabilities,
    totalLiabilities,
    netAssets,
    equity,
    totalEquity: equity.total,
    profitForPeriod: flip(profitForPeriod),
    imbalance: netAssets - equity.total === 0 ? 0 : netAssets - equity.total,
    notPlaced,
  };
}

/**
 * The other system's journal report, in the shape a balance sheet reads.
 *
 * So the imported basis is the other system's own answer rather than ours
 * under its heading: its journals, over the same opening balances, each
 * account placed by the same type. It used to be ours on every basis -- the
 * page said it was read from the file you loaded, and showed this ledger's
 * profit and this ledger's bank balances.
 *
 * The one translation is the bank. The report names a bank account ("BNZ 01 -
 * Harbour Roastery Account") where this ledger and its opening balances number
 * it, so a bank line is re-keyed through the link made on the chart. Left under
 * its name, the account's movement and its opening balance would sit on two
 * rows, and neither would be the balance.
 */
export function postedFromImported(
  journals: readonly Journal[],
  /** Which ledger account a bank named in the report is, or null when none. */
  bankAccountFor: (name: string) => string | null,
): PostedJournal[] {
  return journals.map(
    (journal): PostedJournal => ({
      transactionId: journal.id,
      date: journal.date,
      narration: journal.narration,
      // Somebody else's postings, taken as they stand -- the same footing as a
      // journal written by hand.
      source: "manual",
      taxBasis: "both",
      lines: journal.lines.map((line): PostedLine => {
        const bank = line.accountCode === "" ? bankAccountFor(line.accountName) : null;
        return {
          accountCode: bank ?? line.accountCode,
          accountName: line.accountName,
          amount: line.amount,
          taxType: "NONE",
          description: line.description,
        };
      }),
    }),
  );
}
