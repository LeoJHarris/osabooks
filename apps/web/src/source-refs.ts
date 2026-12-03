import type { PostedJournal } from "@nzosa/core";

/**
 * The name a journal is posted under: the same name the upgrade gives it, so
 * a later change to the record finds what the upgrade posted and replaces it
 * rather than posting beside it.
 */
export function canonicalSourceRef(journal: PostedJournal): string {
  if (journal.source === "transfer") {
    return `xfer:${journal.transactionId.replace(/:(out|in)$/, "")}`;
  }
  if (journal.source === "bank") {
    const colon = journal.transactionId.lastIndexOf(":");
    const base = colon > 0 && /^\d+$/.test(journal.transactionId.slice(colon + 1))
      ? journal.transactionId.slice(0, colon)
      : journal.transactionId;
    return `tx:${base}`;
  }
  // A document's revaluation at a balance date is posted by the FX revaluation
  // run, each date on its own, not with the document: a year end passing is
  // not a change to the invoice.
  if (journal.source === "fx" && journal.adjusting === true) return journal.transactionId;
  if (journal.document !== undefined) return `doc:${journal.document}`;
  return journal.transactionId;
}

/**
 * Names for a whole set of journals posted at once by the upgrade.
 *
 * A between-entity journal shares its primary's transaction id. Posted under
 * that id -- or under the primary's own `doc:` name -- a later sync, which
 * looks for companions under `between:<primary's name>`, never found it: the
 * edit reversed the primary, kept the old companion and posted a new one,
 * and the money between the entities counted twice (Principle P9).
 */
export function upgradeSourceRefs(journals: readonly PostedJournal[]): (journal: PostedJournal) => string {
  const primaries = new Map<string, PostedJournal>();
  for (const journal of journals) {
    if (journal.source !== "between" && !primaries.has(journal.transactionId)) primaries.set(journal.transactionId, journal);
  }
  return (journal) => {
    if (journal.source !== "between") return canonicalSourceRef(journal);
    const primary = primaries.get(journal.transactionId);
    return `between:${primary !== undefined ? canonicalSourceRef(primary) : journal.transactionId}`;
  };
}
