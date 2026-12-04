import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

/**
 * Editing a record that has a between-entity companion: only what changed is
 * reversed, and the new entry joins the companion's group, so the record
 * still reverses as one (P3, P9).
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = mkdtempSync(join(tmpdir(), "nzosa-posted-gl-"));
const bundle = join(out, "posted-gl.mjs");
await build({
  entryPoints: [join(root, "src", "posted-gl.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: ["node20"],
  define: { __NZOSA_EDITION__: '"nz"' },
  outfile: bundle,
  logLevel: "silent",
});
test.after(() => rmSync(out, { recursive: true, force: true }));
const { syncSourceToPosted } = await import(pathToFileURL(bundle).href);
const { emptyPostedPart, reverseEntries } = await import(pathToFileURL(join(root, "..", "..", "packages", "core", "dist", "index.js")).href);

const repair = (description) => ({
  transactionId: "t1", date: "2026-03-20", narration: description, source: "bank", taxBasis: "both",
  lines: [
    { accountCode: "kea-bank", accountName: "Kea Trading", amount: -50000, taxType: "NONE", description },
    { accountCode: "473RL", accountName: "Repairs", amount: 50000, taxType: "NONE", description },
  ],
});
const loan = () => ({
  transactionId: "t1", date: "2026-03-20", narration: "Rimu Lane owes Kea", source: "between", taxBasis: "both",
  lines: [
    { accountCode: "931KC", accountName: "Owed by Rimu Lane", amount: 50000, taxType: "NONE", description: "" },
    { accountCode: "931RL", accountName: "Owed to Kea", amount: -50000, taxType: "NONE", description: "" },
  ],
});

test("an edit that changes only the primary keeps it in its companion's group", () => {
  const start = { transactions: [], posted: { ...emptyPostedPart("2026-01-01T00:00:00Z"), migratedAt: "2026-01-01T00:00:00Z" } };
  const companions = () => [loan()];
  const first = syncSourceToPosted(start, "tx:t1", [repair("Gutter clean")], { companions });
  assert.equal(first.created.length, 2);
  const group = first.created[0].groupId;
  assert.ok(group !== undefined);
  assert.equal(first.created[1].groupId, group);

  // The description changes: the repair is reposted, the loan is kept.
  const edited = syncSourceToPosted(first.ledger, "tx:t1", [repair("Gutter clean, front")], { companions });
  assert.equal(edited.reversals.length, 1);
  assert.equal(edited.created.length, 1);
  assert.equal(edited.created[0].groupId, group, "the new repair joins the loan's group");

  // Reversing the group takes the new repair and the loan together.
  const loanEntry = first.created.find((e) => e.source === "between");
  const undone = reverseEntries(edited.ledger.posted, [loanEntry.id], { postedAt: "2026-04-01T00:00:00Z", reason: "test" });
  const reversedIds = undone.reversals.map((r) => r.reversesId).sort();
  assert.deepEqual(reversedIds, [edited.created[0].id, loanEntry.id].sort());
});
