import type { Cents } from "./money.js";
import type { IsoDate } from "./dates.js";
import type { DocumentKey } from "./document-key.js";
import type { PostedJournal, PostedLine, TaxType } from "./posting.js";
import { isGstControlCode } from "./posting.js";

/**
 * Customer prepayments / unearned revenue (deposits received before invoicing).
 *
 * On NZ invoice basis, taking a deposit triggers a GST time-of-supply event on
 * receipt. This module models the full lifecycle:
 *   1. Receive Prepayment: Dr Bank (gross), Cr Customer Deposits / Unearned Revenue (net), Cr GST (tax)
 *   2. Apply to Invoice:   Dr Customer Deposits (applied), Cr Accounts Receivable (applied)
 *      (zero double-counting of GST, with exact remaining-balance tracking)
 */

export interface PrepaymentAllocation {
  id: string;
  date: IsoDate;
  document: DocumentKey;
  invoiceNumber: string;
  /** Amount applied to the invoice (in minor-unit cents, positive). */
  amount: Cents;
}

export interface CustomerPrepayment {
  id: string;
  date: IsoDate;
  contact: string;
  reference: string;
  currency?: string;
  /** Gross cash received (net + tax). */
  gross: Cents;
  /** GST component recognised on receipt (0 for exempt/zero-rated/unregistered). */
  tax: Cents;
  /** Net unearned revenue liability (gross - tax). */
  net: Cents;
  taxType: TaxType;
  /** Bank account ID receiving the deposit. */
  bankAccount: string;
  /** Liability account code (defaults to "810" Customer Deposits / Unearned Revenue). */
  liabilityAccount?: string;
  applied: PrepaymentAllocation[];
}

export function prepaymentRemaining(prepayment: CustomerPrepayment): Cents {
  const used = prepayment.applied.reduce((sum, a) => sum + a.amount, 0);
  return Math.max(0, prepayment.net - used) as Cents;
}

export function unappliedPrepayments(
  list: readonly CustomerPrepayment[],
  asAt?: IsoDate,
): { prepayment: CustomerPrepayment; remaining: Cents }[] {
  const out: { prepayment: CustomerPrepayment; remaining: Cents }[] = [];
  for (const p of list) {
    if (asAt !== undefined && p.date > asAt) continue;
    const used = p.applied
      .filter((a) => asAt === undefined || a.date <= asAt)
      .reduce((sum, a) => sum + a.amount, 0);
    const remaining = Math.max(0, p.net - used) as Cents;
    if (remaining > 0) out.push({ prepayment: p, remaining });
  }
  return out;
}

/**
 * Post the receipt of a customer deposit / prepayment.
 * Dr Bank (gross), Cr Unearned Revenue (net), Cr GST (tax, if > 0).
 */
export function prepaymentReceiptJournal(
  prepayment: CustomerPrepayment,
  options: {
    bankName?: string;
    liabilityAccount?: { code: string; name: string };
    gstAccount?: { code: string; name: string };
  } = {},
): PostedJournal {
  if (prepayment.gross <= 0) throw new Error("Prepayment gross must be positive.");
  if (prepayment.net + prepayment.tax !== prepayment.gross) {
    throw new Error("Prepayment net + tax must equal gross.");
  }
  const liability = options.liabilityAccount ?? {
    code: prepayment.liabilityAccount ?? "810",
    name: "Customer Deposits (Unearned Revenue)",
  };
  const gst = options.gstAccount ?? { code: "820", name: "GST" };
  const lines: PostedLine[] = [
    {
      accountCode: prepayment.bankAccount,
      accountName: options.bankName ?? prepayment.bankAccount,
      amount: prepayment.gross,
      taxType: "NONE",
      description: `Deposit from ${prepayment.contact}`,
    },
    {
      accountCode: liability.code,
      accountName: liability.name,
      amount: (-prepayment.net) as Cents,
      taxType: prepayment.taxType,
      ...(prepayment.taxType !== "NONE" ? { taxBase: (-prepayment.gross) as Cents } : {}),
      description: prepayment.reference || `Customer deposit — ${prepayment.contact}`,
    },
    ...(prepayment.tax !== 0
      ? [
          {
            accountCode: gst.code,
            accountName: gst.name,
            amount: (-prepayment.tax) as Cents,
            taxType: "NONE" as const,
            description: `GST on deposit — ${prepayment.contact}`,
          },
        ]
      : []),
  ];
  return {
    transactionId: `prepay:${prepayment.id}`,
    date: prepayment.date,
    narration: `Customer prepayment — ${prepayment.contact}${prepayment.reference ? ` (${prepayment.reference})` : ""}`,
    lines,
    source: "manual",
    taxBasis: "both",
  };
}

/**
 * Apply part or all of an unapplied customer prepayment to a sales invoice.
 * Dr Unearned Revenue (applied), Cr Accounts Receivable (applied).
 */
export function prepaymentApplyJournal(
  prepayment: CustomerPrepayment,
  allocation: PrepaymentAllocation,
  options: {
    liabilityAccount?: { code: string; name: string };
    arAccount?: { code: string; name: string };
  } = {},
): PostedJournal {
  if (allocation.amount <= 0) throw new Error("Prepayment allocation amount must be positive.");
  if (allocation.date < prepayment.date) {
    throw new Error(`Allocation date (${allocation.date}) cannot be before deposit date (${prepayment.date}).`);
  }
  const alreadyUsed = prepayment.applied
    .filter((a) => a.id !== allocation.id)
    .reduce((sum, a) => sum + a.amount, 0);
  if (alreadyUsed + allocation.amount > prepayment.net) {
    throw new Error("Allocation exceeds remaining unapplied prepayment balance.");
  }

  const liability = options.liabilityAccount ?? {
    code: prepayment.liabilityAccount ?? "810",
    name: "Customer Deposits (Unearned Revenue)",
  };
  const ar = options.arAccount ?? { code: "610", name: "Accounts Receivable" };

  return {
    transactionId: `prepay:apply:${prepayment.id}:${allocation.id}`,
    date: allocation.date,
    narration: `Apply deposit to ${allocation.invoiceNumber} — ${prepayment.contact}`,
    lines: [
      {
        accountCode: liability.code,
        accountName: liability.name,
        amount: allocation.amount,
        taxType: "NONE",
        description: `Applied to ${allocation.invoiceNumber}`,
      },
      {
        accountCode: ar.code,
        accountName: ar.name,
        amount: (-allocation.amount) as Cents,
        taxType: "NONE",
        description: `Prepayment applied — ${prepayment.contact}`,
      },
    ],
    source: "manual",
    taxBasis: "both",
    document: allocation.document,
  };
}

export function isPrepaymentGstLine(line: Pick<PostedLine, "accountCode">): boolean {
  return isGstControlCode(line.accountCode);
}
