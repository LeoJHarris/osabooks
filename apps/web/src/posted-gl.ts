import {
  accountEntityKey,
  bankOwner as coreBankOwner,
  canonicalType,
  commitEntries,
  emptyEntityModel,
  entriesForSource,
  entriesMatchDrafts,
  entriesToChange,
  fromPostedJournal,
  migrateJournalsToPosted,
  reverseAndRepost,
  reverseEntries,
} from "@nzosa/core";
import type {
  AccountMetaLookup,
  IsoDate,
  LedgerEntry,
  LedgerEntryDraft,
  PostedJournal,
  PostedPart,
  PostedWatermarks,
} from "@nzosa/core";
import { currentSession } from "./cloud.js";
import { canonicalSourceRef, upgradeSourceRefs } from "./source-refs.js";
import { state } from "./state.js";
import { backendKind, partChanged } from "./store.js";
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

/**
 * Who a posting is recorded as by (P12): the name given in these books, else
 * the signed-in account, else where it was posted. Folder books with no name
 * set posted with no one at all (F4); "this computer" is at least true, and
 * says a name was never given.
 */
export function postingAuthor(): string {
  const named = state.who.trim() || currentSession()?.email?.trim() || "";
  if (named !== "") return named;
  return backendKind() === "folder" ? "OsaBooks on this computer (no name set)" : "this browser (no name set)";
}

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
      const owner = serves.length === 1 ? serves[0]! : (coreBankOwner(model, accountCode) ?? "");
      return { accountType: "bank", entityId: owner };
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
  /**
   * Older names the same record may be posted under (before posting used the
   * name the upgrade gives it): what is active under them is replaced too.
   */
  legacyRefs?: readonly string[];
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
  const postedBy = postingAuthor();
  // What is posted for this record now: under its name, any older name, and
  // the money between entities that went with each.
  const refs = [sourceRef, ...(options.legacyRefs ?? [])];
  // Books upgraded before companions were named so kept each under its
  // primary's bare transaction id: found there too, so an edit reverses it.
  const bareIds = new Set([
    ...refs.filter((r) => r.startsWith("tx:")).map((r) => r.slice(3)),
    ...journals.map((j) => j.transactionId),
  ]);
  const active = [...new Map(
    [
      ...refs.flatMap((r) => [...entriesForSource(posted, r), ...entriesForSource(posted, `between:${r}`)]),
      ...[...bareIds].flatMap((id) => entriesForSource(posted, id).filter((e) => e.source === "between")),
    ].map((e) => [e.id, e]),
  ).values()];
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

  // Already posted as it stands: nothing to reverse or post again. This is
  // what makes it safe to sync one record from more than one place.
  if (entriesMatchDrafts(active, drafts)) {
    if (options.watermarks === undefined) return { ledger, created: [], reversals: [] };
    partChanged("posted");
    return { ledger: { ...ledger, posted: { ...posted, watermarks: options.watermarks } }, created: [], reversals: [] };
  }

  let nextPosted: PostedPart = posted;
  let created: LedgerEntry[] = [];
  let reversals: LedgerEntry[] = [];

  if (drafts.length === 0) {
    if (activeIds.length === 0) return { ledger, created: [], reversals: [] };
    const rev = reverseEntries(posted, activeIds, {
      postedAt,
      postedBy,
      reason: options.reason ?? `Removed ${sourceRef}`,
      ...(ledger.lockDates !== undefined ? { locks: ledger.lockDates } : {}),
      ...(options.watermarks !== undefined ? { watermarks: options.watermarks } : {}),
    });
    nextPosted = rev.posted;
    reversals = rev.reversals;
  } else if (activeIds.length > 0) {
    // Only what changed: entries that still stand are kept, the rest are
    // reversed on their own (not with their whole group), and only the new
    // drafts are posted.
    const change = entriesToChange(active, drafts);
    // A new entry joins the group of the entries kept beside it -- a primary
    // with its between-entity companion -- so the record still reverses as one
    // (P3, P9). Posted on its own, the edited primary had a group of its own,
    // or none, and a reversal by group would take the companion without it.
    // Joining adds an entry to the group; no posted entry is changed.
    const keptGroup = change.keep.find((e) => e.groupId !== undefined)?.groupId;
    const post = keptGroup !== undefined ? change.post.map((d) => ({ ...d, groupId: keptGroup })) : change.post;
    const newGroup = keptGroup ?? (change.post.length > 1 ? groupId : undefined);
    const res = reverseAndRepost(posted, change.reverse.map((e) => e.id), post, {
      postedAt,
      postedBy,
      reason: options.reason ?? `Updated ${sourceRef}`,
      expandGroup: false,
      ...(ledger.lockDates !== undefined ? { locks: ledger.lockDates } : {}),
      ...(newGroup !== undefined ? { newGroupId: newGroup } : {}),
      ...(options.watermarks !== undefined ? { watermarks: options.watermarks } : {}),
    });
    nextPosted = res.posted;
    reversals = res.reversals;
    created = res.created;
  } else {
    const res = commitEntries(posted, drafts, {
      postedAt,
      postedBy,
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
    // Each between-entity journal under its primary's name, as a later sync
    // looks for it: named otherwise, an edit posted a second one beside it.
    sourceRefFor: upgradeSourceRefs(derivedJournals),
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

export { canonicalSourceRef };
