import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

/**
 * The names journals are posted under. A between-entity journal has to sit
 * under `between:` and its primary's own name, which is where a later sync
 * looks for it: anywhere else, editing the primary posted a second one.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = mkdtempSync(join(tmpdir(), "nzosa-source-refs-"));
const bundle = join(out, "source-refs.mjs");
await build({
  entryPoints: [join(root, "src", "source-refs.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: ["node20"],
  define: { __NZOSA_EDITION__: '"nz"' },
  outfile: bundle,
  logLevel: "silent",
});
test.after(() => rmSync(out, { recursive: true, force: true }));
const { canonicalSourceRef, upgradeSourceRefs } = await import(pathToFileURL(bundle).href);

const journal = (transactionId, source, extra = {}) => ({ transactionId, source, date: "2026-05-01", narration: "", lines: [], taxBasis: "both", ...extra });

test("a bank line's between-entity journal is named for the line, as a sync looks for it", () => {
  const bank = journal("abc", "bank");
  const between = journal("abc", "between");
  const nameOf = upgradeSourceRefs([bank, between]);
  assert.equal(nameOf(bank), "tx:abc");
  assert.equal(nameOf(between), "between:tx:abc");
});

test("a document's between-entity journal is not posted under the document's own name", () => {
  const invoice = journal("inv-1", "invoice", { document: "sales:INV-1" });
  const between = journal("inv-1", "between");
  const nameOf = upgradeSourceRefs([invoice, between]);
  assert.equal(nameOf(invoice), "doc:sales:INV-1");
  assert.equal(nameOf(between), "between:doc:sales:INV-1");
});

test("split parts and transfers keep the names they always had", () => {
  assert.equal(canonicalSourceRef(journal("abc:2", "bank")), "tx:abc");
  assert.equal(canonicalSourceRef(journal("transfer:a:b:out", "transfer")), "xfer:transfer:a:b");
  const nameOf = upgradeSourceRefs([journal("abc:2", "bank"), journal("abc:2", "between")]);
  assert.equal(nameOf(journal("abc:2", "between")), "between:tx:abc");
});
