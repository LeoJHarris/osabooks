/**
 * Plain-English sanity checks on a set of books — the everyday owner mistakes
 * that a balanced general ledger will happily accept without complaint.
 *
 * `book-problems.ts` catches structural GL faults (missing chart codes, unknown
 * account types, unbalanced journals). This module checks the business-logic
 * side:
 *
 *  1. Large purchases coded to an operating expense account instead of Fixed
 *     Assets (above the jurisdiction's low-value asset threshold, e.g. $1,000
 *     ex-GST in New Zealand).
 *  2. Matching opposite bank lines across two accounts where at least one side
 *     is coded to a Profit & Loss account instead of a transfer / balance-sheet
 *     account.
 *  3. Bank deposits from an owner/shareholder (or with shareholder/capital
 *     wording) coded to a Revenue/Sales account.
 *  4. Large unconfirmed bank lines still waiting to be coded or confirmed.
 *  5. GST registration threshold monitor for unregistered trading entities
 *     (rolling 12-month actuals and last-3-months x 4 projection against the
 *     jurisdiction's threshold, e.g. $60,000 in New Zealand).
 *
 * Pure and read-only: nothing here writes to the ledger or mutates any input.
 */
import { placeOfType } from "./account-types.js";
import type { Account } from "./chart.js";
import { daysBetween, type IsoDate } from "./dates.js";
import { accountEntityKey, type EntityModel } from "./entities.js";
import type { JurisdictionId } from "./jurisdiction.js";
import { formatAmount, type Cents } from "./money.js";
import type { PostedJournal } from "./posting.js";
import type { Transaction } from "./types.js";

export type BooksCheckKind =
  | "asset-as-expense"
  | "transfer-as-pl"
  | "owner-as-revenue"
  | "large-unconfirmed"
  | "gst-threshold";

export type BooksCheckSeverity = "warn" | "info";

export interface BooksCheckItem {
  /** Bank transaction id when linked to a bank line, so the UI can jump straight to it. */
  transactionId?: string;
  date: IsoDate;
  amount: Cents;
  accountCode?: string;
  accountName?: string;
  description: string;
}

export interface BooksCheckFinding {
  kind: BooksCheckKind;
  severity: BooksCheckSeverity;
  /** Short plain-English title for the banner / checklist row. */
  title: string;
  /** Plain-English explanation of why this was flagged and what to check. */
  detail: string;
  /** Total count of items (may exceed `items.length` when capped). */
  count: number;
  /** Up to 10 concrete examples to inspect. */
  items: BooksCheckItem[];
  /** Entity id for entity-scoped findings (such as GST threshold). */
  entityId?: string;
}

export interface GstThresholdStatus {
  entityId: string;
  entityName: string;
  /** Jurisdiction registration threshold in cents (e.g. 6,000,000 = $60,000 NZD). */
  threshold: Cents;
  /** Rolling 12-month taxable turnover ending on `asAt`. */
  last12Months: Cents;
  /** Annualised projection from the last 3 months ending on `asAt` (x 4). */
  projected12Months: Cents;
  /** Highest of actual and projected, as a percentage of threshold (rounded). */
  percent: number;
  status: "ok" | "approaching" | "over";
}

export interface BooksCheckOptions {
  chart: readonly Account[];
  journals: readonly PostedJournal[];
  transactions: readonly Transaction[];
  /** Set of bank transaction ids that are already confirmed/posted. */
  confirmedIds: ReadonlySet<string>;
  /** Map from bank transaction id to its coded account code (when coded directly). */
  codedAccountByTxId?: ReadonlyMap<string, string>;
  /** Entity model for owner names, GST registration, and entity-to-account mapping. */
  entities?: EntityModel;
  /** Optional single entity filter; when set, entity-scoped checks limit to it. */
  entityId?: string;
  /** Reference date (`YYYY-MM-DD`) for rolling 12-month and 3-month windows. */
  asAt: IsoDate;
  /** Jurisdiction id (defaults to `"nz"`). */
  jurisdiction?: JurisdictionId;
  /** Override low-value asset threshold in cents (ex-GST). */
  assetThreshold?: Cents;
  /** Override large unconfirmed line threshold in cents. */
  largeUnconfirmedThreshold?: Cents;
}

export interface BooksCheckResult {
  findings: BooksCheckFinding[];
  gstThresholds: GstThresholdStatus[];
}

const MAX_ITEMS = 10;

/** Low-value asset threshold (ex-GST) by jurisdiction, in cents. */
const ASSET_THRESHOLD_BY_JURISDICTION: Readonly<Record<JurisdictionId, Cents>> = {
  nz: 100_000, // $1,000 NZD ex-GST (IRD low-value asset threshold)
  au: 30_000,  // $300 AUD immediate deduction threshold (non-SBE)
  us: 250_000, // $2,500 USD de minimis safe harbor
  kr: 100_000, // 1,000,000 KRW (minor unit 1) — conservative fallback
  generic: 100_000,
};

/** Mandatory GST/VAT registration threshold by jurisdiction, in cents (null when N/A). */
const GST_THRESHOLD_BY_JURISDICTION: Readonly<Record<JurisdictionId, Cents | null>> = {
  nz: 6_000_000, // $60,000 NZD
  au: 7_500_000, // $75,000 AUD
  us: null,
  kr: null,
  generic: null,
};

/**
 * Operating expense names that are legitimately large and recurring, so
 * flagging them as possible fixed-asset purchases would only create noise.
 */
const RECURRING_EXPENSE_PATTERN =
  /\b(rent|lease|rates|body\s*corp|insurance|wages?|salar(?:y|ies)|payroll|kiwisaver|superannuation|acc\b|interest|depreciation|amortisation|amortization|income\s*tax|provisional\s*tax|subcontract|contractor|accounting|accountant|legal|audit|consulting|advisory|freight|shipping|postage|courier|advertising|marketing|electricity|power|gas|water|utilities|telephone|internet|software|subscription|saas|fuel|petrol|diesel|travel|accommodation|flights?|bank\s*fees?|merchant\s*fees?|commission|management\s*fee|repairs?\s*&\s*maintenance)\b/i;

/** Counterparty / narration cues that strongly suggest owner funds rather than customer sales. */
const OWNER_FUNDS_PATTERN =
  /\b(shareholder|owner\s*funds?|capital\s*introduced|funds?\s*introduced|director\s*loan|owner\s*contribution|drawings?\s*repaid)\b/i;

/** Subtract whole calendar months from an ISO date without touching Date/UTC. */
function subtractMonths(iso: IsoDate, months: number): IsoDate {
  const [yStr, mStr, dStr] = iso.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const totalMonths = y * 12 + (m - 1) - months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (totalMonths % 12 + 12) % 12 + 1;
  const maxDay = daysInMonth(targetYear, targetMonth);
  const targetDay = Math.min(d, maxDay);
  return `${String(targetYear).padStart(4, "0")}-${String(targetMonth).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}`;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function describeTx(tx: Transaction): string {
  const parts = [tx.otherParty, tx.particulars, tx.reference].map((s) => s.trim()).filter((s) => s !== "");
  return parts.length > 0 ? parts.join(" · ") : "(no description)";
}

function txSearchText(tx: Transaction): string {
  return [tx.otherParty, tx.particulars, tx.code, tx.reference].join(" ").toLowerCase();
}

function normaliseNameTokens(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3);
}

/**
 * Does a transaction's text clearly match an owner's full name (at least two
 * meaningful tokens, or the sole token when a single-word name >= 4 chars)?
 */
function matchesOwnerName(textLower: string, ownerTokens: readonly string[][]): boolean {
  for (const tokens of ownerTokens) {
    if (tokens.length === 0) continue;
    if (tokens.length === 1) {
      if (tokens[0]!.length >= 4 && new RegExp(`\\b${escapeRegex(tokens[0]!)}\\b`).test(textLower)) return true;
    } else {
      if (tokens.every((tok) => new RegExp(`\\b${escapeRegex(tok)}\\b`).test(textLower))) return true;
    }
  }
  return false;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isExpenseType(account: Account | undefined): boolean {
  if (account === undefined) return false;
  const place = placeOfType(account.type);
  return place?.statement === "profit-and-loss" && place.place === "operatingExpenses";
}

function isRevenueType(account: Account | undefined): boolean {
  if (account === undefined) return false;
  const place = placeOfType(account.type);
  return place?.statement === "profit-and-loss" && (place.place === "trading" || place.place === "otherIncome");
}

function isPlType(account: Account | undefined): boolean {
  if (account === undefined) return false;
  return placeOfType(account.type)?.statement === "profit-and-loss";
}

function entityForAccount(account: Account, model: EntityModel | undefined): string | undefined {
  if (model === undefined) return undefined;
  return model.accounts[accountEntityKey(account)];
}

/** Run all plain-English sanity checks over the books. */
export function booksCheck(options: BooksCheckOptions): BooksCheckResult {
  const jurisdiction = options.jurisdiction ?? "nz";
  const assetThreshold = options.assetThreshold ?? ASSET_THRESHOLD_BY_JURISDICTION[jurisdiction];
  const largeUnconfirmedThreshold = options.largeUnconfirmedThreshold ?? 50_000;
  const byCode = new Map(options.chart.map((a) => [a.code.trim(), a]));
  const txById = new Map(options.transactions.map((t) => [t.id, t]));
  const findings: BooksCheckFinding[] = [];

  const inEntityScope = (account: Account | undefined): boolean => {
    if (options.entityId === undefined || options.entityId === "") return true;
    if (account === undefined || options.entities === undefined) return true;
    return entityForAccount(account, options.entities) === options.entityId;
  };

  // 1. Large purchases coded to operating expenses instead of Fixed Assets.
  const assetItems: BooksCheckItem[] = [];
  let assetTotalCount = 0;
  for (const journal of options.journals) {
    if (journal.source !== "bank" && journal.source !== "bill") continue;
    for (const line of journal.lines) {
      if (line.amount < assetThreshold) continue;
      const acct = byCode.get(line.accountCode.trim());
      if (!isExpenseType(acct) || !inEntityScope(acct)) continue;
      const acctName = acct?.name ?? line.accountName;
      if (RECURRING_EXPENSE_PATTERN.test(acctName)) continue;
      assetTotalCount += 1;
      if (assetItems.length < MAX_ITEMS) {
        const tx = txById.get(journal.transactionId);
        assetItems.push({
          ...(tx !== undefined ? { transactionId: tx.id } : {}),
          date: journal.date,
          amount: line.amount,
          accountCode: line.accountCode,
          accountName: acctName,
          description: tx ? describeTx(tx) : journal.narration || acctName,
        });
      }
    }
  }
  if (assetTotalCount > 0) {
    findings.push({
      kind: "asset-as-expense",
      severity: "warn",
      title: `${assetTotalCount} large expense${assetTotalCount === 1 ? "" : "s"} over ${formatAmount(assetThreshold)} may be fixed assets`,
      detail:
        `Single purchases of ${formatAmount(assetThreshold)} or more (ex-GST) coded to an operating expense account. ` +
        "Equipment, vehicles, or computers above the low-value asset threshold usually belong on the Fixed Assets register and are depreciated rather than expensed in full.",
      count: assetTotalCount,
      items: assetItems,
    });
  }

  // 2. Possible bank transfers coded to Profit & Loss.
  const transferItems: BooksCheckItem[] = [];
  let transferCount = 0;
  const codedByTx = buildCodedAccountMap(options.journals, options.codedAccountByTxId, byCode);
  const confirmedTxs = options.transactions
    .filter((t) => options.confirmedIds.has(t.id) && t.amount !== 0)
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date));

  const seenTransferPairs = new Set<string>();
  for (let i = 0; i < confirmedTxs.length; i++) {
    const a = confirmedTxs[i]!;
    for (let j = i + 1; j < confirmedTxs.length; j++) {
      const b = confirmedTxs[j]!;
      const gap = Math.abs(daysBetween(a.date, b.date));
      if (gap > 3) break;
      if (a.account === b.account) continue;
      if (a.amount !== -b.amount) continue;
      const acctA = codedByTx.get(a.id);
      const acctB = codedByTx.get(b.id);
      const aIsPl = isPlType(acctA) && inEntityScope(acctA);
      const bIsPl = isPlType(acctB) && inEntityScope(acctB);
      if (!aIsPl && !bIsPl) continue;
      const pairKey = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
      if (seenTransferPairs.has(pairKey)) continue;
      seenTransferPairs.add(pairKey);
      transferCount += 1;
      if (transferItems.length < MAX_ITEMS) {
        const flagged = aIsPl ? a : b;
        const flaggedAcct = aIsPl ? acctA : acctB;
        transferItems.push({
          transactionId: flagged.id,
          date: flagged.date,
          amount: Math.abs(flagged.amount),
          ...(flaggedAcct !== undefined ? { accountCode: flaggedAcct.code, accountName: flaggedAcct.name } : {}),
          description: `${describeTx(flagged)} (matches opposite line in ${flagged === a ? b.account : a.account} on ${flagged === a ? b.date : a.date})`,
        });
      }
    }
  }
  if (transferCount > 0) {
    findings.push({
      kind: "transfer-as-pl",
      severity: "warn",
      title: `${transferCount} possible bank transfer${transferCount === 1 ? "" : "s"} coded to Income or Expenses`,
      detail:
        "Equal and opposite amounts moved between two bank accounts within 3 days, with at least one side coded to Profit & Loss. " +
        "Moving money between your own accounts is a transfer, not income or an expense.",
      count: transferCount,
      items: transferItems,
    });
  }

  // 3. Owner or shareholder funds coded as Revenue.
  const ownerTokens: string[][] = [];
  if (options.entities !== undefined) {
    for (const ent of options.entities.entities) {
      if (options.entityId && ent.id !== options.entityId) continue;
      for (const owner of ent.owners ?? []) {
        const tokens = normaliseNameTokens(owner.name);
        if (tokens.length > 0) ownerTokens.push(tokens);
      }
    }
  }
  const ownerItems: BooksCheckItem[] = [];
  let ownerCount = 0;
  for (const tx of confirmedTxs) {
    if (tx.amount <= 0) continue;
    const acct = codedByTx.get(tx.id);
    if (!isRevenueType(acct) || !inEntityScope(acct)) continue;
    const text = txSearchText(tx);
    if (!OWNER_FUNDS_PATTERN.test(text) && !matchesOwnerName(text, ownerTokens)) continue;
    ownerCount += 1;
    if (ownerItems.length < MAX_ITEMS) {
      ownerItems.push({
        transactionId: tx.id,
        date: tx.date,
        amount: tx.amount,
        ...(acct !== undefined ? { accountCode: acct.code, accountName: acct.name } : {}),
        description: describeTx(tx),
      });
    }
  }
  if (ownerCount > 0) {
    findings.push({
      kind: "owner-as-revenue",
      severity: "warn",
      title: `${ownerCount} deposit${ownerCount === 1 ? "" : "s"} from an owner or shareholder coded as Revenue`,
      detail:
        "Deposits matching an owner's name or shareholder-funds wording are coded to a Revenue account. " +
        "Money you put into the business yourself belongs in Owner Funds Introduced / Shareholder Current Account, not taxable sales.",
      count: ownerCount,
      items: ownerItems,
    });
  }

  // 4. Large unconfirmed bank lines.
  const unconfirmedItems: BooksCheckItem[] = [];
  let unconfirmedCount = 0;
  const unconfirmedLarge = options.transactions
    .filter((t) => !options.confirmedIds.has(t.id) && Math.abs(t.amount) >= largeUnconfirmedThreshold)
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
  unconfirmedCount = unconfirmedLarge.length;
  for (const tx of unconfirmedLarge.slice(0, MAX_ITEMS)) {
    unconfirmedItems.push({
      transactionId: tx.id,
      date: tx.date,
      amount: tx.amount,
      description: describeTx(tx),
    });
  }
  if (unconfirmedCount > 0) {
    findings.push({
      kind: "large-unconfirmed",
      severity: "info",
      title: `${unconfirmedCount} unconfirmed bank line${unconfirmedCount === 1 ? "" : "s"} of ${formatAmount(largeUnconfirmedThreshold)} or more`,
      detail:
        // The reports read suggestions as a preview; the GST return leaves
        // them out. Said in GST terms, which the page puts in the books'
        // own tax's words (F19).
        "Until you confirm them on Reconcile, unconfirmed bank lines are in the reports only as their suggestions " +
        "code them, and left out of your GST return.",
      count: unconfirmedCount,
      items: unconfirmedItems,
    });
  }

  // 5. GST registration threshold monitor for unregistered trading entities.
  const gstThresholds: GstThresholdStatus[] = [];
  const gstLimit = GST_THRESHOLD_BY_JURISDICTION[jurisdiction];
  if (gstLimit !== null && options.entities !== undefined) {
    const start12 = subtractMonths(options.asAt, 12);
    const start3 = subtractMonths(options.asAt, 3);
    const candidateEntities = options.entities.entities.filter(
      (e) =>
        e.gstRegistered === false &&
        e.kind !== "personal" &&
        e.kind !== "residential" &&
        (options.entityId === undefined || options.entityId === "" || e.id === options.entityId),
    );

    if (candidateEntities.length > 0) {
      const turnover12 = new Map<string, Cents>();
      const turnover3 = new Map<string, Cents>();
      const candidateIds = new Set(candidateEntities.map((e) => e.id));

      for (const journal of options.journals) {
        if (journal.date > options.asAt || journal.date <= start12) continue;
        const inLast3 = journal.date > start3;
        for (const line of journal.lines) {
          const acct = byCode.get(line.accountCode.trim());
          if (!isRevenueType(acct) || acct === undefined) continue;
          const entId = entityForAccount(acct, options.entities);
          if (entId === undefined || !candidateIds.has(entId)) continue;
          // Revenue is credit-negative in OsaBooks postings, so flip sign for positive turnover.
          const rev = -line.amount;
          turnover12.set(entId, (turnover12.get(entId) ?? 0) + rev);
          if (inLast3) turnover3.set(entId, (turnover3.get(entId) ?? 0) + rev);
        }
      }

      for (const ent of candidateEntities) {
        const last12 = Math.max(0, turnover12.get(ent.id) ?? 0);
        const projected12 = Math.max(0, (turnover3.get(ent.id) ?? 0) * 4);
        const peak = Math.max(last12, projected12);
        const percent = Math.round((peak / gstLimit) * 100);
        const status: GstThresholdStatus["status"] =
          peak >= gstLimit ? "over" : peak >= Math.round(gstLimit * 0.8) ? "approaching" : "ok";
        gstThresholds.push({
          entityId: ent.id,
          entityName: ent.name,
          threshold: gstLimit,
          last12Months: last12,
          projected12Months: projected12,
          percent,
          status,
        });
        if (status !== "ok") {
          findings.push({
            kind: "gst-threshold",
            severity: status === "over" ? "warn" : "info",
            entityId: ent.id,
            title:
              status === "over"
                ? `${ent.name}: turnover is over the ${formatAmount(gstLimit)} GST registration threshold`
                : `${ent.name}: turnover is approaching the ${formatAmount(gstLimit)} GST threshold (${percent}%)`,
            detail:
              `Last 12 months: ${formatAmount(last12)} · Projected next 12 months (last 3 months × 4): ${formatAmount(projected12)}. ` +
              `In ${jurisdiction === "au" ? "Australia" : "New Zealand"}, you must register for GST once taxable turnover exceeds ${formatAmount(gstLimit)} in any 12-month period.`,
            count: 1,
            items: [],
          });
        }
      }
    }
  }

  return { findings, gstThresholds };
}

function buildCodedAccountMap(
  journals: readonly PostedJournal[],
  explicit: ReadonlyMap<string, string> | undefined,
  byCode: ReadonlyMap<string, Account>,
): Map<string, Account> {
  const out = new Map<string, Account>();
  if (explicit !== undefined) {
    for (const [txId, code] of explicit) {
      const acct = byCode.get(code.trim());
      if (acct !== undefined) out.set(txId, acct);
    }
  }
  for (const j of journals) {
    if (j.source !== "bank" || out.has(j.transactionId)) continue;
    for (const line of j.lines) {
      const acct = byCode.get(line.accountCode.trim());
      if (acct !== undefined && placeOfType(acct.type)?.statement === "profit-and-loss") {
        out.set(j.transactionId, acct);
        break;
      }
    }
  }
  return out;
}
