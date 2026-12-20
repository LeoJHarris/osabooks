import { test } from "node:test";
import assert from "node:assert/strict";
import { lockWatchChanges, lockedWriteRefusal, postedRefusal } from "../dist/index.js";

// The cases the database's lock_watch_changes and this copy must agree on.
const txns = [
  { id: "a", date: "2025-05-10", amount: -2300 },
  { id: "b", date: "2025-07-02", amount: -1150 },
];

test("bank lines: a line dated in the lock may not change; extras may", () => {
  const changed = lockWatchChanges("transactions", txns, [{ ...txns[0], amount: -2400 }, txns[1]], null, "2025-05-31", txns);
  assert.deepEqual(changed.map((c) => c.key), ["a"]);
  assert.deepEqual(lockWatchChanges("transactions", txns, [{ ...txns[0], extras: { note: "x" } }, txns[1]], null, "2025-05-31", txns), []);
  assert.deepEqual(lockWatchChanges("transactions", txns, [txns[0], { ...txns[1], amount: 1 }], null, "2025-05-31", txns), [], "after the lock");
  assert.equal(lockWatchChanges("transactions", txns, [txns[1]], null, "2025-05-31", txns).length, 1, "removing one");
});

test("decisions: under the GST lock the account may change but not the GST; under the year lock neither", () => {
  const before = { overrides: { a: { code: "429", treatment: "GST", confirmed: true } } };
  const recoded = { overrides: { a: { code: "404", treatment: "GST", confirmed: true } } };
  assert.deepEqual(lockWatchChanges("decisions", before, recoded, null, "2025-05-31", txns), []);
  assert.equal(lockWatchChanges("decisions", before, recoded, "2025-05-31", null, txns)[0].kind, "coding");
  const untaxed = { overrides: { a: { code: "429", treatment: "NONE", confirmed: true } } };
  assert.equal(lockWatchChanges("decisions", before, untaxed, null, "2025-05-31", txns)[0].kind, "coding");
});

test("decisions: unconfirming a locked line is refused; key order does not matter", () => {
  const before = { overrides: { a: { code: "429", treatment: "GST", confirmed: true } } };
  const after = { overrides: { a: { code: "429", treatment: "GST", confirmed: false } } };
  assert.equal(lockWatchChanges("decisions", before, after, "2025-05-31", null, txns)[0].kind, "unconfirmed");
  const reordered = { overrides: { a: { confirmed: true, treatment: "GST", code: "429" } } };
  assert.deepEqual(lockWatchChanges("decisions", before, reordered, "2025-05-31", null, txns), []);
});

test("decisions: confirming a line in a finished year is refused; under the GST lock alone it is left to the posted gate", () => {
  const before = { overrides: { a: { code: "429" } } };
  const after = { overrides: { a: { code: "429", confirmed: true } } };
  assert.equal(lockWatchChanges("decisions", before, after, "2025-05-31", null, txns)[0].kind, "confirmed");
  assert.deepEqual(lockWatchChanges("decisions", before, after, null, "2025-05-31", txns), []);
});

test("decisions: a later line claimed back into a locked GST period is refused", () => {
  const after = { overrides: { b: { code: "429", treatment: "GST", claimIn: "2025-05-31" } } };
  assert.equal(lockWatchChanges("decisions", {}, after, null, "2025-05-31", txns)[0].kind, "late GST claim");
});

test("decisions: splits, matches, transfers and manual journals in the lock", () => {
  assert.equal(lockWatchChanges("decisions", {}, { splits: { a: [1] } }, "2025-05-31", null, txns)[0].kind, "split");
  assert.equal(lockWatchChanges("decisions", {}, { invoiceMatches: { a: ["INV-1"] } }, null, "2025-05-31", txns)[0].kind, "invoice match");
  assert.equal(lockWatchChanges("decisions", {}, { transfers: { a: "x" } }, "2025-05-31", null, txns)[0].kind, "transfer");
  const j = { id: "j1", date: "2025-04-30", lines: [] };
  assert.equal(lockWatchChanges("decisions", { manualJournals: [j] }, { manualJournals: [{ ...j, deleted: true }] }, "2025-05-31", null, txns)[0].kind, "manual journal");
  assert.deepEqual(lockWatchChanges("decisions", {}, { splits: { b: [1] } }, "2025-05-31", null, txns), [], "after the lock");
});

test("invoices: figures and dates in the lock may not change; a sent flag may", () => {
  const inv = { kind: "invoice", number: "INV-1", issued: "2025-05-01", total: 1150, tax: 150, lines: [], status: "AUTHORISED" };
  assert.equal(lockWatchChanges("invoices", [inv], [{ ...inv, total: 2300 }], null, "2025-05-31", txns).length, 1);
  assert.deepEqual(lockWatchChanges("invoices", [inv], [{ ...inv, sent: true, status: "PAID" }], null, "2025-05-31", txns), []);
  assert.equal(lockWatchChanges("invoices", [inv], [{ ...inv, status: "VOIDED" }], null, "2025-05-31", txns).length, 1);
});

test("posted: entries and reversals are append-only; a new entry may not land in a lock", () => {
  const e1 = { id: "1", date: "2025-06-10", lines: [{ accountCode: "429", amount: 100, taxType: "INPUT" }, { accountCode: "090", amount: -100 }] };
  const before = { entries: { 1: e1 }, reversals: {} };
  assert.match(postedRefusal(before, { entries: {}, reversals: {} }, null, null), /immutable/);
  assert.match(postedRefusal(before, { entries: { 1: { ...e1, date: "2025-06-11" } }, reversals: {} }, null, null), /immutable/);
  const locked = { id: "2", date: "2025-05-10", lines: e1.lines };
  assert.match(postedRefusal(before, { entries: { 1: e1, 2: locked }, reversals: {} }, null, "2025-05-31"), /locked/);
  const untaxed = { id: "2", date: "2025-05-10", lines: [{ accountCode: "404", amount: 5, taxType: "NONE" }, { accountCode: "090", amount: -5 }] };
  assert.equal(postedRefusal(before, { entries: { 1: e1, 2: untaxed }, reversals: {} }, null, "2025-05-31"), null, "no GST, GST lock only");
  assert.match(postedRefusal(before, { entries: { 1: e1, 2: untaxed }, reversals: {} }, "2025-05-31", null), /locked/);
});

test("posted: nextSeq and journal sequence numbers are strictly monotonic", () => {
  const e1 = { id: "1", seq: 1, date: "2025-06-10", lines: [{ accountCode: "429", amount: 100 }, { accountCode: "090", amount: -100 }] };
  const before = { entries: { 1: e1 }, reversals: {}, nextSeq: 2 };
  // Clearing or lowering nextSeq is refused.
  assert.match(postedRefusal(before, { entries: { 1: e1 }, reversals: {} }, null, null), /lowered or cleared/);
  assert.match(postedRefusal(before, { entries: { 1: e1 }, reversals: {}, nextSeq: 1 }, null, null), /lowered or cleared/);
  // Reusing or undercutting an earlier seq is refused.
  const reused = { id: "2", seq: 1, date: "2025-06-11", lines: e1.lines };
  assert.match(postedRefusal(before, { entries: { 1: e1, 2: reused }, reversals: {}, nextSeq: 3 }, null, null), /lowered or reused/);
  // New entry seq must stay strictly below after.nextSeq.
  const ahead = { id: "2", seq: 2, date: "2025-06-11", lines: e1.lines };
  assert.match(postedRefusal(before, { entries: { 1: e1, 2: ahead }, reversals: {}, nextSeq: 2 }, null, null), /stay ahead/);
  // Two new entries in the same save cannot share a seq.
  const dupA = { id: "2", seq: 2, date: "2025-06-11", lines: e1.lines };
  const dupB = { id: "3", seq: 2, date: "2025-06-11", lines: e1.lines };
  assert.match(postedRefusal(before, { entries: { 1: e1, 2: dupA, 3: dupB }, reversals: {}, nextSeq: 4 }, null, null), /duplicated/);
  // Valid monotonic advance is allowed.
  const okB = { id: "3", seq: 3, date: "2025-06-11", lines: e1.lines };
  assert.equal(postedRefusal(before, { entries: { 1: e1, 2: dupA, 3: okB }, reversals: {}, nextSeq: 4 }, null, null), null);
});

test("a save judged by the locks it carries: moving a lock forward cannot carry a locked edit", () => {
  const stored = { decisions: { overrides: { a: { code: "429", treatment: "GST", confirmed: true } } }, transactions: txns };
  const read = (p) => stored[p];
  const after = { lockDates: { gst: "2025-05-31" }, overrides: { a: { code: "429", treatment: "NONE", confirmed: true } } };
  assert.match(lockedWriteRefusal("decisions", stored.decisions, after, read), /locked.*coding a/);
  assert.equal(lockedWriteRefusal("chart", [], [{ code: "1" }], read), null, "other parts are not lock-watched");
  assert.equal(lockedWriteRefusal("decisions", stored.decisions, { ...stored.decisions, lockDates: { gst: "2025-05-31" } }, read), null);
});
