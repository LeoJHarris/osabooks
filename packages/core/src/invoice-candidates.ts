import type { CreditAllocation } from "./invoices.js";
import { daysBetween } from "./dates.js";
import { invoiceBalances } from "./invoices.js";
import type { Invoice, InvoiceAssignment, InvoiceBalance, InvoiceKind } from "./invoices.js";
import { splitPartId } from "./splits.js";
import type { Splits } from "./splits.js";
import type { Transaction } from "./types.js";
import { DocumentIndex, documentKey, settlesInDirection } from "./document-key.js";
import type { DocumentKey } from "./document-key.js";

/**
 * What is still owing on each invoice, counting split parts as payments.
 *
 * One payment can settle several invoices, and each part is what actually
 * landed on its own. The parts are addressed by the id `expandSplits` gives
 * them, so a part assignment means the same thing here, in the postings, and
 * in the history.
 */
export function invoiceBalancesFor(options: {
  invoices: readonly Invoice[];
  transactions: readonly Transaction[];
  splits: Splits;
  /** Bank line or part id to the document it settles, by key or, in older books, bare number. */
  assignments: ReadonlyMap<string, string>;
  /** Credit note to the invoice it credits, as nominated by a person. */
  credits?: Readonly<Record<string, string>>;
  /** Parts of credits used against other documents. */
  allocations?: readonly CreditAllocation[];
  /**
   * A payment in the document's own currency, where the two differ: an NZD
   * receipt against a USD invoice. Left out, amounts are taken as they are.
   */
  inCurrency?: (amount: number, transaction: Transaction, invoice: Invoice) => number;
}): Map<DocumentKey, InvoiceBalance> {
  const { invoices, transactions, splits, assignments } = options;
  const byId = new Map(transactions.map((t) => [t.id, t]));
  for (const [id, parts] of Object.entries(splits)) {
    const parent = byId.get(id);
    if (parent === undefined) continue;
    parts.forEach((part, index) => {
      byId.set(splitPartId(id, index), {
        ...parent,
        id: splitPartId(id, index),
        amount: part.amount,
      });
    });
  }

  const paid: InvoiceAssignment[] = [];
  const documents = new DocumentIndex(invoices);
  for (const [transactionId, ref] of assignments) {
    const transaction = byId.get(transactionId);
    if (transaction === undefined) continue;
    const invoice = documents.resolve(ref, (d) => settlesInDirection(d, transaction.amount));
    if (invoice === undefined) continue;
    const amount = options.inCurrency !== undefined ? options.inCurrency(transaction.amount, transaction, invoice) : transaction.amount;
    paid.push({ document: documentKey(invoice), amount });
  }
  return invoiceBalances(invoices, paid, undefined, options.credits ?? {}, options.allocations ?? []);
}

/**
 * Which invoices a bank line might be settling, best first.
 *
 * Scored rather than filtered, because no single signal is reliable on its
 * own and a person has to choose between what is left. In order of weight:
 *
 *  * **The number appears on the bank line** (8). A customer quoting the
 *    invoice number settles the question outright.
 *  * **The amount matches exactly** (4) -- against what is still *owing*, not
 *    the original total. An invoice already part paid is looking for the rest,
 *    and judged against the full amount it is neither exact nor ranked well:
 *    the second half of a half-paid invoice never appeared at all.
 *  * **The contact's first word appears** (2). Bank lines abbreviate, so
 *    "TAUTAHI,MERE" still has to recognise "Tautahi".
 *  * **Raised within the month** (1).
 *
 * A smaller receipt against a larger balance stays a candidate, because part
 * payments happen -- but only when the contact also matches, or every large
 * invoice would be offered for every small receipt.
 */
export interface CandidateOptions {
  invoices: readonly Invoice[];
  balances: ReadonlyMap<DocumentKey, InvoiceBalance>;
  /** How far either side of the invoice date to look. Defaults to 180 days. */
  windowDays?: number;
  /** How many to return. Defaults to 6. */
  limit?: number;
}

export function invoiceCandidates(
  transaction: Transaction,
  options: CandidateOptions,
): Invoice[] {
  const { invoices, balances } = options;
  if (invoices.length === 0 || transaction.amount === 0) return [];

  const windowDays = options.windowDays ?? 180;
  const wanted = Math.abs(transaction.amount);
  const kind: InvoiceKind = transaction.amount > 0 ? "sales" : "purchase";
  const text =
    `${transaction.reference ?? ""} ${transaction.particulars ?? ""} ${transaction.otherParty ?? ""}`.toUpperCase();

  const scored: { invoice: Invoice; score: number }[] = [];
  for (const invoice of invoices) {
    if (invoice.kind !== kind) continue;

    const owing = balances.get(documentKey(invoice))?.remaining ?? invoice.total;
    // Nothing left to settle. It stays visible on the invoice list, but it is
    // not what this receipt is for.
    if (owing <= 0) continue;

    const days = Math.abs(daysBetween(invoice.issued, transaction.date));
    if (days > windowDays) continue;

    // Written in full, or by its digits alone. Scored the same: a customer who
    // writes "0126" has named the invoice as surely as one who writes
    // "INV-0126".
    const named = namesInvoice(text, invoice.number);
    const exact = owing === wanted;
    const partial = !exact && wanted < owing;
    const firstWord = invoice.contact.toUpperCase().split(/[ ,]/)[0] ?? "";
    const sameContact = firstWord.length >= 3 && text.includes(firstWord);

    if (!named && !exact && !(partial && sameContact)) continue;

    scored.push({
      invoice,
      score:
        (named ? 8 : 0) +
        (exact ? 4 : 0) +
        (sameContact ? 2 : 0) +
        (days <= 30 ? 1 : 0),
    });
  }

  scored.sort((a, b) => b.score - a.score || a.invoice.issued.localeCompare(b.invoice.issued));
  return scored.slice(0, options.limit ?? 6).map((s) => s.invoice);
}

/**
 * Whether a bank line names an invoice.
 *
 * Customers do not write an invoice number the way the invoice writes it. On
 * real books the same field arrives as "INV-0141", "INV0150", "0126" and
 * "#0101/0102", and matching the full number as written recognised only the
 * first -- so a payment whose reference *was* the invoice number fell through
 * to being matched on amount and date like any other. Where two invoices of
 * the same size sit a day apart that pairs them by luck, and on these books it
 * settled one customer's payment against another customer's invoice.
 *
 * The digits must agree exactly, leading zeros included. "0126" is a far more
 * particular thing than "126", which turns up in account numbers, dates and
 * amounts.
 */
export function namesInvoice(text: string, number: string): boolean {
  // By the number the supplier wrote: "RPT445-1", not "RPT445-1/2026-09-17",
  // the date being only what tells this month's bill from last month's. A
  // document that had no number is named by nothing a payment writes.
  const invoiceNumber = xeroNumberOf(number);
  if (invoiceNumber === "" || !/\d/.test(invoiceNumber)) return false;
  const said = text.toUpperCase();
  if (said.includes(invoiceNumber.toUpperCase())) return true;

  const digits = splitInvoiceNumber(invoiceNumber)?.digits ?? "";
  if (digits.length < 3) return false;
  const runs: readonly string[] = said.match(/\d+/g) ?? [];
  if (runs.includes(digits)) return true;
  // The prefix written beside the number without its zeros: "Inv148" and
  // "INV 148" for INV-0148. Only with the prefix there -- a bare "148" is as
  // likely an amount or part of an account number.
  const split = splitInvoiceNumber(invoiceNumber);
  if (split === null || split.prefix.replace(/[^A-Z]/gi, "") === "") return false;
  const letters = split.prefix.replace(/[^A-Z]/gi, "").toUpperCase();
  return new RegExp(String.raw`(?:^|[^A-Z])${letters}\s*[-#:]?\s*0*${split.value}(?!\d)`).test(said);
}

/**
 * The number as the other system wrote it.
 *
 * Xero reuses a bill number every month and leaves some blank, so each is
 * kept with its date beside it ("RPT445-1/2026-09-17"), or its contact where
 * there was none. A payment names the bill by the part before the date.
 */
export function xeroNumberOf(number: string): string {
  return number.replace(/\/\d{4}-\d{2}-\d{2}$/, "");
}

/** An invoice number split into its prefix and its number, when it has both. */
export interface NumberedInvoice {
  prefix: string;
  digits: string;
  value: number;
}

export function splitInvoiceNumber(number: string): NumberedInvoice | null {
  const parts = /^([A-Za-z-]*)(\d+)$/.exec(number.trim());
  if (parts === null) return null;
  return { prefix: parts[1] ?? "", digits: parts[2] ?? "", value: Number(parts[2]) };
}

/** What each kind of document is called. Money in is INV, money out is BILL. */
export function invoicePrefix(kind: InvoiceKind): string {
  return kind === "purchase" ? "BILL-" : "INV-";
}

/**
 * The next number in the series, padded to the width already in use.
 *
 * Padding matters because it is what keeps a list sorting correctly: INV-0010
 * after INV-0009, where INV-10 would sort before INV-9.
 */
/** A series chosen in the books' settings: its own prefix, and where it starts. */
export interface Numbering {
  prefix?: string;
  /** The lowest number the next one may have. */
  next?: number;
}

export function nextInvoiceNumber(kind: InvoiceKind, existing: readonly Invoice[], numbering?: Numbering): string {
  // Only this kind's own series. A bill carries its supplier's number, and
  // counting on from those made the next sale INV-1234568 after a supplier's
  // A1234567 was loaded.
  const numbered = existing
    .filter((i) => i.kind === kind)
    .map((i) => splitInvoiceNumber(i.number))
    .filter((n): n is NumberedInvoice => n !== null);
  if (numbering !== undefined && (numbering.prefix !== undefined || numbering.next !== undefined)) {
    // A series of its own: counted from its own prefix only, and never below
    // the number it was set to start from.
    const prefix = numbering.prefix ?? invoicePrefix(kind);
    const mine = numbered.filter((n) => n.prefix.toLowerCase() === prefix.toLowerCase());
    const highest = mine.reduce((best, n) => Math.max(best, n.value), 0);
    const value = Math.max(highest + 1, numbering.next ?? 1);
    const width = Math.max(4, ...mine.map((n) => n.digits.length));
    return prefix + String(value).padStart(width, "0");
  }
  const prefix = invoicePrefix(kind);
  // Within the kind, the standard prefix's own series where there is one.
  // Otherwise a sale carries on from however the business numbered its sales
  // ("0012", "SI-0012"), as before -- but never a bill: every bill number not
  // made here is a supplier's own, and none of them is this series.
  const own = numbered.filter((n) => n.prefix.toLowerCase() === prefix.toLowerCase());
  const series = own.length > 0 || kind === "purchase" ? own : numbered;
  if (series.length === 0) return `${prefix}0001`;

  const highest = series.reduce((best, n) => (n.value > best.value ? n : best));
  const width = Math.max(...series.map((n) => n.digits.length));
  return prefix + String(highest.value + 1).padStart(width, "0");
}
