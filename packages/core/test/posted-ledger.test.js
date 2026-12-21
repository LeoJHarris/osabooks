import test from "node:test";
import assert from "node:assert/strict";
import {
  activeEntries,
  applyPartOps,
  commitEntries,
  emptyPostedPart,
  entriesForSource,
  entriesMatchDrafts,
  entriesToChange,
  formatJournalNumber,
  migrateJournalsToPosted,
  partChanges,
  partCopy,
  PostedLedgerError,
  postedPartToJournals,
  reverseAndRepost,
  reverseEntries,
} from "../dist/index.js";

function expenseDraft(overrides = {}) {
  return {
    date: "2026-05-10",
    narration: "Office supplies",
    source: "bank",
    sourceRef: "tx:1",
    taxBasis: "both",
    lines: [
      {
        accountCode: "429",
        accountName: "General Expenses",
        accountType: "expense",
        entityId: "main",
        amount: 10000,
        taxType: "INPUT2",
        taxBase: 11500,
        description: "Stationery",
      },
      {
        accountCode: "820",
        accountName: "GST",
        accountType: "liability",
        entityId: "main",
        amount: 1500,
        taxType: "NONE",
        description: "GST on Stationery",
      },
      {
        accountCode: "bnz-main",
        accountName: "BNZ Main",
        accountType: "bank",
        entityId: "main",
        amount: -11500,
        taxType: "NONE",
        description: "Stationery",
      },
    ],
    ...overrides,
  };
}

test("rejects unbalanced entries and entries with fewer than 2 lines", () => {
  const base = emptyPostedPart();
  assert.throws(
    () =>
      commitEntries(
        base,
        [
          expenseDraft({
            lines: [
              {
                accountCode: "429",
                accountName: "General Expenses",
                accountType: "expense",
                entityId: "",
                amount: 100,
                taxType: "NONE",
                description: "Single line",
              },
            ],
          }),
        ],
        { postedAt: "2026-05-10T00:00:00Z" },
      ),
    PostedLedgerError,
  );

  assert.throws(
    () =>
      commitEntries(
        base,
        [
          expenseDraft({
            lines: [
              {
                accountCode: "429",
                accountName: "General Expenses",
                accountType: "expense",
                entityId: "",
                amount: 100,
                taxType: "NONE",
                description: "Dr",
              },
              {
                accountCode: "bnz-main",
                accountName: "BNZ",
                accountType: "bank",
                entityId: "",
                amount: -99,
                taxType: "NONE",
                description: "Cr",
              },
            ],
          }),
        ],
        { postedAt: "2026-05-10T00:00:00Z" },
      ),
    PostedLedgerError,
  );
});

test("commits sequentially numbered entries and reverseAndRepost keeps originals byte-for-byte immutable", () => {
  const step1 = commitEntries(emptyPostedPart(), [expenseDraft()], {
    postedAt: "2026-05-10T01:00:00Z",
    postedBy: "alice@example.co.nz",
  });
  assert.equal(step1.created.length, 1);
  assert.equal(step1.created[0].seq, 1);
  assert.equal(formatJournalNumber(step1.created[0].seq), "JNL-0001");
  const origSnapshot = JSON.stringify(step1.posted.entries[step1.created[0].id]);

  // Edit in an unlocked period: strict append-only reversal + replacement.
  const step2 = reverseAndRepost(
    step1.posted,
    [step1.created[0].id],
    [
      expenseDraft({
        narration: "Office supplies (recoded to Printing)",
        lines: [
          {
            accountCode: "461",
            accountName: "Printing & Stationery",
            accountType: "expense",
            entityId: "main",
            amount: 10000,
            taxType: "INPUT2",
            taxBase: 11500,
            description: "Stationery",
          },
          {
            accountCode: "820",
            accountName: "GST",
            accountType: "liability",
            entityId: "main",
            amount: 1500,
            taxType: "NONE",
            description: "GST on Stationery",
          },
          {
            accountCode: "bnz-main",
            accountName: "BNZ Main",
            accountType: "bank",
            entityId: "main",
            amount: -11500,
            taxType: "NONE",
            description: "Stationery",
          },
        ],
      }),
    ],
    {
      postedAt: "2026-05-11T01:00:00Z",
      postedBy: "alice@example.co.nz",
      reason: "Recoded to 461",
    },
  );

  // Original entry was never modified.
  assert.equal(JSON.stringify(step2.posted.entries[step1.created[0].id]), origSnapshot);
  assert.equal(step2.posted.reversals[step1.created[0].id], step2.reversals[0].id);
  assert.equal(step2.reversals[0].seq, 2);
  assert.equal(step2.created[0].seq, 3);
  assert.equal(step2.posted.nextSeq, 4);

  // Default activeEntries hides same-date (original, reversal) pair; includeReversals shows all 3.
  const visible = activeEntries(step2.posted);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].seq, 3);
  assert.equal(visible[0].lines[0].accountCode, "461");

  const fullAudit = activeEntries(step2.posted, { includeReversals: true });
  assert.equal(fullAudit.length, 3);
  assert.deepEqual(
    entriesForSource(step2.posted, "tx:1").map((e) => e.seq),
    [3],
  );
});

test("reversing one entry in a groupId atomically reverses all active siblings", () => {
  const { posted, created } = commitEntries(
    emptyPostedPart(),
    [
      expenseDraft({ sourceRef: "doc:sales:INV-1" }),
      expenseDraft({ source: "between", sourceRef: "between:doc:sales:INV-1" }),
    ],
    { postedAt: "2026-05-10T01:00:00Z", groupId: "grp_inv_1" },
  );

  const after = reverseEntries(posted, [created[0].id], {
    postedAt: "2026-05-12T01:00:00Z",
    reason: "Voided invoice",
  });
  assert.equal(after.reversals.length, 2);
  assert.equal(activeEntries(after.posted).length, 0);
  assert.equal(activeEntries(after.posted, { includeReversals: true }).length, 4);
});

test("cross-date reversal (prior-period adjustment) stays visible in both periods", () => {
  const { posted, created } = commitEntries(
    emptyPostedPart(),
    [expenseDraft({ date: "2026-03-20" })],
    { postedAt: "2026-03-20T01:00:00Z" },
  );

  const locks = { year: "2026-03-31", gst: "2026-03-31" };
  // Same-date reversal inside locked period is refused.
  assert.throws(
    () =>
      reverseEntries(posted, [created[0].id], {
        postedAt: "2026-04-10T01:00:00Z",
        reason: "Locked edit attempt",
        locks,
      }),
    PostedLedgerError,
  );

  // Reversing on an open date after the lock succeeds and stays visible in activeEntries.
  const adj = reverseEntries(posted, [created[0].id], {
    postedAt: "2026-04-10T01:00:00Z",
    reversalDate: "2026-04-01",
    reason: "Prior-period adjustment in new FY",
    locks,
  });
  const active = activeEntries(adj.posted);
  assert.equal(active.length, 2);
  assert.equal(active[0].date, "2026-03-20");
  assert.equal(active[1].date, "2026-04-01");
});

test("lock dates enforce both year lock and GST lock (including claimIn)", () => {
  const locks = { year: "2026-03-31", gst: "2026-05-31" };
  // GST-bearing entry in April (after year lock, inside GST lock) is refused.
  assert.throws(
    () =>
      commitEntries(emptyPostedPart(), [expenseDraft({ date: "2026-04-15" })], {
        postedAt: "2026-06-05T00:00:00Z",
        locks,
      }),
    PostedLedgerError,
  );

  // Same entry with claimIn in July (after GST lock) is allowed.
  const ok = commitEntries(
    emptyPostedPart(),
    [expenseDraft({ date: "2026-04-15", claimIn: "2026-07-31" })],
    { postedAt: "2026-06-05T00:00:00Z", locks },
  );
  assert.equal(ok.created.length, 1);
});

test("PostedPart works with 2-level partChanges diff sync (minimal ops per commit/reversal)", () => {
  const p0 = emptyPostedPart();
  const c0 = partCopy(p0);
  const { posted: p1, created } = commitEntries(p0, [expenseDraft()], {
    postedAt: "2026-05-10T00:00:00Z",
  });
  const diff1 = partChanges(c0, p1);
  assert.ok(diff1 !== null);
  assert.equal(diff1.ops.length, 2); // set nextSeq + set entries[id]
  assert.deepEqual(applyPartOps(p0, diff1.ops), p1);

  const { posted: p2 } = reverseAndRepost(p1, [created[0].id], [expenseDraft({ narration: "Fixed" })], {
    postedAt: "2026-05-11T00:00:00Z",
    reason: "Fix narration",
  });
  const diff2 = partChanges(diff1.copy, p2);
  assert.ok(diff2 !== null);
  assert.equal(diff2.ops.length, 4); // nextSeq + rev entry + new entry + reversals[oldId]
  assert.deepEqual(applyPartOps(p1, diff2.ops), p2);
});

test("migrateJournalsToPosted achieves 0-cent parity across all accounts and tax types", () => {
  const derived = [
    {
      transactionId: "tx:1",
      date: "2026-05-10",
      narration: "Sale",
      source: "invoice",
      taxBasis: "invoice",
      document: "sales:INV-1",
      lines: [
        { accountCode: "610", accountName: "Accounts Receivable", amount: 11500, taxType: "NONE", description: "INV-1" },
        { accountCode: "200", accountName: "Sales", amount: -10000, taxType: "OUTPUT2", taxBase: -11500, description: "INV-1" },
        { accountCode: "820", accountName: "GST", amount: -1500, taxType: "NONE", description: "GST" },
      ],
    },
  ];
  const { posted, parityOk, diffs } = migrateJournalsToPosted(derived, {
    migratedAt: "2026-12-01T00:00:00Z",
    accountMeta: () => ({ accountType: "revenue", entityId: "main" }),
  });
  assert.equal(parityOk, true);
  assert.deepEqual(diffs, []);
  assert.equal(posted.migratedAt, "2026-12-01T00:00:00Z");
  const roundTripped = postedPartToJournals(posted);
  assert.equal(roundTripped.length, 1);
  assert.equal(roundTripped[0].lines[1].taxBase, -11500);
});

test("entriesMatchDrafts: renaming an account after posting is not a change (matched by code)", () => {
  const { posted, created } = commitEntries(emptyPostedPart(), [expenseDraft()], { postedAt: "2026-05-10T00:00:00Z" });
  const renamed = expenseDraft();
  renamed.lines[0] = { ...renamed.lines[0], accountName: "Stationery and Office" };
  assert.equal(entriesMatchDrafts(created, [renamed]), true);
  const { keep, reverse, post } = entriesToChange(entriesForSource(posted, "tx:1"), [renamed]);
  assert.equal(keep.length, 1);
  assert.equal(reverse.length, 0);
  assert.equal(post.length, 0);
  // A different account code is still a change.
  const recoded = expenseDraft();
  recoded.lines[0] = { ...recoded.lines[0], accountCode: "430" };
  assert.equal(entriesMatchDrafts(created, [recoded]), false);
});

test("entriesMatchDrafts: the same posting again matches; any change to it does not", () => {
  const { posted, created } = commitEntries(emptyPostedPart(), [expenseDraft()], { postedAt: "2026-05-10T00:00:00Z" });
  assert.equal(entriesMatchDrafts(created, [expenseDraft()]), true);
  // Under another record's name, by another person, with a chart type since changed: still the same posting.
  const retyped = expenseDraft({ sourceRef: "manual:9", reason: "re-saved" });
  retyped.lines[0] = { ...retyped.lines[0], accountType: "other", entityId: "" };
  assert.equal(entriesMatchDrafts(entriesForSource(posted, "tx:1"), [retyped]), true);
  // A cent, a date, a tax code or a line's words changed: not the same.
  const cent = expenseDraft();
  cent.lines[0] = { ...cent.lines[0], amount: 10001 };
  cent.lines[2] = { ...cent.lines[2], amount: -11501 };
  assert.equal(entriesMatchDrafts(created, [cent]), false);
  assert.equal(entriesMatchDrafts(created, [expenseDraft({ date: "2026-05-11" })]), false);
  const zero = expenseDraft();
  zero.lines[0] = { ...zero.lines[0], taxType: "NONE" };
  assert.equal(entriesMatchDrafts(created, [zero]), false);
  // One entry more or fewer: not the same.
  assert.equal(entriesMatchDrafts(created, []), false);
  assert.equal(entriesMatchDrafts(created, [expenseDraft(), expenseDraft()]), false);
  assert.equal(entriesMatchDrafts([], []), true);
});

test("a record's changed entry is reversed alone; the entries that still stand are kept", () => {
  const meta = { postedAt: "2026-05-11T00:00:00Z" };
  const bill = expenseDraft({ sourceRef: "doc:bill-1", narration: "Bill", groupId: "g1" });
  const payment = expenseDraft({ sourceRef: "doc:bill-1", narration: "Payment outside the bank", date: "2026-05-20", groupId: "g1" });
  let { posted } = commitEntries(emptyPostedPart(), [bill, payment], meta);
  const active = entriesForSource(posted, "doc:bill-1");
  assert.equal(active.length, 2);

  // The payment's date changes; the bill does not.
  const moved = expenseDraft({ sourceRef: "doc:bill-1", narration: "Payment outside the bank", date: "2026-05-21" });
  const change = entriesToChange(active, [expenseDraft({ sourceRef: "doc:bill-1", narration: "Bill" }), moved]);
  assert.deepEqual(change.keep.map((e) => e.narration), ["Bill"]);
  assert.deepEqual(change.reverse.map((e) => e.narration), ["Payment outside the bank"]);
  assert.equal(change.post.length, 1);
  assert.equal(change.post[0].date, "2026-05-21");

  // Reversed without its group: the bill's entry stays active.
  const res = reverseAndRepost(posted, change.reverse.map((e) => e.id), change.post, { ...meta, reason: "edit", expandGroup: false });
  posted = res.posted;
  assert.equal(res.reversals.length, 1);
  assert.equal(res.created.length, 1);
  const after = entriesForSource(posted, "doc:bill-1").map((e) => `${e.narration} ${e.date}`).sort();
  assert.deepEqual(after, ["Bill 2026-05-10", "Payment outside the bank 2026-05-21"]);
});
