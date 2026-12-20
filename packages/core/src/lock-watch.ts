/**
 * Lock dates enforced where books are stored, as a refusal of the save itself.
 *
 * The page refuses a change that would move a locked figure (lock.ts), but a
 * page is not the only thing that writes: a stale second tab, an older copy of
 * the app, or a script can send a part straight to the store. Hosted books
 * refuse those in the database (`lock_watch_note` and `lock_watch_changes`,
 * supabase/migrations 20261202000000 and 20261203150000, error 42501). This is
 * the same rule for books kept in a folder, run by the local server before a
 * part is written, so every place books are stored holds the locks alike.
 *
 * It mirrors the SQL rule for rule. A change to one is a change to both, and
 * the tests in lock-watch.test.js are the cases each must agree on.
 */

/** One record a save would change inside a locked period. */
export interface LockWatchChange {
  kind: string;
  key: string;
  date: string;
}

/** The lock dates a decisions part holds; blank counts as not set. */
export function lockWatchDates(decisions: unknown): { year: string | null; gst: string | null } {
  const locks = (decisions as { lockDates?: { year?: unknown; gst?: unknown } } | null | undefined)?.lockDates;
  const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
  return { year: text(locks?.year), gst: text(locks?.gst) };
}

type Json = unknown;

/** Equality of two JSON values regardless of key order, as jsonb compares them. */
function same(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as Json[];
    return a.length === bb.length && a.every((v, i) => same(v, bb[i]));
  }
  const ak = Object.keys(a as object).filter((k) => (a as Record<string, Json>)[k] !== undefined);
  const bk = Object.keys(b as object).filter((k) => (b as Record<string, Json>)[k] !== undefined);
  if (ak.length !== bk.length) return false;
  return ak.every((k) => same((a as Record<string, Json>)[k], (b as Record<string, Json>)[k]));
}

/** A value as jsonb_build_object holds it: a missing one is JSON null. */
const held = (v: Json): Json => (v === undefined ? null : v);

function rows(data: Json): Record<string, Json>[] {
  return Array.isArray(data) ? (data.filter((r) => r !== null && typeof r === "object") as Record<string, Json>[]) : [];
}

function str(v: Json): string | undefined {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined;
}

/** An invoice as the lock compares it: what changes its figures, not its paperwork. */
function docFigures(doc: Record<string, Json>): Json {
  const status = str(doc["status"])?.toLowerCase() ?? "";
  return {
    kind: held(doc["kind"]),
    issued: held(doc["issued"]),
    total: held(doc["total"]),
    tax: held(doc["tax"]),
    lines: held(doc["lines"]),
    status: ["draft", "voided", "deleted", "estimate"].includes(status) ? held(doc["status"]) : null,
  };
}

/** Records dated up to `upto`, keyed, compared old with new: those that differ. */
function changedRows(
  kind: string,
  before: Record<string, Json>[],
  after: Record<string, Json>[],
  upto: string,
  keyOf: (r: Record<string, Json>) => string,
  labelOf: (r: Record<string, Json>) => string,
  dateOf: (r: Record<string, Json>) => string | undefined,
  valueOf: (r: Record<string, Json>) => Json,
): LockWatchChange[] {
  const inLock = (list: Record<string, Json>[]): Map<string, Record<string, Json>> => {
    const map = new Map<string, Record<string, Json>>();
    for (const r of list) {
      const d = dateOf(r);
      if (d !== undefined && d <= upto) map.set(keyOf(r), r);
    }
    return map;
  };
  const was = inLock(before);
  const now = inLock(after);
  const out: LockWatchChange[] = [];
  for (const key of new Set([...was.keys(), ...now.keys()])) {
    const o = was.get(key);
    const n = now.get(key);
    if (o !== undefined && n !== undefined && same(valueOf(o), valueOf(n))) continue;
    const r = (o ?? n)!;
    out.push({ kind, key: labelOf(r), date: dateOf(r) ?? "" });
  }
  return out;
}

function at(data: Json, ...path: string[]): Json {
  let v: Json = data;
  for (const p of path) {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return undefined;
    v = (v as Record<string, Json>)[p];
  }
  return v;
}

/**
 * What a save of one part would change in a locked period: bank lines,
 * invoices, and the codings, splits, matches, transfers and manual journals
 * held in decisions. Empty when nothing locked moves. `txns` is the bank lines
 * as they are now, which date the decisions about them.
 */
export function lockWatchChanges(
  part: string,
  before: Json,
  after: Json,
  yearLock: string | null,
  gstLock: string | null,
  txns: Json,
): LockWatchChange[] {
  const upto = [yearLock ?? "", gstLock ?? ""].reduce((a, b) => (a > b ? a : b));
  if (upto === "") return [];

  if (part === "transactions") {
    const withoutExtras = (r: Record<string, Json>): Json => {
      const { extras: _extras, ...rest } = r;
      return rest;
    };
    return changedRows(
      "bank line", rows(before), rows(after), upto,
      (r) => str(r["id"]) ?? "", (r) => str(r["id"]) ?? "", (r) => str(r["date"]), withoutExtras,
    );
  }

  if (part === "invoices") {
    return changedRows(
      "invoice", rows(before), rows(after), upto,
      (r) => `${str(r["kind"]) ?? ""}:${str(r["number"]) ?? ""}`,
      (r) => str(r["number"]) ?? "",
      (r) => str(r["issued"]),
      docFigures,
    );
  }

  if (part !== "decisions") return [];

  const all = rows(txns).map((t) => ({ id: str(t["id"]) ?? "", d: str(t["date"]) ?? "" }));
  const dated = all.filter((t) => t.d !== "" && t.d <= upto);
  const out: LockWatchChange[] = [];
  const override = (data: Json, id: string, field: string): Json => held(at(data, "overrides", id, field));

  for (const t of dated) {
    const inYear = yearLock !== null && t.d <= yearLock;
    const fields = inYear ? ["code", "treatment", "side", "claimIn"] : ["treatment", "side", "claimIn"];
    const was = Object.fromEntries(fields.map((f) => [f, override(before, t.id, f)]));
    const now = Object.fromEntries(fields.map((f) => [f, override(after, t.id, f)]));
    if (!same(was, now)) out.push({ kind: "coding", key: t.id, date: t.d });
  }
  for (const t of dated) {
    const wasConfirmed = String(at(before, "overrides", t.id, "confirmed") ?? "false") === "true";
    const nowConfirmed = String(at(after, "overrides", t.id, "confirmed") ?? "false") === "true";
    if (wasConfirmed && !nowConfirmed) out.push({ kind: "unconfirmed", key: t.id, date: t.d });
    // Confirming one in a finished year posts to it. (Under the GST lock alone
    // a confirm may be allowed -- an unregistered entity's line, an exempt
    // one -- and the posted ledger's gate refuses any taxed journal there.)
    if (!wasConfirmed && nowConfirmed && yearLock !== null && t.d <= yearLock) {
      out.push({ kind: "confirmed", key: t.id, date: t.d });
    }
  }
  if (gstLock !== null) {
    for (const t of all) {
      if (!(t.d > upto)) continue;
      const wasClaim = str(at(before, "overrides", t.id, "claimIn"));
      const nowClaim = str(at(after, "overrides", t.id, "claimIn"));
      const touchesLock = (wasClaim !== undefined && wasClaim <= gstLock) || (nowClaim !== undefined && nowClaim <= gstLock);
      if (!touchesLock) continue;
      const fields = ["treatment", "side", "claimIn"];
      const was = Object.fromEntries(fields.map((f) => [f, override(before, t.id, f)]));
      const now = Object.fromEntries(fields.map((f) => [f, override(after, t.id, f)]));
      if (!same(was, now)) out.push({ kind: "late GST claim", key: t.id, date: nowClaim ?? wasClaim ?? t.d });
    }
  }
  for (const [kind, field] of [["split", "splits"], ["invoice match", "invoiceMatches"], ["transfer", "transfers"]] as const) {
    for (const t of dated) {
      if (!same(at(before, field, t.id), at(after, field, t.id))) out.push({ kind, key: t.id, date: t.d });
    }
  }
  const journals = (data: Json): Record<string, Json>[] => rows(at(data, "manualJournals"));
  out.push(
    ...changedRows(
      "manual journal", journals(before), journals(after), upto,
      (j) => str(j["id"]) ?? "", (j) => str(j["id"]) ?? "", (j) => str(j["date"]),
      (j) => ({ date: held(j["date"]), lines: held(j["lines"]), deleted: held(j["deleted"]) }),
    ),
  );
  return out;
}

/** Why a save of the posted ledger is refused, or null when it may be written. */
export function postedRefusal(before: Json, after: Json, yearLock: string | null, gstLock: string | null): string | null {
  const entries = (data: Json): Record<string, Json> =>
    (at(data, "entries") as Record<string, Json> | undefined) ?? {};
  const reversals = (data: Json): Record<string, Json> =>
    (at(data, "reversals") as Record<string, Json> | undefined) ?? {};
  const posInt = (v: Json | undefined): number | null =>
    typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : null;

  const wasEntries = entries(before);
  const nowEntries = entries(after);
  for (const [k, v] of Object.entries(wasEntries)) {
    if (!(k in nowEntries) || !same(nowEntries[k], v)) {
      return "Posted ledger entries are immutable; append a reversal instead.";
    }
  }
  const nowReversals = reversals(after);
  for (const [k, v] of Object.entries(reversals(before))) {
    if (!(k in nowReversals) || !same(nowReversals[k], v)) return "Ledger reversals cannot be removed or altered.";
  }

  // Journal sequence numbers only go up (mirrors 20261204100000_tighten_next_seq_monotonicity.sql):
  // nextSeq cannot be cleared or lowered once set, new entries cannot reuse or
  // undercut the previous nextSeq, and two new entries cannot share a seq.
  const wasNext = posInt(at(before, "nextSeq"));
  const nowNext = posInt(at(after, "nextSeq"));
  if (wasNext !== null && (nowNext === null || nowNext < wasNext)) {
    return "Journal sequence numbers cannot be lowered or cleared.";
  }
  const usedSeqs = new Set<number>();
  for (const v of Object.values(wasEntries)) {
    const seq = posInt(at(v, "seq"));
    if (seq !== null) usedSeqs.add(seq);
  }
  for (const [k, v] of Object.entries(nowEntries)) {
    if (k in wasEntries) continue;
    const seq = posInt(at(v, "seq"));
    if (seq !== null) {
      if (wasNext !== null && seq < wasNext) {
        return "Journal sequence numbers cannot be lowered or reused.";
      }
      if (nowNext !== null && seq >= nowNext) {
        return "Journal sequence counter must stay ahead of every posted entry.";
      }
      if (usedSeqs.has(seq)) {
        return "Journal sequence numbers cannot be duplicated.";
      }
      usedSeqs.add(seq);
    }
  }

  if (yearLock === null && gstLock === null) return null;
  for (const [k, v] of Object.entries(nowEntries)) {
    if (k in wasEntries) continue;
    const date = str(at(v, "date")) ?? "";
    const claim = str(at(v, "claimIn")) ?? date;
    const lines = rows(at(v, "lines"));
    const taxed = lines.some((l) => (str(l["taxType"]) ?? "NONE") !== "NONE");
    if ((yearLock !== null && date <= yearLock) || (gstLock !== null && claim <= gstLock && taxed)) {
      return "That period is locked; move the lock date first.";
    }
  }
  return null;
}

/**
 * Whether a part may be written, given what the books hold now: the reason it
 * is refused, or null. `read` gives a part as it is stored now. Decisions are
 * judged by the locks being saved, so moving a lock forward cannot carry a
 * locked-period edit in the same save; moving one back changes no figure.
 */
export function lockedWriteRefusal(part: string, before: Json, after: Json, read: (part: string) => Json): string | null {
  if (!["transactions", "decisions", "invoices", "posted"].includes(part)) return null;
  const decisions = part === "decisions" ? after : read("decisions");
  const { year, gst } = lockWatchDates(decisions);
  if (part === "posted") return postedRefusal(before, after, year, gst);
  if (year === null && gst === null) return null;
  const txns = part === "transactions" ? before : read("transactions");
  const changed = lockWatchChanges(part, before, after, year, gst, txns);
  if (changed.length === 0) return null;
  const first = changed[0]!;
  const more = changed.length > 1 ? ` and ${changed.length - 1} more` : "";
  return `That period is locked; move the lock date first. (${first.kind} ${first.key} dated ${first.date}${more})`;
}
