import type { Cents } from "./money.js";
import type { IsoDate } from "./dates.js";
import type { TaxType } from "./posting.js";
import type { Invoice, OutsidePayment } from "./invoices.js";
import { isPosted } from "./invoices.js";
import { taxWithin } from "./sales-tax.js";

/**
 * Customer deposits: money a customer pays before there is an invoice for it.
 *
 * A deposit is not a document of its own and posts nothing of its own. It is
 * the two things the books already know how to post:
 *
 *   1. Received: the bank line it arrived on, coded to a customer-deposits
 *      liability account, with GST where the deposit carries it. GST falls due
 *      when a deposit is received (the time of supply is the earlier of the
 *      invoice and any payment), so it is returned then, on either basis.
 *
 *         Dr  Bank                    1,150.00
 *         Cr  Customer deposits       1,000.00   OUTPUT2
 *         Cr  GST                       150.00   OUTPUT2
 *
 *   2. Used: a payment of the invoice made outside the bank lines
 *      (`Invoice.paidOutside`), from the deposits account. That is what makes
 *      the invoice paid -- its balance, statements, aged receivables and the
 *      customer's account all read `paidOutside` -- and its journal clears the
 *      receivable the invoice is in. The GST in the part used was returned when
 *      the deposit came in and is returned again by the invoice, so the
 *      journal hands it back (`depositPaymentJournal` in bills.ts).
 *
 * Before, a deposit posted journals of its own: the bank side as a hand
 * journal, the receivable as a fixed "610" and GST as a fixed "820". The
 * invoice never heard about it and still read as owing, the cash was counted
 * a second time once its bank line was coded, and in books whose accounts
 * were numbered otherwise all three went to accounts the chart did not hold.
 */
export interface CustomerPrepayment {
  id: string;
  /** The day the money arrived: its bank line's date. */
  date: IsoDate;
  contact: string;
  reference: string;
  currency?: string;
  /** What the customer paid, GST included. */
  gross: Cents;
  /** The GST in it, returned when it was received (0 when it carries none). */
  tax: Cents;
  /** `gross` less `tax`: what the deposits account holds for it. */
  net: Cents;
  taxType: TaxType;
  /** The bank account the money arrived in. */
  bankAccount: string;
  /**
   * The bank line it arrived on. That line, coded to `liabilityAccount`, is
   * the deposit's posting. Missing only on a deposit recorded before deposits
   * were tied to their bank line, which can be removed but not used.
   */
  transactionId?: string;
  /** The customer-deposits liability account the bank line is coded to. */
  liabilityAccount?: string;
  /** Kept from the first version only; what was used is read from the invoices. */
  applied?: unknown[];
}

/** One use of a deposit: an invoice and the payment on it. */
export interface DepositUse {
  invoice: Invoice;
  payment: OutsidePayment;
}

/**
 * Every use of a deposit, from the invoices it paid. Only invoices in the
 * books count: a voided invoice gives its part of the deposit back.
 */
export function depositUses(prepayment: Pick<CustomerPrepayment, "id">, invoices: readonly Invoice[]): DepositUse[] {
  const out: DepositUse[] = [];
  for (const invoice of invoices) {
    if (!isPosted(invoice)) continue;
    for (const payment of invoice.paidOutside ?? []) {
      if (payment.deposit === prepayment.id) out.push({ invoice, payment });
    }
  }
  return out;
}

/** What is left of a deposit to use, GST included. */
export function prepaymentRemaining(prepayment: CustomerPrepayment, invoices: readonly Invoice[]): Cents {
  const used = depositUses(prepayment, invoices).reduce((sum, u) => sum + Math.abs(u.payment.amount), 0);
  return Math.max(0, prepayment.gross - used) as Cents;
}

/** Deposits with something left to use, as at a date when one is given. */
export function unappliedPrepayments(
  list: readonly CustomerPrepayment[],
  invoices: readonly Invoice[],
  asAt?: IsoDate,
): { prepayment: CustomerPrepayment; remaining: Cents }[] {
  const out: { prepayment: CustomerPrepayment; remaining: Cents }[] = [];
  for (const p of list) {
    if (p.transactionId === undefined) continue;
    if (asAt !== undefined && p.date > asAt) continue;
    const used = depositUses(p, invoices)
      .filter((u) => asAt === undefined || u.payment.date <= asAt)
      .reduce((sum, u) => sum + Math.abs(u.payment.amount), 0);
    const remaining = Math.max(0, p.gross - used) as Cents;
    if (remaining > 0) out.push({ prepayment: p, remaining });
  }
  return out;
}

/** The GST in a deposit of this size, as its bank line posts it. */
export function depositTax(gross: Cents, taxable: boolean): Cents {
  return (taxable ? taxWithin(gross) : 0) as Cents;
}

/**
 * The payment that uses part of a deposit on an invoice: `amount`, GST
 * included, capped at what the deposit has left and what the invoice owes.
 *
 * The GST it carries is the deposit's in proportion, and the last use takes
 * whatever is left of it, so the uses' GST adds to exactly the deposit's.
 */
export function depositPayment(
  prepayment: CustomerPrepayment,
  invoices: readonly Invoice[],
  options: { amount: Cents; owing: Cents; date: IsoDate; accountCode: string },
): OutsidePayment {
  if (prepayment.transactionId === undefined) {
    throw new Error("This deposit was recorded before deposits were tied to their bank line. Remove it and record it again.");
  }
  const uses = depositUses(prepayment, invoices);
  const usedGross = uses.reduce((sum, u) => sum + Math.abs(u.payment.amount), 0);
  const usedTax = uses.reduce((sum, u) => sum + (u.payment.depositTax ?? 0), 0);
  const left = prepayment.gross - usedGross;
  const amount = Math.min(options.amount, left, options.owing);
  if (amount <= 0) throw new Error("Nothing of the deposit, or nothing on the invoice, is left to use.");
  if (options.date < prepayment.date) {
    throw new Error(`A deposit received on ${prepayment.date} cannot pay anything before then.`);
  }
  const tax =
    prepayment.tax === 0
      ? 0
      : amount === left
        ? prepayment.tax - usedTax
        : Math.round((prepayment.tax * amount) / prepayment.gross);
  return {
    date: options.date,
    amount: amount as Cents,
    accountCode: options.accountCode,
    note: `Deposit${prepayment.reference ? ` ${prepayment.reference}` : ""} received ${prepayment.date}`,
    deposit: prepayment.id,
    depositTax: tax as Cents,
  };
}
