import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

/**
 * Undoing a batch of codings: refused only when a later change touched one of
 * its lines, not because some other batch came later.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = mkdtempSync(join(tmpdir(), "nzosa-history-"));
const bundle = join(out, "events.mjs");
await build({
  entryPoints: [join(root, "src", "events.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: ["node20"],
  define: { __NZOSA_EDITION__: '"nz"' },
  outfile: bundle,
  logLevel: "silent",
});
test.after(() => rmSync(out, { recursive: true, force: true }));
const { canReverse } = await import(pathToFileURL(bundle).href);

const batch = (id, lines) => ({
  id, at: id, who: "unattributed", kind: "codingBatch", summary: "batch",
  before: lines.map((line) => ({ id: line, before: { code: "620HD", confirmed: true } })),
  after: null,
});
const coding = (id, line) => ({
  id, at: id, who: "unattributed", kind: "coding", targetId: line, summary: "one", before: null, after: null,
});

test("a later batch on other lines does not block undoing an earlier one", () => {
  const early = batch("2026-10-06T09:10:13.213Z-0001", ["a", "b"]);
  const later = batch("2026-10-14T01:33:57.534Z-0001", ["c", "d"]);
  assert.deepEqual(canReverse([later, early], early), { ok: true });
});

test("a later batch sharing a line blocks it", () => {
  const early = batch("2026-10-06T09:10:13.213Z-0001", ["a", "b"]);
  const later = batch("2026-10-14T01:33:57.534Z-0001", ["b", "c"]);
  assert.equal(canReverse([later, early], early).ok, false);
});

test("a later coding of one of its lines blocks it", () => {
  const early = batch("2026-10-06T09:10:13.213Z-0001", ["a", "b"]);
  const later = coding("2026-10-07T00:00:00.000Z-0001", "a");
  assert.equal(canReverse([later, early], early).ok, false);
  const elsewhere = coding("2026-10-07T00:00:00.000Z-0002", "z");
  assert.deepEqual(canReverse([elsewhere, early], early), { ok: true });
});

test("an undone batch cannot be undone again", () => {
  const early = { ...batch("2026-10-06T09:10:13.213Z-0001", ["a"]), reverted: true };
  assert.equal(canReverse([early], early).ok, false);
});

test("a later change made on a computer whose clock is behind still blocks Undo", () => {
  // Newest first in History: the second change was made after the first, on a
  // computer whose clock says it was earlier.
  const first = coding("2026-10-07T10:00:00.000Z-0001", "a");
  const second = coding("2026-10-07T09:55:00.000Z-0001", "a");
  assert.equal(canReverse([second, first], first).ok, false);
  assert.deepEqual(canReverse([second, first], second), { ok: true });
});

const { reverse } = await import(pathToFileURL(bundle).href);

test("undoing a monthly budget edit puts back both the months and the year, not months into the year", () => {
  const before = { annual: { 2027: { 400: 120000 } }, monthly: {} };
  const after = { annual: { 2027: { 400: 130000 } }, monthly: { 2027: { 400: [20000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000] } } };
  const ledger = { transactions: [], budgets: after.annual, monthlyBudgets: after.monthly };
  const undone = reverse(ledger, { id: "1", at: "1", who: "x", kind: "budgets", summary: "", before, after });
  assert.deepEqual(undone.budgets, before.annual);
  assert.deepEqual(undone.monthlyBudgets, before.monthly);
  // An event from before monthly budgets still undoes the annual figures.
  const old = reverse(ledger, { id: "2", at: "2", who: "x", kind: "budgets", summary: "", before: { 2027: { 400: 5 } }, after: null });
  assert.deepEqual(old.budgets, { 2027: { 400: 5 } });
});

test("undoing a deposit takes the deposit and its line's coding together, and a removal puts both back", () => {
  const deposit = { id: "dep-1", transactionId: "t1", gross: 115000 };
  const coded = { code: "835", confirmed: true };
  const made = { id: "3", at: "3", who: "x", kind: "deposit", targetId: "t1", summary: "", before: { prepayment: null, override: null }, after: { prepayment: deposit, override: coded } };
  const withIt = { transactions: [], overrides: { t1: coded }, customerPrepayments: [deposit] };
  const undone = reverse(withIt, made);
  assert.deepEqual(undone.customerPrepayments, []);
  assert.equal(undone.overrides.t1, undefined);
  const removed = { id: "4", at: "4", who: "x", kind: "deposit", targetId: "t1", summary: "", before: { prepayment: deposit, override: coded }, after: { prepayment: null, override: null } };
  const back = reverse({ transactions: [], overrides: {}, customerPrepayments: [] }, removed);
  assert.deepEqual(back.customerPrepayments, [deposit]);
  assert.deepEqual(back.overrides.t1, coded);
  // A coding of the line after the deposit blocks undoing the deposit.
  const later = coding("2026-10-07T00:00:00.000Z-0009", "t1");
  assert.equal(canReverse([later, made], made).ok, false);
});

test("undoing a stock adjustment restores stockAdjustments without overwriting stockCounts", () => {
  const counts = [{ id: "cnt-1", date: "2026-03-31", lines: [] }];
  const beforeAdj = [{ id: "adj-1", date: "2026-04-01", itemId: "i1", quantityDelta: 5, reason: "opening" }];
  const afterAdj = [...beforeAdj, { id: "adj-2", date: "2026-04-02", itemId: "i1", quantityDelta: -1, reason: "damage" }];
  const ledger = { transactions: [], stockCounts: counts, stockAdjustments: afterAdj };
  const undone = reverse(ledger, { id: "5", at: "5", who: "x", kind: "stockAdjustments", summary: "", before: beforeAdj, after: afterAdj });
  assert.deepEqual(undone.stockAdjustments, beforeAdj);
  assert.deepEqual(undone.stockCounts, counts);
});
