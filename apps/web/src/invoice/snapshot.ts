/**
 * Structured, frozen snapshot of a single invoice or quote shared via a public
 * online link (/invoice/#<token>). Only the fields needed for the customer view
 * are included — never any other ledger or book data.
 */

export interface SharedInvoiceLine {
  description: string;
  quantity?: string;
  unitPrice?: string;
  taxLabel?: string;
  amount: string;
}

export interface SharedInvoiceSnapshot {
  version: 1;
  title: string;
  number: string;
  reference: string;
  issued: string;
  due: string | null;
  dueLabel: string;
  currency: string;
  supplier: {
    name: string;
    taxNumberLabel?: string;
    taxNumber?: string;
    nzbn?: string;
    address?: string;
    email?: string;
    phone?: string;
    payTo?: string;
    logoDataUrl?: string;
    accentColor?: string;
  };
  customer: {
    name: string;
    email?: string;
    address?: string;
  };
  lines: SharedInvoiceLine[];
  subtotal: string;
  taxLabel: string;
  taxTotal: string;
  total: string;
  paid: string;
  amountDue: string;
  message: string;
  isPaid: boolean;
  isQuote: boolean;
}

export function onlineInvoiceUrl(origin: string, token: string): string {
  const base = origin.replace(/\/+$/, "");
  return `${base}/invoice/#${token}`;
}

export function extractTokenFromHash(hash: string): string | null {
  const cleaned = hash.replace(/^#/, "").trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(cleaned) ? cleaned : null;
}

export function isSafeLogoDataUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(url);
}

export function isSafePayUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}
