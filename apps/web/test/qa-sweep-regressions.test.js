import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = join(here, "..");
const repoRoot = join(webRoot, "..", "..");

const out = mkdtempSync(join(tmpdir(), "nzosa-qa-sweep-"));
const myirBundle = join(out, "myir-copy-ui.mjs");
await build({
  entryPoints: [join(webRoot, "src", "daily", "myir-copy-ui.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: myirBundle,
  logLevel: "silent",
});
test.after(() => rmSync(out, { recursive: true, force: true }));

const { roundHalfAwayDollars, plainCopyValue, displayValue } = await import(pathToFileURL(myirBundle).href);

test("myIR whole-dollar rounding is symmetric for negative half-dollars and never prints -$0", () => {
  assert.equal(roundHalfAwayDollars(150), 2);
  assert.equal(roundHalfAwayDollars(-150), -2);
  assert.equal(roundHalfAwayDollars(-40), 0);
  assert.equal(roundHalfAwayDollars(40), 0);

  const negHalf = { section: "Income", box: "Box 2", label: "Sales", amount: -150 };
  assert.equal(plainCopyValue(negHalf, true), "-2");
  assert.equal(displayValue(negHalf, true), "-$2");

  const smallNeg = { section: "Income", box: "Box 3", label: "Rounding", amount: -40 };
  assert.equal(plainCopyValue(smallNeg, true), "0");
  assert.equal(displayValue(smallNeg, true), "$0");
});

test("lender-pack opens blob tab without noopener feature string so download fallback only triggers when blocked", () => {
  const src = readFileSync(join(webRoot, "src", "daily", "lender-pack.ts"), "utf8");
  assert.doesNotMatch(src, /window\.open\([^)]*noopener/);
  assert.match(src, /win\.opener\s*=\s*null/);
});

test("QA RLS hardening migration enforces book_live on shared_invoices and includes accountant in employee portal RPCs", () => {
  const sqlPath = join(repoRoot, "supabase", "migrations", "20261217120000_qa_rls_hardening.sql");
  assert.ok(existsSync(sqlPath), "QA RLS hardening migration must exist");
  const sql = readFileSync(sqlPath, "utf8");
  assert.match(sql, /create or replace function public\.share_invoice[\s\S]*?public\.book_live\(p_book_id\)/i);
  assert.match(sql, /create or replace function public\.list_shared_invoices[\s\S]*?public\.book_live\(p_book_id\)/i);
  assert.match(sql, /create or replace function public\.revoke_shared_invoice[\s\S]*?public\.book_live\(p_book_id\)/i);
  assert.match(sql, /create or replace function public\.get_shared_invoice[\s\S]*?b\.deleted_at is null/i);
  assert.match(sql, /create or replace function public\.employee_portal_invite[\s\S]*?'owner',\s*'accountant',\s*'bookkeeper'/i);
  assert.match(sql, /create or replace function public\.employee_portal_revoke[\s\S]*?'owner',\s*'accountant',\s*'bookkeeper'/i);
  assert.match(sql, /create or replace function public\.employee_leave_request_decide[\s\S]*?'owner',\s*'accountant',\s*'bookkeeper'/i);
});
