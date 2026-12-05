import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

/**
 * A visitor to osabooks.app who is not signed in goes to the home page first,
 * not into invented books inside the app (E1).
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = mkdtempSync(join(tmpdir(), "nzosa-visitor-"));
const bundle = join(out, "visitor.mjs");
await build({ entryPoints: [join(root, "src", "visitor.ts")], bundle: true, platform: "node", format: "esm", outfile: bundle, logLevel: "silent" });
test.after(() => rmSync(out, { recursive: true, force: true }));
const { sendToHomePage, isHostedVisitor } = await import(pathToFileURL(bundle).href);

const visitor = {
  protocol: "https:",
  hostname: "osabooks.app",
  search: "",
  hash: "",
  demo: false,
  cloudConfigured: true,
  signedIn: false,
  moved: false,
  keptInBrowser: false,
};

test("a visitor to osabooks.app with nothing of their own goes to the home page", () => {
  assert.equal(sendToHomePage(visitor), true);
});

test("signed in, books kept in this browser, or the home page's own link: the app opens", () => {
  assert.equal(sendToHomePage({ ...visitor, signedIn: true }), false);
  assert.equal(sendToHomePage({ ...visitor, keptInBrowser: true }), false);
  assert.equal(sendToHomePage({ ...visitor, search: "?open" }), false);
  // Still a visitor: the app shows the sign-in, not invented books.
  assert.equal(isHostedVisitor({ ...visitor, search: "?open" }), true);
  // A sign-in coming back with its token.
  assert.equal(sendToHomePage({ ...visitor, hash: "#access_token=x" }), false);
});

test("the demo site, a copy on this computer and the desktop app are left alone", () => {
  assert.equal(sendToHomePage({ ...visitor, hostname: "demo.osabooks.app" }), false);
  assert.equal(sendToHomePage({ ...visitor, demo: true }), false);
  assert.equal(sendToHomePage({ ...visitor, protocol: "http:", hostname: "localhost" }), false);
  assert.equal(sendToHomePage({ ...visitor, cloudConfigured: false }), false);
});
