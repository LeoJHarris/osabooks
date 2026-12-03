import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

/**
 * What names an account. History will not take an added account back out
 * while something here names it, and the Entities page offers to remove only
 * the accounts nothing names.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = mkdtempSync(join(tmpdir(), "nzosa-account-uses-"));
const bundle = join(out, "account-uses.mjs");
await build({
  entryPoints: [join(root, "src", "account-uses.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: ["node20"],
  define: { __NZOSA_EDITION__: '"nz"' },
  outfile: bundle,
  logLevel: "silent",
});
test.after(() => rmSync(out, { recursive: true, force: true }));
const { usedAccountLabels, accountNamedIn } = await import(pathToFileURL(bundle).href);

const account = (code, name) => ({ code, name, type: "Current Asset" });

test("a sales receipt's cash on hand is in use though no line is coded to it", () => {
  const ledger = {
    invoices: [
      {
        kind: "sales",
        number: "INV-1017",
        lines: [{ accountCode: "200KC", gross: 110000, tax: 0 }],
        paidOutside: [{ date: "2026-11-20", amount: 110000, accountCode: "090", note: "Sales receipt" }],
      },
    ],
  };
  const used = usedAccountLabels(ledger, undefined, []);
  assert.equal(accountNamedIn(used, account("090", "Cash on hand")), true);
  assert.equal(accountNamedIn(used, account("200KC", "Sales")), true);
  assert.equal(accountNamedIn(used, account("091", "Petty cash")), false);
});

test("a deposit's liability account is in use", () => {
  const ledger = { customerPrepayments: [{ id: "d1", contact: "Harbour Cafe", bankAccount: "02-1", liabilityAccount: "835KC" }] };
  const used = usedAccountLabels(ledger, undefined, []);
  assert.equal(accountNamedIn(used, account("835KC", "Customer deposits")), true);
});

test("postings, codings and rules name accounts by code or by label", () => {
  const journals = [{ id: "j1", date: "2026-01-01", lines: [{ accountCode: "620 Rent", amount: 100 }, { accountCode: "090", amount: -100 }] }];
  const ledger = { overrides: { t1: { code: "Sundries" } } };
  const rules = { rules: [{ code: "429" }], defaults: [] };
  const used = usedAccountLabels(ledger, rules, journals);
  assert.equal(accountNamedIn(used, account("620", "Rent")), true);
  assert.equal(accountNamedIn(used, account("", "Sundries")), true);
  assert.equal(accountNamedIn(used, account("429", "General expenses")), true);
  assert.equal(accountNamedIn(used, account("431", "Entertainment")), false);
});

test("empty books name nothing", () => {
  const used = usedAccountLabels({}, undefined, []);
  assert.equal(accountNamedIn(used, account("090", "Cash on hand")), false);
});
