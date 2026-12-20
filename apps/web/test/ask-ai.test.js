import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("Ask AI trigger button and slide-over panel markup are present in index.html", () => {
  const html = readFileSync(join(root, "public", "index.html"), "utf8");
  assert.match(html, /id="ask-ai-toggle"/);
  assert.match(html, /id="ask-ai-panel"/);
  assert.match(html, /id="ask-ai-messages"/);
  assert.match(html, /id="ask-ai-form"/);
  assert.match(html, /id="ask-ai-input"/);
  assert.match(html, /id="ask-ai-clear"/);
  assert.match(html, /id="ask-ai-close"/);
  const panelSrc = readFileSync(join(root, "src", "ask-ai-panel.ts"), "utf8");
  assert.match(panelSrc, /ask-ai-warning/);
  assert.match(panelSrc, /ask-ai-starter-mcp/);
});

test("Ask AI tools module is strictly read-only and never imports save/store writers", () => {
  const src = readFileSync(join(root, "src", "ask-ai-tools.ts"), "utf8");
  assert.doesNotMatch(src, /from\s+["']\.\/store\.js["']/);
  assert.doesNotMatch(src, /\bsave\s*\(/);
  assert.doesNotMatch(src, /\brecord\s*\(/);
  assert.match(src, /get_books_summary/);
  assert.match(src, /get_profit_and_loss/);
  assert.match(src, /get_account_balances/);
  assert.match(src, /search_transactions/);
  assert.match(src, /search_invoices_and_bills/);
  assert.match(src, /get_gst_summary/);
  assert.match(src, /find_pages_and_settings/);
  assert.match(src, /redactPii/);
  assert.match(src, /redactForAi/);
});
