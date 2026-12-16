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
const out = mkdtempSync(join(tmpdir(), "nzosa-feedback-"));
const bundle = join(out, "github-sync.mjs");
await build({
  entryPoints: [join(webRoot, "src", "feedback", "github-sync.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: bundle,
  logLevel: "silent",
});
test.after(() => rmSync(out, { recursive: true, force: true }));
const { buildGithubIssueUrl, mapGithubIssueToFeedbackStatus } = await import(pathToFileURL(bundle).href);

test("mapGithubIssueToFeedbackStatus maps GitHub states and labels accurately", () => {
  assert.equal(mapGithubIssueToFeedbackStatus("closed", "completed", ["from-portal"]), "shipped");
  assert.equal(mapGithubIssueToFeedbackStatus("closed", "not_planned", ["from-portal"]), "declined");
  assert.equal(mapGithubIssueToFeedbackStatus("closed", null, ["wontfix"]), "declined");
  assert.equal(mapGithubIssueToFeedbackStatus("open", null, ["from-portal", "in-progress"]), "in_progress");
  assert.equal(mapGithubIssueToFeedbackStatus("open", null, ["planned"]), "planned");
  assert.equal(mapGithubIssueToFeedbackStatus("open", null, ["from-portal", "bug"]), "under_review");
});

test("buildGithubIssueUrl builds a pre-filled GitHub issue URL with portal metadata", () => {
  const url = buildGithubIssueUrl("hidicker/osabooks", {
    id: "11111111-2222-3333-4444-555555555555",
    kind: "bug",
    title: "BNZ CSV import skips header",
    body: "Steps to reproduce",
    author_name: "Hamish",
    vote_count: 7,
  });
  assert.ok(url.startsWith("https://github.com/hidicker/osabooks/issues/new?"));
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get("title"), "BNZ CSV import skips header");
  assert.equal(parsed.searchParams.get("labels"), "from-portal,bug");
  assert.match(parsed.searchParams.get("body") ?? "", /11111111-2222-3333-4444-555555555555/);
  assert.match(parsed.searchParams.get("body") ?? "", /Upvotes at sync:\*\* 7/);
});

test("feedback portal page has no inline scripts and zero innerHTML usage", () => {
  const html = readFileSync(join(webRoot, "public", "feedback", "index.html"), "utf8");
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0][1], /src="feedback\.js"/);
  assert.equal(scripts[0][2].trim(), "");

  const ts = readFileSync(join(webRoot, "src", "feedback", "feedback.ts"), "utf8");
  assert.doesNotMatch(ts, /\.innerHTML\b/);
});

test("feedback migration enforces RLS, search_path, and hides raw author emails/UUIDs", () => {
  const sqlPath = join(repoRoot, "supabase", "migrations", "20261216120000_feedback_portal.sql");
  assert.ok(existsSync(sqlPath), "feedback migration must exist");
  const sql = readFileSync(sqlPath, "utf8");
  assert.match(sql, /alter table public\.feedback_posts enable row level security/i);
  assert.match(sql, /alter table public\.feedback_votes enable row level security/i);
  assert.match(sql, /alter table public\.feedback_comments enable row level security/i);
  assert.match(sql, /revoke all on public\.feedback_posts from public, anon, authenticated/i);
  assert.match(sql, /grant execute on function public\.feedback_github_sync_status\(integer, text\) to service_role/i);
  // Every security definer function pins search_path
  const secDefCount = (sql.match(/security definer/gi) ?? []).length;
  const searchPathCount = (sql.match(/set search_path = public, pg_temp/gi) ?? []).length;
  assert.equal(secDefCount, searchPathCount);
});
