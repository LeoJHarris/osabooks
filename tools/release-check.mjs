// Has a release reached everywhere? node tools/release-check.mjs
//
// A go-live is six places, not two (CLAUDE.md, "Releases"). The websites were
// always deployed and checked; the owner's own copy and both Windows programs
// were missed for weeks, because nothing listed them. This says, for each:
//
//   1. osabooks.app and demo.osabooks.app -- built from the open repo's main
//   2. direct.osabooks.app (OsaBooks Direct, also still at pro.osabooks.app)
//                                         -- built from osabooks-pro, which has main merged
//   3. the owner's local copy (port 3210) -- osabooks-pro merged, its server restarted
//                                            after the last change to server code
//   4. OsaBooks for Windows               -- a published release with every app change
//   5. OsaBooks Pro for Windows           -- the same, in osabooks-pro-releases
//   6. server functions                   -- none changed since they were last deployed
//      and the filing service (filing-1)  -- running the last Pro commit that changed it
//
// Reads only: it fetches, asks GitHub and git, and changes nothing. Run from
// either checkout; the other is found beside it (or OSABOOKS_OPEN_DIR /
// OSABOOKS_PRO_DIR). Exit code 0 when everything is up to date, 1 when
// anything is behind, so it can end a release script.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("..", import.meta.url));
const isPro = existsSync(join(here, "pro"));
const OPEN = resolve(process.env.OSABOOKS_OPEN_DIR ?? (isPro ? join(here, "..", "osabooks") : here));
const PRO = resolve(process.env.OSABOOKS_PRO_DIR ?? (isPro ? here : join(here, "..", "osabooks-pro")));
const LOCAL_PORT = Number(process.env.OSABOOKS_LOCAL_PORT ?? 3210);

/** What goes into an installed program: a commit touching none of these needs no new installer. */
const SHIPPED = ["apps/web", "packages/core", "packages/mcp", "desktop"];
/** What the local server runs, beyond the page: a change here needs it restarted. */
const SERVER = ["apps/web/server.js", "apps/web/ledger-folder.js", "apps/web/connect-origins.js", "apps/web/build.js", "packages/core/src", "packages/mcp/src"];

let behind = 0;
function say(ok, place, detail) {
  if (!ok) behind += 1;
  console.log(`${ok ? "  ok    " : "  BEHIND"} ${place}${detail ? ` -- ${detail}` : ""}`);
}
function unknown(place, detail) {
  behind += 1;
  console.log(`  ?      ${place} -- ${detail}`);
}

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
const git = (dir, ...args) => run("git", args, dir);
function gh(...args) {
  return JSON.parse(run("gh", args, OPEN) || "null");
}
const short = (sha) => sha.slice(0, 7);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

async function liveStamp(site) {
  try {
    const response = await fetch(`https://${site}/build.json?nc=${Date.now()}`, { cache: "no-store" });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function contains(dir, ancestor, descendant) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd: dir, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Commits in `range` touching `paths`, newest first, as "sha subject". */
function commitsTouching(dir, range, paths) {
  const out = git(dir, "log", "--format=%h %s", range, "--", ...paths);
  return out === "" ? [] : out.split("\n");
}

function sample(lines) {
  return lines.length === 0 ? "" : `: ${lines.slice(0, 3).join("; ")}${lines.length > 3 ? "; …" : ""}`;
}

// --- Where things stand -------------------------------------------------

git(OPEN, "fetch", "-q", "--tags", "origin");
const openMain = git(OPEN, "rev-parse", "origin/main");
const openLocal = git(OPEN, "rev-parse", "main");
const proHead = git(PRO, "rev-parse", "HEAD");
let proOrigin = "";
try {
  git(PRO, "fetch", "-q", "origin");
  proOrigin = git(PRO, "rev-parse", "origin/main");
} catch {
  // Said below.
}

console.log(`Open repo main ${short(openMain)} (pushed)${openLocal !== openMain ? `, ${short(openLocal)} here` : ""}; Pro ${short(proHead)}.`);
if (openLocal !== openMain && !contains(OPEN, openLocal, openMain)) {
  say(false, "open repo pushed", `main here (${short(openLocal)}) has commits not pushed to GitHub`);
}

// 1. The open app and the demo.
for (const site of ["osabooks.app", "demo.osabooks.app"]) {
  const stamp = await liveStamp(site);
  if (stamp === null) {
    unknown(site, "no build.json: deployed before the release check existed, so it cannot say which commit it is");
  } else if (stamp.commit === openMain && !stamp.dirty) {
    say(true, site, `built from ${short(stamp.commit)}`);
  } else {
    const missing = contains(OPEN, stamp.commit, openMain) ? git(OPEN, "rev-list", "--count", `${stamp.commit}..${openMain}`) : "?";
    say(false, site, `built from ${short(stamp.commit)}${stamp.dirty ? " with uncommitted changes" : ""}, ${missing} commit(s) behind main`);
  }
}

// 2. Pro online: osabooks-pro has main merged, is pushed, and is what is live.
if (!contains(PRO, openMain, proHead)) {
  say(false, "osabooks-pro merged", `does not have the open repo's main (${short(openMain)}) merged`);
}
if (proOrigin !== "" && proOrigin !== proHead && !contains(PRO, proHead, proOrigin)) {
  say(false, "osabooks-pro pushed", `${short(proHead)} here is not on GitHub`);
}
// OsaBooks Direct is direct.osabooks.app; pro.osabooks.app is the same
// deploy's older address, still served. Both are asked: one deploy publishes
// both, so they differ only if a route was dropped.
for (const site of ["direct.osabooks.app", "pro.osabooks.app"]) {
  const stamp = await liveStamp(site);
  if (stamp === null) {
    unknown(site, "no build.json: not reached, or deployed before the release check existed");
  } else if (stamp.commit === proHead && !stamp.dirty) {
    say(true, site, `built from ${short(stamp.commit)}`);
  } else {
    say(false, site, `built from ${short(stamp.commit)}${stamp.dirty ? " with uncommitted changes" : ""}, not Pro's ${short(proHead)}`);
  }
}

// 3. The owner's local copy: the page rebuilds itself; the server does not.
{
  const place = `local copy (http://127.0.0.1:${LOCAL_PORT})`;
  let started = null;
  try {
    const iso = run("powershell", [
      "-NoProfile",
      "-Command",
      `$c = Get-NetTCPConnection -LocalPort ${LOCAL_PORT} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { (Get-Process -Id $c.OwningProcess).StartTime.ToUniversalTime().ToString('o') }`,
    ]);
    started = iso === "" ? null : new Date(iso);
  } catch {
    started = null;
  }
  if (!contains(PRO, openMain, proHead)) {
    say(false, place, "osabooks-pro does not have main merged yet");
  } else if (started === null) {
    say(true, place, "not running: it starts on the latest when opened with OsaBooks.cmd");
  } else {
    const lastServer = Number(git(PRO, "log", "-1", "--format=%ct", "--", ...SERVER) || 0) * 1000;
    if (lastServer > started.getTime()) {
      say(false, place, `server started ${started.toISOString()}, before the server code changed: Stop OsaBooks.cmd, then OsaBooks.cmd`);
    } else {
      say(true, place, `server started after the last server change`);
    }
  }
}

// 4 and 5. The Windows programs: a published release with every app change.
function windows(place, repo, dir, head) {
  let releases;
  try {
    releases = gh("release", "list", "-R", repo, "-L", "20", "--json", "tagName,isDraft,isPrerelease,publishedAt,createdAt");
  } catch (error) {
    unknown(place, `GitHub could not be asked: ${String(error.message ?? error).split("\n")[0]}`);
    return;
  }
  const published = releases.filter((r) => !r.isDraft && !r.isPrerelease).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))[0];
  const drafts = releases.filter((r) => r.isDraft && (published === undefined || r.createdAt > published.publishedAt));
  if (published === undefined) {
    unknown(place, `no published release in ${repo}`);
    return;
  }
  // The tag is in the open repo for its own program; Pro's releases live in a
  // repository with no source, so its date is what can be compared. Not Pro's
  // own tags: the Pro checkout fetches the open repo's, and a Pro release
  // named like an OsaBooks for Windows one (both v2026.12.16) was measured
  // from the open repo's commit, so every Pro-only commit counted as missing.
  let missing;
  try {
    if (repo !== "hidicker/osabooks") throw new Error("compared by date");
    git(dir, "rev-parse", "-q", "--verify", `refs/tags/${published.tagName}`);
    missing = commitsTouching(dir, `${published.tagName}..${head}`, SHIPPED);
  } catch {
    missing = git(dir, "log", "--format=%h %s", `--since=${published.publishedAt}`, head, "--", ...SHIPPED).split("\n").filter(Boolean);
  }
  const waiting = drafts.length > 0 ? ` A draft is waiting to be published: ${drafts.map((d) => d.tagName).join(", ")}.` : "";
  if (missing.length === 0) say(true, place, `${published.tagName} has everything${waiting}`);
  else say(false, place, `latest published ${published.tagName} (${published.publishedAt.slice(0, 10)}); ${plural(missing.length, "app commit")} since${sample(missing)}.${waiting}`);
}
windows("OsaBooks for Windows", "hidicker/osabooks", OPEN, openMain);
windows("OsaBooks Pro for Windows", "hidicker/osabooks-pro-releases", PRO, proHead);

// 6. Server functions: none changed since the last successful deploy. The
// open repo and osabooks-pro deploy the same functions to the same project,
// so the later of their last runs counts. A run deploys the function it was
// asked for, so this is a prompt to look, not proof. Database migrations are
// applied by hand, with the owner's approval, and are not checked here.
{
  const place = "server functions";
  const runs = [];
  for (const repo of ["hidicker/osabooks", "hidicker/osabooks-pro"]) {
    try {
      const last = gh("run", "list", "-R", repo, "--workflow", "deploy-functions.yml", "--status", "success", "-L", "1", "--json", "createdAt")[0];
      if (last) runs.push(last.createdAt);
    } catch {
      // A repository that cannot be asked counts for nothing.
    }
  }
  if (runs.length === 0) {
    unknown(place, "GitHub could not say when they were last deployed");
  } else {
    const since = runs.sort().pop();
    const changed = git(OPEN, "log", "--name-only", "--format=", `--since=${since}`, openMain, "--", "supabase/functions").split("\n").filter(Boolean);
    const names = [...new Set(changed.map((f) => f.split("/functions/")[1]?.split("/")[0]).filter(Boolean))];
    if (names.length === 0) say(true, place, `nothing changed since the last deploy (${since.slice(0, 10)})`);
    else say(false, place, `changed since the last deploy (${since.slice(0, 10)}): ${names.join(", ")}. Each needs the owner's approval to deploy`);
  }
}

// 6, continued. The filing service on filing-1: the commit it runs, which
// its /health answer carries (written by pro/filing/deploy.sh), against the
// last Pro commit that changed what it runs.
{
  const place = "filing service (filing.osabooks.app)";
  const FILING = ["pro/filing", "packages/core/src"];
  let running = null;
  try {
    const response = await fetch(`https://filing.osabooks.app/health?nc=${Date.now()}`, { cache: "no-store" });
    if (response.ok) running = response.headers.get("x-osabooks-version");
  } catch {
    // Said below.
  }
  const head = proOrigin || proHead;
  const last = git(PRO, "log", "-1", "--format=%h", head, "--", ...FILING);
  if (running === null || running === "" || running === "unknown") {
    unknown(place, "it did not say which commit it runs (deployed before it could, or not answering)");
  } else if (!contains(PRO, running, head) && running !== short(head)) {
    unknown(place, `runs ${running}, which osabooks-pro's main does not have`);
  } else if (last === "" || contains(PRO, last, running)) {
    say(true, place, `runs ${running}`);
  } else {
    const missing = commitsTouching(PRO, `${running}..${head}`, FILING);
    say(false, place, `runs ${running}; ${plural(missing.length, "commit")} since change it${sample(missing)}. In osabooks-pro: npm run build, then bash pro/filing/deploy.sh`);
  }
}

console.log(behind === 0 ? "\nEverywhere is up to date." : `\n${plural(behind, "place")} behind or unknown.`);
process.exit(behind === 0 ? 0 : 1);
