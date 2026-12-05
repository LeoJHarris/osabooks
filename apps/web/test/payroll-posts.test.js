import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * In Immutable General Ledger books a pay run is posted by the save, which
 * compares the pay runs with the last save's. The Payroll page changes
 * `state.ledger.payroll` in place, and the last save's books held that same
 * object, so a new pay run was already in them: the save saw no difference,
 * and the run showed "In the books" without ever reaching the ledger.
 */
const here = dirname(fileURLToPath(import.meta.url));
const src = (...path) => readFileSync(join(here, "..", "src", ...path), "utf8");

test("the books a save is compared with keep a payroll of their own", () => {
  const books = src("books.ts");
  assert.match(books, /function remembered\(ledger: StoredLedger\): StoredLedger \{[^}]*structuredClone\(ledger\.payroll\)/);
  // Every baseline is taken through it, but the one for books not yet on the
  // Immutable General Ledger, which posts nothing.
  const plain = books.match(/postedSyncBaseline = (?!remembered\()[^;]+;/g) ?? [];
  assert.deepEqual(plain, ["postedSyncBaseline = ledger;"]);
});

test("the payroll pages never change the stored list of pay runs in place", () => {
  for (const page of ["payroll.ts", "au-payroll-page.ts", "us-payroll-page.ts"]) {
    const inPlace = src("daily", page).match(/payRuns\.(push|unshift|splice|pop|shift|sort|reverse)\(|payRuns\[[^\]]+\]\s*=[^=]/g) ?? [];
    assert.deepEqual(inPlace, [], `${page} changes payRuns in place`);
  }
});
