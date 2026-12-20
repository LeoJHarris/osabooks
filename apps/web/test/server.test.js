import assert from "node:assert/strict";
import { closeSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The keys to bank feeds and AI, in a folder of the test's own rather than
// the real one on this computer.
const keys = mkdtempSync(join(tmpdir(), "nzosa-keys-"));
process.env.OSABOOKS_SECRETS = keys;
// A page of its own to serve, with an inline script as the real one has, so
// the tests do not depend on the app having been built first (the deploy runs
// them before it builds).
const dist = mkdtempSync(join(tmpdir(), "nzosa-dist-"));
writeFileSync(join(dist, "index.html"), "<!doctype html><title>t</title><script>window.started = true;</script><script type=\"module\" src=\"app.js\"></script>");
process.env.OSABOOKS_DIST = dist;
const { restartLog, secretFile, serverNeedsRestart, startServer } = await import("../server.js");

/**
 * The local server's answers to requests it should refuse: a body that is not
 * JSON and a malformed % escape are the asker's fault (400, not 500), pages
 * may not be framed, and the two GETs that fetch from the bank refuse a
 * cross-site request.
 */
const root = mkdtempSync(join(tmpdir(), "nzosa-server-"));
const running = await startServer({ port: 0, ledgerRoot: root, ledgerId: "test-books" });
const base = `http://127.0.0.1:${running.port}`;
test.after(() => {
  running.stop();
  rmSync(root, { recursive: true, force: true });
  rmSync(keys, { recursive: true, force: true });
  rmSync(dist, { recursive: true, force: true });
});

test("a body that is not JSON is a 400", async () => {
  const response = await fetch(`${base}/api/ledger/parts/decisions`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: "{not json",
  });
  assert.equal(response.status, 400);
});

test("a malformed % escape is a 400", async () => {
  const response = await fetch(`${base}/%E0%A4%A`);
  assert.equal(response.status, 400);
});

test("pages may not be framed, and run only the app's own scripts", async () => {
  const response = await fetch(`${base}/`);
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  const policy = response.headers.get("content-security-policy");
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /default-src 'self'/);
  assert.match(policy, /object-src 'none'/);
  // The page's inline script, allowed by its hash and nothing looser.
  assert.match(policy, /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'(;|$)/);
  assert.doesNotMatch(policy, /script-src[^;]*unsafe/);
  // JSON answers keep the short policy: they are not pages.
  const api = await fetch(`${base}/api/status`);
  assert.equal(api.headers.get("content-security-policy"), "frame-ancestors 'none'");
});

test("the bank fetches refuse a cross-site request, and allow one with no Sec-Fetch-Site", async () => {
  for (const path of ["/api/feed/transactions", "/api/wise/statement"]) {
    const cross = await fetch(`${base}${path}`, { headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(cross.status, 403, path);
    const same = await fetch(`${base}${path}`, { headers: { "sec-fetch-site": "same-origin" } });
    assert.equal(same.status, 400, `${path}: on to "not connected"`);
    const none = await fetch(`${base}${path}`);
    assert.equal(none.status, 400, `${path}: on to "not connected"`);
  }
});

test("a key file beside the books moves to OsaBooks's own folder, not left to be synced", () => {
  // A books folder in OneDrive or Dropbox was copied to that cloud with the
  // bank feed's and the AI's keys in it.
  const books = mkdtempSync(join(tmpdir(), "nzosa-books-"));
  try {
    writeFileSync(join(books, ".ai.json"), '{"main":{"key":"sk-test"}}');
    const file = secretFile(books, ".ai.json");
    assert.ok(file.startsWith(keys), file);
    assert.equal(readFileSync(file, "utf8"), '{"main":{"key":"sk-test"}}');
    assert.equal(existsSync(join(books, ".ai.json")), false, "gone from beside the books");
    assert.equal(secretFile(books, ".ai.json"), file, "the same place next time");
  } finally {
    rmSync(books, { recursive: true, force: true });
  }
});

test("no read under /api/ answers another site's page, and attachments are never sniffed", async () => {
  const put = await fetch(`${base}/api/attachments/att-0000test`, { method: "PUT", body: "<script>alert(1)</script>" });
  assert.equal(put.status, 200);
  for (const path of ["/api/ledger", "/api/attachments/att-0000test", "/api/status"]) {
    for (const site of ["cross-site", "same-site"]) {
      const refused = await fetch(`${base}${path}`, { headers: { "sec-fetch-site": site } });
      assert.equal(refused.status, 403, `${path} from ${site}`);
    }
    const own = await fetch(`${base}${path}`, { headers: { "sec-fetch-site": "same-origin" } });
    assert.equal(own.status, 200, `${path} from the app itself`);
    const typed = await fetch(`${base}${path}`);
    assert.equal(typed.status, 200, `${path} with no header`);
  }
  const file = await fetch(`${base}/api/attachments/att-0000test`);
  assert.equal(file.headers.get("x-content-type-options"), "nosniff");
  assert.equal(file.headers.get("content-type"), "application/octet-stream");
});

test("Stripe accounts for books in a folder: connected, fetched and forgotten here, the key never sent back", async () => {
  // Stripe answered from here, not asked: only api.stripe.com is faked, the
  // app's own server is reached as usual.
  const real = globalThis.fetch;
  const asked = [];
  const key = `sk_test_${"a".repeat(24)}`;
  globalThis.fetch = async (url, init) => {
    const at = String(url);
    if (!at.startsWith("https://api.stripe.com")) return real(url, init);
    asked.push(at);
    assert.equal(init?.headers?.Authorization, `Bearer ${key}`, "the key goes only to Stripe");
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (at.includes("/v1/account")) return json({ id: "acct_123456789", default_currency: "nzd", settings: { dashboard: { display_name: "Kea Cafe" } } });
    if (at.endsWith("limit=1")) return json({ data: [], has_more: false });
    // Two pages, so the fetch follows Stripe's paging.
    const charge = (id, created) => ({
      id, type: "charge", reporting_category: "charge", amount: 11500, fee: 300, currency: "nzd", created,
      description: "Invoice INV-1", source: { id: `ch_${id}`, object: "charge", billing_details: { name: "Tui Ltd" }, metadata: { invoice: "INV-1" } },
    });
    if (!at.includes("starting_after")) return json({ data: [charge("txn_1", 1767225600)], has_more: true });
    return json({ data: [charge("txn_2", 1767312000)], has_more: false });
  };
  const ask = async (body) => {
    const response = await fetch(`${base}/api/stripe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  try {
    const connected = await ask({ action: "feed-connect", key });
    assert.equal(connected.status, 200);
    assert.equal(connected.body.currency, "NZD");
    assert.equal(connected.body.name, "Kea Cafe");
    const listed = await ask({ action: "feeds" });
    assert.equal(listed.body.feeds.length, 1);
    assert.doesNotMatch(JSON.stringify(listed.body), new RegExp(key), "only the ends of the key are said");
    assert.equal(listed.body.feeds[0].live, false);
    const feed = listed.body.feeds[0].id;

    // The same account connected again is the same account, not a second one.
    await ask({ action: "feed-connect", key });
    assert.equal((await ask({ action: "feeds" })).body.feeds.length, 1);

    assert.equal((await ask({ action: "feed-set", feed, from: "2026-01-01" })).body.from, "2026-01-01");
    const fetched = await ask({ action: "feed-fetch", feed, start: "2025-12-31" });
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.body.rows.map((r) => r.id), ["txn_1", "txn_2"]);
    assert.equal(fetched.body.rows[0].source.invoice, "INV-1");
    assert.equal(fetched.body.rows[0].source.name, "Tui Ltd");
    assert.ok(asked.some((u) => u.includes("created%5Bgte%5D=")), "from the day asked");
    const after = (await ask({ action: "feeds" })).body.feeds[0];
    assert.equal(after.from, "2026-01-01");
    assert.notEqual(after.lastFetch, "");

    assert.equal((await ask({ action: "feed-forget", feed })).status, 200);
    assert.equal((await ask({ action: "feeds" })).body.feeds.length, 0);
    assert.equal((await ask({ action: "link" })).status, 400, "pay links stay with books kept online");
  } finally {
    globalThis.fetch = real;
  }
});

test("server status reports startedAt and refuses stop/restart unless allowLifecycle is set", async () => {
  const status = await fetch(`${base}/api/status`).then((r) => r.json());
  assert.equal(typeof status.startedAt, "string");
  assert.equal(status.canControl, false);
  assert.equal(status.needsRestart, false);

  const stopRes = await fetch(`${base}/api/server/stop`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(stopRes.status, 403);
  const restartRes = await fetch(`${base}/api/server/restart`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(restartRes.status, 403);

  assert.equal(serverNeedsRestart(0), true, "server files on disk are newer than epoch 0");
  assert.equal(serverNeedsRestart(Date.now() + 60_000), false, "nothing on disk is newer than a future timestamp");
});

test("a restarted server's output goes to the launcher's log, added to", () => {
  const dir = mkdtempSync(join(tmpdir(), "osabooks-restart-log-"));
  try {
    writeFileSync(join(dir, "osabooks-log.txt"), "first run\n");
    const fd = restartLog(dir);
    assert.equal(typeof fd, "number");
    writeFileSync(fd, "second run\n");
    closeSync(fd);
    const text = readFileSync(join(dir, "osabooks-log.txt"), "utf8");
    assert.match(text, /^first run\n/);
    assert.match(text, /Restarted from the app at .*\nsecond run\n$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("standalone token auth blocks unauthenticated local /api/ calls and issues HttpOnly cookie on ?launch=", async () => {
  const tokenRoot = mkdtempSync(join(tmpdir(), "nzosa-token-server-"));
  const secret = "test-launch-token-1234567890abcdef";
  const srv = await startServer({ port: 0, ledgerRoot: tokenRoot, ledgerId: "sec-books", apiToken: secret, cookieAuth: true });
  const srvBase = `http://127.0.0.1:${srv.port}`;
  try {
    // Signed out, the page still answers 200 and is titled OsaBooks (the
    // launchers ask whether OsaBooks is on the port), without leaking the
    // token, and says how to get back in rather than opening empty books.
    const page = await fetch(`${srvBase}/`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("set-cookie"), null);
    const signedOut = await page.text();
    assert.match(signedOut, /<title>OsaBooks<\/title>/);
    assert.match(signedOut, /Open OsaBooks again/);
    assert.ok(!signedOut.includes(secret));
    assert.match(await (await fetch(`${srvBase}/index.html`)).text(), /Open OsaBooks again/);
    const stale = await fetch(`${srvBase}/`, { headers: { cookie: "osabooks_session=an-old-launch-token-from-before-rest" } });
    assert.match(await stale.text(), /Open OsaBooks again/);

    // Direct local API call without token or cookie is refused.
    assert.equal((await fetch(`${srvBase}/api/status`)).status, 403);
    assert.equal((await fetch(`${srvBase}/api/ledger`)).status, 403);
    assert.equal((await fetch(`${srvBase}/api/ai`, { method: "DELETE" })).status, 403);

    // An old or wrong launch link sets no cookie and says how to get back in.
    const wrong = await fetch(`${srvBase}/?launch=wrong-token`, { redirect: "manual" });
    assert.equal(wrong.headers.get("set-cookie"), null);
    assert.match(await wrong.text(), /Open OsaBooks again/);

    // Valid launch token redirects to / with an HttpOnly SameSite=Strict cookie.
    const launched = await fetch(`${srvBase}/?launch=${secret}`, { redirect: "manual" });
    assert.equal(launched.status, 303);
    assert.equal(launched.headers.get("location"), "/");
    const cookie = launched.headers.get("set-cookie") ?? "";
    assert.match(cookie, /osabooks_session=/);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);

    // Authenticated API calls work with either the cookie or x-osabooks-token.
    const withCookie = await fetch(`${srvBase}/api/status`, { headers: { cookie: `osabooks_session=${secret}` } });
    assert.equal(withCookie.status, 200);
    const withHeader = await fetch(`${srvBase}/api/status`, { headers: { "x-osabooks-token": secret } });
    assert.equal(withHeader.status, 200);

    // Signed in, the page is the app itself.
    const app = await fetch(`${srvBase}/`, { headers: { cookie: `osabooks_session=${secret}` } });
    assert.equal(app.status, 200);
    assert.doesNotMatch(await app.text(), /Open OsaBooks again/);
  } finally {
    srv.stop();
    rmSync(tokenRoot, { recursive: true, force: true });
  }
});

test("/api/ai/document rejects unknown mediaType instead of coercing to PDF", async () => {
  const aiKeyFile = secretFile(root, ".ai.json");
  writeFileSync(aiKeyFile, JSON.stringify({ "test-books": { key: "AIzaSyTestKey1234567890", model: "gemini-2.5-flash", models: [{ name: "gemini-2.5-flash" }], used: {} } }));
  try {
    const res = await fetch(`${base}/api/ai/document`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "read", pdf: "AAAA", mediaType: "text/html" }),
    });
    assert.equal(res.status, 415);
  } finally {
    rmSync(aiKeyFile, { force: true });
  }
});
