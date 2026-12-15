/**
 * Pure receipt-scan helpers:
 *
 *  1. Build a compact JSON extraction prompt for a receipt photo or PDF.
 *  2. Parse and validate the AI model's response into integer `Cents` and ISO
 *     `YYYY-MM-DD` date.
 *  3. Match the scanned receipt against existing bank transactions (same
 *     amount within +/- 5 days) so the user can attach it to the bank line or
 *     record it as a personal-card / expense-claim purchase instead of
 *     double-counting.
 *  4. Offer plain-English food/drink entertainment choices where the
 *     jurisdiction applies half-deductible entertainment rules (e.g. NZ).
 */
import type { Account } from "./chart.js";
import { daysBetween, parseDate, type IsoDate } from "./dates.js";
import { JURISDICTIONS, type JurisdictionId } from "./jurisdiction.js";
import { parseAmount, type Cents } from "./money.js";
import type { Transaction } from "./types.js";

export interface ScannedReceipt {
  supplier: string;
  date: IsoDate | null;
  /** Tax-inclusive total in integer cents. */
  totalCents: Cents;
  /** Tax amount in integer cents when printed on the receipt, else null. */
  gstCents: Cents | null;
  currency: string;
  description: string;
  /** Suggested account code from the user's chart when recognised. */
  suggestedAccountCode: string;
  /** True when the receipt is food, coffee, restaurant, bar, or catering. */
  isFoodOrDrink: boolean;
}

export interface ReceiptBankMatch {
  transaction: Transaction;
  daysApart: number;
  nameMatched: boolean;
}

export type EntertainmentTreatment = "full-100" | "half-50" | "private-0";

export interface EntertainmentChoice {
  id: EntertainmentTreatment;
  label: string;
  detail: string;
  deductiblePercent: 100 | 50 | 0;
  taxType: string;
}

const FOOD_DRINK_CUE =
  /\b(cafe|coffee|espresso|bakery|restaurant|bistro|bar\b|pub\b|tavern|pizza|sushi|burger|kitchen|dining|catering|lunch|dinner|breakfast|eatery|roastery|takeaway|uber\s*eats|doordash|menulog|deli|bakery)\b/i;

/** Build the structured JSON extraction prompt sent alongside a receipt image/PDF. */
export function receiptExtractionPrompt(
  chart: readonly Account[],
  jurisdiction: JurisdictionId = "nz",
): string {
  const j = JURISDICTIONS[jurisdiction];
  const taxName = j.salesTax?.name ?? "sales tax";
  const expenseAccounts = chart
    .filter((a) => /expense|cost|asset|equity|drawings|shareholder/i.test(a.type))
    .slice(0, 60)
    .map((a) => `${a.code} ${a.name}`)
    .join(", ");

  return [
    `Read this receipt image or PDF and return ONLY a single JSON object (no markdown fences, no commentary) with these exact keys:`,
    `{`,
    `  "supplier": "merchant or business name",`,
    `  "date": "YYYY-MM-DD or empty string if unreadable",`,
    `  "total": "tax-inclusive total as a decimal string like 45.50",`,
    `  "gst": "${taxName} amount as a decimal string if printed on the receipt, else empty string",`,
    `  "currency": "${j.currency}",`,
    `  "description": "short summary of what was bought (max 80 chars)",`,
    `  "suggestedAccountCode": "best matching account code from the chart below, or empty string",`,
    `  "isFoodOrDrink": true or false (true if food, coffee, meals, drinks, restaurant, bar, or catering)`,
    `}`,
    expenseAccounts ? `Chart of accounts (codes): ${expenseAccounts}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Parse and validate the JSON returned by the AI model. Returns null if unreadable. */
export function parseReceiptExtraction(
  rawText: string,
  defaultCurrency = "NZD",
  dayFirst = true,
): ScannedReceipt | null {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }

  const totalRaw = parsed["total"];
  const totalCents =
    typeof totalRaw === "number"
      ? Math.round(totalRaw * 100)
      : parseAmount(String(totalRaw ?? ""));
  if (totalCents === null || totalCents <= 0) return null;

  const gstRaw = parsed["gst"];
  let gstCents: Cents | null = null;
  if (typeof gstRaw === "number" && Number.isFinite(gstRaw) && gstRaw >= 0) {
    gstCents = Math.round(gstRaw * 100);
  } else if (typeof gstRaw === "string" && gstRaw.trim() !== "") {
    const p = parseAmount(gstRaw);
    if (p !== null && p >= 0) gstCents = p;
  }

  const supplier = String(parsed["supplier"] ?? "").trim();
  const description = String(parsed["description"] ?? "").trim();
  const currency = String(parsed["currency"] ?? defaultCurrency).trim().toUpperCase() || defaultCurrency;
  const dateStr = String(parsed["date"] ?? "").trim();
  const date = dateStr === "" ? null : parseDate(dateStr, { dayFirst });
  const suggestedAccountCode = String(parsed["suggestedAccountCode"] ?? "").trim();
  const isFoodOrDrink =
    parsed["isFoodOrDrink"] === true ||
    FOOD_DRINK_CUE.test(`${supplier} ${description}`);

  return {
    supplier,
    date,
    totalCents,
    gstCents,
    currency,
    description,
    suggestedAccountCode,
    isFoodOrDrink,
  };
}

/**
 * Find bank transactions that likely correspond to this receipt (exact amount
 * outflow within `maxDays` of the receipt date, or any date when receipt date
 * could not be read).
 */
export function findReceiptBankMatches(
  receipt: ScannedReceipt,
  transactions: readonly Transaction[],
  maxDays = 5,
): ReceiptBankMatch[] {
  const supplierTokens = receipt.supplier
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3);

  const matches: ReceiptBankMatch[] = [];
  for (const tx of transactions) {
    if (tx.amount >= 0) continue; // only money out
    if (Math.abs(tx.amount) !== receipt.totalCents) continue;
    let daysApart = 0;
    if (receipt.date !== null) {
      daysApart = Math.abs(daysBetween(tx.date, receipt.date));
      if (daysApart > maxDays) continue;
    }
    const text = `${tx.otherParty} ${tx.particulars} ${tx.reference}`.toLowerCase();
    const nameMatched =
      supplierTokens.length > 0 && supplierTokens.some((tok) => text.includes(tok));
    matches.push({ transaction: tx, daysApart, nameMatched });
  }

  return matches.sort((a, b) => {
    if (a.nameMatched !== b.nameMatched) return a.nameMatched ? -1 : 1;
    return a.daysApart - b.daysApart;
  });
}

/** Plain-English food & drink deductibility choices for jurisdictions with 50% entertainment rules. */
export function entertainmentChoicesFor(jurisdiction: JurisdictionId = "nz"): EntertainmentChoice[] {
  const j = JURISDICTIONS[jurisdiction];
  if (j.entertainmentHalf === true) {
    return [
      {
        id: "full-100",
        label: "100% deductible (office coffee, light refreshments, or travel meal away from home)",
        detail: "Full expense and full 15% GST claimable.",
        deductiblePercent: 100,
        taxType: "15% GST on Expenses",
      },
      {
        id: "half-50",
        label: "50% deductible entertainment (client lunch, team dinner, or staff celebration)",
        detail: "Half deductible for income tax; half GST claimable under NZ entertainment rules.",
        deductiblePercent: 50,
        taxType: "15% GST on Expenses",
      },
      {
        id: "private-0",
        label: "0% private / personal meal (not a business expense)",
        detail: "Code to Drawings / Shareholder Current Account with No GST.",
        deductiblePercent: 0,
        taxType: "No GST",
      },
    ];
  }
  return [
    {
      id: "full-100",
      label: "100% business expense (travel meal or deductible staff refreshment)",
      detail: "Full expense claimable.",
      deductiblePercent: 100,
      taxType: j.salesTax ? `${Math.round(j.salesTax.rate * 100)}% ${j.salesTax.name} on Expenses` : "No GST",
    },
    {
      id: "private-0",
      label: "0% private / non-deductible",
      detail: "Code to Drawings / Owner account, not claimed as a business expense.",
      deductiblePercent: 0,
      taxType: "No GST",
    },
  ];
}
