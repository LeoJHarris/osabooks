import type { Cents } from "./money.js";
import type { Overrides, TransactionOverride } from "./overrides.js";
import type { Transaction } from "./types.js";
import { splitByTaxShares } from "./posting.js";

/**
 * What a payment settling an invoice or bill is, for the GST return.
 *
 * On the payments basis a sale counts for GST when the money arrives, and a
 * purchase when it is paid. A receipt matched to an invoice is coded to
 * Accounts Receivable -- which is where the money goes -- and that account
 * carries no GST, so the return read it as out of scope and the sale never
 * reached Box 5. On one set of books every invoice receipt of two periods was
 * missing from the return. The ledger had them right all along; its settling
 * entries carry the invoice's tax.
 *
 * So the invoice decides, as it does in the ledger: the side from its kind,
 * and the treatment from its lines. A payment on an invoice that is partly
 * taxed is divided in the same proportion, so the zero-rated or exempt part
 * of it does not have 3/23 taken out of it.
 */
export interface Settlement {
  side: "sales" | "purchases";
  /** The part of the document's total that carries GST, 0 to 1. */
  taxable: number;
  /** Of a sale, the part that is zero-rated, 0 to 1: Box 5 and Box 6, with no GST. */
  zeroRated?: number;
  /** The document's number, for saying why. */
  number: string;
}

export function settledGst(
  transactions: readonly Transaction[],
  overrides: Overrides,
  settles: (id: string) => Settlement | undefined,
): { transactions: Transaction[]; overrides: Overrides } {
  const out: Transaction[] = [];
  const next: Record<string, TransactionOverride> = { ...overrides };
  const mark = (id: string, taxed: boolean | "zero-rated", s: Settlement): void => {
    next[id] = {
      ...(next[id] ?? {}),
      treatment: taxed === "zero-rated" ? "zero-rated" : taxed ? "standard" : "exempt",
      side: taxed === false ? "none" : s.side,
      note: `settles ${s.number}`,
    };
  };
  for (const t of transactions) {
    const s = settles(t.id);
    if (s === undefined) {
      out.push(t);
      continue;
    }
    const zero = s.side === "sales" ? (s.zeroRated ?? 0) : 0;
    if (s.taxable >= 0.9999) {
      mark(t.id, true, s);
      out.push(t);
    } else if (zero >= 0.9999) {
      mark(t.id, "zero-rated", s);
      out.push(t);
    } else if (s.taxable <= 0.0001 && zero <= 0.0001) {
      mark(t.id, false, s);
      out.push(t);
    } else {
      // Partly taxed: each share as a line of its own -- the taxed part, the
      // zero-rated part, and the rest -- adding to the payment.
      const parts = splitByTaxShares(t.amount, { taxable: s.taxable, zeroRated: zero });
      const pieces: [string, Cents, boolean | "zero-rated"][] = [
        ["taxed", parts.taxed, true],
        ["zero", parts.zeroRated, "zero-rated"],
        ["untaxed", parts.rest, false],
      ];
      for (const [suffix, amount, how] of pieces) {
        if (amount === 0) continue;
        const piece = { ...t, id: `${t.id}#${suffix}`, amount };
        mark(piece.id, how, s);
        out.push(piece);
      }
    }
  }
  return { transactions: out, overrides: next };
}
