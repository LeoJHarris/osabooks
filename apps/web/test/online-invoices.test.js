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
const out = mkdtempSync(join(tmpdir(), "nzosa-online-inv-"));
const bundle = join(out, "snapshot.mjs");
await build({
  entryPoints: [join(webRoot, "src", "invoice", "snapshot.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: bundle,
  logLevel: "silent",
});
test.after(() => rmSync(out, { recursive: true, force: true }));
const { extractTokenFromHash, isSafeLogoDataUrl, isSafePayUrl, onlineInvoiceUrl } = await import(
  pathToFileURL(bundle).href,
);

test("onlineInvoiceUrl puts token in URL fragment and extractTokenFromHash validates 64-hex format", () => {
  const tok = "a".repeat(64);
  const url = onlineInvoiceUrl("https://osabooks.app/", tok);
  assert.equal(url, `https://osabooks.app/invoice/#${tok}`);
  assert.equal(extractTokenFromHash(`#${tok}`), tok);
  assert.equal(extractTokenFromHash(`#${tok.toUpperCase()}`), tok);
  assert.equal(extractTokenFromHash("#too-short"), null);
  assert.equal(extractTokenFromHash("#" + "z".repeat(64)), null);
});

test("isSafeLogoDataUrl and isSafePayUrl reject unsafe schemes", () => {
  assert.equal(isSafeLogoDataUrl("data:image/png;base64,iVBORw0KGgo="), true);
  assert.equal(isSafeLogoDataUrl("data:image/svg+xml;base64,PHN2Zz4="), false);
  assert.equal(isSafeLogoDataUrl("javascript:alert(1)"), false);
  assert.equal(isSafePayUrl("https://buy.stripe.com/test_123"), true);
  assert.equal(isSafePayUrl("http://insecure.example.com"), false);
  assert.equal(isSafePayUrl("javascript:alert(1)"), false);
});

test("online invoice page has no inline scripts, noindex meta, and zero innerHTML usage", () => {
  const html = readFileSync(join(webRoot, "public", "invoice", "index.html"), "utf8");
  assert.match(html, /name="robots"\s+content="noindex,\s*nofollow"/i);
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0][1], /src="invoice\.js"/);
  assert.equal(scripts[0][2].trim(), "");

  const ts = readFileSync(join(webRoot, "src", "invoice", "invoice.ts"), "utf8");
  assert.doesNotMatch(ts, /\.innerHTML\b/);
});

test("online invoices migration enforces RLS, SHA-256 token hashing, and pinned search_path", () => {
  const sqlPath = join(repoRoot, "supabase", "migrations", "20261217090000_online_invoices.sql");
  assert.ok(existsSync(sqlPath), "online invoices migration must exist");
  const sql = readFileSync(sqlPath, "utf8");
  assert.match(sql, /alter table public\.shared_invoices enable row level security/i);
  assert.match(sql, /revoke all on public\.shared_invoices from public, anon, authenticated/i);
  assert.match(sql, /encode\(digest\(/i);
  const secDefCount = (sql.match(/security definer/gi) ?? []).length;
  const searchPathCount = (sql.match(/set search_path = public/gi) ?? []).length;
  assert.equal(secDefCount, searchPathCount);
});
