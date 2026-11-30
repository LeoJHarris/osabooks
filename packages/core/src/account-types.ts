/**
 * Every account type the books can hold, and where each one goes.
 *
 * The one list. The balance sheet, the profit and loss, the trial balance, the
 * chart page and every report that asks "is this income or an expense" read
 * it, so they cannot disagree about an account.
 *
 * They used to have a list each, and about thirty places guessed instead from
 * words in the type. The lists drifted: Xero's own currency types (Bank
 * Revaluations, Realised and Unrealised Currency Gains) were on none of them,
 * so an exchange loss went to neither statement and the balance sheet read out
 * of balance by it; "Non-current Asset" and "Prepayment" were known to the
 * chart page but not to the balance sheet; and "Unpaid Expense Claims", a
 * liability, contains the word "expense", so the budgets, the IR4 and the
 * reports by class and by job counted it as one.
 *
 * A type not here is not guessed at. Reports set the account out as "not
 * placed", named, so it is seen and its type set -- see `placeOfType`.
 */

/** Where an account sits on the profit and loss. The layout Xero prints. */
export type ProfitAndLossPlace = "trading" | "costOfSales" | "otherIncome" | "operatingExpenses";

/**
 * Where an account sits on the balance sheet. A bank account and GST are placed
 * by their balance on the day: overdrawn, or GST owed, is a current liability.
 */
export type BalanceSheetPlace =
  | "bank"
  | "gst"
  | "current-asset"
  | "non-current-asset"
  | "current-liability"
  | "non-current-liability"
  | "equity";

export type AccountPlace =
  | { statement: "profit-and-loss"; place: ProfitAndLossPlace }
  | { statement: "balance-sheet"; place: BalanceSheetPlace };

const pl = (place: ProfitAndLossPlace): AccountPlace => ({ statement: "profit-and-loss", place });
const bs = (place: BalanceSheetPlace): AccountPlace => ({ statement: "balance-sheet", place });

/**
 * Each type, lower case, as Xero, QuickBooks, MYOB, SlowBooks, GnuCash and this
 * app write them. A type Xero makes for its own system accounts is a type like
 * any other: they arrive in every Xero chart.
 */
const PLACES: Record<string, AccountPlace> = {
  // Income.
  revenue: pl("trading"),
  sales: pl("trading"),
  income: pl("trading"),
  "other income": pl("otherIncome"),
  // Costs.
  "direct costs": pl("costOfSales"),
  "cost of sales": pl("costOfSales"),
  "cost of goods sold": pl("costOfSales"),
  expense: pl("operatingExpenses"),
  expenses: pl("operatingExpenses"),
  overhead: pl("operatingExpenses"),
  overheads: pl("operatingExpenses"),
  depreciation: pl("operatingExpenses"),
  // Xero's foreign currency system accounts (497, 498, 499): the gains and
  // losses on exchange, which Xero's profit and loss sets among the expenses.
  "bank revaluations": pl("operatingExpenses"),
  "unrealised currency gains": pl("operatingExpenses"),
  "realised currency gains": pl("operatingExpenses"),

  // Assets.
  bank: bs("bank"),
  "accounts receivable": bs("current-asset"),
  "current asset": bs("current-asset"),
  inventory: bs("current-asset"),
  prepayment: bs("current-asset"),
  "fixed asset": bs("non-current-asset"),
  "non-current asset": bs("non-current-asset"),
  // Liabilities.
  "accounts payable": bs("current-liability"),
  "current liability": bs("current-liability"),
  liability: bs("current-liability"),
  "unpaid expense claims": bs("current-liability"),
  // What did not balance when the books moved over, until an accountant clears
  // it: a current liability, as Xero's balance sheet places it.
  historical: bs("current-liability"),
  // Rounding, signed, whichever way it runs: where Xero puts it.
  rounding: bs("current-liability"),
  // Transfers between tracking categories: nothing once each is matched; a
  // balance left there is a current liability, as Xero places it.
  tracking: bs("current-liability"),
  "non-current liability": bs("non-current-liability"),
  "term liability": bs("non-current-liability"),
  // Equity.
  equity: bs("equity"),
  "retained earnings": bs("equity"),
  // Owed to the tax office or owed by it, crossing between within a year.
  gst: bs("gst"),
};

/**
 * Other programs' names for the same types, each to the one above it means,
 * for a chart typed in or saved from one of them without going through its
 * importer. Plurals and their "other" forms say the same thing; only a type
 * that is truly unclear is left for someone to set.
 */
const ALIASES: Record<string, string> = {
  "other expense": "expense",
  "other expenses": "expense",
  "operating expense": "expense",
  "operating expenses": "expense",
  "current assets": "current asset",
  "other current asset": "current asset",
  "other current assets": "current asset",
  stock: "inventory",
  // An asset or a liability with nothing more said: current, as `liability`
  // always has been. The balance sheet's totals are right either way.
  asset: "current asset",
  assets: "current asset",
  "fixed assets": "fixed asset",
  "non-current assets": "non-current asset",
  "noncurrent assets": "non-current asset",
  "other asset": "non-current asset",
  "other assets": "non-current asset",
  "current liabilities": "current liability",
  "other current liability": "current liability",
  "other current liabilities": "current liability",
  liabilities: "liability",
  // A card owed, where it is not set up as a bank account.
  "credit card": "current liability",
  "credit cards": "current liability",
  "non-current liabilities": "non-current liability",
  "noncurrent liability": "non-current liability",
  "noncurrent liabilities": "non-current liability",
  "long term liability": "non-current liability",
  "long term liabilities": "non-current liability",
  "term liabilities": "term liability",
  "noncurrent asset": "non-current asset",
  "owner's equity": "equity",
  "owners equity": "equity",
  "owners' equity": "equity",
  "shareholders' equity": "equity",
  "shareholders equity": "equity",
};

/**
 * A type as the list keys it: lower case, single spaced, hyphens as spaces,
 * and without a note in brackets -- QuickBooks' "Accounts receivable (A/R)",
 * "Long-term liabilities".
 */
function normalType(type: string): string {
  return type
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/[-\s]+/g, " ")
    .trim();
}

/** Each type's own name, lower case, keyed by its normal spelling. */
const BASE = new Map<string, string>([
  ...Object.keys(PLACES).map((type): [string, string] => [normalType(type), type]),
  ...Object.entries(ALIASES).map(([alias, type]): [string, string] => [normalType(alias), type]),
]);

/**
 * The type as the list names it, lower case: "fixed asset" for "Fixed Assets",
 * "equity" for "Owner's Equity". A type the list does not know comes back
 * lower case and trimmed, so it can still be compared.
 */
export function canonicalType(type: string): string {
  return BASE.get(normalType(type)) ?? type.trim().toLowerCase();
}

/** Where an account of this type goes, or null when no list knows the type. */
export function placeOfType(type: string): AccountPlace | null {
  const base = BASE.get(normalType(type));
  return base === undefined ? null : (PLACES[base] ?? null);
}

/** Whether any report can place an account of this type. */
export function isKnownType(type: string): boolean {
  return placeOfType(type) !== null;
}

/**
 * A liability by its type: a current or non-current liability, under any of
 * its names. Not accounts payable, GST or the system accounts (Historical,
 * Rounding, Tracking), which are owed but are not a liability one chooses.
 */
export function isLiabilityType(type: string): boolean {
  const base = canonicalType(type);
  return base === "current liability" || base === "liability" || base === "non-current liability" || base === "term liability";
}

/** On the profit and loss. */
export function isProfitAndLossType(type: string): boolean {
  return placeOfType(type)?.statement === "profit-and-loss";
}

/** On the balance sheet. */
export function isBalanceSheetType(type: string): boolean {
  return placeOfType(type)?.statement === "balance-sheet";
}

/** Income: trading income or other income. */
export function isIncomeType(type: string): boolean {
  const found = placeOfType(type);
  return found?.statement === "profit-and-loss" && (found.place === "trading" || found.place === "otherIncome");
}

/** A cost: the cost of sales or an operating expense. */
export function isCostType(type: string): boolean {
  const found = placeOfType(type);
  return found?.statement === "profit-and-loss" && (found.place === "costOfSales" || found.place === "operatingExpenses");
}

/** An operating expense: not the cost of sales. */
export function isOperatingExpenseType(type: string): boolean {
  const found = placeOfType(type);
  return found?.statement === "profit-and-loss" && found.place === "operatingExpenses";
}

/** The cost of sales. */
export function isCostOfSalesType(type: string): boolean {
  const found = placeOfType(type);
  return found?.statement === "profit-and-loss" && found.place === "costOfSales";
}

/** Every type the list knows, lower case. For tests and for saying what is accepted. */
export function knownTypes(): string[] {
  return [...Object.keys(PLACES), ...Object.keys(ALIASES)];
}

/**
 * Types in a chart that nothing places, each once, as the chart writes them.
 * For saying so when a chart comes in, before any report is read.
 */
export function unknownTypesIn(chart: readonly { type: string }[]): string[] {
  const out = new Map<string, string>();
  for (const account of chart) {
    const type = account.type.trim();
    if (type === "" || isKnownType(type)) continue;
    if (!out.has(normalType(type))) out.set(normalType(type), type);
  }
  return [...out.values()];
}
