import type { Cents } from "./money.js";
import type { IsoDate } from "./dates.js";
import type { DocumentKey } from "./document-key.js";
import type { Invoice, InvoiceLine } from "./invoices.js";

/**
 * Purchase Orders (PO -> Bill workflow & 2/3-way variance matching).
 *
 * A purchase order is an operational commitment (non-posting) until converted
 * into an approved supplier bill. `matchPoToBill()` checks ordered vs billed
 * quantities and totals line-by-line before approval.
 */

export type PurchaseOrderStatus = "Draft" | "Sent" | "Approved" | "Billed" | "Cancelled";

export interface PurchaseOrderLine {
  description: string;
  accountCode: string;
  taxType: string;
  quantity: number;
  unitPrice: Cents;
  net: Cents;
  tax: Cents;
  gross: Cents;
  itemCode?: string;
  className?: string;
  jobId?: string;
}

export interface PurchaseOrder {
  number: string;
  supplier: string;
  reference: string;
  issued: IsoDate;
  deliveryDate: IsoDate | null;
  currency?: string;
  status: PurchaseOrderStatus;
  lines: PurchaseOrderLine[];
  total: Cents;
  tax: Cents;
  billedDocument?: DocumentKey;
  note?: string;
  /** The entity the order is for, in books with several: its bill is that entity's. */
  entityId?: string;
}

/** Next sequential PO number (PO-0001, PO-0002, ...). */
export function nextPoNumber(existing: readonly Pick<PurchaseOrder, "number">[], prefix = "PO-"): string {
  let max = 0;
  for (const po of existing) {
    const m = /(\d+)$/.exec(po.number.trim());
    if (m !== null) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}${String(max + 1).padStart(4, "0")}`;
}

/** Convert an Approved or Sent Purchase Order into a Draft supplier Bill. */
export function convertPoToBill(
  po: PurchaseOrder,
  options: { billNumber: string; issued: IsoDate; due?: IsoDate | null },
): Invoice {
  if (po.status === "Cancelled") {
    throw new Error(`Cannot convert cancelled purchase order ${po.number} to a bill.`);
  }
  const lines: InvoiceLine[] = po.lines.map((l) => ({
    description: l.description,
    accountCode: l.accountCode,
    taxType: l.taxType,
    net: l.net,
    tax: l.tax,
    gross: l.gross,
    quantity: l.quantity,
    ...(l.itemCode !== undefined ? { itemCode: l.itemCode } : {}),
    ...(l.className !== undefined ? { className: l.className } : {}),
    ...(l.jobId !== undefined ? { jobId: l.jobId } : {}),
  }));
  return {
    number: options.billNumber,
    kind: "purchase",
    contact: po.supplier,
    reference: po.reference || po.number,
    issued: options.issued,
    due: options.due ?? po.deliveryDate,
    total: po.total,
    tax: po.tax,
    paid: 0 as Cents,
    outstanding: po.total,
    status: "Draft",
    currency: po.currency ?? "NZD",
    lines,
  };
}

export interface PoBillLineVariance {
  lineIndex: number;
  description: string;
  orderedQty: number;
  billedQty: number;
  orderedGross: Cents;
  billedGross: Cents;
  variance: Cents;
}

export interface PoBillMatchResult {
  matched: boolean;
  orderedTotal: Cents;
  billedTotal: Cents;
  totalVariance: Cents;
  lineVariances: PoBillLineVariance[];
}

/**
 * Compare a Purchase Order against a supplier Bill (line-by-line qty & gross
 * check) before approving the bill for payment.
 */
export function matchPoToBill(po: PurchaseOrder, bill: Invoice): PoBillMatchResult {
  const maxLines = Math.max(po.lines.length, bill.lines.length);
  const lineVariances: PoBillLineVariance[] = [];
  for (let i = 0; i < maxLines; i++) {
    const p = po.lines[i];
    const b = bill.lines[i];
    const orderedQty = p?.quantity ?? 0;
    const billedQty = b?.quantity ?? (b !== undefined ? 1 : 0);
    const orderedGross = p?.gross ?? (0 as Cents);
    const billedGross = b?.gross ?? (0 as Cents);
    const variance = (billedGross - orderedGross) as Cents;
    if (orderedQty !== billedQty || variance !== 0) {
      lineVariances.push({
        lineIndex: i,
        description: b?.description ?? p?.description ?? `Line ${i + 1}`,
        orderedQty,
        billedQty,
        orderedGross,
        billedGross,
        variance,
      });
    }
  }
  const totalVariance = (bill.total - po.total) as Cents;
  return {
    matched: totalVariance === 0 && lineVariances.length === 0,
    orderedTotal: po.total,
    billedTotal: bill.total,
    totalVariance,
    lineVariances,
  };
}
