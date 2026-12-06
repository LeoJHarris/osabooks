import type { Cents } from "./money.js";
import type { IsoDate } from "./dates.js";
import type { Transaction } from "./types.js";

/**
 * A Stripe account as an account in the books, filled from Stripe itself.
 *
 * Stripe holds the money between a customer paying and the payout to the
 * bank. Kept as an account of its own -- as Xero's Stripe feed keeps it --
 * every payment is a line at what the customer paid, Stripe's fee is a line of
 * its own, and the payout is money leaving the account for the bank, where it
 * pairs with the bank's deposit as a transfer. Nothing is netted: sales are
 * what was charged and the fee is an expense, which is what a payout seen only
 * from the bank cannot say.
 *
 * Read from Stripe's balance transactions, the one list in which every
 * movement of the balance appears once: charges, refunds, payouts, Stripe's
 * own fees and adjustments.
 */

/** One balance transaction, as the `stripe` function passes it on. */
export interface StripeBalanceRow {
  /** Stripe's `txn_...`: what makes the same line fetched twice the same line. */
  id: string;
  /** `charge`, `payment`, `refund`, `payout`, `stripe_fee`, `adjustment` and so on. */
  type: string;
  reportingCategory?: string;
  /** In the currency's minor units, as Stripe gives them: positive into the balance. */
  amount: number;
  /** Stripe's fee on it, positive, in minor units. */
  fee: number;
  currency: string;
  /** Seconds since 1970, when it happened. */
  created: number;
  description?: string;
  /** What it is about: the charge, refund or payout. */
  source?: {
    id?: string;
    object?: string;
    description?: string;
    /** The payment it belongs to (`pi_...`), as Xero's export names it. */
    paymentIntent?: string;
    /** Who paid, where Stripe has a name or an address for them. */
    name?: string;
    email?: string;
    /** An invoice number the payment carries in its metadata. */
    invoice?: string;
    /** For a payout: seconds since 1970, the day it reaches the bank. */
    arrivalDate?: number;
  };
}

export interface StripeImportResult {
  transactions: Transaction[];
  /** Rows in another currency: not brought in, since the account is kept in one. */
  otherCurrency: number;
}

/** Currencies Stripe counts in whole units. */
const ZERO_DECIMAL = new Set(["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);

function cents(amount: number, currency: string): Cents {
  return (ZERO_DECIMAL.has(currency) ? Math.round(amount) * 100 : Math.round(amount)) as Cents;
}

/** The day, in New Zealand time unless told otherwise. */
function dayOf(seconds: number, timeZone: string): IsoDate {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(seconds * 1000));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}` as IsoDate;
}

/** An invoice number a payment names: in its metadata, or in its description. */
export function stripeInvoiceOf(row: StripeBalanceRow): string {
  const said = (row.source?.invoice ?? "").trim();
  if (said !== "") return said;
  const text = `${row.source?.description ?? ""} ${row.description ?? ""}`;
  return /\b(INV-?\d+)\b/i.exec(text)?.[1]?.toUpperCase() ?? "";
}

/**
 * Turn Stripe's balance transactions into lines on one account.
 *
 * A payment is its gross amount, with Stripe's fee as a second line beside it
 * (a refund likewise, its fee back as a line of its own). A payout is dated
 * the day it reaches the bank, so it sits beside the bank's deposit and the
 * two pair as a transfer. Only the account's own currency is brought in.
 */
export function fromStripe(
  rows: readonly StripeBalanceRow[],
  options: { account: string; label?: string; currency: string; timeZone?: string },
): StripeImportResult {
  const timeZone = options.timeZone ?? "Pacific/Auckland";
  const currency = options.currency.toUpperCase();
  const transactions: Transaction[] = [];
  let otherCurrency = 0;
  const line = (
    row: StripeBalanceRow,
    date: IsoDate,
    amount: Cents,
    otherParty: string,
    particulars: string,
    kind: string,
    extra: Record<string, string>,
  ): Transaction => ({
    id: "",
    date,
    amount,
    currency,
    account: options.account,
    serial: "",
    trn: row.id,
    particulars,
    code: kind,
    reference: row.source?.id ?? "",
    otherParty,
    origin: "",
    type: kind,
    batch: "",
    otherPartyAccount: "",
    occurrence: 1,
    extras: {
      stripeTxn: row.id,
      ...(row.source?.paymentIntent ? { stripePayment: row.source.paymentIntent } : {}),
      ...(options.label ? { accountLabel: options.label } : {}),
      ...extra,
    },
    source: { importer: "stripe-api", file: "Stripe", line: transactions.length + 1 },
  });

  // Oldest first, so the lines read in the order they happened.
  const ordered = [...rows].sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
  for (const row of ordered) {
    const rowCurrency = (row.currency ?? "").toUpperCase();
    if (rowCurrency !== currency) {
      otherCurrency += 1;
      continue;
    }
    const amount = cents(row.amount, rowCurrency);
    const fee = cents(row.fee, rowCurrency);
    const type = (row.type ?? "").toLowerCase();
    const day = dayOf(row.created, timeZone);
    const what = (row.source?.description ?? row.description ?? "").trim();

    if (type === "payout") {
      const arrives = row.source?.arrivalDate ? dayOf(row.source.arrivalDate, timeZone) : day;
      transactions.push(line(row, arrives, amount, "Stripe payout", what || "Payout to the bank", "payout", { stripeKind: "payout" }));
      continue;
    }

    const who = (row.source?.name ?? "").trim() || (row.source?.email ?? "").trim() || (type === "stripe_fee" ? "Stripe" : what || "Stripe");
    const invoice = stripeInvoiceOf(row);
    if (amount !== 0) {
      transactions.push(
        line(row, day, amount, who, what, type, {
          stripeKind: type,
          ...(invoice !== "" ? { invoice } : {}),
        }),
      );
    }
    if (fee !== 0) {
      transactions.push(
        line(row, day, -fee as Cents, "Stripe", `Stripe fee${row.source?.id ? ` for ${row.source.id}` : ""}`, "fee", {
          stripeKind: "fee",
          stripeFeeOf: row.id,
        }),
      );
    }
  }
  return { transactions, otherCurrency };
}

/**
 * Bank lines that are a connected Stripe account's payouts arriving.
 *
 * Same money the other way, within a few days of the payout line: those are a
 * transfer from Stripe, and not a payout to split, whose sale and fee are on
 * the Stripe account already. Each payout claims one bank line, the nearest.
 */
export function stripePayoutDeposits(
  transactions: readonly Transaction[],
  windowDays = 4,
): Map<string, string> {
  const payouts = transactions.filter((t) => t.source?.importer === "stripe-api" && t.extras?.["stripeKind"] === "payout");
  const out = new Map<string, string>();
  if (payouts.length === 0) return out;
  const day = (iso: string): number => Date.parse(`${iso}T00:00:00Z`) / 86_400_000;
  const banks = transactions.filter((t) => t.source?.importer !== "stripe-api" && t.amount > 0);
  for (const payout of payouts) {
    let best: { id: string; gap: number } | undefined;
    for (const bank of banks) {
      if (bank.amount !== -payout.amount || out.has(bank.id)) continue;
      const gap = Math.abs(day(bank.date) - day(payout.date));
      if (gap > windowDays) continue;
      if (best === undefined || gap < best.gap) best = { id: bank.id, gap };
    }
    if (best !== undefined) out.set(best.id, payout.id);
  }
  return out;
}
