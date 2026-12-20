import type {
  Account,
  Cents,
  CustomerPrepayment,
  ManualJournal,
  EntityModel,
  OpeningBalances,
  CategoryRule,
  Invoice,
  SplitPart,
  Transaction,
  TransactionOverride,
  VarianceNote,
} from "@nzosa/core";
import { activeEntries, documentKey, filedKey, restoreMove, reverseEntries } from "@nzosa/core";
import type { PostedWatermarks } from "@nzosa/core";
import type { FiledReturn } from "@nzosa/core";
import type { MovableBooks, MoveSnapshot } from "@nzosa/core";
import type { StoredLedger } from "./store.js";

/**
 * A record of what was changed, by whom, and how to put it back.
 *
 * The app stores current state, not history: coding a transaction overwrites
 * whatever was there, and the previous answer is gone. That is fine until
 * somebody asks why a figure moved, or wants a change undone, and there is
 * nothing to look at.
 *
 * So every decision appends an event carrying both sides of the change. State
 * stays the source of truth — this is a log beside it, not a replacement — and
 * reversal is applying `before` back over the target.
 *
 * **`who` is attribution, not authentication.** It is a name typed into this
 * browser, and nothing verifies it. That is honest between people who are not
 * trying to deceive each other, and it is not an audit trail in the sense an
 * auditor means. Saying so plainly is better than implying a guarantee the
 * design cannot make.
 *
 * The log is persisted alongside the books (`events` part in folder and cloud
 * storage, and in backups) so every collaborator shares one history.
 */

export type EventKind =
  /** A transaction's coding. `id` is the transaction. */
  | "coding"
  /**
   * Many codings accepted at once.
   *
   * A batch is one act and reverses as one. Recording a line each would put
   * thousands of entries in the log for a single click, and undoing it would
   * mean thousands of clicks back.
   */
  | "codingBatch"
  /**
   * Many transfers paired at once.
   *
   * One act, reversed as one, for the same reason a batch of codings is: the
   * pairs are found together and a person who did not want them wants none of
   * them, not forty of them one at a time.
   */
  | "transferBatch"
  /** A transaction split into parts. `id` is the transaction. */
  | "split"
  /** The customers and vendors, whole. */
  | "contacts"
  /** The statements a bank account has been reconciled to, whole. */
  | "reconciliation"
  /**
   * Budgets, whole: the annual figures, or (since monthly budgets) both the
   * annual and the monthly ones as a `BudgetsHeld`, since editing a month
   * changes the year's total too.
   */
  | "budgets"
  /** Purchase orders, whole. */
  | "purchaseOrders"
  /**
   * A customer deposit recorded or removed, with its bank line's coding: the
   * two are one act and are undone together. `id` is the bank line. See
   * `DepositHeld`.
   */
  | "deposit"
  /** The AI reviews kept from the AI accounts check, whole. */
  | "aiReviews"
  /** What Xero's History and notes report says was done there, whole. */
  | "xeroHistory"
  /** Products and services, whole. */
  | "items"
  /** Classes and what each is given to, whole. */
  | "classes"
  /** Time entries, whole. */
  | "time"
  /** Australian payroll: employees and pay runs, whole. */
  | "aupayroll"
  /** United States payroll: employer, employees and pay runs, whole. */
  | "uspayroll"
  /** Stock counts, whole. */
  | "stock"
  /** Stock adjustments (opening, damage, shrinkage, write-off), whole. */
  | "stockAdjustments"
  /** One account in the chart. `id` is its code and name. */
  | "chart"
  | "chartSubTypes"
  /** Entities, their owners and their account assignments, whole. */
  | "entities"
  /** Which invoice a receipt settles. `id` is the transaction. */
  | "invoiceMatch"
  /** One invoice, created or edited by hand. `id` is its number. */
  | "invoice"
  /**
   * Two bank lines joined as one movement between your own accounts.
   *
   * `id` is the leg the money left. The pair is the unit: both keys are
   * written together and removed together, because half a transfer is a
   * balance that represents nothing.
   */
  | "transfer"
  /** One coding rule. `id` is its index in the rule set. */
  | "rule"
  /** One account's GST treatment. `id` is the account name. */
  | "codeTreatment"
  /**
   * What the accounts stood at before this ledger begins.
   *
   * Logged like any other decision, because it is one: the figures are
   * somebody stating a position from the previous year, and every balance
   * sheet after it rests on that statement.
   */
  | "openingBalance"
  /** What a disposed asset sold for. */
  | "disposal"
  /** A journal somebody wrote by hand. */
  | "manualJournal"
  /** Income entered by hand, whole. */
  | "taxExtras"
  /** An individual return's details from outside the books, whole. */
  | "ir3Details"
  /** Income tax returns as filed, read in from myIR, whole. */
  | "incomeReturns"
  /** Records downloaded from myIR, whole. */
  | "irdRecords"
  /**
   * One GST return marked as filed. `id` is its key (period and filer);
   * `before` is the record it replaced, or null, and `after` the record kept.
   */
  | "filedReturn"
  /**
   * A posting run: depreciation, FX revaluation or year-end adjustments,
   * posted when asked. `before` holds the watermarks it replaced and `after`
   * the entries it posted. Undone by reversing those entries (P3), never by
   * removing them, so the run can be posted again.
   */
  | "postingRun"
  /** Xero's numbers for its bank accounts, whole. */
  | "xeroBankNumbers"
  | "openingDocuments"
  /** Asking the AI when the books open, on or off. */
  | "aiAutoSuggest"
  /** Getting the books ready every morning, on or off. */
  | "nightly"
  /** The books replaced by a backup. Not undone here: the earlier backup is restored instead. */
  | "restore"
  /**
   * An earlier change undone from History: who pressed Undo, and when. The
   * undone event is only marked, so without this History could not say who
   * undid it (E42). Not undone itself: the change is made again instead.
   */
  | "undo"
  /** The GST and year lock dates. */
  | "lockDates"
  /** How confirmed lines' money between entities is recorded, applied to them deliberately. */
  | "betweenLines"
  /** Lines in the coded history said by hand to be given bank lines, whole. */
  | "pinnedReference"
  /** Property manager statements, whole. */
  | "agentStatements"
  /** Vehicles' business use and prepayments, whole. */
  | "yearEnd"
  /** Vehicle trips, their vehicles and odometer readings, whole. */
  | "tripLog"
  /** Which modules were chosen on or off, whole. */
  | "modules"
  /** Tenancies and their rent, whole. */
  | "tenancies"
  /** A rental property's jobs, issues and ticks, every property's at once. */
  | "propertyCare"
  /** A not-for-profit's grants and which bank lines belong to them. */
  | "grants"
  /** Donation receipts issued and cancelled. */
  | "donationReceipts"
  /** A performance report's inputs, or where an account goes in its cash statement. */
  | "performanceReport"
  /** A club or society's IR9 worksheet choices. */
  | "ir9"
  /** A trust's IR6 choices and its beneficiaries' accounts. */
  | "trustReturn"
  /** A partnership or look-through company's IR7 choices. */
  | "ir7Return"
  /** A company's IR4 and imputation credit account choices. */
  | "ir4Return"
  /** A society's reporting standard and statements' inputs. */
  | "societyReport"
  /** Payroll -- employer details, employees and pay runs -- whole. */
  | "payroll"
  /** The fixed asset register, whole. */
  | "assets"
  /** The explanations of GST return differences, whole. */
  | "varianceNote"
  /**
   * Lines moved from one account to another in one change. Before and after
   * hold only the items moved: bank codings, split bank lines, journals and
   * documents, each whole.
   */
  | "reclassify"
  /**
   * One line typed into a register: added, changed or deleted. `id` is the
   * line; before and after hold it with its coding and split, or null.
   */
  | "register"
  /** Credit used against other documents, whole. */
  | "creditAllocations"
  /**
   * Which invoice or bill a credit note credits: the whole link map before and
   * after. Undoing it puts back only the links this change made. It was
   * recorded as an "invoice" event once, which undo then read as an invoice;
   * those are known by their shape (see `isCreditNoteLinks`).
   */
  | "creditNoteLinks"
  /** What files are attached to what, whole. `id` is what they belong to. */
  | "attachments"
  /** Saved invoice messages, whole. */
  | "invoiceMessages"
  /** What the emails say, whole. */
  | "emailWording"
  /** The Settings page's own settings. */
  | "settings"
  /** Whether time is approved before it is invoiced. */
  | "timeApproval"
  /** Accounts taken out of the chart together. Before is the accounts. */
  | "chartRemoved"
  /** Invoices or bills typed in together on quick entry. After is the documents. */
  | "invoiceBatch"
  /** Jobs, whole: the jobs and what is given to each. */
  | "jobs"
  /** Accounts brought in from a file. Before and after are the whole chart. */
  | "chartImport"
  /** Exchange rates, whole. */
  | "fxRates";

/** A register line as a change keeps it: the line, its coding and its split. */
export interface RegisterSnapshot {
  transaction: Transaction;
  override: TransactionOverride | null;
  split: SplitPart[] | null;
}

/**
 * A match and the coding it produced, recorded together.
 *
 * Matching an invoice codes the line from it, so undoing the match has to undo
 * the coding as well; carrying them separately left a description quoting an
 * invoice the line was no longer matched to.
 */
export interface InvoiceMatchState {
  number: string;
  /** Absent on events written before the coding was carried. */
  override?: TransactionOverride | undefined;
}

/** One line's part in a batch of codings: what it was, so it can go back. */
export interface CodingBatchEntry {
  id: string;
  before: TransactionOverride | null;
}

/** Both legs of a transfer, as one thing so neither can be recorded alone. */
export interface TransferPair {
  from: string;
  to: string;
}

/** Both kinds of budget, as a "budgets" event holds them. */
export interface BudgetsHeld {
  annual: NonNullable<StoredLedger["budgets"]>;
  monthly: NonNullable<StoredLedger["monthlyBudgets"]>;
}

function isBudgetsHeld(value: unknown): value is BudgetsHeld {
  // A year is never called "annual" or "monthly", so the old shape -- years to
  // accounts -- cannot be mistaken for this one.
  return typeof value === "object" && value !== null && "annual" in value && "monthly" in value;
}

/** A deposit and its bank line's coding, as a "deposit" event holds them. */
export interface DepositHeld {
  prepayment: CustomerPrepayment | null;
  override: TransactionOverride | null;
  /**
   * A credit kept from part of a split line -- what a payment left over after
   * the invoices it settled: the line's parts as they were, put back on undo.
   */
  split?: { line: string; parts: SplitPart[] | null };
}

export interface LedgerEvent {
  /** Sortable and unique: the timestamp with a counter, so order is total. */
  id: string;
  /** Full ISO timestamp. The old `at` on an override was date-only, which
   *  could not tell two changes on the same day apart. */
  at: string;
  who: string;
  kind: EventKind;
  /** Which one, when the kind applies to a single thing. */
  targetId?: string;
  /** One line, already written, so the list does not have to guess. */
  summary: string;
  /** What it was. Applying this is what reversal means. */
  before: unknown;
  /** What it became, kept so the log reads as a story rather than a diff. */
  after: unknown;
  /** Set once this event has been undone, so it is not undone twice. */
  reverted?: boolean;
}

/**
 * How many events to keep.
 *
 * Deep enough to hold months of work rather than a session. Older events fall
 * off rather than being archived, because a local, unverified log is not worth
 * keeping forever and pretending otherwise would be the wrong promise.
 *
 * A deep log only works because events are small. An event that snapshots a
 * whole collection is not: recording the entire chart of accounts on both
 * sides of every edit cost 41 KB an event, which at this depth would be 195 MB
 * of history to track a dropdown. Events carry the thing that changed, not the
 * collection it lives in.
 */
export const MAX_EVENTS = 5000;

let counter = 0;

/** A new event, timestamped now. */
export function makeEvent(
  who: string,
  kind: EventKind,
  summary: string,
  before: unknown,
  after: unknown,
  targetId?: string,
): LedgerEvent {
  const at = new Date().toISOString();
  counter += 1;
  return {
    id: `${at}-${String(counter).padStart(4, "0")}`,
    at,
    who: who.trim() === "" ? "unattributed" : who.trim(),
    kind,
    ...(targetId !== undefined ? { targetId } : {}),
    summary,
    before,
    after,
  };
}

/** Newest first, and never longer than the cap. */
export function appendEvent(
  events: readonly LedgerEvent[],
  event: LedgerEvent,
): LedgerEvent[] {
  return [event, ...events].slice(0, MAX_EVENTS);
}

/**
 * Whether an event can still be undone.
 *
 * A later event on the same target means undoing this one would silently
 * discard the newer decision. Refusing is better than surprising someone, and
 * the newer one can be undone first if that is what they meant.
 */
/**
 * Whether two events change the same thing. A deposit codes its bank line, so
 * a deposit and a coding of the same line are changes to one thing, and each
 * blocks undoing the other once it has come after.
 */
function sameThing(a: LedgerEvent, b: LedgerEvent): boolean {
  if (a.targetId !== b.targetId) return false;
  if (a.kind === b.kind) return true;
  // A credit note and its link: undoing the note waits for the link to go.
  const note = (kind: EventKind): boolean => kind === "invoice" || kind === "creditNoteLinks";
  if (note(a.kind) && note(b.kind)) return true;
  const line = (kind: EventKind): boolean => kind === "coding" || kind === "deposit";
  return line(a.kind) && line(b.kind);
}

/**
 * The move to the immutable General Ledger. It was recorded as a settings
 * change with nothing before it, so undoing it as one replaced every setting
 * with none and left the ledger as it was. Known by its summary or by its
 * shape, so books that already hold it are covered.
 */
export function isGlUpgrade(event: LedgerEvent): boolean {
  if (event.kind !== "settings") return false;
  if (event.summary.startsWith("Upgraded to immutable General Ledger")) return true;
  const after = event.after as { count?: unknown } | null;
  return (
    event.before === null &&
    after !== null &&
    typeof after === "object" &&
    typeof after.count === "number" &&
    Object.keys(after).length === 1
  );
}

/**
 * A change to which document a credit note credits, recorded (before this
 * had a kind of its own) as an "invoice" event holding the link map, not an
 * invoice: no number, no kind, every value a document key.
 */
export function isCreditNoteLinks(event: LedgerEvent): boolean {
  if (event.kind === "creditNoteLinks") return true;
  if (event.kind !== "invoice") return false;
  const map = (v: unknown): boolean =>
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    !("number" in v) &&
    !("kind" in v) &&
    Object.values(v).every((x) => typeof x === "string");
  return map(event.before) && map(event.after);
}

/**
 * The links as they are now, with only the ones this change touched put back
 * as they were: the whole map from then would also undo every other credit
 * note linked since.
 */
function undoCreditNoteLinks(now: Record<string, string>, event: LedgerEvent): Record<string, string> {
  const before = (event.before ?? {}) as Record<string, string>;
  const after = (event.after ?? {}) as Record<string, string>;
  const next = { ...now };
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[key] === after[key]) continue;
    if (before[key] === undefined) delete next[key];
    else next[key] = before[key];
  }
  return next;
}

export function canReverse(
  events: readonly LedgerEvent[],
  event: LedgerEvent,
): { ok: true } | { ok: false; why: string } {
  if (event.reverted === true) return { ok: false, why: "Already undone." };
  if (event.kind === "restore") return { ok: false, why: "A restore is undone by restoring the backup from before it." };
  if (event.kind === "undo") return { ok: false, why: "An undo is not undone here: make the change again instead." };
  if (isGlUpgrade(event)) {
    return { ok: false, why: "The move to the immutable General Ledger can't be undone: it would lose the ledger's history." };
  }

  // A batch has no single target: it is blocked only by a later change to one
  // of its own lines, not by every later batch.
  const batchIds =
    event.kind === "codingBatch"
      ? new Set(((event.before ?? []) as CodingBatchEntry[]).map((entry) => entry.id))
      : null;
  const touchesBatch = (e: LedgerEvent): boolean => {
    if (batchIds === null) return false;
    if (e.kind === "codingBatch") {
      return ((e.before ?? []) as CodingBatchEntry[]).some((entry) => batchIds.has(entry.id));
    }
    if (e.kind === "coding" || e.kind === "split" || e.kind === "invoiceMatch") {
      return batchIds.has(e.targetId ?? "");
    }
    return false;
  };
  // Later is nearer the front: History is kept newest first, in the order the
  // changes were made (online, the order they reached the books), so two
  // computers' clocks disagreeing cannot make an older change look newer.
  const at = events.findIndex((e) => e.id === event.id);
  const isLater = (e: LedgerEvent, index: number): boolean => (at === -1 ? e.id > event.id : index < at);
  const newer = events.filter(
    (e, index) =>
      isLater(e, index) &&
      e.reverted !== true &&
      (batchIds !== null ? touchesBatch(e) : sameThing(e, event)),
  );
  if (newer.length > 0) {
    const one = newer[newer.length - 1];
    return {
      ok: false,
      why:
        one?.who !== undefined && one.who !== "unattributed"
          ? `Changed again since, by ${one.who}. Undo that first.`
          : "Changed again since. Undo that first.",
    };
  }
  return { ok: true };
}

/**
 * Put a change back.
 *
 * Returns a new ledger; the caller decides whether to keep it. Only the
 * targeted part is touched, so undoing a coding cannot disturb a chart edit
 * made afterwards.
 */
export function reverse(ledger: StoredLedger, event: LedgerEvent, by = ""): StoredLedger {
  switch (event.kind) {
    case "postingRun": {
      const posted = ledger.posted;
      const ran = event.after as { entryIds?: string[] } | null;
      const was = event.before as { watermarks?: PostedWatermarks } | null;
      if (posted === undefined || !Array.isArray(ran?.entryIds)) return ledger;
      // Only what still stands: an entry reversed since by an edit is left be.
      const standing = new Set(activeEntries(posted).map((e) => e.id));
      const ids = ran.entryIds.filter((id) => standing.has(id));
      // Throws where a lock holds one of them (P6): History says so, and
      // nothing is changed.
      const undone = reverseEntries(posted, ids, {
        postedAt: new Date().toISOString(),
        ...(by !== "" ? { postedBy: by } : {}),
        reason: `Undid: ${event.summary}`,
        ...(ledger.lockDates !== undefined ? { locks: ledger.lockDates } : {}),
        ...(was?.watermarks !== undefined ? { watermarks: was.watermarks } : {}),
      });
      return { ...ledger, posted: undone.posted };
    }
    case "restore":
    case "undo":
      return ledger;
    case "stock":
      return { ...ledger, stockCounts: (event.before ?? []) as NonNullable<StoredLedger["stockCounts"]> };
    case "stockAdjustments":
      return { ...ledger, stockAdjustments: (event.before ?? []) as NonNullable<StoredLedger["stockAdjustments"]> };
    case "time":
      return { ...ledger, timeEntries: (event.before ?? []) as NonNullable<StoredLedger["timeEntries"]> };
    case "aupayroll":
      return { ...ledger, auPayroll: (event.before ?? { employees: [], payRuns: [] }) as NonNullable<StoredLedger["auPayroll"]> };
    case "uspayroll": {
      const { usPayroll: _gone, ...rest } = ledger;
      return event.before === null || event.before === undefined ? rest : { ...ledger, usPayroll: event.before as NonNullable<StoredLedger["usPayroll"]> };
    }
    case "fxRates":
      return { ...ledger, fxRates: (event.before ?? {}) as NonNullable<StoredLedger["fxRates"]> };
    case "chartImport":
      return { ...ledger, chart: (event.before ?? []) as Account[] };
    case "jobs":
      return { ...ledger, jobs: (event.before ?? { jobs: [], assigned: {} }) as NonNullable<StoredLedger["jobs"]> };
    case "classes":
      return { ...ledger, classes: (event.before ?? { names: [], assigned: {} }) as NonNullable<StoredLedger["classes"]> };
    case "items":
      return { ...ledger, items: (event.before ?? []) as NonNullable<StoredLedger["items"]> };
    case "budgets": {
      if (isBudgetsHeld(event.before)) {
        return { ...ledger, budgets: event.before.annual, monthlyBudgets: event.before.monthly };
      }
      return { ...ledger, budgets: (event.before ?? {}) as NonNullable<StoredLedger["budgets"]> };
    }
    case "purchaseOrders":
      return { ...ledger, purchaseOrders: (event.before ?? []) as NonNullable<StoredLedger["purchaseOrders"]> };
    case "deposit": {
      const before = (event.before ?? { prepayment: null, override: null }) as DepositHeld;
      const after = (event.after ?? { prepayment: null, override: null }) as DepositHeld;
      const line = event.targetId ?? "";
      const overrides = { ...(ledger.overrides ?? {}) };
      if (before.override === null) delete overrides[line];
      else overrides[line] = before.override;
      const goes = after.prepayment?.id ?? before.prepayment?.id;
      const kept = (ledger.customerPrepayments ?? []).filter((p) => p.id !== goes);
      let splits = ledger.splits;
      if (before.split !== undefined) {
        const next = { ...(ledger.splits ?? {}) };
        if (before.split.parts === null) delete next[before.split.line];
        else next[before.split.line] = before.split.parts;
        splits = next;
      }
      return {
        ...ledger,
        overrides,
        ...(splits !== undefined ? { splits } : {}),
        customerPrepayments: before.prepayment === null ? kept : [...kept, before.prepayment],
      };
    }
    case "aiReviews":
      return { ...ledger, aiReviews: (event.before ?? []) as NonNullable<StoredLedger["aiReviews"]> };
    case "xeroHistory":
      return { ...ledger, xeroHistory: (event.before ?? []) as NonNullable<StoredLedger["xeroHistory"]> };
    case "reconciliation":
      return { ...ledger, reconciliations: (event.before ?? []) as NonNullable<StoredLedger["reconciliations"]> };
    case "contacts":
      return { ...ledger, contacts: (event.before ?? []) as NonNullable<StoredLedger["contacts"]> };
    case "manualJournal": {
      // The whole set, because a journal is only meaningful beside the others.
      return { ...ledger, manualJournals: (event.before ?? []) as ManualJournal[] };
    }
    case "disposal": {
      // One asset's proceeds, or the whole set when they were read in at once.
      const proceeds = { ...(ledger.assetProceeds ?? {}) };
      if (event.targetId === "proceeds") {
        return { ...ledger, assetProceeds: (event.before ?? {}) as Record<string, Cents> };
      }
      const before = event.before as Cents | null | undefined;
      if (before === null || before === undefined) delete proceeds[event.targetId ?? ""];
      else proceeds[event.targetId ?? ""] = before;
      return { ...ledger, assetProceeds: proceeds };
    }
    case "openingBalance": {
      // The whole set moves together. They are one statement of a position,
      // and half of it put back would not balance.
      const before = event.before as OpeningBalances | null | undefined;
      if (before === null || before === undefined) {
        const rest = { ...ledger };
        delete rest.openingBalances;
        return rest;
      }
      return { ...ledger, openingBalances: before };
    }
    case "coding": {
      const overrides = { ...(ledger.overrides ?? {}) };
      if (event.before === null || event.before === undefined) delete overrides[event.targetId ?? ""];
      else overrides[event.targetId ?? ""] = event.before as TransactionOverride;
      return { ...ledger, overrides };
    }
    case "split": {
      const splits = { ...(ledger.splits ?? {}) };
      if (event.before === null || event.before === undefined) delete splits[event.targetId ?? ""];
      else splits[event.targetId ?? ""] = event.before as SplitPart[];
      return { ...ledger, splits };
    }
    case "codingBatch": {
      const overrides = { ...(ledger.overrides ?? {}) };
      const batch = (event.before ?? []) as CodingBatchEntry[];
      for (const entry of batch) {
        if (entry.before === null) delete overrides[entry.id];
        else overrides[entry.id] = entry.before;
      }
      return { ...ledger, overrides };
    }
    case "transferBatch": {
      const transfers = { ...(ledger.transfers ?? {}) };
      // Both keys of every pair, because half a transfer is a balance that
      // represents nothing.
      for (const pair of (event.after ?? []) as TransferPair[]) {
        delete transfers[pair.from];
        delete transfers[pair.to];
      }
      return { ...ledger, transfers };
    }
    case "invoiceMatch": {
      const id = event.targetId ?? "";
      const matches = { ...(ledger.invoiceMatches ?? {}) };
      const overrides = { ...(ledger.overrides ?? {}) };

      // Events written before the match carried its coding hold a bare invoice
      // number. Read both shapes so old history still reverses.
      const read = (value: unknown): InvoiceMatchState | null => {
        if (value === null || value === undefined) return null;
        if (typeof value === "string") return { number: value, override: undefined };
        return value as InvoiceMatchState;
      };
      // A payment split across invoices (or an invoice and its fee): the line's
      // split and every part's match go back to what they were.
      if (event.before !== null && typeof event.before === "object" && "split" in (event.before as object)) {
        const was = event.before as { split: SplitPart[] | null; match: string | null; parts?: Record<string, string> };
        const splits = { ...(ledger.splits ?? {}) };
        for (const key of Object.keys(matches)) if (key.startsWith(`${id}:`)) delete matches[key];
        if (was.split === null) delete splits[id];
        else {
          splits[id] = was.split;
        }
        if (was.match === null) delete matches[id];
        else matches[id] = was.match;
        for (const [key, number] of Object.entries(was.parts ?? {})) matches[key] = number;
        return { ...ledger, invoiceMatches: matches, splits };
      }
      const before = read(event.before);

      if (before === null) {
        delete matches[id];
        // Only an event that recorded the coding may remove it. An old event
        // says nothing about the override, and guessing would delete a coding
        // the person made by hand afterwards.
        if (event.after !== null && typeof event.after === "object") delete overrides[id];
      } else {
        matches[id] = before.number;
        if (before.override !== undefined) overrides[id] = before.override;
      }
      return { ...ledger, invoiceMatches: matches, overrides };
    }
    case "creditNoteLinks":
      return { ...ledger, creditNotes: undoCreditNoteLinks(ledger.creditNotes ?? {}, event) };
    case "invoice": {
      if (isCreditNoteLinks(event)) return { ...ledger, creditNotes: undoCreditNoteLinks(ledger.creditNotes ?? {}, event) };
      // The event holds one invoice, so only that invoice moves -- a whole-list
      // snapshot would also undo every other invoice edited since.
      const invoices = [...(ledger.invoices ?? [])];
      const target = (event.after ?? event.before) as Invoice | null;
      if (target === null) return ledger;
      // By kind and number: a sale and a bill can share a number.
      const at = invoices.findIndex((i) => i.kind === target.kind && i.number === target.number);
      if (event.before === null || event.before === undefined) {
        if (at >= 0) invoices.splice(at, 1);
      } else if (at >= 0) {
        invoices[at] = event.before as Invoice;
      } else {
        invoices.push(event.before as Invoice);
      }
      return { ...ledger, invoices };
    }
    case "transfer": {
      const transfers = { ...(ledger.transfers ?? {}) };
      const pair = (event.after ?? event.before) as TransferPair | null;
      if (pair === null) return ledger;
      delete transfers[pair.from];
      delete transfers[pair.to];
      if (event.before !== null && event.before !== undefined) {
        const restore = event.before as TransferPair;
        transfers[restore.from] = restore.to;
        transfers[restore.to] = restore.from;
      }
      // Putting a pairing back also takes back the "not a transfer" that
      // unlinking recorded. Leaving it would be a note saying the opposite of
      // what the books now say.
      const rejectedTransfers = (ledger.rejectedTransfers ?? []).filter(
        (id) => id !== pair.from && id !== pair.to,
      );
      return { ...ledger, transfers, rejectedTransfers };
    }
    case "chart": {
      // The event holds one account, so only that account moves. A whole-chart
      // snapshot would also undo every edit made to other accounts since.
      const chart = [...(ledger.chart ?? [])];
      const key = (a: Account) => `${a.code}|${a.name}`;
      const target = (event.after ?? event.before) as Account | null;
      if (target === null) return ledger;
      const index = chart.findIndex((a) => key(a) === key(target));
      if (event.before === null || event.before === undefined) {
        if (index >= 0) chart.splice(index, 1);
      } else if (index >= 0) {
        chart[index] = event.before as Account;
      } else {
        chart.push(event.before as Account);
      }
      return { ...ledger, chart };
    }
    case "chartSubTypes": {
      // Sub-types confirmed together: each account named in `before` gets the
      // sub-type it had back, and nothing else about it or any other moves.
      const was = new Map(((event.before ?? []) as Account[]).map((a) => [`${a.code}|${a.name}`, a.detailType]));
      const chart = (ledger.chart ?? []).map((a) => {
        const key = `${a.code}|${a.name}`;
        if (!was.has(key)) return a;
        const detailType = was.get(key);
        const { detailType: _drop, ...rest } = a;
        return detailType === undefined ? rest : { ...rest, detailType };
      });
      return { ...ledger, chart };
    }
    case "entities":
      return { ...ledger, entities: event.before as EntityModel };
    case "taxExtras":
      return { ...ledger, taxExtras: (event.before ?? []) as NonNullable<StoredLedger["taxExtras"]> };
    case "ir3Details":
      return { ...ledger, ir3Details: (event.before ?? []) as NonNullable<StoredLedger["ir3Details"]> };
    case "incomeReturns":
      return { ...ledger, incomeReturns: (event.before ?? []) as NonNullable<StoredLedger["incomeReturns"]> };
    case "irdRecords":
      return { ...ledger, irdRecords: (event.before ?? []) as NonNullable<StoredLedger["irdRecords"]> };
    case "filedReturn": {
      // Only this return moves: the one kept is taken out and what it replaced,
      // if anything, put back. Returns marked as filed since stay.
      const kept = event.after as FiledReturn | null;
      const was = event.before as FiledReturn | null;
      const rest = (ledger.filedReturns ?? []).filter((f) => kept === null || filedKey(f) !== filedKey(kept));
      const filedReturns = (was === null || was === undefined ? rest : [...rest, was]).sort((a, b) =>
        a.periodEnd.localeCompare(b.periodEnd),
      );
      return { ...ledger, filedReturns };
    }
    case "pinnedReference": {
      if (event.before === null || event.before === undefined) {
        const { pinnedReference: _gone, ...rest } = ledger;
        return rest;
      }
      return { ...ledger, pinnedReference: event.before as NonNullable<StoredLedger["pinnedReference"]> };
    }
    case "betweenLines": {
      if (event.before === null || event.before === undefined) {
        const { betweenLines: _gone, ...rest } = ledger;
        return rest;
      }
      return { ...ledger, betweenLines: event.before as NonNullable<StoredLedger["betweenLines"]> };
    }
    case "lockDates": {
      if (event.before === null || event.before === undefined) {
        const { lockDates: _gone, ...rest } = ledger;
        return rest;
      }
      return { ...ledger, lockDates: event.before as NonNullable<StoredLedger["lockDates"]> };
    }
    case "aiAutoSuggest": {
      if (event.before === true) return { ...ledger, aiAutoSuggest: true };
      const { aiAutoSuggest: _gone, ...rest } = ledger;
      return rest;
    }
    case "nightly": {
      if (event.before === true) return { ...ledger, nightly: true };
      const { nightly: _gone, ...rest } = ledger;
      return rest;
    }
    case "xeroBankNumbers": {
      if (event.before === null || event.before === undefined) {
        const { xeroBankNumbers: _gone, ...rest } = ledger;
        return rest;
      }
      return { ...ledger, xeroBankNumbers: event.before as Record<string, string> };
    }
    case "openingDocuments": {
      if (event.before === null || event.before === undefined) {
        const { openingDocuments: _gone, ...rest } = ledger;
        return rest;
      }
      return { ...ledger, openingDocuments: event.before as NonNullable<StoredLedger["openingDocuments"]> };
    }
    case "agentStatements":
      return {
        ...ledger,
        agentStatements: (event.before ?? []) as NonNullable<StoredLedger["agentStatements"]>,
      };
    case "assets":
      return { ...ledger, assets: (event.before ?? []) as NonNullable<StoredLedger["assets"]> };
    case "payroll":
      return { ...ledger, payroll: (event.before ?? { employees: [], payRuns: [] }) as NonNullable<StoredLedger["payroll"]> };
    case "modules":
      return { ...ledger, modules: (event.before ?? {}) as NonNullable<StoredLedger["modules"]> };
    case "tripLog":
      return { ...ledger, tripLog: (event.before ?? { vehicles: [], trips: [], years: [] }) as NonNullable<StoredLedger["tripLog"]> };
    case "tenancies":
      return { ...ledger, tenancies: (event.before ?? []) as NonNullable<StoredLedger["tenancies"]> };
    case "societyReport":
      return { ...ledger, societyReports: (event.before ?? {}) as NonNullable<StoredLedger["societyReports"]> };
    case "ir4Return":
      return { ...ledger, ir4Returns: (event.before ?? {}) as NonNullable<StoredLedger["ir4Returns"]> };
    case "ir7Return":
      return { ...ledger, ir7Returns: (event.before ?? {}) as NonNullable<StoredLedger["ir7Returns"]> };
    case "trustReturn":
      return { ...ledger, trustReturns: (event.before ?? {}) as NonNullable<StoredLedger["trustReturns"]> };
    case "ir9":
      return { ...ledger, ir9Returns: (event.before ?? {}) as NonNullable<StoredLedger["ir9Returns"]> };
    case "performanceReport": {
      const before = (event.before ?? {}) as { lines?: NonNullable<StoredLedger["tier4Lines"]> } & NonNullable<StoredLedger["performanceReports"]>;
      if (before.lines !== undefined) return { ...ledger, tier4Lines: before.lines };
      return { ...ledger, performanceReports: before as NonNullable<StoredLedger["performanceReports"]> };
    }
    case "donationReceipts":
      return { ...ledger, donationReceipts: (event.before ?? []) as NonNullable<StoredLedger["donationReceipts"]> };
    case "grants": {
      const before = (event.before ?? {}) as { grants?: NonNullable<StoredLedger["grants"]>; grantLinks?: NonNullable<StoredLedger["grantLinks"]> };
      return { ...ledger, grants: before.grants ?? [], grantLinks: before.grantLinks ?? {} };
    }
    case "propertyCare":
      return { ...ledger, propertyCare: (event.before ?? {}) as NonNullable<StoredLedger["propertyCare"]> };
    case "yearEnd": {
      const before = (event.before ?? {}) as Pick<StoredLedger, "vehicleUse" | "prepayments">;
      return { ...ledger, vehicleUse: before.vehicleUse ?? [], prepayments: before.prepayments ?? [] };
    }
    // Rules live outside the ledger, so the caller applies these itself.
    case "rule":
    case "codeTreatment":
      return ledger;
    case "varianceNote":
      return { ...ledger, varianceNotes: (event.before ?? []) as VarianceNote[] };
    case "chartRemoved": {
      // The treatments go back to the rules in History's undo, which keeps them.
      const held = event.before as { accounts?: Account[] } | Account[] | null;
      const back = Array.isArray(held) ? held : (held?.accounts ?? []);
      const chart = [...(ledger.chart ?? [])];
      for (const account of back) if (!chart.some((a) => a.code === account.code && a.name === account.name)) chart.push(account);
      return { ...ledger, chart };
    }
    case "invoiceBatch": {
      const made = new Set(((event.after ?? []) as Invoice[]).map((i) => documentKey(i)));
      return { ...ledger, invoices: (ledger.invoices ?? []).filter((i) => !made.has(documentKey(i))) };
    }
    case "timeApproval":
      return { ...ledger, timeApproval: event.before === true };
    case "emailWording":
      return { ...ledger, emailWording: (event.before ?? {}) as NonNullable<StoredLedger["emailWording"]> };
    case "settings":
      return { ...ledger, settings: (event.before ?? {}) as NonNullable<StoredLedger["settings"]> };
    case "invoiceMessages":
      return { ...ledger, invoiceMessages: (event.before ?? []) as NonNullable<StoredLedger["invoiceMessages"]> };
    case "attachments":
      return { ...ledger, attachments: (event.before ?? []) as NonNullable<StoredLedger["attachments"]> };
    case "creditAllocations":
      return { ...ledger, creditAllocations: (event.before ?? []) as NonNullable<StoredLedger["creditAllocations"]> };
    case "register": {
      const id = event.targetId ?? "";
      const was = event.before as RegisterSnapshot | null;
      const transactions = ledger.transactions.filter((t) => t.id !== id);
      const overrides = { ...(ledger.overrides ?? {}) };
      const splits = { ...(ledger.splits ?? {}) };
      delete overrides[id];
      delete splits[id];
      if (was !== null && was !== undefined) {
        transactions.push(was.transaction);
        if (was.override !== null) overrides[id] = was.override;
        if (was.split !== null) splits[id] = was.split;
      }
      return { ...ledger, transactions, overrides, splits };
    }
    case "reclassify": {
      const books = restoreMove(movableBooks(ledger), event.before as MoveSnapshot);
      return { ...ledger, overrides: books.overrides, splits: books.splits, manualJournals: [...books.manualJournals], invoices: [...books.invoices] };
    }
  }
}

/** What moving lines between accounts can change, as these books hold it. */
export function movableBooks(ledger: StoredLedger): MovableBooks {
  return {
    overrides: ledger.overrides ?? {},
    splits: ledger.splits ?? {},
    manualJournals: ledger.manualJournals ?? [],
    invoices: ledger.invoices ?? [],
  };
}

/** Rule changes are reversed against the rule set, not the ledger. */
export function reverseRule(
  rules: { rules?: CategoryRule[]; codeTreatments?: Record<string, unknown> },
  event: LedgerEvent,
): { rules?: CategoryRule[]; codeTreatments?: Record<string, unknown> } {
  if (event.kind === "rule") {
    const list = [...(rules.rules ?? [])];
    const index = Number(event.targetId);
    if (!Number.isInteger(index)) return rules;
    if (event.before === null || event.before === undefined) list.splice(index, 1);
    else if (event.after === null || event.after === undefined) {
      list.splice(index, 0, event.before as CategoryRule);
    } else list[index] = event.before as CategoryRule;
    return { ...rules, rules: list };
  }
  if (event.kind === "codeTreatment") {
    const treatments = { ...(rules.codeTreatments ?? {}) };
    if (event.before === null || event.before === undefined) delete treatments[event.targetId ?? ""];
    else treatments[event.targetId ?? ""] = event.before;
    return { ...rules, codeTreatments: treatments };
  }
  return rules;
}

/** Human wording for the kinds, used in the history list. */
export const KIND_LABELS: Record<EventKind, string> = {
  coding: "Coding",
  split: "Split",
  chart: "Chart of accounts",
  chartSubTypes: "Account sub-types",
  contacts: "Customers and vendors",
  reconciliation: "Bank statement reconciled",
  budgets: "Budgets",
  aiReviews: "AI accounts check",
  xeroHistory: "Xero history and notes",
  items: "Products and services",
  classes: "Classes",
  time: "Time",
  aupayroll: "Payroll",
  uspayroll: "Payroll",
  stock: "Stock count",
  entities: "Entities",
  codingBatch: "Coding (batch)",
  transferBatch: "Transfers (batch)",
  invoiceMatch: "Invoice match",
  invoice: "Invoice",
  creditNoteLinks: "Credit note",
  transfer: "Transfer",
  openingBalance: "Opening balances",
  disposal: "Asset disposal",
  manualJournal: "Manual journal",
  rule: "Rule",
  codeTreatment: "GST treatment",
  taxExtras: "Other income",
  ir3Details: "IR3 details",
  incomeReturns: "Filed income tax return",
  irdRecords: "IRD reconciliation",
  filedReturn: "Filed GST return",
  postingRun: "Posting run",
  xeroBankNumbers: "Xero bank account numbers",
  aiAutoSuggest: "AI suggestions when the books open",
  nightly: "Ready every morning",
  restore: "Restored from a backup",
  undo: "Undone",
  lockDates: "Lock dates",
  betweenLines: "Money between entities on confirmed lines",
  pinnedReference: "Coded history lines said to be bank lines",
  openingDocuments: "Invoices and bills open at the start",
  agentStatements: "Property manager statement",
  yearEnd: "Year-end adjustments",
  tripLog: "Vehicle trips",
  modules: "Modules",
  tenancies: "Tenancies",
  propertyCare: "Property jobs and checks",
  grants: "Grants",
  donationReceipts: "Donation receipts",
  performanceReport: "Performance report",
  ir9: "IR9 worksheet",
  trustReturn: "Trust return",
  ir7Return: "IR7 worksheet",
  ir4Return: "IR4 worksheet",
  societyReport: "Society statements",
  payroll: "Payroll",
  assets: "Fixed assets",
  varianceNote: "GST explanation",
  reclassify: "Lines moved to another account",
  register: "Register",
  creditAllocations: "Credit used",
  attachments: "Files",
  invoiceMessages: "Invoice messages",
  emailWording: "Email wording",
  settings: "Settings",
  timeApproval: "Time approval",
  chartRemoved: "Accounts removed",
  invoiceBatch: "Quick entry",
  jobs: "Jobs",
  chartImport: "Chart of accounts loaded",
  fxRates: "Exchange rates",
  purchaseOrders: "Purchase orders",
  deposit: "Customer deposits",
  stockAdjustments: "Stock adjustments",
};

/** How often one bank line's coding has been changed, and the latest change. */
export interface LineChanges {
  count: number;
  last: LedgerEvent;
}

let changesFor: { events: readonly LedgerEvent[]; byLine: Map<string, LineChanges> } | null = null;

/**
 * Every change History holds to each bank line, by transaction id.
 *
 * So Reconcile can say a line was recoded where the line is, rather than only
 * on a page nobody reviewing the books would think to open. Worked out once
 * per change to the log, not once per row drawn.
 */
export function changesByLine(events: readonly LedgerEvent[]): Map<string, LineChanges> {
  if (changesFor !== null && changesFor.events === events) return changesFor.byLine;
  const byLine = new Map<string, LineChanges>();
  const touch = (id: string | undefined, event: LedgerEvent): void => {
    if (id === undefined || id === "") return;
    const held = byLine.get(id);
    byLine.set(id, {
      count: (held?.count ?? 0) + 1,
      last: held !== undefined && held.last.at > event.at ? held.last : event,
    });
  };
  for (const event of events) {
    switch (event.kind) {
      case "coding":
      case "deposit":
      case "split":
      case "invoiceMatch":
        touch(event.targetId, event);
        break;
      case "transfer": {
        const pair = (event.before ?? event.after) as Partial<TransferPair> | null;
        touch(pair?.from ?? event.targetId, event);
        touch(pair?.to, event);
        break;
      }
      case "codingBatch":
        for (const entry of (event.before ?? []) as CodingBatchEntry[]) touch(entry.id, event);
        break;
      case "transferBatch":
        for (const pair of (event.after ?? []) as TransferPair[]) {
          touch(pair.from, event);
          touch(pair.to, event);
        }
        break;
      default:
        break;
    }
  }
  changesFor = { events, byLine };
  return byLine;
}
