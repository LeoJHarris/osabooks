import type { Cents } from "./money.js";
import type { IsoDate } from "./dates.js";
import type { DocumentKey } from "./document-key.js";
import type { GstClassification, GstPeriod, GstReturnResult } from "./gst.js";
import { gstReturn } from "./gst.js";
import type { Transaction } from "./types.js";
import type { LockDates } from "./lock-dates.js";
import type { ForeignDetail, JournalSource, PostedJournal, PostedLine, TaxBasis, TaxType } from "./posting.js";

/**
 * Append-only persisted General Ledger (`posted` part).
 *
 * Instead of recomputing every historical posting on the fly from mutable
 * settings, confirmed and posted events commit immutable, sequentially numbered
 * `LedgerEntry` records here. Edits in an unlocked period never overwrite an
 * entry: they append a mirror reversing entry and a replacement entry, with
 * `reversals` kept as a sibling map so every `entries[id]` is write-once.
 */

export class PostedLedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PostedLedgerError";
  }
}

export interface FrozenLine {
  /** Chart code at posting time, or bank account ID. */
  accountCode: string;
  /** Optional stable account UUID for lossless code renames. */
  accountId?: string;
  /** Account display name frozen at posting time. */
  accountName: string;
  /** Account type frozen at posting time (e.g. "revenue", "expense", "asset", "liability", "equity", "bank"). */
  accountType: string;
  /** Entity ID frozen at posting time ("" for single-entity books). */
  entityId: string;
  /** Debit positive, credit negative. Sum across all lines in a LedgerEntry MUST be 0. */
  amount: Cents;
  taxType: TaxType;
  /** GST-inclusive base for Box 5 / Box 11, frozen at posting time. */
  taxBase?: Cents;
  description: string;
  /** Line-level Class, when the line has one of its own. */
  className?: string;
  /** Line-level Job id, when the line has one of its own. */
  jobId?: string;
  /** The line in its own currency where it was converted: frozen with the rate used (Principle P9). */
  fx?: ForeignDetail;
}

export interface LedgerEntry {
  /** Monotonic journal number (1, 2, 3...) displayed as JNL-0001. */
  seq: number;
  /** Stable unique ID (e.g. "ent_1_..."). */
  id: string;
  /** Accounting date (ISO YYYY-MM-DD). */
  date: IsoDate;
  /** Optional late GST claim period end date (from TransactionOverride.claimIn). */
  claimIn?: IsoDate;
  narration: string;
  source: JournalSource;
  /** Stable link back to the originating record (e.g. "tx:abc", "doc:sales:INV-1", "pay:nz:run1"). */
  sourceRef: string;
  /** Groups entries that must be reversed atomically (e.g. invoice + COGS + inter-entity companion). */
  groupId?: string;
  taxBasis: TaxBasis;
  adjusting?: boolean;
  document?: DocumentKey;
  lines: FrozenLine[];
  /** ISO UTC timestamp when committed. */
  postedAt: string;
  /** Actor identifier (email / display name / "migration"). */
  postedBy?: string;
  /** Present only on reversing entries: points to the original entry ID being negated. */
  reversesId?: string;
  /** Short human reason when reversing or re-posting. */
  reason?: string;
}

export type LedgerEntryDraft = Omit<LedgerEntry, "seq" | "id" | "postedAt" | "postedBy" | "reversesId">;

export interface StockLayerWatermark {
  qty: number;
  totalCost: Cents;
  lastMoveDate: IsoDate;
}

export interface PostedWatermarks {
  stockLayers?: Record<string, StockLayerWatermark>;
  assetPostedThrough?: Record<string, IsoDate>;
  fxRevalPostedThrough?: Record<string, IsoDate>;
}

export interface PostedPart {
  version: 1;
  nextSeq: number;
  /** Set once a book is initialised or migrated into persisted-GL mode. */
  migratedAt?: string;
  /** Append-only map of entryId -> immutable LedgerEntry (depth-2 diff-sync friendly). */
  entries: Record<string, LedgerEntry>;
  /** Append-only map of originalEntryId -> reversingEntryId (keeps entries[id] 100% write-once). */
  reversals: Record<string, string>;
  watermarks?: PostedWatermarks;
}

export function emptyPostedPart(): PostedPart {
  return {
    version: 1,
    nextSeq: 1,
    entries: {},
    reversals: {},
  };
}

/** Format a journal sequence number for display (e.g. 42 -> "JNL-0042"). */
export function formatJournalNumber(seq: number): string {
  return `JNL-${String(seq).padStart(4, "0")}`;
}

/** Assert that a journal has at least 2 lines and sums to exactly 0 cents. */
export function validateEntryLines(lines: readonly FrozenLine[]): void {
  if (lines.length < 2) {
    throw new PostedLedgerError(`A posted ledger entry needs at least 2 lines (got ${lines.length}).`);
  }
  let sum = 0;
  for (const line of lines) {
    if (!Number.isInteger(line.amount)) {
      throw new PostedLedgerError(`Line amount must be integer cents (got ${line.amount}).`);
    }
    sum += line.amount;
  }
  if (sum !== 0) {
    throw new PostedLedgerError(`Posted ledger entry does not balance (off by ${sum} cents).`);
  }
}

function carriesGst(lines: readonly FrozenLine[]): boolean {
  return lines.some((line) => line.taxType !== "NONE");
}

/** Assert that committing or reversing on `date` (with optional `claimIn`) does not cross active lock dates. */
export function assertNotLocked(
  date: IsoDate,
  claimIn: IsoDate | undefined,
  lines: readonly FrozenLine[],
  locks: LockDates | undefined,
): void {
  if (!locks) return;
  if (locks.year && date <= locks.year) {
    throw new PostedLedgerError(`Date ${date} is inside the year lock (${locks.year}).`);
  }
  if (locks.gst && carriesGst(lines)) {
    const gstDate = claimIn ?? date;
    if (gstDate <= locks.gst) {
      throw new PostedLedgerError(`GST date ${gstDate} is inside the GST lock (${locks.gst}).`);
    }
  }
}

function makeEntryId(seq: number, sourceRef: string, existing: Record<string, LedgerEntry>): string {
  // Deterministic prefix + sanitised ref keeps IDs readable and collision-free.
  const slug = sourceRef.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 24) || "entry";
  let candidate = `ent_${seq}_${slug}`;
  let suffix = 1;
  while (candidate in existing) {
    suffix += 1;
    candidate = `ent_${seq}_${slug}_${suffix}`;
  }
  return candidate;
}

export interface CommitMeta {
  postedAt: string;
  postedBy?: string;
  groupId?: string;
  locks?: LockDates;
  watermarks?: PostedWatermarks;
}

/**
 * Commit 1..N balanced entries atomically into `posted`.
 * Never mutates the input `PostedPart`.
 */
export function commitEntries(
  posted: PostedPart,
  drafts: readonly LedgerEntryDraft[],
  meta: CommitMeta,
): { posted: PostedPart; created: LedgerEntry[] } {
  if (drafts.length === 0) return { posted, created: [] };

  const entries: Record<string, LedgerEntry> = { ...posted.entries };
  let nextSeq = Math.max(1, posted.nextSeq);
  const created: LedgerEntry[] = [];

  for (const draft of drafts) {
    validateEntryLines(draft.lines);
    assertNotLocked(draft.date, draft.claimIn, draft.lines, meta.locks);
    const seq = nextSeq;
    nextSeq += 1;
    const id = makeEntryId(seq, draft.sourceRef, entries);
    const groupId = draft.groupId ?? meta.groupId;
    const entry: LedgerEntry = {
      seq,
      id,
      date: draft.date,
      ...(draft.claimIn !== undefined ? { claimIn: draft.claimIn } : {}),
      narration: draft.narration,
      source: draft.source,
      sourceRef: draft.sourceRef,
      ...(groupId !== undefined ? { groupId } : {}),
      taxBasis: draft.taxBasis,
      ...(draft.adjusting !== undefined ? { adjusting: draft.adjusting } : {}),
      ...(draft.document !== undefined ? { document: draft.document } : {}),
      lines: draft.lines.map((l) => ({ ...l })),
      postedAt: meta.postedAt,
      ...(meta.postedBy !== undefined ? { postedBy: meta.postedBy } : {}),
      ...(draft.reason !== undefined ? { reason: draft.reason } : {}),
    };
    entries[id] = entry;
    created.push(entry);
  }

  const nextPosted: PostedPart = {
    version: 1,
    nextSeq,
    ...(posted.migratedAt !== undefined ? { migratedAt: posted.migratedAt } : {}),
    entries,
    reversals: posted.reversals,
    ...(meta.watermarks !== undefined
      ? { watermarks: meta.watermarks }
      : posted.watermarks !== undefined
        ? { watermarks: posted.watermarks }
        : {}),
  };

  return { posted: nextPosted, created };
}

export interface ReverseMeta {
  postedAt: string;
  postedBy?: string;
  /** Defaults to each original entry's date (unlocked edit). Pass an open date for a prior-period adjustment. */
  reversalDate?: IsoDate;
  reason: string;
  locks?: LockDates;
  /** When true (default), reversing any entry in a `groupId` reverses every active sibling in that group. */
  expandGroup?: boolean;
  watermarks?: PostedWatermarks;
}

/**
 * Append exact mirror reversing entries for `entryIds` (and any active siblings sharing their `groupId`).
 * Leaves every existing `entries[id]` byte-for-byte untouched and records pointers in `reversals`.
 */
export function reverseEntries(
  posted: PostedPart,
  entryIds: readonly string[],
  meta: ReverseMeta,
): { posted: PostedPart; reversals: LedgerEntry[] } {
  if (entryIds.length === 0) return { posted, reversals: [] };

  const expandGroup = meta.expandGroup !== false;
  const targetIds = new Set<string>();
  const groups = new Set<string>();

  for (const id of entryIds) {
    const orig = posted.entries[id];
    if (!orig) throw new PostedLedgerError(`Cannot reverse unknown ledger entry "${id}".`);
    if (orig.reversesId !== undefined) {
      throw new PostedLedgerError(`Entry "${id}" is already a reversal and cannot be reversed directly.`);
    }
    if (id in posted.reversals) {
      throw new PostedLedgerError(`Entry "${id}" has already been reversed by "${posted.reversals[id]}".`);
    }
    targetIds.add(id);
    if (expandGroup && orig.groupId !== undefined) groups.add(orig.groupId);
  }

  if (groups.size > 0) {
    for (const entry of Object.values(posted.entries)) {
      if (
        entry.groupId !== undefined &&
        groups.has(entry.groupId) &&
        entry.reversesId === undefined &&
        !(entry.id in posted.reversals)
      ) {
        targetIds.add(entry.id);
      }
    }
  }

  // Deterministic order by original sequence number.
  const targets = [...targetIds]
    .map((id) => posted.entries[id]!)
    .sort((a, b) => a.seq - b.seq);

  const entries: Record<string, LedgerEntry> = { ...posted.entries };
  const reversalsMap: Record<string, string> = { ...posted.reversals };
  let nextSeq = Math.max(1, posted.nextSeq);
  const createdReversals: LedgerEntry[] = [];

  for (const orig of targets) {
    const revDate = meta.reversalDate ?? orig.date;
    const revClaimIn = meta.reversalDate !== undefined ? undefined : orig.claimIn;
    const mirrorLines: FrozenLine[] = orig.lines.map((line) => ({
      ...line,
      amount: (-line.amount) as Cents,
      ...(line.taxBase !== undefined ? { taxBase: (-line.taxBase) as Cents } : {}),
    }));
    validateEntryLines(mirrorLines);
    assertNotLocked(revDate, revClaimIn, mirrorLines, meta.locks);

    const seq = nextSeq;
    nextSeq += 1;
    const revId = makeEntryId(seq, `rev_${orig.seq}`, entries);
    const revEntry: LedgerEntry = {
      seq,
      id: revId,
      date: revDate,
      ...(revClaimIn !== undefined ? { claimIn: revClaimIn } : {}),
      narration: `Reversal of ${formatJournalNumber(orig.seq)}: ${orig.narration}`,
      source: orig.source,
      sourceRef: orig.sourceRef,
      ...(orig.groupId !== undefined ? { groupId: orig.groupId } : {}),
      taxBasis: orig.taxBasis,
      ...(orig.adjusting !== undefined ? { adjusting: orig.adjusting } : {}),
      ...(orig.document !== undefined ? { document: orig.document } : {}),
      lines: mirrorLines,
      postedAt: meta.postedAt,
      ...(meta.postedBy !== undefined ? { postedBy: meta.postedBy } : {}),
      reversesId: orig.id,
      reason: meta.reason,
    };

    entries[revId] = revEntry;
    reversalsMap[orig.id] = revId;
    createdReversals.push(revEntry);
  }

  const nextPosted: PostedPart = {
    version: 1,
    nextSeq,
    ...(posted.migratedAt !== undefined ? { migratedAt: posted.migratedAt } : {}),
    entries,
    reversals: reversalsMap,
    ...(meta.watermarks !== undefined
      ? { watermarks: meta.watermarks }
      : posted.watermarks !== undefined
        ? { watermarks: posted.watermarks }
        : {}),
  };

  return { posted: nextPosted, reversals: createdReversals };
}

/**
 * Atomic edit in an unlocked period: reverse old entries (and their group) and commit replacements.
 */
export function reverseAndRepost(
  posted: PostedPart,
  oldEntryIds: readonly string[],
  newDrafts: readonly LedgerEntryDraft[],
  meta: ReverseMeta & { newGroupId?: string },
): { posted: PostedPart; reversals: LedgerEntry[]; created: LedgerEntry[] } {
  const afterReverse = reverseEntries(posted, oldEntryIds, meta);
  const afterCommit = commitEntries(afterReverse.posted, newDrafts, {
    postedAt: meta.postedAt,
    ...(meta.postedBy !== undefined ? { postedBy: meta.postedBy } : {}),
    ...(meta.newGroupId !== undefined ? { groupId: meta.newGroupId } : {}),
    ...(meta.locks !== undefined ? { locks: meta.locks } : {}),
    ...(meta.watermarks !== undefined ? { watermarks: meta.watermarks } : {}),
  });
  return {
    posted: afterCommit.posted,
    reversals: afterReverse.reversals,
    created: afterCommit.created,
  };
}

/**
 * Return entries from `posted` sorted by sequence number.
 *
 * By default (`includeReversals = false`), hides same-date `(original, reversal)`
 * pairs produced by unlocked-period edits so normal reports and drill-downs stay
 * clean, while keeping cross-date reversals (prior-period adjustments) visible
 * so locked periods remain untouched and open-period adjustments land accurately.
 */
export function activeEntries(
  posted: PostedPart,
  options?: { includeReversals?: boolean },
): LedgerEntry[] {
  const all = Object.values(posted.entries).sort((a, b) => a.seq - b.seq);
  if (options?.includeReversals) return all;

  const hidden = new Set<string>();
  for (const [origId, revId] of Object.entries(posted.reversals)) {
    const orig = posted.entries[origId];
    const rev = posted.entries[revId];
    if (orig && rev && orig.date === rev.date && (orig.claimIn ?? "") === (rev.claimIn ?? "")) {
      hidden.add(origId);
      hidden.add(revId);
    }
  }
  return all.filter((entry) => !hidden.has(entry.id));
}

/** Active (un-reversed, non-reversal) entries currently live for a given `sourceRef`. */
export function entriesForSource(posted: PostedPart, sourceRef: string): LedgerEntry[] {
  return Object.values(posted.entries)
    .filter(
      (entry) =>
        entry.sourceRef === sourceRef &&
        entry.reversesId === undefined &&
        !(entry.id in posted.reversals),
    )
    .sort((a, b) => a.seq - b.seq);
}

/**
 * Whether the entries active for a record already say what these drafts would:
 * the same dates, accounts, amounts, tax and words, in any order.
 *
 * Posting them again would only add a reversal and a copy of what is there, so
 * a sync that finds this true leaves the ledger alone -- which is what lets the
 * same record be synced from more than one place without doubling anything.
 * The frozen account type and entity are not compared: changing the chart after
 * posting is not a change to what was posted.
 */
/** What an entry posts, as one string: two with the same key post the same thing. */
export function entryKey(e: LedgerEntry | LedgerEntryDraft): string {
  return JSON.stringify([
    e.date,
    e.claimIn ?? null,
    e.narration,
    e.source,
    e.taxBasis,
    e.adjusting === true,
    e.document ?? null,
    e.lines.map((l) => [l.accountCode, l.accountName, l.amount, l.taxType, l.taxBase ?? null, l.description, l.className ?? null, l.jobId ?? null]),
  ]);
}

/**
 * Which of a record's posted entries still stand as they are, and which
 * change: those to keep, those to reverse, and the drafts to post. A bill
 * whose outside payment changed keeps the bill's own entry and reverses only
 * the payment's -- reversing and posting the whole record again put two
 * entries and two reversals in the ledger where one of each would do, and
 * reached back into a locked period for an entry that had not changed.
 */
export function entriesToChange(
  entries: readonly LedgerEntry[],
  drafts: readonly LedgerEntryDraft[],
): { keep: LedgerEntry[]; reverse: LedgerEntry[]; post: LedgerEntryDraft[] } {
  const waiting = new Map<string, LedgerEntry[]>();
  for (const entry of entries) waiting.set(entryKey(entry), [...(waiting.get(entryKey(entry)) ?? []), entry]);
  const keep: LedgerEntry[] = [];
  const post: LedgerEntryDraft[] = [];
  for (const draft of drafts) {
    const same = waiting.get(entryKey(draft));
    const found = same?.shift();
    if (found !== undefined) keep.push(found);
    else post.push(draft);
  }
  const kept = new Set(keep.map((e) => e.id));
  return { keep, reverse: entries.filter((e) => !kept.has(e.id)), post };
}

export function entriesMatchDrafts(entries: readonly LedgerEntry[], drafts: readonly LedgerEntryDraft[]): boolean {
  if (entries.length !== drafts.length) return false;
  const said = entryKey;
  const had = entries.map(said).sort();
  const wanted = drafts.map(said).sort();
  return had.every((s, i) => s === wanted[i]);
}

/** Convert an immutable `LedgerEntry` into the existing `PostedJournal` shape consumed by reports. */
export function toPostedJournal(entry: LedgerEntry): PostedJournal {
  const lines: PostedLine[] = entry.lines.map((line) => ({
    accountCode: line.accountCode,
    accountName: line.accountName,
    amount: line.amount,
    taxType: line.taxType,
    ...(line.taxBase !== undefined ? { taxBase: line.taxBase } : {}),
    description: line.description,
    ...(line.className !== undefined ? { className: line.className } : {}),
    ...(line.jobId !== undefined ? { jobId: line.jobId } : {}),
    ...(line.accountType !== "" ? { accountType: line.accountType } : {}),
    ...(line.entityId !== "" ? { entityId: line.entityId } : {}),
    ...(line.fx !== undefined ? { fx: line.fx } : {}),
  }));
  return {
    transactionId: entry.sourceRef,
    date: entry.date,
    narration: entry.narration,
    lines,
    source: entry.source,
    taxBasis: entry.taxBasis,
    ...(entry.adjusting !== undefined ? { adjusting: entry.adjusting } : {}),
    ...(entry.document !== undefined ? { document: entry.document } : {}),
    ...(entry.claimIn !== undefined ? { claimIn: entry.claimIn } : {}),
  };
}

/** Convert all visible entries in a `PostedPart` into `PostedJournal[]` for reports and returns. */
export function postedPartToJournals(
  posted: PostedPart,
  options?: { includeReversals?: boolean },
): PostedJournal[] {
  return activeEntries(posted, options).map(toPostedJournal);
}

export interface AccountMetaLookup {
  (accountCode: string): { accountId?: string; accountType: string; entityId: string };
}

/** Convert a derived `PostedJournal` into a `LedgerEntryDraft` ready for `commitEntries()`. */
export function fromPostedJournal(
  journal: PostedJournal,
  options: {
    sourceRef: string;
    accountMeta: AccountMetaLookup;
    claimIn?: IsoDate;
    groupId?: string;
    reason?: string;
  },
): LedgerEntryDraft {
  const lines: FrozenLine[] = journal.lines.map((line) => {
    const meta = options.accountMeta(line.accountCode);
    return {
      accountCode: line.accountCode,
      ...(meta.accountId !== undefined ? { accountId: meta.accountId } : {}),
      accountName: line.accountName,
      accountType: meta.accountType,
      entityId: meta.entityId,
      amount: line.amount,
      taxType: line.taxType,
      ...(line.taxBase !== undefined ? { taxBase: line.taxBase } : {}),
      description: line.description,
      ...(line.className !== undefined ? { className: line.className } : {}),
      ...(line.jobId !== undefined ? { jobId: line.jobId } : {}),
      ...(line.fx !== undefined ? { fx: line.fx } : {}),
    };
  });
  return {
    date: journal.date,
    ...(options.claimIn !== undefined ? { claimIn: options.claimIn } : {}),
    narration: journal.narration,
    source: journal.source,
    sourceRef: options.sourceRef,
    ...(options.groupId !== undefined ? { groupId: options.groupId } : {}),
    taxBasis: journal.taxBasis,
    ...(journal.adjusting !== undefined ? { adjusting: journal.adjusting } : {}),
    ...(journal.document !== undefined ? { document: journal.document } : {}),
    lines,
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
  };
}

function parityTotals(journals: readonly PostedJournal[]): Map<string, Cents> {
  const totals = new Map<string, Cents>();
  for (const journal of journals) {
    for (const line of journal.lines) {
      const key = `${journal.date}|${line.accountCode}|${journal.taxBasis}|${line.taxType}`;
      totals.set(key, ((totals.get(key) ?? 0) + line.amount) as Cents);
      if (line.taxBase !== undefined) {
        const baseKey = `${key}|base`;
        totals.set(baseKey, ((totals.get(baseKey) ?? 0) + line.taxBase) as Cents);
      }
    }
  }
  return totals;
}

/**
 * One-time parity migration from derived `PostedJournal[]` into an immutable `PostedPart`.
 *
 * Self-verifies 0-cent parity across every `(date, accountCode, taxBasis, taxType)`
 * bucket (including `taxBase`) before returning `parityOk: true`.
 */
export function migrateJournalsToPosted(
  journals: readonly PostedJournal[],
  options: {
    migratedAt: string;
    postedBy?: string;
    accountMeta: AccountMetaLookup;
    claimInFor?: (journal: PostedJournal) => IsoDate | undefined;
    sourceRefFor?: (journal: PostedJournal, index: number) => string;
    watermarks?: PostedWatermarks;
  },
): { posted: PostedPart; parityOk: boolean; diffs: string[] } {
  const drafts: LedgerEntryDraft[] = journals.map((journal, index) => {
    const sourceRef = options.sourceRefFor?.(journal, index) ?? journal.transactionId;
    const claimIn = options.claimInFor?.(journal);
    return fromPostedJournal(journal, {
      sourceRef,
      accountMeta: options.accountMeta,
      ...(claimIn !== undefined ? { claimIn } : {}),
    });
  });

  const base: PostedPart = {
    ...emptyPostedPart(),
    migratedAt: options.migratedAt,
  };
  const { posted } = commitEntries(base, drafts, {
    postedAt: options.migratedAt,
    postedBy: options.postedBy ?? "migration",
    ...(options.watermarks !== undefined ? { watermarks: options.watermarks } : {}),
  });

  const before = parityTotals(journals);
  const after = parityTotals(postedPartToJournals(posted));
  const keys = new Set([...before.keys(), ...after.keys()]);
  const diffs: string[] = [];
  for (const key of keys) {
    const a = before.get(key) ?? 0;
    const b = after.get(key) ?? 0;
    if (a !== b) diffs.push(`${key}: derived=${a}, posted=${b}`);
  }

  return { posted, parityOk: diffs.length === 0, diffs };
}

export interface PostedGstReturnOptions {
  basis: "invoice" | "payments";
  sharePercent?: number;
  adjustments?: Cents;
  creditAdjustments?: Cents;
  refundsAsAdjustments?: boolean;
  /**
   * New Zealand's returns match Xero's: each line's GST rounded and added up,
   * Box 7 and Box 11 worked back from it. Elsewhere the form's way, from the
   * totals. The same choice the live return makes, so the two agree.
   */
  rounding?: "per-line" | "form";
  /** Optional filter on frozen lines (e.g. GST-registered entities only, using frozen `line.entityId`). */
  includeLine?: (line: FrozenLine, entry: LedgerEntry) => boolean;
  /**
   * The bank line a posted entry came from, by its id, so the return lists it
   * with its date, payee and reference. Without it the entry's own narration
   * is shown.
   */
  bankLine?: (id: string) => Transaction | undefined;
}

/** How a frozen tax tag is treated on the return, and which way its gross runs. */
function frozenClassification(taxType: TaxType, gross: Cents, accountType?: string): GstClassification | null {
  switch (taxType) {
    case "OUTPUT2":
      return { side: "sales", treatment: "standard" };
    case "INPUT2":
      return { side: "purchases", treatment: "standard" };
    case "ZERORATED": {
      // A zero-rated sale (including a credit/refund on one) is in Box 5 and Box 6;
      // a zero-rated purchase claims nothing. Prefer frozen accountType when present
      // so a negative zero-rated customer refund stays on the sales side.
      const t = (accountType ?? "").trim();
      const side =
        /revenue|sales|income/i.test(t)
          ? "sales"
          : /expense|cost|overhead|direct/i.test(t)
            ? "purchases"
            : gross >= 0
              ? "sales"
              : "purchases";
      return { side, treatment: "zero-rated" };
    }
    case "GSTONIMPORTS":
    case "BADDEBT":
      return { side: "imports", treatment: "standard" };
    default:
      return null;
  }
}

/**
 * Principle P8: Compute a GST / BAS / VAT return directly from immutable
 * `posted` GL entries rather than re-deriving from live rules or settings.
 * Honours frozen `taxType`, `taxBase`, `taxBasis`, `claimIn`, and `entityId`.
 *
 * Each taxed posted line becomes one line of the return, and `gstReturn` does
 * the arithmetic: the same per-line rounding, refunds, share and adjustments
 * as the live return, so a return worked from the posted ledger agrees with
 * Xero's to the cent, and lists the lines behind every box.
 */
export function gstReturnFromPosted(
  posted: PostedPart,
  period: GstPeriod,
  options: PostedGstReturnOptions,
): GstReturnResult {
  const lines: Transaction[] = [];
  const classOf = new Map<string, GstClassification>();
  const late = new Set<string>();

  for (const entry of activeEntries(posted)) {
    // Counting a sale on both bases would double the return.
    if (entry.taxBasis !== "both" && entry.taxBasis !== options.basis) continue;
    // A line given a period to be claimed in belongs to that period alone, as
    // a late claim (Box 9 or Box 13), and to no other: as the live return.
    const isLate = entry.claimIn !== undefined;
    if (isLate ? entry.claimIn !== period.to : entry.date < period.from || entry.date > period.to) continue;
    const bankId = entry.source === "bank" && entry.sourceRef.startsWith("tx:") ? entry.sourceRef.slice(3) : undefined;
    const bank = bankId === undefined ? undefined : options.bankLine?.(bankId);

    const taxed: { line: FrozenLine; gross: Cents; classification: GstClassification }[] = [];
    for (const line of entry.lines) {
      if (options.includeLine !== undefined && !options.includeLine(line, entry)) continue;
      // The GST line itself carries the tag but no base: its supply is read
      // from the line beside it. A border-GST line is the tax and its base.
      // A zero-rated line posts no tax, so its base is the line itself.
      const gross =
        line.taxType === "GSTONIMPORTS" || line.taxType === "BADDEBT"
          ? -line.amount
          : line.taxBase ?? (line.taxType === "ZERORATED" ? -line.amount : undefined);
      if (gross === undefined || gross === 0) continue;
      const classification = frozenClassification(line.taxType, gross, line.accountType);
      if (classification === null) continue;
      taxed.push({ line, gross, classification });
    }

    taxed.forEach(({ line, gross, classification }, n) => {
      const baseId = bank?.id ?? entry.id;
      let id = `${baseId}${taxed.length > 1 ? `:${n + 1}` : ""}`;
      // Split bank lines store each part as its own LedgerEntry sharing the same
      // sourceRef ("tx:<id>"). Disambiguate when an earlier split entry already
      // took baseId so mixed tax treatments never overwrite each other in classOf.
      if (classOf.has(id)) {
        let k = 2;
        while (classOf.has(`${baseId}#${k}`)) k += 1;
        id = `${baseId}#${k}`;
      }
      const base: Transaction = bank ?? {
        id,
        date: entry.date,
        amount: gross,
        currency: "",
        serial: "",
        trn: "",
        particulars: line.description,
        code: "",
        reference: entry.document ?? "",
        otherParty: entry.narration,
        origin: "",
        type: "",
        batch: "",
        otherPartyAccount: "",
        account: "",
        occurrence: 0,
        extras: {},
        source: { importer: "posted", file: "" },
      } as Transaction;
      const transaction: Transaction = {
        ...base,
        id,
        // Dated inside the period so the return takes it; a late claim is
        // placed by `claimIn` below instead.
        date: isLate ? period.to : entry.date,
        amount: gross,
        ...(bank !== undefined && line.description !== "" && taxed.length > 1 ? { particulars: line.description } : {}),
      };
      lines.push(transaction);
      classOf.set(id, classification);
      if (isLate) late.add(id);
    });
  }

  const result = gstReturn(lines, period, {
    resolve: (t) => classOf.get(t.id) ?? { side: "none", treatment: "out-of-scope" },
    claimIn: (t) => (late.has(t.id) ? period.to : null),
    // Every line is already placed in this period by its posted date.
    basis: "payments",
    rounding: options.rounding ?? "per-line",
    ...(options.refundsAsAdjustments !== undefined ? { refundsAsAdjustments: options.refundsAsAdjustments } : {}),
    ...(options.sharePercent !== undefined ? { sharePercent: options.sharePercent } : {}),
    ...(options.adjustments !== undefined ? { adjustments: options.adjustments } : {}),
    ...(options.creditAdjustments !== undefined ? { creditAdjustments: options.creditAdjustments } : {}),
  });
  return { ...result, basis: options.basis };
}
