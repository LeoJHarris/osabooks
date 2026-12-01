import {
  accountEntityKey,
  canonicalType,
  commitEntries,
  emptyEntityModel,
  entriesForSource,
  fromPostedJournal,
  migrateJournalsToPosted,
  postManualJournal,
  reverseAndRepost,
  reverseEntries,
  splitAccountLabel,
} from "@nzosa/core";
import type {
  AccountMetaLookup,
  IsoDate,
  LedgerEntry,
  LedgerEntryDraft,
  ManualJournal,
  PostedJournal,
  PostedPart,
  PostedWatermarks,
  PostingOptions,
} from "@nzosa/core";
import { state } from "./state.js";
import { partChanged } from "./store.js";
import type { StoredLedger } from "./store.js";

/**
 * Web-layer coordinator for the append-only persisted General Ledger (`posted`).
 *
 * Upholds Accounting Principles P1–P6 & P9:
 * - Never mutates or deletes existing `posted.entries[id]` or `posted.reversals`.
 * - Edits/deletions in unlocked periods always append mirror reversals + replacements.
 * - Multi-entry postings (e.g. primary journal + inter-entity companion) share one
 *   `groupId` so they reverse atomically.
 * - No-op on legacy unmigrated books (`posted.migratedAt === undefined`) so
 *   existing books remain unaffected until migrated with 0-cent parity.
 */

export function isPersistedGl(ledger: StoredLedger): boolean {
  return ledger.posted?.migratedAt !== undefined;
}

/** Build an `AccountMetaLookup` from the current chart and entity model. */
export function buildAccountMeta(ledger: StoredLedger = state.ledger): AccountMetaLookup {
  const model = ledger.entities ?? emptyEntityModel();
  const banks = new Set(ledger.transactions.map((t) => t.account));
  const byCode = new Map<string, { accountType: string; entityId: string }>();

  for (const account of state.chart) {
    const code = account.code.trim();
    const type = canonicalType(account.type) || account.type.trim().toLowerCase() || "other";
    const entityId = model.accounts[accountEntityKey(account)] ?? "";
    if (code !== "") byCode.set(code, { accountType: type, entityId });
    const name = account.name.trim();
    if (name !== "" && !byCode.has(name)) byCode.set(name, { accountType: type, entityId });
  }

  return (accountCode: string) => {
    const hit = byCode.get(accountCode);
    if (hit !== undefined) return hit;
    if (banks.has(accountCode)) {
      const serves = model.banks[accountCode] ?? [];
      return { accountType: "bank", entityId: serves.length === 1 ? serves[0]! : "" };
    }
    return { accountType: "other", entityId: "" };
  };
}

export interface SyncSourceOptions {
  /** Human reason recorded on reversing/replacement entries. */
  reason?: string;
  /** Optional late GST claim period end date. */
  claimIn?: IsoDate;
  /** Optional inter-entity companion generator (committed atomically under the same groupId). */
  companions?: (journals: readonly PostedJournal[]) => PostedJournal[];
  /** Optional updated sub-ledger watermarks to persist with this commit. */
  watermarks?: PostedWatermarks;
}

/**
 * Synchronise a single posting source (`sourceRef`) into `ledger.posted`.
 *
 * - If `ledger` is not yet in persisted-GL mode, returns `ledger` unchanged.
 * - If active entries exist and `journals` is empty -> appends mirror reversals.
 * - If active entries exist and `journals` is non-empty -> atomic `reverseAndRepost`.
 * - If no active entries exist and `journals` is non-empty -> `commitEntries`.
 */
export function syncSourceToPosted(
  ledger: StoredLedger,
  sourceRef: string,
  journals: readonly PostedJournal[],
  options: SyncSourceOptions = {},
): { ledger: StoredLedger; created: LedgerEntry[]; reversals: LedgerEntry[] } {
  const posted = ledger.posted;
  if (posted?.migratedAt === undefined) {
    return { ledger, created: [], reversals: [] };
  }

  const companions = journals.length > 0 && options.companions ? options.companions(journals) : [];
  const combined = [...journals, ...companions];
  const accountMeta = buildAccountMeta(ledger);
  const postedAt = new Date().toISOString();
  const postedBy = state.who.trim();
  const active = entriesForSource(posted, sourceRef);
  const activeIds = active.map((e) => e.id);
  const groupId = combined.length > 1 ? `grp_${sourceRef}_${posted.nextSeq}` : undefined;

  const drafts: LedgerEntryDraft[] = combined.map((journal, idx) =>
    fromPostedJournal(journal, {
      sourceRef: idx < journals.length ? sourceRef : `between:${sourceRef}`,
      accountMeta,
      ...(options.claimIn !== undefined ? { claimIn: options.claimIn } : {}),
      ...(groupId !== undefined ? { groupId } : {}),
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
    }),
  );

  let nextPosted: PostedPart = posted;
  let created: LedgerEntry[] = [];
  let reversals: LedgerEntry[] = [];

  if (drafts.length === 0) {
    if (activeIds.length === 0) return { ledger, created: [], reversals: [] };
    const rev = reverseEntries(posted, activeIds, {
      postedAt,
      ...(postedBy !== "" ? { postedBy } : {}),
      reason: options.reason ?? `Removed ${sourceRef}`,
      ...(ledger.lockDates !== undefined ? { locks: ledger.lockDates } : {}),
      ...(options.watermarks !== undefined ? { watermarks: options.watermarks } : {}),
    });
    nextPosted = rev.posted;
    reversals = rev.reversals;
  } else if (activeIds.length > 0) {
    const res = reverseAndRepost(posted, activeIds, drafts, {
      postedAt,
      ...(postedBy !== "" ? { postedBy } : {}),
      reason: options.reason ?? `Updated ${sourceRef}`,
      ...(ledger.lockDates !== undefined ? { locks: ledger.lockDates } : {}),
      ...(groupId !== undefined ? { newGroupId: groupId } : {}),
      ...(options.watermarks !== undefined ? { watermarks: options.watermarks } : {}),
    });
    nextPosted = res.posted;
    reversals = res.reversals;
    created = res.created;
  } else {
    const res = commitEntries(posted, drafts, {
      postedAt,
      ...(postedBy !== "" ? { postedBy } : {}),
      ...(groupId !== undefined ? { groupId } : {}),
      ...(ledger.lockDates !== undefined ? { locks: ledger.lockDates } : {}),
      ...(options.watermarks !== undefined ? { watermarks: options.watermarks } : {}),
    });
    nextPosted = res.posted;
    created = res.created;
  }

  partChanged("posted");
  return {
    ledger: { ...ledger, posted: nextPosted },
    created,
    reversals,
  };
}

export function canonicalSourceRef(journal: PostedJournal): string {
  if (journal.source === "transfer") return `xfer:${journal.transactionId}`;
  if (journal.source === "bank") {
    const colon = journal.transactionId.lastIndexOf(":");
    const base = colon > 0 && /^\d+$/.test(journal.transactionId.slice(colon + 1))
      ? journal.transactionId.slice(0, colon)
      : journal.transactionId;
    return `tx:${base}`;
  }
  if (journal.document !== undefined) return `doc:${journal.document}`;
  return journal.transactionId;
}

/**
 * One-time 0-cent parity migration of a derived book into persisted-GL mode.
 */
export function migrateBookToPosted(
  ledger: StoredLedger,
  derivedJournals: readonly PostedJournal[],
  options: { watermarks?: PostedWatermarks } = {},
): { ledger: StoredLedger; parityOk: boolean; diffs: string[] } {
  const migratedAt = new Date().toISOString();
  const postedBy = state.who.trim() || "migration";
  const overrides = ledger.overrides ?? {};

  const result = migrateJournalsToPosted(derivedJournals, {
    migratedAt,
    postedBy,
    accountMeta: buildAccountMeta(ledger),
    sourceRefFor: (j) => canonicalSourceRef(j),
    claimInFor: (j) => overrides[j.transactionId]?.claimIn,
    ...(options.watermarks !== undefined ? { watermarks: options.watermarks } : {}),
  });

  if (!result.parityOk) {
    return { ledger, parityOk: false, diffs: result.diffs };
  }

  partChanged("posted");
  return {
    ledger: { ...ledger, posted: result.posted },
    parityOk: true,
    diffs: [],
  };
}

/** Build `PostingOptions` matching `books.ts` chart resolution for manual/agent/US-pay journals. */
export function chartPostingOptions(extra: Partial<PostingOptions> = {}): PostingOptions {
  const byName = new Map(state.chart.map((a) => [a.name.trim().toLowerCase(), a]));
  return {
    resolveAccount: (code: string) => {
      const { code: digits, name } = splitAccountLabel(code);
      const account = byName.get(name.toLowerCase());
      return { code: digits || account?.code || "", name: account?.name ?? name };
    },
    ...extra,
  };
}

/**
 * Diff `before` vs `after` ManualJournal[] and commit/reverse/repost ONLY the
 * journals that actually changed (strictly upholding P2, P3, P4).
 */
export function syncManualJournalsDiff(
  ledger: StoredLedger,
  before: readonly ManualJournal[],
  after: readonly ManualJournal[],
  options: {
    postingOptions?: PostingOptions;
    companions?: (journals: readonly PostedJournal[]) => PostedJournal[];
    reason?: string;
  } = {},
): StoredLedger {
  if (!isPersistedGl(ledger)) return ledger;
  const prevById = new Map(before.map((j) => [j.id, j]));
  const nextById = new Map(after.map((j) => [j.id, j]));
  const ids = new Set([...prevById.keys(), ...nextById.keys()]);
  const postOpts = options.postingOptions ?? chartPostingOptions();

  let current = ledger;
  for (const id of ids) {
    const prev = prevById.get(id);
    const next = nextById.get(id);
    if (prev !== undefined && next !== undefined && JSON.stringify(prev) === JSON.stringify(next)) {
      continue;
    }
    const postedJournal = next !== undefined ? postManualJournal(next, postOpts) : null;
    const res = syncSourceToPosted(
      current,
      `mj:${id}`,
      postedJournal !== null ? [postedJournal] : [],
      {
        ...(options.companions !== undefined ? { companions: options.companions } : {}),
        reason: options.reason ?? (postedJournal === null ? `Deleted manual journal ${id}` : `Saved manual journal ${id}`),
      },
    );
    current = res.ledger;
  }
  return current;
}

/**
 * Diff `beforeRuns` vs `afterRuns` by `run.id` and commit/reverse/repost ONLY
 * the pay runs that actually changed — so changing `payroll.accounts` later
 * NEVER retroactively moves already-posted historical pay runs (Principle P4).
 */
export function syncPayRunsDiff<R extends { id: string }>(
  ledger: StoredLedger,
  region: "nz" | "au" | "us",
  beforeRuns: readonly R[],
  afterRuns: readonly R[],
  buildJournalForRun: (run: R) => PostedJournal | null,
  options: {
    companions?: (journals: readonly PostedJournal[]) => PostedJournal[];
    reason?: string;
  } = {},
): StoredLedger {
  if (!isPersistedGl(ledger)) return ledger;
  const prevById = new Map(beforeRuns.map((r) => [r.id, r]));
  const nextById = new Map(afterRuns.map((r) => [r.id, r]));
  const ids = new Set([...prevById.keys(), ...nextById.keys()]);

  let current = ledger;
  for (const id of ids) {
    const prev = prevById.get(id);
    const next = nextById.get(id);
    if (prev !== undefined && next !== undefined && JSON.stringify(prev) === JSON.stringify(next)) {
      continue;
    }
    const journal = next !== undefined ? buildJournalForRun(next) : null;
    const res = syncSourceToPosted(
      current,
      `pay:${region}:${id}`,
      journal !== null ? [journal] : [],
      {
        ...(options.companions !== undefined ? { companions: options.companions } : {}),
        reason: options.reason ?? (journal === null ? `Deleted ${region.toUpperCase()} pay run ${id}` : `Posted ${region.toUpperCase()} pay run ${id}`),
      },
    );
    current = res.ledger;
  }
  return current;
}

/**
 * Commit an explicit batch run (Depreciation, Disposal, FX Revaluation, Stock,
 * or Year-End Adjustments) into `ledger.posted` with optional watermark updates.
 */
export function postExplicitBatch(
  ledger: StoredLedger,
  sourceRef: string,
  journals: readonly PostedJournal[],
  options: SyncSourceOptions = {},
): { ledger: StoredLedger; created: LedgerEntry[]; reversals: LedgerEntry[] } {
  return syncSourceToPosted(ledger, sourceRef, journals, options);
}
