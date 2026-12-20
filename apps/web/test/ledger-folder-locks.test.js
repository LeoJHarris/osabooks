import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPart, writePart } from "../ledger-folder.js";

// F13: books kept in a folder hold lock dates as hosted books do, whatever writes.
test("the folder refuses a write that changes a locked period, and writes nothing", () => {
  const folder = mkdtempSync(join(tmpdir(), "osabooks-locks-"));
  try {
    const txns = [{ id: "a", date: "2025-05-10", amount: -2300 }];
    assert.equal(writePart(folder, "transactions", txns, 0).ok, true);
    const decisions = { lockDates: { year: "2025-05-31" }, overrides: { a: { code: "429", treatment: "GST", confirmed: true } } };
    assert.equal(writePart(folder, "decisions", { overrides: decisions.overrides }, 0).ok, true);
    assert.equal(writePart(folder, "decisions", decisions, 1).ok, true, "locking what is already there");

    const unconfirm = { ...decisions, overrides: { a: { code: "429", treatment: "GST", confirmed: false } } };
    const refused = writePart(folder, "decisions", unconfirm, 2);
    assert.equal(refused.ok, false);
    assert.match(refused.locked, /locked/);
    assert.equal(readPart(folder, "decisions").version, 2, "nothing written");
    assert.equal(readPart(folder, "decisions").data.overrides.a.confirmed, true);

    const later = writePart(folder, "decisions", { ...decisions, lockDates: {} }, 2);
    assert.equal(later.ok, true, "moving the lock back is allowed");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("books written whole into an empty folder, locks and all, are not refused", () => {
  const folder = mkdtempSync(join(tmpdir(), "osabooks-locks-"));
  try {
    const decisions = { lockDates: { year: "2025-05-31" }, overrides: { a: { code: "429", confirmed: true } } };
    const entry = { id: "1", date: "2025-05-10", lines: [{ accountCode: "429", amount: 1 }, { accountCode: "090", amount: -1 }] };
    assert.equal(writePart(folder, "transactions", [{ id: "a", date: "2025-05-10", amount: -1 }], 0).ok, true);
    assert.equal(writePart(folder, "decisions", decisions, 0).ok, true);
    assert.equal(writePart(folder, "posted", { version: 1, nextSeq: 2, entries: { 1: entry }, reversals: {} }, 0).ok, true);
    const second = { id: "2", date: "2025-05-11", lines: entry.lines };
    const refused = writePart(folder, "posted", { version: 1, nextSeq: 3, entries: { 1: entry, 2: second }, reversals: {} }, 1);
    assert.match(refused.locked ?? "", /locked/, "a later journal in the finished year is refused");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
