import type { IsoDate } from "./dates.js";
import type { Transaction } from "./types.js";

/**
 * Xero's lines for a bank account, taken as its bank lines.
 *
 * Coming over from Xero, the bank's own lines are imported and Xero's coding
 * is lined up against them: that is what shows Xero had everything the bank
 * did. Some accounts have no bank file at all -- a credit card, an account
 * since closed -- and for some the bank file starts later than the books do.
 * There Xero's record of the account has to stand in for the statement, as
 * Xero's Account Transactions report read by the `xero-bank` importer.
 *
 * Never both for the same days: Xero's lines are taken only before the first
 * bank line the account holds from anywhere else, so a day is either Xero's
 * or the bank's and nothing is counted twice. An account with no bank lines
 * takes all of Xero's. Lines already taken from Xero are left to the import's
 * own duplicate check, which knows them by their content.
 *
 * The cut-off is by day, and Stripe's days are not the same on both sides:
 * OsaBooks dates a Stripe line in the books' own time zone, Xero's Stripe feed
 * a day earlier (UTC, by the look of it), so the bank's first day can hold
 * lines Xero has on the day before. Before the cut-off, each Xero line is
 * looked for among the Stripe lines the account already holds, by what the
 * two have in common rather than by a window of days:
 *   1. the same Stripe id (payout, charge or payment) -- Xero puts a payout's
 *      in its reference;
 *   2. otherwise the same customer and the same amount, Xero's day the same
 *      or one earlier, the only way the shift goes;
 *   3. a fee, as the fee on a sale matched by 1 or 2, of the same amount.
 * Found, the line is said as already here and not taken. Not found, it is
 * taken as before: nothing is dropped on a guess.
 */

/** A Xero line found among the lines the account already holds, and why. */
export interface AlreadyHere {
  line: Transaction;
  held: Transaction;
  why: "same Stripe id" | "same customer and amount" | "fee on a matched sale";
}
export interface XeroAccountPlan {
  /** The account as Xero names it. */
  xeroName: string;
  /** The bank account here its lines go to. */
  account: string;
  /** Every line Xero has for it, in the file. */
  inFile: number;
  /** The first and last of them. */
  first: IsoDate | "";
  last: IsoDate | "";
  /** The first bank line here from anything but Xero, if any: Xero's lines stop the day before. */
  bankFrom: IsoDate | "";
  /** The lines that would be taken. */
  take: Transaction[];
  /** Lines already taken from Xero for this account. */
  alreadyFromXero: number;
  /** Lines before the cut-off found among the account's own Stripe lines: not taken. */
  alreadyHere: AlreadyHere[];
}

const STRIPE_ID = /\b(?:po|ch|py|pi|txn|re|tr)_[A-Za-z0-9]{8,}\b/g;

function idsIn(...texts: unknown[]): Set<string> {
  const out = new Set<string>();
  for (const text of texts) for (const id of String(text ?? "").match(STRIPE_ID) ?? []) out.add(id);
  return out;
}

function stripeIds(t: Transaction): Set<string> {
  return idsIn(t.reference, t.particulars, t.extras?.["stripeTxn"], t.extras?.["stripePayment"]);
}

/** Days from a to b, by calendar date. */
function daysBetween(a: IsoDate, b: IsoDate): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

const said = (text: unknown): string => String(text ?? "").trim().toLowerCase().replace(/\s+/g, " ");

/** Xero's lines before the cut-off that the account's Stripe lines already hold (the rules above). */
function matchStripe(candidates: readonly Transaction[], onAccount: readonly Transaction[]): AlreadyHere[] {
  const stripe = onAccount.filter((t) => t.source.importer === "stripe-api");
  if (stripe.length === 0) return [];
  const used = new Set<Transaction>();
  const found = new Map<Transaction, AlreadyHere>();
  const take = (line: Transaction, held: Transaction, why: AlreadyHere["why"]): void => {
    used.add(held);
    found.set(line, { line, held, why });
  };
  // 1. The same Stripe id.
  for (const line of candidates) {
    const ids = idsIn(line.reference, line.particulars, line.otherParty);
    if (ids.size === 0) continue;
    const held = stripe.find(
      (h) => !used.has(h) && h.amount === line.amount && [...stripeIds(h)].some((id) => ids.has(id)),
    );
    if (held !== undefined) take(line, held, "same Stripe id");
  }
  // 2. The same customer and amount, Xero's day the same or one earlier.
  for (const line of candidates) {
    if (found.has(line) || said(line.otherParty) === "" || said(line.otherParty) === "stripe") continue;
    const held = stripe.find((h) => {
      if (used.has(h) || h.extras?.["stripeKind"] === "fee" || h.amount !== line.amount) return false;
      const apart = daysBetween(line.date, h.date);
      return (apart === 0 || apart === 1) && said(h.otherParty) === said(line.otherParty);
    });
    if (held !== undefined) take(line, held, "same customer and amount");
  }
  // 3. A fee on a sale matched above.
  const matchedTxn = new Set(
    [...found.values()].map((m) => String(m.held.extras?.["stripeTxn"] ?? "")).filter((id) => id !== ""),
  );
  for (const line of candidates) {
    if (found.has(line) || line.amount >= 0) continue;
    const held = stripe.find((h) => {
      if (used.has(h) || h.extras?.["stripeKind"] !== "fee" || h.amount !== line.amount) return false;
      const apart = daysBetween(line.date, h.date);
      return (apart === 0 || apart === 1) && matchedTxn.has(String(h.extras?.["stripeFeeOf"] ?? ""));
    });
    if (held !== undefined) take(line, held, "fee on a matched sale");
  }
  return candidates.flatMap((line) => found.get(line) ?? []);
}

export function planXeroAsBank(options: {
  /** Lines read from the export by the `xero-bank` importer. */
  fileLines: readonly Transaction[];
  /** The lines the books hold now. */
  held: readonly Transaction[];
  /** The account here a Xero account's lines belong to; the importer's own id where there is none. */
  accountFor: (xeroName: string, importerAccount: string) => string;
  /** The day the books start: nothing before it is taken. */
  booksStart?: IsoDate;
}): XeroAccountPlan[] {
  const { fileLines, held, accountFor, booksStart } = options;
  const byName = new Map<string, Transaction[]>();
  for (const line of fileLines) {
    const name = String(line.extras?.["accountLabel"] ?? line.account);
    byName.set(name, [...(byName.get(name) ?? []), line]);
  }
  const plans: XeroAccountPlan[] = [];
  for (const [xeroName, lines] of byName) {
    const account = accountFor(xeroName, lines[0]?.account ?? "");
    const onAccount = held.filter((t) => t.account === account);
    const bankDates = onAccount
      .filter((t) => t.source.importer !== "xero-bank")
      .map((t) => t.date)
      .sort();
    const bankFrom = bankDates[0] ?? "";
    const dates = lines.map((l) => l.date).sort();
    const before = lines.filter(
      (l) => (bankFrom === "" || l.date < bankFrom) && (booksStart === undefined || l.date >= booksStart),
    );
    const alreadyHere = matchStripe(before, onAccount);
    const here = new Set(alreadyHere.map((m) => m.line));
    const take = before.filter((l) => !here.has(l)).map((l) => (l.account === account ? l : { ...l, account }));
    plans.push({
      xeroName,
      account,
      inFile: lines.length,
      first: dates[0] ?? "",
      last: dates[dates.length - 1] ?? "",
      bankFrom,
      take,
      alreadyFromXero: onAccount.filter((t) => t.source.importer === "xero-bank").length,
      alreadyHere,
    });
  }
  return plans.sort((a, b) => a.xeroName.localeCompare(b.xeroName));
}
