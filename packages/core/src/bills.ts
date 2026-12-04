import type { Cents } from "./money.js";
import { daysBetween } from "./dates.js";
import type { IsoDate } from "./dates.js";
import { gstContent } from "./gst.js";
import type { OtherPurchase } from "./gst.js";
import { isCreditNote, isPosted } from "./invoices.js";
import type { CreditAllocation } from "./invoices.js";
import type { Invoice, InvoiceBalance, InvoiceKind } from "./invoices.js";
import { settlementLines, taxTypeFromRate } from "./posting.js";
import type { PostedJournal, PostedLine } from "./posting.js";
import { DocumentIndex, documentKey } from "./document-key.js";
import type { DocumentKey } from "./document-key.js";

/**
 * Bills: what is owed to suppliers, and when it falls due.
 *
 * A bill is an invoice somebody else raised. It is a draft until it is
 * approved, and approving it is what puts it in the
 * books: the cost and the GST on the bill date, the whole amount owing in
 * Accounts Payable. Paying it moves that balance to the bank and touches the
 * cost not at all.
 *
 * The document model is the invoice's own -- the posting, the matching and
 * the credit notes are shared -- and what lives here is what is particular to
 * owing rather than being owed: where each one stands, how old the debts are,
 * and a payment that no bank line in these books shows.
 */

/** Where a bill (or an invoice) stands, in the words Xero uses for it. */
export type DocumentStatus =
  | "Draft"
  | "Voided"
  | "Awaiting payment"
  | "Part paid"
  | "Overdue"
  | "Paid"
  | "Credit note";

/**
 * A document's status on a day.
 *
 * Draft and voided come from the document, because they are decisions; the
 * rest come from the money, because they are facts. Overdue is a fact of the
 * day asked about, so it is worked out rather than stored.
 */
export function documentStatus(balance: InvoiceBalance, today: IsoDate): DocumentStatus {
  const said = balance.invoice.status.trim().toLowerCase();
  if (said === "voided" || said === "deleted") return "Voided";
  if (!isPosted(balance.invoice)) return "Draft";
  if (isCreditNote(balance.invoice)) return "Credit note";
  if (balance.remaining <= 0) return "Paid";
  const due = balance.invoice.due;
  if (due !== null && due < today) return "Overdue";
  return balance.remaining < balance.invoice.total ? "Part paid" : "Awaiting payment";
}

/** One payment against a document, dated, for balances on a past day. */
export interface DatedPayment {
  /** The document it paid, by key: a sale and a bill can share a number. */
  document: DocumentKey;
  date: IsoDate;
  /** Signed as the bank had it; only the size is used. */
  amount: Cents;
  /** The currency it was paid in, where that is not the books'. */
  currency?: string;
}

export type AgeBucket = "current" | "1-30" | "31-60" | "61-90" | "older";

export const AGE_BUCKETS: readonly { bucket: AgeBucket; label: string }[] = [
  { bucket: "current", label: "Current" },
  { bucket: "1-30", label: "1 to 30 days" },
  { bucket: "31-60", label: "31 to 60 days" },
  { bucket: "61-90", label: "61 to 90 days" },
  // Said as what it is: "Older" left it to be guessed.
  { bucket: "older", label: "91 days and over" },
];

export interface AgedItem {
  invoice: Invoice;
  /** Owing on the day asked about. Negative for an unapplied credit note. */
  owing: Cents;
  /** Days past the due date (the bill date when there is none); 0 or less is not due. */
  daysOverdue: number;
  bucket: AgeBucket;
}

export interface AgedContact {
  contact: string;
  buckets: Record<AgeBucket, Cents>;
  total: Cents;
  items: AgedItem[];
}

export interface AgedReport {
  asAt: IsoDate;
  kind: InvoiceKind;
  contacts: AgedContact[];
  totals: Record<AgeBucket, Cents>;
  total: Cents;
}

function bucketFor(days: number): AgeBucket {
  if (days <= 0) return "current";
  if (days <= 30) return "1-30";
  if (days <= 60) return "31-60";
  if (days <= 90) return "61-90";
  return "older";
}

function emptyBuckets(): Record<AgeBucket, Cents> {
  return { current: 0, "1-30": 0, "31-60": 0, "61-90": 0, older: 0 };
}

/**
 * Aged payables, or aged receivables: what was owing on a day, by how late.
 *
 * Worked from the documents and the dated payments rather than from today's
 * balances, so the report for 31 March says what was owed on 31 March -- a
 * bill paid on 3 April was still owing then, and has to be, or the report
 * cannot agree with the balance sheet for the same day.
 *
 * Aged by due date: a bill with 20th-of-the-month
 * terms is not late on the 5th. A document with no due date is aged from its
 * own date. Only documents in the books count -- a draft owes nothing -- and
 * a credit note nobody has applied is shown as the credit it is, reducing
 * what the supplier is owed.
 */
export function agedReport(options: {
  invoices: readonly Invoice[];
  kind: InvoiceKind;
  payments: readonly DatedPayment[];
  /** Credit note number to the document it credits. */
  credits?: Readonly<Record<string, string>>;
  /** Parts of credits used against other documents, from their dates. */
  allocations?: readonly CreditAllocation[];
  asAt: IsoDate;
  /** Only documents this says yes to, e.g. one entity's. */
  include?: (invoice: Invoice) => boolean;
}): AgedReport {
  const { kind, asAt } = options;
  const credits = options.credits ?? {};
  const docs = options.invoices.filter(
    (i) =>
      i.kind === kind &&
      isPosted(i) &&
      i.issued <= asAt &&
      (options.include === undefined || options.include(i)),
  );
  // One kind only from here, so a number is unique among `docs`: the index
  // turns keys, and bare numbers in older books, into this kind's own number,
  // and leaves out a payment, credit or allocation that is the other kind's.
  const index = new DocumentIndex(docs);
  const numberOf = (ref: string): string | undefined => index.resolve(ref)?.number;

  const paid = new Map<string, Cents>();
  for (const p of options.payments) {
    if (p.date > asAt) continue;
    const doc = index.get(p.document);
    if (doc === undefined) continue;
    paid.set(doc.number, (paid.get(doc.number) ?? 0) + Math.abs(p.amount));
  }
  for (const doc of docs) {
    const outside = (doc.paidOutside ?? [])
      .filter((p) => p.date <= asAt)
      .reduce((sum, p) => sum + Math.abs(p.amount), 0);
    if (outside !== 0) paid.set(doc.number, (paid.get(doc.number) ?? 0) + outside);
  }

  // A credit note applies from its own date, and only to a document that was
  // in the books on the day asked about.
  const credited = new Map<string, Cents>();
  const applied = new Set<string>();
  for (const [noteRef, targetRef] of Object.entries(credits)) {
    const source = index.resolve(noteRef);
    const target = targetRef === "" ? undefined : numberOf(targetRef);
    if (source === undefined || target === undefined) continue;
    applied.add(source.number);
    credited.set(target, (credited.get(target) ?? 0) + Math.abs(source.total));
  }
  const used = new Map<string, Cents>();
  for (const a of options.allocations ?? []) {
    if (a.date > asAt || a.amount <= 0) continue;
    const from = numberOf(a.from);
    const to = numberOf(a.to);
    if (from === undefined || to === undefined) continue;
    used.set(from, (used.get(from) ?? 0) + a.amount);
    credited.set(to, (credited.get(to) ?? 0) + a.amount);
  }

  const contacts = new Map<string, AgedContact>();
  for (const doc of docs) {
    let owing: Cents;
    if (isCreditNote(doc)) {
      if (applied.has(doc.number)) continue;
      owing = (doc.broughtForward ?? doc.total) + (paid.get(doc.number) ?? 0) + (used.get(doc.number) ?? 0);
    } else {
      owing =
        (doc.broughtForward ?? doc.total) - (paid.get(doc.number) ?? 0) - (credited.get(doc.number) ?? 0) + (used.get(doc.number) ?? 0);
    }
    if (owing === 0) continue;
    const daysOverdue = daysBetween(doc.due ?? doc.issued, asAt);
    const bucket = bucketFor(daysOverdue);
    const name = doc.contact.trim() || "(no contact)";
    const key = name.toLowerCase();
    let row = contacts.get(key);
    if (row === undefined) {
      row = { contact: name, buckets: emptyBuckets(), total: 0, items: [] };
      contacts.set(key, row);
    }
    row.buckets[bucket] += owing;
    row.total += owing;
    row.items.push({ invoice: doc, owing, daysOverdue, bucket });
  }

  const rows = [...contacts.values()].sort((a, b) => a.contact.localeCompare(b.contact));
  for (const row of rows) row.items.sort((a, b) => a.invoice.issued.localeCompare(b.invoice.issued));
  const totals = emptyBuckets();
  for (const row of rows) {
    for (const { bucket } of AGE_BUCKETS) totals[bucket] += row.buckets[bucket];
  }
  return {
    asAt,
    kind,
    contacts: rows,
    totals,
    total: rows.reduce((sum, r) => sum + r.total, 0),
  };
}

/**
 * The GST in part of a document's total, in proportion.
 *
 * A bill of rates (no GST) and repairs (15%) paid in part has paid part of
 * each; the claim follows the document's own mix rather than 3/23 of the
 * whole, which would claim tax on the rates.
 */
function shareOf(part: Cents, whole: Cents, of: Cents): Cents {
  if (whole === 0) return 0;
  return Math.round((of * part) / whole);
}

/** The GST-bearing part of a document: the lines that carry tax. */
function taxableGross(invoice: Invoice): Cents {
  return invoice.lines.filter((l) => l.tax !== 0).reduce((sum, l) => sum + l.gross, 0);
}

/** A sale's zero-rated lines, GST-inclusive (there is none in them). A bill's is 0. */
function zeroRatedGross(invoice: Invoice): Cents {
  if (invoice.kind !== "sales") return 0 as Cents;
  return invoice.lines
    .filter((l) => l.tax === 0 && taxTypeFromRate(l.taxType, invoice.kind) === "ZERORATED")
    .reduce((sum, l) => sum + l.gross, 0) as Cents;
}

/**
 * How a payment of a document divides for GST: the share of its total that
 * carries GST, and the share that is zero-rated, each 0 to 1. The rest is
 * outside the return (exempt or no GST).
 *
 * Zero-rated is a sale with GST at 0%: it goes in Box 5 and Box 6, on the
 * payments basis when it is paid. Counted with the rest, a payment of an
 * export or a going concern left both boxes short. Only sales have it: a
 * zero-rated purchase is in no box at all.
 */
export function invoiceTaxShares(invoice: Invoice): { taxable: number; zeroRated: number } {
  if (invoice.total === 0) return { taxable: 1, zeroRated: 0 };
  const clamp = (n: number): number => Math.min(1, Math.max(0, n));
  const taxable = clamp(taxableGross(invoice) / invoice.total);
  const zeroRated = Math.min(1 - taxable, clamp(zeroRatedGross(invoice) / invoice.total));
  return { taxable, zeroRated };
}


/**
 * Purchases paid other than through a bank line, in a period, for Box 11.
 *
 * The GST return is worked from the bank lines, and a bill paid by a
 * shareholder or on an unloaded card has none: on the payments basis its GST
 * would never be claimed at all. Each such payment is claimed when it was
 * made, in proportion to the tax the bill carries.
 */
export function outsidePurchases(
  invoices: readonly Invoice[],
  period: { from: IsoDate; to: IsoDate },
  include: (invoice: Invoice) => boolean = () => true,
): OtherPurchase[] {
  const out: OtherPurchase[] = [];
  for (const bill of invoices) {
    if (bill.kind !== "purchase" || !isPosted(bill) || !include(bill)) continue;
    if (bill.tax === 0 || bill.total === 0) continue;
    for (const payment of bill.paidOutside ?? []) {
      if (payment.date < period.from || payment.date > period.to) continue;
      const amount = Math.abs(payment.amount);
      out.push({
        gross: shareOf(amount, bill.total, taxableGross(bill)),
        gst: shareOf(amount, bill.total, bill.tax),
        date: payment.date,
        label: `${bill.number} ${bill.contact}`.trim(),
      });
    }
  }
  return out;
}

/**
 * Sales paid for other than through a bank line, in a period, for Box 5.
 *
 * Cash taken at the counter, or a payment into a till or undeposited-funds
 * account: when the money is banked, its bank line moves it from that
 * account and carries no GST, so on the payments basis the sale's GST would
 * never be returned at all. Each payment counts when it was received, in
 * proportion to the tax the invoice carries. A debt written off received
 * nothing, and is left out.
 */
export function outsideSales(
  invoices: readonly Invoice[],
  period: { from: IsoDate; to: IsoDate },
  include: (invoice: Invoice) => boolean = () => true,
): OtherPurchase[] {
  const out: OtherPurchase[] = [];
  for (const sale of invoices) {
    if (sale.kind !== "sales" || !isPosted(sale) || !include(sale)) continue;
    const zero = zeroRatedGross(sale);
    if ((sale.tax === 0 && zero === 0) || sale.total === 0) continue;
    for (const payment of sale.paidOutside ?? []) {
      if (payment.writeOff === true) continue;
      if (payment.date < period.from || payment.date > period.to) continue;
      const amount = Math.abs(payment.amount);
      const zeroPart = shareOf(amount, Math.abs(sale.total), zero);
      out.push({
        // Against the size of the sale, so a refund on a credit note comes off.
        // The zero-rated part is in Box 5 with the rest, and in Box 6.
        gross: (shareOf(amount, Math.abs(sale.total), taxableGross(sale)) + zeroPart) as Cents,
        gst: shareOf(amount, Math.abs(sale.total), sale.tax),
        ...(zeroPart !== 0 ? { zeroRated: zeroPart } : {}),
        date: payment.date,
        label: `${sale.number} ${sale.contact}`.trim(),
      });
    }
  }
  return out;
}


/**
 * The journals for a document's payments made outside the bank lines.
 *
 * A bill paid by a shareholder:
 *
 *     Dr  800 Accounts Payable             115.00   INPUT2
 *     Cr  881 Shareholder current account  115.00   NONE
 *
 * The tag and base ride on the payables line, exactly as they do when a bank
 * line settles a bill, so a payments-basis return finds the tax where it fell
 * due. The cost is not touched: it was booked when the bill was approved.
 */
export function outsidePaymentJournals(
  invoice: Invoice,
  options: {
    /** The receivable or payable the document sits in. */
    control: { code: string; name: string };
    resolveAccount?: (code: string) => { code: string; name: string };
    /** The GST account the document's tax sits in, for a bad debt's GST to come back out of. */
    gst?: { code: string; name: string };
  },
): PostedJournal[] {
  if (!isPosted(invoice)) return [];
  const resolve = options.resolveAccount ?? ((code: string) => ({ code, name: code }));
  const purchase = invoice.kind === "purchase";
  // Tagged and divided as a bank line settling the document is (post-ledger):
  // by the rate of its taxed lines, on the share of it that carries tax. Read
  // off the first line alone, a payment of an invoice starting with a no-GST
  // line returned no GST at all, and one starting with a taxed line returned
  // GST on all of it.
  const taxType = taxTypeFromRate(invoice.lines.find((l) => l.tax !== 0)?.taxType ?? invoice.lines[0]?.taxType ?? "", invoice.kind);
  const shares = invoiceTaxShares(invoice);
  return (invoice.paidOutside ?? []).map((payment, index) => {
    if (payment.writeOff === true && !purchase) return writtenOff(invoice, payment, index, resolve, options);
    const amount = Math.abs(payment.amount);
    // Signed as a bank line would be: money out of the business is negative. A
    // credit, a refund to a customer or a refund from a supplier, goes the other
    // way from the document it settles.
    const moved = (purchase ? -amount : amount) * (invoice.total < 0 ? -1 : 1);
    const from = resolve(payment.accountCode);
    const lines: PostedLine[] = [
      ...settlementLines(moved, shares, taxType, options.control, invoice.number),
      {
        accountCode: from.code,
        accountName: from.name,
        amount: moved,
        taxType: "NONE",
        description: payment.note ?? `${invoice.number} ${invoice.contact}`.trim(),
      },
    ];
    const paid: PostedJournal = {
      transactionId: `${invoice.number}:paid:${index + 1}`,
      document: documentKey(invoice),
      date: payment.date,
      narration: `${invoice.number} ${invoice.contact} paid${payment.note ? `: ${payment.note}` : ""}`,
      lines,
      source: purchase ? "bill" : "invoice",
      taxBasis: "payments",
    };
    const back = depositGstBack(invoice, payment, index, from, options.gst);
    return back === null ? [paid] : [paid, back];
  }).flat();
}

/**
 * The GST in a customer's deposit, handed back when the deposit pays an
 * invoice.
 *
 * The deposit's bank line returned that GST when the money came in, and the
 * invoice returns the GST on the whole sale -- when issued on the invoice
 * basis, and as it is paid (this payment included) on the payments basis. The
 * part already returned comes off, on either basis:
 *
 *     Dr  820 GST                         150.00   OUTPUT2
 *     Cr  Customer deposits               150.00   OUTPUT2  (base -1,150.00)
 *
 * The deposits account held the deposit less its GST and the payment took
 * all of it, GST included, out; this puts the GST part back, so the account
 * ends at nothing and the GST account at the invoice's GST alone.
 */
function depositGstBack(
  invoice: Invoice,
  payment: NonNullable<Invoice["paidOutside"]>[number],
  index: number,
  from: { code: string; name: string },
  gst: { code: string; name: string } | undefined,
): PostedJournal | null {
  const tax = payment.depositTax ?? 0;
  if (payment.deposit === undefined || tax === 0 || payment.writeOff === true || invoice.kind !== "sales") return null;
  const account = gst ?? { code: "820", name: "GST" };
  return {
    transactionId: `${invoice.number}:paid:${index + 1}:deposit-gst`,
    document: documentKey(invoice),
    date: payment.date,
    narration: `${invoice.number} ${invoice.contact}: GST on the deposit, returned when it was received`,
    lines: [
      {
        accountCode: account.code,
        accountName: account.name,
        amount: tax,
        taxType: "OUTPUT2",
        description: `GST on the deposit used on ${invoice.number}`,
      },
      {
        accountCode: from.code,
        accountName: from.name,
        amount: -tax as Cents,
        taxType: "OUTPUT2",
        taxBase: -Math.abs(payment.amount) as Cents,
        description: `GST on the deposit used on ${invoice.number}`,
      },
    ],
    source: "invoice",
    taxBasis: "both",
  };
}

/**
 * The GST return's side of `depositGstBack`, for the return worked from bank
 * lines and documents: the GST of each deposit used in the period comes off
 * Box 5 and the tax, on either basis.
 */
export function depositGstReturned(
  invoices: readonly Invoice[],
  period: { from: IsoDate; to: IsoDate },
  include: (invoice: Invoice) => boolean = () => true,
): OtherPurchase[] {
  const out: OtherPurchase[] = [];
  for (const sale of invoices) {
    if (sale.kind !== "sales" || !isPosted(sale) || !include(sale)) continue;
    for (const payment of sale.paidOutside ?? []) {
      const tax = payment.depositTax ?? 0;
      if (payment.deposit === undefined || tax === 0 || payment.writeOff === true) continue;
      if (payment.date < period.from || payment.date > period.to) continue;
      out.push({
        gross: -Math.abs(payment.amount) as Cents,
        gst: -tax as Cents,
        date: payment.date,
        label: `${sale.number} ${sale.contact}: GST on the deposit used`.trim(),
      });
    }
  }
  return out;
}

/**
 * A customer's debt written off as bad:
 *
 *     Dr  Bad debts                        100.00   NONE
 *     Dr  820 GST                           15.00   BADDEBT
 *     Cr  610 Accounts Receivable          115.00   NONE
 *
 * The GST in the part written off goes back out of the GST account, and on
 * the invoice basis it is claimed on the return as a credit adjustment; on
 * the payments basis it was never returned, so the journal counts on the
 * invoice basis only. Nothing is received, so nothing reaches Box 5.
 */
function writtenOff(
  invoice: Invoice,
  payment: NonNullable<Invoice["paidOutside"]>[number],
  index: number,
  resolve: (code: string) => { code: string; name: string },
  options: { control: { code: string; name: string }; gst?: { code: string; name: string } },
): PostedJournal {
  const amount = Math.abs(payment.amount);
  const tax = options.gst === undefined ? 0 : shareOf(amount, invoice.total, invoice.tax);
  const to = resolve(payment.accountCode);
  const lines: PostedLine[] = [
    {
      accountCode: options.control.code,
      accountName: options.control.name,
      amount: -amount,
      taxType: "NONE",
      description: `Written off, ${invoice.number}`,
    },
    {
      accountCode: to.code,
      accountName: to.name,
      amount: amount - tax,
      taxType: "NONE",
      description: payment.note ?? `${invoice.number} ${invoice.contact} written off`.trim(),
    },
  ];
  if (tax !== 0 && options.gst !== undefined) {
    lines.push({
      accountCode: options.gst.code,
      accountName: options.gst.name,
      amount: tax,
      taxType: "BADDEBT",
      description: `GST in ${invoice.number} written off`,
    });
  }
  return {
    transactionId: `${invoice.number}:paid:${index + 1}`,
    document: documentKey(invoice),
    date: payment.date,
    narration: `${invoice.number} ${invoice.contact} written off as a bad debt`,
    lines,
    source: "invoice",
    taxBasis: "invoice",
  };
}

export interface BillWarning {
  field: "lines" | "tax" | "due" | "duplicate" | "total";
  message: string;
}

/**
 * What looks wrong with a bill before it is approved.
 *
 * Warnings, not refusals: a bill is what the supplier sent, and a supplier's
 * rounding is theirs to get wrong. But each of these is the kind of thing an
 * accountant checks first, and cheaper to see now than after the return.
 */
export function billWarnings(bill: Invoice, others: readonly Invoice[]): BillWarning[] {
  const out: BillWarning[] = [];
  if (bill.lines.length === 0 || bill.total === 0) {
    out.push({ field: "total", message: "The bill has no amount." });
  }
  const sum = bill.lines.reduce((s, l) => s + l.gross, 0);
  if (sum !== bill.total) {
    out.push({
      field: "lines",
      message: `The lines add to ${(sum / 100).toFixed(2)} but the total is ${(bill.total / 100).toFixed(2)}.`,
    });
  }
  for (const line of bill.lines) {
    if (!/15%/.test(line.taxType) || line.gross === 0) continue;
    const expected = gstContent(line.gross);
    if (Math.abs(line.tax - expected) > 1) {
      out.push({
        field: "tax",
        message:
          `"${line.description || "A line"}" has GST of ${(line.tax / 100).toFixed(2)}; ` +
          `3/23 of ${(line.gross / 100).toFixed(2)} is ${(expected / 100).toFixed(2)}.`,
      });
    }
  }
  if (bill.due !== null && bill.due < bill.issued) {
    out.push({ field: "due", message: "The due date is before the bill date." });
  }
  const reference = bill.reference.trim().toLowerCase();
  const contact = bill.contact.trim().toLowerCase();
  if (reference !== "" && contact !== "") {
    const twin = others.find(
      (o) =>
        o !== bill &&
        o.number !== bill.number &&
        o.kind === bill.kind &&
        o.status.trim().toLowerCase() !== "voided" &&
        o.contact.trim().toLowerCase() === contact &&
        o.reference.trim().toLowerCase() === reference,
    );
    if (twin !== undefined) {
      out.push({
        field: "duplicate",
        message: `${twin.number} is already ${bill.contact}'s ${bill.reference}: this may be the same bill twice.`,
      });
    }
  }
  return out;
}
