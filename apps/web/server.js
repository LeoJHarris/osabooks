/**
 * The local server: static files, and the ledger folder behind an API.
 *
 * The app in the browser is a working copy; this is what makes the folder on
 * disk the thing that is actually true. Every change the page makes is sent
 * here and written before the page considers it saved.
 *
 * It exists rather than esbuild's own server because the things that make a
 * file safe to call the truth all live outside the page: writing to a temp
 * file and renaming it into place, archiving rather than deleting, and holding
 * a lock so the command line refuses to write to a ledger that is open. A page
 * cannot do any of those.
 *
 * The API is deliberately shaped like something remote, not like a filesystem.
 * A part is fetched and written by name, carrying the version it was read at,
 * and a stale version is refused. Nothing needs that today -- one writer, one
 * folder -- but it is the same shape a hosted version would need, and adding
 * concurrency control after two people already share a ledger is a much worse
 * job than having it there unused.
 */
import { context } from "esbuild";
import { createServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PARTS,
  archiveLedger,
  copyLedger,
  heldBy,
  listArchives,
  listLedgers,
  readLedger,
  readMeta,
  readPart,
  restoreArchive,
  tidy,
  writeMeta,
  writePart,
} from "./ledger-folder.js";
import {
  askModel as askAiModel,
  detectProvider,
  jevSuggest,
  listModels as listAiModels,
  pickModel as pickAiModel,
  simpleFinAccess,
  simpleFinClaimUrl,
  simpleFinErrors,
  simpleFinWindows,
} from "@nzosa/core";

const root = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(root, "..", "..");

/** Files whose changes require restarting the local server (mirrors tools/release-check.mjs). */
const SERVER_WATCH_FILES = [
  join(root, "server.js"),
  join(root, "ledger-folder.js"),
  join(root, "connect-origins.js"),
  join(root, "build.js"),
];
const SERVER_WATCH_DIRS = [
  join(repoRoot, "packages", "core", "src"),
  join(repoRoot, "packages", "core", "dist"),
  join(repoRoot, "packages", "mcp", "src"),
];

function newestMtimeIn(dir) {
  let newest = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = newestMtimeIn(full);
      if (sub > newest) newest = sub;
    } else if (entry.isFile() && /\.(?:[cm]?[jt]s|json)$/.test(entry.name)) {
      try {
        const m = statSync(full).mtimeMs;
        if (m > newest) newest = m;
      } catch {
        // File vanished mid-scan.
      }
    }
  }
  return newest;
}

/**
 * Where a restarted server writes what it says: the log OsaBooks.cmd keeps
 * beside the app, opened to add to. While this process still holds that file
 * Windows may refuse it, so a log of its own beside it then; and if neither
 * opens, nowhere rather than no restart.
 */
export function restartLog(dir = repoRoot) {
  for (const name of ["osabooks-log.txt", "osabooks-restart-log.txt"]) {
    try {
      const fd = openSync(join(dir, name), "a");
      writeFileSync(fd, `\n--- Restarted from the app at ${new Date().toISOString()} ---\n`);
      return fd;
    } catch {
      // Held, or not writable: the next one.
    }
  }
  return "ignore";
}

/** True when any server or core source/build file on disk is newer than this process. */
export function serverNeedsRestart(startedAtMs) {
  const cutoff = startedAtMs + 1500;
  for (const file of SERVER_WATCH_FILES) {
    try {
      if (statSync(file).mtimeMs > cutoff) return true;
    } catch {
      // Optional file absent.
    }
  }
  for (const dir of SERVER_WATCH_DIRS) {
    if (newestMtimeIn(dir) > cutoff) return true;
  }
  return false;
}
// OSABOOKS_DIST builds (and serves) the app somewhere else: the test books
// do, so that a copy already running from dist is left alone.
const outdir = process.env.OSABOOKS_DIST ? resolve(process.env.OSABOOKS_DIST) : join(root, "dist");

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

/**
 * The lock that keeps two writers apart.
 *
 * Written while the server runs and removed when it stops. The command line
 * checks for it and refuses, which is the whole of the concurrency story for
 * now: one writer at a time, enforced rather than hoped for.
 *
 * A stale lock after a crash is worse than no lock, so it carries a process id
 * and the reader is expected to ignore one whose process is gone.
 */
function lockFile(folder) {
  return join(folder, ".open-by");
}

function takeLock(folder, port) {
  mkdirSync(folder, { recursive: true });
  // The port too, so the morning run can ask this server rather than start a
  // second one on the same books.
  writeFileSync(
    lockFile(folder),
    JSON.stringify({ pid: process.pid, since: new Date().toISOString(), ...(port ? { port } : {}) }, null, 1),
  );
}

/**
 * The morning run's results, beside the books (see src/nightly.ts): the
 * feed's new lines waiting to come in, and suggested codes. Not a part of the
 * ledger, and not in its backups: a note on the side, remade every morning.
 */
function nightlyFile(folder) {
  return join(folder, "nightly.json");
}

function readNightly(folder) {
  try {
    return JSON.parse(readFileSync(nightlyFile(folder), "utf8"));
  } catch {
    return {};
  }
}

function writeNightly(folder, value) {
  const file = nightlyFile(folder);
  const temporary = `${file}.writing`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, file);
}

/** The Windows scheduled task that runs the morning run. One per computer. */
const MORNING_TASK = "OsaBooks morning";
/** What the task was called before: still recognised, and replaced when the run is next set up or turned off. */
const OLD_MORNING_TASK = "NZOSA morning";

function taskExists(name) {
  try {
    execFileSync("schtasks", ["/Query", "/TN", name], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function morningTaskExists() {
  return taskExists(MORNING_TASK) || taskExists(OLD_MORNING_TASK);
}

/** The task under its old name, taken off: one task per computer, under the new name. */
function removeOldMorningTask() {
  if (!taskExists(OLD_MORNING_TASK)) return;
  execFileSync("schtasks", ["/Delete", "/F", "/TN", OLD_MORNING_TASK], { stdio: "pipe", windowsHide: true });
}

/**
 * Set up the morning run at six, every day, on this computer, for whoever is
 * signed in to Windows -- no password, no administrator.
 *
 * Written as task XML rather than schtasks flags for the one setting flags
 * cannot reach: StartWhenAvailable, so a computer that was asleep at six
 * runs it when it wakes rather than waiting for tomorrow.
 */
function scheduleMorning(ledgerRoot) {
  const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const script = join(dirname(fileURLToPath(import.meta.url)), "nightly.js");
  const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Gets OsaBooks's books ready: checks the bank feed and suggests codes. Turned on in OsaBooks.</Description></RegistrationInfo>
  <Triggers>
    <CalendarTrigger>
      <StartBoundary>2026-01-01T06:00:00</StartBoundary>
      <ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>
    </CalendarTrigger>
  </Triggers>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <StartWhenAvailable>true</StartWhenAvailable>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <RunOnlyIfNetworkAvailable>true</RunOnlyIfNetworkAvailable>
    <ExecutionTimeLimit>PT1H</ExecutionTimeLimit>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${escape(process.execPath)}</Command>
      <Arguments>"${escape(script)}" --ledgers "${escape(ledgerRoot)}"</Arguments>
    </Exec>
  </Actions>
</Task>`;
  const file = join(tmpdir(), `osabooks-morning-${process.pid}.xml`);
  // Task Scheduler reads its XML as UTF-16, as the declaration says.
  writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, "utf16le")]));
  try {
    execFileSync("schtasks", ["/Create", "/F", "/TN", MORNING_TASK, "/XML", file], { stdio: "pipe", windowsHide: true });
    removeOldMorningTask();
  } finally {
    rmSync(file, { force: true });
  }
}

function unscheduleMorning() {
  removeOldMorningTask();
  if (taskExists(MORNING_TASK)) execFileSync("schtasks", ["/Delete", "/F", "/TN", MORNING_TASK], { stdio: "pipe", windowsHide: true });
}

function releaseLock(folder) {
  rmSync(lockFile(folder), { force: true });
}

/**
 * Pages are never shown inside another site's frame: a page framing this one
 * could otherwise lay its own buttons over the app's and have a click land on
 * "Clear" or "Archive". Both headers, for browsers that read only the older.
 * And what is sent is taken as the type it is said to be: an attachment sent
 * as a download is never guessed into a page or a script.
 */
const NO_FRAMING = {
  "x-frame-options": "DENY",
  "content-security-policy": "frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
};

/**
 * A page's content security policy: the same as the website's
 * (apps/web/public/.htaccess), so a page served here, or in the Windows
 * program, runs only the app's own scripts. The inline scripts the page itself
 * carries are allowed by their hashes, worked out from the file being served,
 * so the policy cannot fall out of step with the page.
 */
/**
 * Addresses an edition's pages may also connect to, from OSABOOKS_CONNECT
 * (set by the Windows program from edition.json): https origins only, each
 * checked, so a stray value cannot widen the policy to everything.
 */
function extraConnect() {
  const origins = (process.env.OSABOOKS_CONNECT ?? "")
    .split(/\s+/)
    .filter((origin) => /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(origin));
  return origins.length > 0 ? " " + origins.join(" ") : "";
}

function pagePolicy(html) {
  const hashes = [];
  for (const match of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    hashes.push(`'sha256-${createHash("sha256").update(match[1], "utf8").digest("base64")}'`);
  }
  return [
    "default-src 'self'",
    `script-src 'self'${hashes.length > 0 ? " " + hashes.join(" ") : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "frame-src 'self' blob:",
    "font-src 'self'",
    // The AI providers too: a visitor's own key asks them from the page
    // (ai-demo.ts), and test/page-policy.test.js checks nothing fetched is missing.
    `connect-src 'self' https://*.supabase.co https://www.openaccountants.com https://api.frankfurter.dev https://api.anthropic.com https://api.openai.com https://generativelanguage.googleapis.com https://openrouter.ai https://jevtypesafeai.com${extraConnect()}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function send(response, status, body, type = "application/json; charset=utf-8") {
  response.writeHead(status, {
    "content-type": type,
    // The page and the API are the same origin, so nothing here is a cross
    // origin request. Said explicitly so it stays that way.
    "cache-control": "no-store",
    ...NO_FRAMING,
  });
  response.end(typeof body === "string" ? body : JSON.stringify(body));
}

const MAX_BODY_BYTES = 50 * 1024 * 1024;

/** A request body larger than this server accepts: answered 413. */
class PayloadTooLarge extends Error {}

async function readBody(request, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) {
      request.destroy();
      throw new PayloadTooLarge("the request body is too large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The largest file that can be attached. */
const ATTACHMENT_LIMIT = 10 * 1024 * 1024;

/** A request this server cannot read: answered 400, not taken for its own fault. */
class BadRequest extends Error {}

/** The request's body as JSON, or BadRequest when it is not. */
async function readJson(request, empty) {
  const text = await readBody(request);
  try {
    return JSON.parse(text === "" && empty !== undefined ? empty : text);
  } catch {
    throw new BadRequest("the request body is not JSON");
  }
}

/**
 * Whether a string may name a ledger folder.
 *
 * The character test alone was not enough: "." and ".." are made entirely of
 * permitted characters, and ".." resolved to the folder above the ledger root
 * -- the project itself. Archiving there would have moved package.json and the
 * tsconfigs into an archive folder, which is a strange way to lose a
 * repository. So the name must also be one ordinary segment.
 */
function isLedgerName(id) {
  if (!/^[A-Za-z0-9._-]+$/.test(id)) return false;
  return id !== "." && id !== "..";
}

/** Serve a built file, refusing anything that tries to climb out of dist. */
function sendFile(response, urlPath) {
  const wanted = urlPath === "/" ? "/index.html" : urlPath;
  let decoded;
  try {
    decoded = decodeURIComponent(wanted);
  } catch {
    send(response, 400, { error: "a malformed % escape in the address" });
    return;
  }
  const file = resolve(join(outdir, decoded));
  // The separator matters: without it a sibling folder called "dist-backup"
  // starts with "dist" and would be served from.
  const served = resolve(outdir);
  if (file !== served && !file.startsWith(served + sep)) {
    send(response, 403, { error: "outside the served folder" });
    return;
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    send(response, 404, { error: "not found" });
    return;
  }
  if (extname(file) === ".html") {
    const html = readFileSync(file, "utf8");
    response.writeHead(200, {
      "content-type": TYPES[".html"] ?? "text/html; charset=utf-8",
      "cache-control": "no-store",
      ...NO_FRAMING,
      "content-security-policy": pagePolicy(html),
    });
    response.end(html);
    return;
  }
  response.writeHead(200, {
    "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    "cache-control": "no-store",
    ...NO_FRAMING,
  });
  createReadStream(file).pipe(response);
}

/**
 * Where the bank feed's credentials live.
 *
 * Beside the ledgers rather than inside one. A ledger folder is the books:
 * it gets copied, archived whenever anything is cleared, and handed to an
 * accountant. A token that reaches somebody's bank data has no business
 * travelling with it, and must survive switching between sets of books.
 */
function feedFile(root) {
  return secretFile(root, ".akahu.json");
}

/**
 * Where the keys to bank feeds and AI live: OsaBooks's own folder on this
 * computer (on Windows, OsaBooks under %LOCALAPPDATA%), one folder for each
 * folder of books, never beside the books. A books folder in OneDrive or
 * Dropbox is copied to that cloud, and one handed to an accountant goes with
 * whatever is in it; the keys stay here. On another computer they are
 * entered again. OSABOOKS_SECRETS puts them elsewhere, as the tests do.
 */
function secretsFolder(root) {
  const base = process.env.OSABOOKS_SECRETS
    ? resolve(process.env.OSABOOKS_SECRETS)
    : process.platform === "win32"
      ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "OsaBooks")
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Application Support", "OsaBooks")
        : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "osabooks");
  const which = createHash("sha256").update(resolve(root).toLowerCase()).digest("hex").slice(0, 16);
  return join(base, "keys", which);
}

/**
 * One key file, in the keys folder. A file still beside the books, from
 * before they moved, is moved there the first time it is asked for.
 */
export function secretFile(root, name) {
  const folder = secretsFolder(root);
  const file = join(folder, name);
  const old = join(root, name);
  if (!existsSync(file) && existsSync(old)) {
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      copyFileSync(old, file);
      try { chmodSync(file, 0o600); } catch { /* Windows NTFS ignores POSIX mode */ }
      rmSync(old, { force: true });
    } catch {
      // Left where it was: read from there this time, moved next time.
      return old;
    }
  }
  return file;
}

/** Optional OS-backed secret sealer (Electron safeStorage DPAPI / Keychain) set by desktop/main.cjs. */
let activeSecretBox = null;

function readSecretJson(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.v === 1 && typeof parsed.sealed === "string") {
      if (!activeSecretBox) return {};
      const inner = JSON.parse(activeSecretBox.open(parsed.sealed));
      return inner && typeof inner === "object" ? inner : {};
    }
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function isSealedFile(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return Boolean(parsed && typeof parsed === "object" && parsed.v === 1 && typeof parsed.sealed === "string");
  } catch {
    return false;
  }
}

/** Whether a sealed file can be opened with the sealer this program has. */
function canOpenSealed(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    activeSecretBox.open(parsed.sealed);
    return true;
  } catch {
    return false;
  }
}

function writeSecretJson(file, store) {
  if (!activeSecretBox && isSealedFile(file)) {
    throw new Error("This key file is protected by the OsaBooks desktop app and cannot be overwritten outside it.");
  }
  // Sealed by this program but not openable now (another Windows profile,
  // or the computer's keys changed): it reads as empty, so writing over it
  // would lose every key in it for good. Kept aside instead, unchanged, so it
  // can still be opened where it was made.
  if (activeSecretBox && isSealedFile(file) && !canOpenSealed(file)) {
    renameSync(file, `${file}.unreadable-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const raw = JSON.stringify(store, null, 1);
  const out = activeSecretBox ? JSON.stringify({ v: 1, sealed: activeSecretBox.seal(raw) }) : raw;
  const temporary = `${file}.writing`;
  writeFileSync(temporary, out, { mode: 0o600 });
  renameSync(temporary, file);
}

/**
 * One file, but a connection per set of books.
 *
 * It was a single connection shared by every ledger, which read correctly --
 * one person, one bank -- and was wrong. The account mapping points at
 * account ids that only exist in the books it was made in, and the demo
 * ledger, the one meant to be handed to somebody, would fetch real bank
 * transactions the moment it was opened. Keyed by ledger, opening another
 * set of books finds no connection, which is the truth.
 */
function readStore(root) {
  return readSecretJson(feedFile(root));
}

function readFeed(root, ledger) {
  return readStore(root)[ledger] ?? null;
}

function writeStore(root, store) {
  writeSecretJson(feedFile(root), store);
}

function writeFeed(root, ledger, feed) {
  writeStore(root, { ...readStore(root), [ledger]: feed });
}

function forgetFeed(root, ledger) {
  const store = readStore(root);
  delete store[ledger];
  writeStore(root, store);
}

/**
 * Where the key for the model lives.
 *
 * Its own file, beside the bank feed's and read the same way: mode 0600, in
 * the ledger root rather than in any one set of books, and never in a ledger
 * file that somebody might export or commit. A key here is a key on this
 * machine -- there is no server holding it and nothing to decrypt it against,
 * which is a stronger position than any amount of encryption on somebody
 * else's computer.
 */
function aiFile(root) {
  return secretFile(root, ".ai.json");
}

function readAiStore(root) {
  return readSecretJson(aiFile(root));
}

function writeAiStore(root, store) {
  writeSecretJson(aiFile(root), store);
}

function readAi(root, ledger) {
  return readAiStore(root)[ledger] ?? null;
}

function writeAi(root, ledger, ai) {
  writeAiStore(root, { ...readAiStore(root), [ledger]: ai });
}

function forgetAi(root, ledger) {
  const store = readAiStore(root);
  delete store[ledger];
  writeAiStore(root, store);
}

/** Today, where the day changes when it changes here rather than in Greenwich. */
function today() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

const AI_DAILY_LIMIT = 200;
// The most in one call. Not about money -- the key is theirs -- but about
// reading the answers and the attention a model gives each of a hundred
// lines rather than each of a thousand.
const AI_MOST_AT_ONCE = 100;
const AI_MAX_PROMPT_CHARS = 200_000;
const AI_MAX_CONVERSE_TURNS = 60;
const AI_MAX_CONVERSE_CHARS = 500_000;

/*
 * Listing a key's models, choosing one and asking it live in @nzosa/core
 * (ai-providers.ts) now, shared with the online demo and -- as an exact copy --
 * with the Supabase function. They were Gemini's alone and written here; a key
 * from Anthropic, OpenAI or OpenRouter works the same way through the same
 * three calls, and which company it is from is read from the key.
 */

/** How many transactions have been asked about today, out of how many allowed. */
function aiUsedToday(ai) {
  return ai?.used?.[today()] ?? 0;
}

/**
 * The same model, asked to hold a conversation it may use tools in.
 *
 * Separate from askGemini because almost nothing is shared: no JSON response
 * type (the answer is prose), a whole conversation rather than one prompt,
 * and a reply that may be a request to call something rather than an answer.
 *
 * The turn is returned whole, unread. Deciding what a function call means is
 * the caller's job, and this process is not the one holding the conversation
 * -- the page is, because the tools live out on the web and the page can
 * reach them itself. What has to be here is the key, and only the key.
 */
async function talkToGemini(key, model, contents, tools) {
  const body = { contents, generationConfig: { temperature: 0 } };
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = [{ functionDeclarations: tools }];
  }
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(body),
    },
  );
  const answer = await response.json().catch(() => null);
  if (!response.ok) {
    const said =
      answer && answer.error && typeof answer.error.message === "string"
        ? answer.error.message
        : `HTTP ${response.status}`;
    throw new Error(said);
  }
  const candidate = answer?.candidates?.[0] ?? null;
  return {
    parts: candidate?.content?.parts ?? [],
    finishReason: candidate?.finishReason ?? "",
  };
}

/**
 * Ask Akahu something, as this installation.
 *
 * Both tokens go on every request: the app token says which app is asking and
 * the user token says whose data it may see. The user token is the one that
 * matters, and it never leaves this process -- the page holds neither.
 */
/**
 * Wise's token, and which of its balances goes where, per set of books.
 *
 * Its own file beside the bank feed's, written the same way: mode 0600, in
 * the ledger root and never in a ledger file. Wise is not reached through
 * Akahu, so it has its own token, and a set of books may have one without
 * the other.
 */
function wiseFile(root) {
  return secretFile(root, ".wise.json");
}

function readWiseStore(root) {
  return readSecretJson(wiseFile(root));
}

function readWise(root, ledger) {
  return readWiseStore(root)[ledger] ?? null;
}

function writeWise(root, ledger, value) {
  const store = readWiseStore(root);
  if (value === null) delete store[ledger];
  else store[ledger] = value;
  writeSecretJson(wiseFile(root), store);
}

/**
 * Stripe accounts brought in as accounts of their own, per set of books: each
 * with the key made in it, the day to bring lines in from, and when it was
 * last fetched. Its own file, written as the Wise one is: mode 0600, in the
 * ledger root and never in a ledger file. The page is told the ends of each
 * key and never the key. The same questions, with the same answers, as the
 * hosted `stripe` function's feed actions (supabase/functions/stripe).
 */
function stripeFile(root) {
  return secretFile(root, ".stripe.json");
}

function readStripeFeeds(root, ledger) {
  return readSecretJson(stripeFile(root))[ledger]?.feeds ?? [];
}

function writeStripeFeeds(root, ledger, feeds) {
  const store = readSecretJson(stripeFile(root));
  if (feeds.length === 0) delete store[ledger];
  else store[ledger] = { feeds };
  writeSecretJson(stripeFile(root), store);
}

/** Ask Stripe something with the business's key; Stripe's own words on a refusal. */
async function stripeApi(key, path) {
  const response = await fetch(`https://api.stripe.com${path}`, { headers: { Authorization: `Bearer ${key}` } });
  const body = await response.json().catch(() => null);
  if (!response.ok || body === null) {
    throw new Error(`Stripe said: ${body?.error?.message ?? `HTTP ${response.status}`}`);
  }
  return body;
}

/** One balance transaction, cut down to what the books read from it, as the hosted function does. */
function stripeBalanceRow(t) {
  const source = typeof t.source === "object" && t.source !== null ? t.source : { id: t.source };
  const billing = source.billing_details ?? {};
  const metadata = source.metadata ?? {};
  const pi = source.payment_intent;
  return {
    id: String(t.id ?? ""),
    type: String(t.type ?? ""),
    reportingCategory: String(t.reporting_category ?? ""),
    amount: Number(t.amount ?? 0),
    fee: Number(t.fee ?? 0),
    currency: String(t.currency ?? ""),
    created: Number(t.created ?? 0),
    description: String(t.description ?? ""),
    source: {
      id: String(source.id ?? ""),
      object: String(source.object ?? ""),
      description: String(source.description ?? ""),
      paymentIntent: typeof pi === "string" ? pi : String(pi?.id ?? ""),
      name: String(billing.name ?? ""),
      email: String(billing.email ?? source.receipt_email ?? ""),
      invoice: String(metadata.invoice ?? metadata.invoice_number ?? metadata.Invoice ?? ""),
      ...(typeof source.arrival_date === "number" ? { arrivalDate: source.arrival_date } : {}),
    },
  };
}

/** At most this many pages of a hundred lines in one fetch, as the hosted function. */
const STRIPE_MAX_PAGES = 200;

const stripeKeyHint = (key) => `${key.slice(0, 8)}\u2026${key.slice(-4)}`;

/** The feed actions, answered as the hosted function answers them. */
async function stripeFeedAction(root, ledger, action, body) {
  const feeds = readStripeFeeds(root, ledger);
  if (action === "feeds") {
    return {
      feeds: feeds.map((f) => ({
        id: f.id,
        account: f.account,
        name: f.name,
        currency: f.currency,
        from: f.from ?? "",
        lastFetch: f.lastFetch ?? "",
        key: stripeKeyHint(f.key),
        live: /_live_/.test(f.key),
      })),
    };
  }

  if (action === "feed-connect") {
    const key = String(body.key ?? "").trim();
    if (!/^(sk|rk)_(live|test)_[A-Za-z0-9]{10,}$/.test(key)) {
      throw new Error("That does not look like a Stripe secret or restricted key (sk_\u2026 or rk_\u2026).");
    }
    // Proved with Stripe before it is kept: a refusal keeps nothing.
    await stripeApi(key, "/v1/balance_transactions?limit=1");
    let account = "";
    let name = "";
    let currency = "";
    try {
      const a = await stripeApi(key, "/v1/account");
      account = String(a.id ?? "");
      name = String(a.settings?.dashboard?.display_name ?? a.business_profile?.name ?? a.email ?? "");
      currency = String(a.default_currency ?? "");
    } catch {
      // A restricted key may not read the account; the balance says the currency.
    }
    if (currency === "") {
      try {
        const balance = await stripeApi(key, "/v1/balance");
        currency = String(balance.available?.[0]?.currency ?? "");
      } catch {
        // Said below.
      }
    }
    if (currency === "") throw new Error("Stripe did not say this account's currency: let the key read the balance.");
    if (account === "") account = `key-${key.slice(-8)}`;
    // The same Stripe account connected again takes the new key and keeps its day and history.
    const existing = feeds.find((f) => f.account === account);
    const id = existing?.id ?? randomUUID();
    const next = existing
      ? feeds.map((f) => (f.id === id ? { ...f, key, name, currency } : f))
      : [...feeds, { id, key, account, name, currency, from: "", lastFetch: "", connectedAt: new Date().toISOString() }];
    writeStripeFeeds(root, ledger, next);
    return { id, account, name, currency: currency.toUpperCase(), live: /_live_/.test(key) };
  }

  const id = String(body.feed ?? "");
  const feed = feeds.find((f) => f.id === id);
  if (feed === undefined) throw new Error("That Stripe account is not connected.");

  if (action === "feed-forget") {
    writeStripeFeeds(root, ledger, feeds.filter((f) => f.id !== id));
    return { forgotten: true };
  }

  if (action === "feed-set") {
    const from = typeof body.from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.from) ? body.from : "";
    writeStripeFeeds(root, ledger, feeds.map((f) => (f.id === id ? { ...f, from } : f)));
    return { from };
  }

  if (action === "feed-fetch") {
    const start = String(body.start ?? "");
    const from = /^\d{4}-\d{2}-\d{2}$/.test(start) ? Math.floor(Date.parse(`${start}T00:00:00Z`) / 1000) : 0;
    const rows = [];
    let after = "";
    for (let page = 0; page < STRIPE_MAX_PAGES; page += 1) {
      const search = new URLSearchParams({ limit: "100" });
      search.append("expand[]", "data.source");
      if (from > 0) search.set("created[gte]", String(from));
      if (after !== "") search.set("starting_after", after);
      const list = await stripeApi(feed.key, `/v1/balance_transactions?${search.toString()}`);
      const data = Array.isArray(list.data) ? list.data : [];
      for (const t of data) rows.push(stripeBalanceRow(t));
      if (list.has_more !== true || data.length === 0) {
        after = "";
        break;
      }
      after = String(data[data.length - 1]?.id ?? "");
    }
    // Read again before writing: another action may have changed the file meanwhile.
    writeStripeFeeds(
      root,
      ledger,
      readStripeFeeds(root, ledger).map((f) => (f.id === id ? { ...f, lastFetch: new Date().toISOString() } : f)),
    );
    return { rows, currency: feed.currency, more: after !== "" };
  }

  throw new Error(`no such action: ${action}`);
}

/**
 * SimpleFIN's Access URL, and which of its accounts go where, per set of
 * books. Its own file, written as the Wise one is: mode 0600, in the ledger
 * root, never in a ledger file. The page is told the bridge's host and never
 * the address with its password.
 */
function simpleFinFile(root) {
  return secretFile(root, ".simplefin.json");
}

function readSimpleFinStore(root) {
  return readSecretJson(simpleFinFile(root));
}

function readSimpleFin(root, ledger) {
  return readSimpleFinStore(root)[ledger] ?? null;
}

function writeSimpleFin(root, ledger, value) {
  const store = readSimpleFinStore(root);
  if (value === null) delete store[ledger];
  else store[ledger] = value;
  writeSecretJson(simpleFinFile(root), store);
}

/** Ask the Bridge for its account set, with the Access URL's name and password. */
async function simpleFin(accessUrl, search) {
  const access = simpleFinAccess(accessUrl);
  if (access === null) throw new Error("the saved SimpleFIN access is not an address that can be used");
  const basic = Buffer.from(`${access.username}:${access.password}`).toString("base64");
  const response = await fetch(`${access.base}/accounts?${search.toString()}`, {
    headers: { Authorization: `Basic ${basic}` },
  });
  if (response.status === 403) throw new Error("access was refused: it may have been revoked at the Bridge");
  if (response.status === 402) throw new Error("the Bridge says payment is needed on your SimpleFIN account");
  const body = await response.json().catch(() => null);
  if (!response.ok || body === null || !Array.isArray(body.accounts)) throw new Error(`HTTP ${response.status}`);
  return body;
}

async function wise(token, path) {
  const response = await fetch(`https://api.wise.com${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body === null) {
    const said =
      body && typeof body === "object"
        ? String(body.message ?? body.error ?? body.errors?.[0]?.message ?? `HTTP ${response.status}`)
        : `HTTP ${response.status}`;
    throw new Error(said);
  }
  return body;
}

async function akahu(feed, path, search = "") {
  const response = await fetch(`https://api.akahu.io/v1${path}${search}`, {
    headers: {
      Authorization: `Bearer ${feed.userToken}`,
      "X-Akahu-Id": feed.appToken,
    },
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body === null || body.success === false) {
    const said = body && typeof body.message === "string" ? body.message : `HTTP ${response.status}`;
    throw new Error(said);
  }
  return body;
}

function madeAt(folder) {
  const stamped = readMeta(folder).created;
  if (stamped) return stamped;
  try {
    return statSync(folder).birthtime.toISOString();
  } catch {
    return "";
  }
}

function tokenMatches(given, expected) {
  if (typeof given !== "string" || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given, "utf8"), Buffer.from(expected, "utf8"));
}

/**
 * Standalone, the page is only any use signed in with the launcher's link:
 * without that every read of the books is refused, and the app would open
 * empty. Said plainly instead. 200 and titled OsaBooks, because the launchers
 * ask whether OsaBooks is answering on the port and must still hear yes.
 */
function sendSignedOut(response) {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    ...NO_FRAMING,
  });
  response.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>OsaBooks</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;color:#222}</style>
</head><body>
<h1>Open OsaBooks again</h1>
<p>OsaBooks is running, but this browser window is not signed in to it. That happens when the browser has been closed, or OsaBooks has restarted.</p>
<p>Double-click <strong>OsaBooks.cmd</strong> (or its shortcut) and it opens here, signed in. Nothing has been lost.</p>
</body></html>
`);
}

function parseCookies(header) {
  const out = {};
  if (typeof header !== "string" || header === "") return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k !== "") out[k] = v;
  }
  return out;
}

export function startServer({ port, ledgerRoot, ledgerId, apiToken = null, secretBox = null, allowLifecycle = false, cookieAuth = false }) {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  if (secretBox !== null) activeSecretBox = secretBox;
  const folderOf = (id) => join(ledgerRoot, id);
  let current = ledgerId;
  // Serialise per-ledger AI state mutations so concurrent requests cannot lose
  // usage counts or resurrect a deleted key.
  const aiQueues = new Map();
  const withAiLock = (ledger, fn) => {
    const prev = aiQueues.get(ledger) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    aiQueues.set(ledger, next.catch(() => {}));
    return next;
  };
  const recordAiUsage = (ledger, cost) =>
    withAiLock(ledger, () => {
      const latest = readAi(ledgerRoot, ledger);
      if (latest === null) return null;
      const nextUsed = aiUsedToday(latest) + cost;
      writeAi(ledgerRoot, ledger, {
        ...latest,
        used: { ...(latest.used ?? {}), [today()]: nextUsed },
      });
      return nextUsed;
    });

  // Refuse rather than join. Two servers on one folder each hold their own copy
  // of the books and write it over the other's, which loses work silently and
  // is the one failure this whole design exists to prevent.
  const already = heldBy(folderOf(current));
  if (already !== null) {
    throw new Error(
      `These books are already open in another OsaBooks (process ${already.pid}` +
        `${already.since ? `, since ${already.since}` : ""}).\n` +
        `Close that one first, or start this with --ledger <another name>.`,
    );
  }

  tidy(folderOf(current));
  takeLock(folderOf(current));
  let listening = 0;

  const server = createServer(async (request, response) => {
    const host = request.headers.host;
    if (!host || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) {
      send(response, 403, { error: "that request did not come from this app" });
      return;
    }

    const url = new URL(request.url ?? "/", `http://${host}`);
    const path = url.pathname;

    try {
      // Anything that changes something is checked here rather than route by
      // route, so a route added later inherits the guard instead of having to
      // remember it. Three of them had it and four did not, including the one
      // that archives a whole set of books.
      //
      // Two checks, because they fail in different places. A browser attaches
      // an Origin to any cross-site request, so one that arrives from anywhere
      // but this app is refused outright. And a form post carries a content
      // type a fetch cannot fake without asking permission first -- which this
      // server never grants -- so requiring JSON closes the one method that
      // crosses origins without being asked.
      if (path.startsWith("/api/") && request.method !== "GET" && request.method !== "HEAD") {
        const origin = request.headers.origin;
        if (origin !== undefined && origin !== `http://${request.headers.host}`) {
          send(response, 403, { error: "that request did not come from this app" });
          return;
        }
        if (
          request.method === "POST" &&
          !/^application\/json/.test(request.headers["content-type"] ?? "")
        ) {
          send(response, 415, { error: "expected application/json" });
          return;
        }
      }

      if (!path.startsWith("/api/")) {
        if (apiToken !== null && cookieAuth && path === "/" && request.method === "GET" && url.searchParams.has("launch")) {
          // An old link, from before OsaBooks last restarted.
          if (!tokenMatches(url.searchParams.get("launch") ?? "", apiToken)) {
            sendSignedOut(response);
            return;
          }
          response.writeHead(303, {
            location: "/",
            "set-cookie": `osabooks_session=${apiToken}; HttpOnly; SameSite=Strict; Path=/`,
            "cache-control": "no-store",
            ...NO_FRAMING,
          });
          response.end();
          return;
        }
        if (
          apiToken !== null &&
          cookieAuth &&
          request.method === "GET" &&
          (path === "/" || path === "/index.html") &&
          !tokenMatches(parseCookies(request.headers.cookie).osabooks_session, apiToken)
        ) {
          sendSignedOut(response);
          return;
        }
        sendFile(response, path);
        return;
      }

      // Origin is not sent on a plain GET, so for reads the browser's own word
      // for where a request came from is checked: no read of the books, an
      // attachment or anything else under /api/ answers another site's page,
      // and the GETs that fetch from a bank and write the feed file cannot be
      // set off by one. Only this app's own pages (same-origin) or something
      // typed in or run from the command line (no header) get through.
      // "same-site" is refused too: a program on another port of this
      // computer is the same site to a browser.
      const fetchSite = request.headers["sec-fetch-site"];
      if (fetchSite === "cross-site" || fetchSite === "same-site") {
        send(response, 403, { error: "that request did not come from this app" });
        return;
      }
      if (apiToken !== null) {
        const headerOk = tokenMatches(request.headers["x-osabooks-token"], apiToken);
        const cookieOk = cookieAuth && tokenMatches(parseCookies(request.headers.cookie).osabooks_session, apiToken);
        if (!headerOk && !cookieOk) {
          send(response, 403, { error: "that request did not come from this app" });
          return;
        }
      }

      // What the page asks first: is there a folder behind this at all? A no
      // is a real answer -- the hosted copy has no server, and the app falls
      // back to keeping everything in the browser.
      if (path === "/api/status" && request.method === "GET") {
        send(response, 200, {
          writable: true,
          ledger: current,
          name: readMeta(folderOf(current)).name || current,
          // When this folder came to be, so answers kept in the browser for a
          // folder of the same name that was deleted are not taken for its own.
          created: madeAt(folderOf(current)),
          folder: folderOf(current),
          // For other AI apps' settings: the MCP server that came with this copy, where it was built.
          mcpServer: existsSync(join(root, "..", "..", "packages", "mcp", "dist", "server.js"))
            ? join(root, "..", "..", "packages", "mcp", "dist", "server.js")
            : null,
          ledgers: listLedgers(ledgerRoot),
          parts: PARTS,
          startedAt,
          canControl: allowLifecycle,
          needsRestart: allowLifecycle ? serverNeedsRestart(startedAtMs) : false,
        });
        return;
      }

      // Stop or restart the standalone local server from the browser UI.
      // Disabled in Electron desktop and tests (`allowLifecycle = false`).
      if (path === "/api/server/stop" && request.method === "POST") {
        if (!allowLifecycle) {
          send(response, 403, { error: "This server cannot be stopped from the browser." });
          return;
        }
        send(response, 200, { stopping: true });
        setTimeout(() => {
          stop();
          server.closeAllConnections?.();
          process.exit(0);
        }, 100);
        return;
      }

      if (path === "/api/server/restart" && request.method === "POST") {
        if (!allowLifecycle) {
          send(response, 403, { error: "This server cannot be restarted from the browser." });
          return;
        }
        send(response, 200, { restarting: true, startedAt });
        const targetPort = listening;
        const targetLedger = current;
        setTimeout(() => {
          let spawned = false;
          const relaunch = () => {
            if (spawned) return;
            spawned = true;
            // The books are let go only now, once the requests in hand have
            // had their chance to finish, so the new server cannot open them
            // while a save is still being written.
            releaseLock(folderOf(current));
            // Its output goes where OsaBooks.cmd puts it, so a restart that
            // will not start says why in the same log.
            const log = restartLog();
            // Spawn Node directly (no cmd.exe / sh shell) so paths and ledger
            // names are passed as exact argv entries without Windows quote
            // escaping turning `"ledger"` into literal `\"ledger\"`.
            const child = spawn(
              process.execPath,
              [
                join(repoRoot, "apps", "web", "build.js"),
                "--serve",
                "--rebuild-core",
                "--port",
                String(targetPort),
                "--ledgers",
                ledgerRoot,
                "--ledger",
                targetLedger,
              ],
              {
                cwd: repoRoot,
                detached: true,
                windowsHide: true,
                stdio: ["ignore", log, log],
                env: { ...process.env, ...(apiToken !== null ? { OSABOOKS_API_TOKEN: apiToken } : {}) },
              },
            );
            child.unref();
            process.exit(0);
          };
          server.close(relaunch);
          server.closeAllConnections?.();
          setTimeout(relaunch, 300);
        }, 100);
        return;
      }

      // What the person's AI app suggested, through nzosa-mcp --suggest (see
      // packages/mcp). Read here, never written: only the MCP server writes it.
      if (path === "/api/suggested" && request.method === "GET") {
        let held = {};
        try {
          held = JSON.parse(readFileSync(join(folderOf(current), "suggested.json"), "utf8"));
        } catch {
          held = {};
        }
        send(response, 200, held);
        return;
      }

      if (path === "/api/nightly" && request.method === "GET") {
        send(response, 200, readNightly(folderOf(current)));
        return;
      }

      if (path === "/api/nightly" && request.method === "PUT") {
        if (!/^application\/json/.test(request.headers["content-type"] ?? "")) {
          send(response, 415, { error: "expected application/json" });
          return;
        }
        const body = await readJson(request);
        if (body === null || typeof body !== "object" || Array.isArray(body)) {
          send(response, 400, { error: "expected an object" });
          return;
        }
        writeNightly(folderOf(current), body);
        send(response, 200, { ok: true });
        return;
      }

      // Whether the morning run is set up on this computer, and setting it up.
      // Not from the Windows program: its executable is the program itself,
      // which a scheduled task would only open, and it carries no way to build
      // the run. A task already made there can still be removed.
      if (path === "/api/nightly/schedule" && request.method === "GET") {
        const program = process.env.OSABOOKS_DESKTOP === "1";
        const supported = process.platform === "win32" && !program;
        send(response, 200, { supported, program, scheduled: process.platform === "win32" && morningTaskExists(), at: "06:00" });
        return;
      }

      if (path === "/api/nightly/schedule" && request.method === "PUT") {
        if (process.platform !== "win32") {
          send(response, 400, { error: "the morning run can be set up from here on Windows only" });
          return;
        }
        if (!/^application\/json/.test(request.headers["content-type"] ?? "")) {
          send(response, 415, { error: "expected application/json" });
          return;
        }
        const body = await readJson(request);
        if (body.on === true && process.env.OSABOOKS_DESKTOP === "1") {
          send(response, 400, { error: "The morning run is not available in the Windows program." });
          return;
        }
        try {
          if (body.on === true) scheduleMorning(ledgerRoot);
          else if (morningTaskExists()) unscheduleMorning();
          send(response, 200, { scheduled: morningTaskExists() });
        } catch (error) {
          send(response, 500, { error: `Windows would not set it up: ${String(error.stderr ?? error.message).trim()}` });
        }
        return;
      }

      // Files attached to documents, journals, contacts and register lines,
      // kept beside the books in an attachments folder, one file an id. The
      // name, type and what each belongs to are in the books themselves.
      const attachmentMatch = /^\/api\/attachments\/([a-z0-9-]{8,64})$/.exec(path);
      if (attachmentMatch) {
        const folder = join(folderOf(current), "attachments");
        const file = join(folder, attachmentMatch[1]);
        if (request.method === "PUT") {
          const chunks = [];
          let size = 0;
          // Read to the end even when it is too big, and keep none of it, so
          // the answer reaches the page rather than a dropped connection.
          for await (const chunk of request) {
            size += chunk.length;
            if (size <= ATTACHMENT_LIMIT) chunks.push(chunk);
          }
          if (size > ATTACHMENT_LIMIT) {
            send(response, 413, { error: "a file of 10 MB or less" });
            return;
          }
          mkdirSync(folder, { recursive: true });
          writeFileSync(file, Buffer.concat(chunks));
          process.stdout.write(`attached ${attachmentMatch[1]} (${size} bytes)
`);
          send(response, 200, { ok: true });
          return;
        }
        if (request.method === "GET") {
          if (!existsSync(file)) {
            send(response, 404, { error: "no such file" });
            return;
          }
          response.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store", ...NO_FRAMING });
          response.end(readFileSync(file));
          return;
        }
        if (request.method === "DELETE") {
          rmSync(file, { force: true });
          send(response, 200, { ok: true });
          return;
        }
      }

      if (path === "/api/ledger" && request.method === "GET") {
        send(response, 200, readLedger(folderOf(current)));
        return;
      }

      const partMatch = /^\/api\/ledger\/parts\/([a-z]+)$/.exec(path);
      if (partMatch && request.method === "PUT") {
        const part = partMatch[1];
        if (!PARTS.includes(part)) {
          send(response, 404, { error: `no such part: ${part}` });
          return;
        }
        const body = await readJson(request);
        const result = writePart(
          folderOf(current),
          part,
          body.data,
          body.version,
          body.allowEmpty === true,
        );
        if (!result.ok) {
          if (result.refusedEmpty) {
            send(response, 409, {
              error: `refused to empty ${part}: it holds something and the write did not`,
              current: result.current,
            });
            return;
          }
          if (result.locked) {
            // As the hosted books answer 42501: refused, nothing written.
            send(response, 423, { error: result.locked, current: result.current });
            return;
          }
          // Somebody else moved it. Hand back what is actually there rather
          // than an error the page can only guess at.
          send(response, 409, { error: "version conflict", current: result.conflict });
          return;
        }
        // One line per write, so what the app did to the folder can be read
        // back afterwards. A silent writer is very hard to argue with when a
        // file turns out to hold less than it did.
        const held = body.data;
        const size = Array.isArray(held)
          ? `${held.length} items`
          : held && typeof held === "object"
            ? `${Object.keys(held).length} keys`
            : String(held);
        process.stdout.write(`wrote ${part} v${result.version} (${size})
`);
        send(response, 200, { version: result.version });
        return;
      }

      if (path === "/api/ledger/archive" && request.method === "POST") {
        // Any set of books, not only the open one, so they can be cleared from
        // the Books page without opening each in turn. Named books are checked
        // and refused if another OsaBooks has them: clearing a folder somebody
        // else is writing to is how two processes disagree about what the
        // books are.
        const body = await readJson(request, "{}");
        const named = String(body.ledger ?? "").trim();
        const target = named === "" ? current : named;
        if (!isLedgerName(target)) {
          send(response, 400, { error: "not a ledger name" });
          return;
        }
        if (target !== current) {
          const busy = heldBy(folderOf(target));
          if (busy !== null) {
            send(response, 409, {
              error: `Those books are open in another OsaBooks (process ${busy.pid}).`,
            });
            return;
          }
        }
        const result = archiveLedger(folderOf(target));
        send(response, 200, { ...result, ledger: target });
        return;
      }

      // --- the bank feed ------------------------------------------------
      //
      // The tokens stay on this side. The page is told whether a connection
      // exists and nothing more, so a token cannot be read back out of the
      // screen, out of browser storage, or out of a page somebody else opened.
      if (path === "/api/feed" && request.method === "GET") {
        const feed = readFeed(ledgerRoot, current);
        send(response, 200, {
          configured: feed !== null,
          appToken: feed ? `${feed.appToken.slice(0, 14)}…` : "",
          accounts: feed?.accounts ?? {},
          balances: feed?.balances ?? [],
          pending: feed?.pending ?? [],
          // Defaults to on: somebody who connected a feed wants what it holds,
          // and having to ask for it every time is the step the feed removed.
          autoFetch: feed?.autoFetch !== false,
          lastFetch: feed?.lastFetch ?? "",
        });
        return;
      }

      if (path === "/api/feed" && request.method === "PUT") {
        // A cross-origin form cannot set this content type without a preflight
        // this server never answers, so requiring it keeps a page you happen to
        // be visiting from storing tokens here.
        if (!/^application\/json/.test(request.headers["content-type"] ?? "")) {
          send(response, 415, { error: "expected application/json" });
          return;
        }
        const body = await readJson(request);
        const appToken = String(body.appToken ?? "").trim();
        const userToken = String(body.userToken ?? "").trim();
        if (!appToken.startsWith("app_token_") || !userToken.startsWith("user_token_")) {
          send(response, 400, {
            error: "an app token starts with app_token_ and a user token with user_token_",
          });
          return;
        }
        const existing = readFeed(ledgerRoot, current);
        writeFeed(ledgerRoot, current, { appToken, userToken, accounts: existing?.accounts ?? {} });
        send(response, 200, { configured: true });
        return;
      }

      if (path === "/api/feed" && request.method === "DELETE") {
        // Only this ledger's connection: another set of books may have its
        // own, and disconnecting here is not disconnecting there.
        forgetFeed(ledgerRoot, current);
        send(response, 200, { configured: false });
        return;
      }

      if (path === "/api/feed/accounts" && request.method === "GET") {
        const feed = readFeed(ledgerRoot, current);
        if (feed === null) {
          send(response, 400, { error: "no bank feed is connected" });
          return;
        }
        try {
          const body = await akahu(feed, "/accounts");
          send(response, 200, { accounts: body.items ?? [] });
        } catch (error) {
          send(response, 502, { error: `Akahu said: ${error.message}` });
        }
        return;
      }

      // Which of their accounts is which of ours. Kept beside the tokens so it
      // survives clearing a set of books, and so it is not mistaken for part of
      // them.
      if (path === "/api/feed/accounts" && request.method === "PUT") {
        if (!/^application\/json/.test(request.headers["content-type"] ?? "")) {
          send(response, 415, { error: "expected application/json" });
          return;
        }
        const feed = readFeed(ledgerRoot, current);
        if (feed === null) {
          send(response, 400, { error: "no bank feed is connected" });
          return;
        }
        const body = await readJson(request);
        writeFeed(ledgerRoot, current, { ...feed, accounts: body.accounts ?? {} });
        send(response, 200, { accounts: body.accounts ?? {} });
        return;
      }

      if (path === "/api/feed/settings" && request.method === "PUT") {
        if (!/^application\/json/.test(request.headers["content-type"] ?? "")) {
          send(response, 415, { error: "expected application/json" });
          return;
        }
        const feed = readFeed(ledgerRoot, current);
        if (feed === null) {
          send(response, 400, { error: "no bank feed is connected" });
          return;
        }
        const body = await readJson(request);
        writeFeed(ledgerRoot, current, { ...feed, autoFetch: body.autoFetch !== false });
        send(response, 200, { autoFetch: body.autoFetch !== false });
        return;
      }

      if (path === "/api/feed/transactions" && request.method === "GET") {
        const feed = readFeed(ledgerRoot, current);
        if (feed === null) {
          send(response, 400, { error: "no bank feed is connected" });
          return;
        }
        const start = url.searchParams.get("start") ?? "";
        const end = url.searchParams.get("end") ?? "";
        try {
          // Paged through here rather than in the page, so a fetch is one
          // answer rather than a conversation the browser has to manage.
          const items = [];
          let cursor = "";
          for (let page = 0; page < 200; page += 1) {
            const search = new URLSearchParams();
            if (start !== "") search.set("start", start);
            if (end !== "") search.set("end", end);
            if (cursor !== "") search.set("cursor", cursor);
            const body = await akahu(feed, "/transactions", `?${search.toString()}`);
            items.push(...(body.items ?? []));
            cursor = body.cursor?.next ?? "";
            if (cursor === "") break;
          }
          // The balances as they stand, kept with the date.
          //
          // Akahu gives the balance now and no history, and a single figure
          // proves nothing: a ledger holds the change since it began while a
          // balance is the whole account, so the difference between them is
          // just however much came before. Two of them are worth something.
          // How far the balance moved between one fetch and the next has to
          // equal what the transactions in that window come to, and where it
          // does not, the window says where to look.
          //
          // So the app builds the history the bank will not give it, a fetch
          // at a time, and it costs one extra call.
          let taken = null;
          let rawBalances = null;
          let pendingItems = [];
          const pendingByAccount = {};

          try {
            const pendingRes = await akahu(feed, "/transactions/pending");
            pendingItems = Array.isArray(pendingRes.items) ? pendingRes.items : [];
            for (const item of pendingItems) {
              const accId = item._account;
              if (accId) {
                const cents = Math.round((item.amount ?? 0) * 100);
                pendingByAccount[accId] = (pendingByAccount[accId] ?? 0) + cents;
              }
            }
          } catch {
            // Optional: don't fail transaction fetch if pending query fails
          }

          try {
            const now = await akahu(feed, "/accounts");
            taken = {};
            rawBalances = {};
            for (const account of now.items ?? []) {
              if (account.balance?.current !== undefined) {
                const rawCents = Math.round(account.balance.current * 100);
                rawBalances[account._id] = rawCents;
                const pendingCents = pendingByAccount[account._id] ?? 0;
                // Adjust bank balance by pending transactions:
                // bank current balance includes pending authorizations;
                // backing out pending gives the settled balance that matches the ledger.
                taken[account._id] = rawCents - pendingCents;
              }
            }
          } catch {
            // A fetch that worked should not fail because the balances did.
          }

          // Read again before writing. The fetch can take a while, and the
          // settings read when it began were written back whole at the end --
          // so an account set to "do not import" in the meantime came back
          // linked, and its lines with it on the next fetch.
          const latest = readFeed(ledgerRoot, current) ?? feed;
          const balances =
            taken === null
              ? (latest.balances ?? [])
              : [
                  ...(latest.balances ?? []),
                  {
                    at: new Date().toISOString(),
                    balances: taken,
                    rawBalances: rawBalances ?? taken,
                    pendingAmounts: pendingByAccount,
                  },
                ].slice(-60);

          const pendingList = pendingItems.map((p) => ({
            id: p._id,
            account: p._account,
            date: p.date,
            description: p.description,
            amount: Math.round((p.amount ?? 0) * 100),
            type: p.type,
            updatedAt: p.updated_at,
          }));

          writeFeed(ledgerRoot, current, {
            ...latest,
            lastFetch: new Date().toISOString(),
            balances,
            pending: pendingList,
          });
          send(response, 200, { items });
        } catch (error) {
          send(response, 502, { error: `Akahu said: ${error.message}` });
        }
        return;
      }

      // --- Stripe -----------------------------------------------------
      //
      // Stripe accounts as accounts of their own, as for books kept online:
      // the keys stay here, and the page asks by action, as it asks the
      // hosted function.
      if (path === "/api/stripe" && request.method === "POST") {
        const body = await readJson(request);
        const action = String(body.action ?? "");
        if (!action.startsWith("feed")) {
          send(response, 400, { error: "Card payment links need books kept online." });
          return;
        }
        try {
          send(response, 200, await stripeFeedAction(ledgerRoot, current, action, body));
        } catch (error) {
          send(response, 400, { error: String(error.message ?? error) });
        }
        return;
      }

      // --- Wise -------------------------------------------------------
      //
      // The token stays here, as the bank feed's do: the page is told there
      // is one and which balances go where, and never the token itself.
      if (path === "/api/wise" && request.method === "GET") {
        const held = readWise(ledgerRoot, current);
        send(response, 200, {
          configured: held !== null,
          token: held ? `${held.token.slice(0, 4)}\u2026${held.token.slice(-4)}` : "",
          accounts: held?.accounts ?? {},
          from: held?.from ?? "",
          lastFetch: held?.lastFetch ?? "",
        });
        return;
      }

      if (path === "/api/wise" && request.method === "PUT") {
        if (!/^application\/json/.test(request.headers["content-type"] ?? "")) {
          send(response, 415, { error: "expected application/json" });
          return;
        }
        const body = await readJson(request);
        const token = String(body.token ?? "").trim();
        if (token.length < 20) {
          send(response, 400, { error: "that does not look like a Wise API token" });
          return;
        }
        // Checked before it is kept: a mistyped token is said to be wrong now.
        try {
          await wise(token, "/v2/profiles");
        } catch (error) {
          send(response, 400, { error: `Wise said: ${error.message}` });
          return;
        }
        const existing = readWise(ledgerRoot, current);
        writeWise(ledgerRoot, current, { token, accounts: existing?.accounts ?? {} });
        send(response, 200, { configured: true });
        return;
      }

      if (path === "/api/wise" && request.method === "DELETE") {
        writeWise(ledgerRoot, current, null);
        send(response, 200, { configured: false });
        return;
      }

      // Every balance on every profile the token reaches.
      if (path === "/api/wise/balances" && request.method === "GET") {
        const held = readWise(ledgerRoot, current);
        if (held === null) {
          send(response, 400, { error: "Wise is not connected" });
          return;
        }
        try {
          const profiles = await wise(held.token, "/v2/profiles");
          const balances = [];
          for (const profile of Array.isArray(profiles) ? profiles : []) {
            const list = await wise(held.token, `/2026Q3/profiles/${profile.id}/balances?types=STANDARD`);
            for (const balance of Array.isArray(list) ? list : []) {
              balances.push({
                profileId: profile.id,
                profileType: String(profile.type ?? ""),
                profileName: String(
                  profile.details?.name ?? profile.businessName ?? profile.fullName ??
                    [profile.details?.firstName, profile.details?.lastName].filter(Boolean).join(" "),
                ),
                balanceId: balance.id,
                currency: String(balance.currency ?? balance.amount?.currency ?? ""),
                amount: Math.round(Number(balance.amount?.value ?? 0) * 100),
              });
            }
          }
          send(response, 200, { balances });
        } catch (error) {
          send(response, 502, { error: `Wise said: ${error.message}` });
        }
        return;
      }

      if (path === "/api/wise/accounts" && request.method === "PUT") {
        if (!/^application\/json/.test(request.headers["content-type"] ?? "")) {
          send(response, 415, { error: "expected application/json" });
          return;
        }
        const held = readWise(ledgerRoot, current);
        if (held === null) {
          send(response, 400, { error: "Wise is not connected" });
          return;
        }
        const body = await readJson(request);
        const from = typeof body.from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.from) ? body.from : held.from;
        writeWise(ledgerRoot, current, {
          ...held,
          accounts: body.accounts ?? held.accounts ?? {},
          ...(from ? { from } : {}),
        });
        send(response, 200, { accounts: body.accounts ?? held.accounts ?? {}, from: from ?? "" });
        return;
      }

      // One balance's statement, FLAT so fees are lines of their own, asked
      // for in windows Wise accepts (at most 469 days each).
      if (path === "/api/wise/statement" && request.method === "GET") {
        const held = readWise(ledgerRoot, current);
        if (held === null) {
          send(response, 400, { error: "Wise is not connected" });
          return;
        }
        const profileId = url.searchParams.get("profileId") ?? "";
        const balanceId = url.searchParams.get("balanceId") ?? "";
        const currency = url.searchParams.get("currency") ?? "";
        const start = url.searchParams.get("start") ?? "";
        if (!/^\d+$/.test(profileId) || !/^\d+$/.test(balanceId) || !/^[A-Z]{3}$/.test(currency)) {
          send(response, 400, { error: "which balance?" });
          return;
        }
        try {
          const from = start !== "" ? start : new Date(Date.now() - 365 * 86_400_000).toISOString();
          const lines = [];
          let at = Date.parse(from);
          const stop = Date.now();
          let closing = null;
          while (at < stop) {
            const next = Math.min(stop, at + 365 * 86_400_000);
            const search = new URLSearchParams({
              currency,
              intervalStart: new Date(at).toISOString(),
              intervalEnd: new Date(next).toISOString(),
              type: "FLAT",
            });
            const body = await wise(
              held.token,
              `/2026Q3/profiles/${profileId}/balance-statements/${balanceId}/statement.json?${search.toString()}`,
            );
            lines.push(...(Array.isArray(body.transactions) ? body.transactions : []));
            closing = body.endOfStatementBalance ?? closing;
            at = next;
          }
          const latest = readWise(ledgerRoot, current) ?? held;
          writeWise(ledgerRoot, current, { ...latest, lastFetch: new Date().toISOString() });
          send(response, 200, { transactions: lines, closing });
        } catch (error) {
          send(response, 502, { error: `Wise said: ${error.message}` });
        }
        return;
      }

      // --- SimpleFIN ---------------------------------------------------
      //
      // A Setup Token is claimed here, once, for its Access URL, which stays
      // here as the bank feed's tokens do.
      if (path === "/api/simplefin" && request.method === "GET") {
        const held = readSimpleFin(ledgerRoot, current);
        const access = held === null ? null : simpleFinAccess(held.access);
        send(response, 200, {
          configured: held !== null,
          bridge: access === null ? "" : new URL(access.base).host,
          accounts: held?.accounts ?? {},
          from: held?.from ?? "",
          lastFetch: held?.lastFetch ?? "",
        });
        return;
      }

      if (path === "/api/simplefin" && request.method === "PUT") {
        if (!/^application\/json/.test(request.headers["content-type"] ?? "")) {
          send(response, 415, { error: "expected application/json" });
          return;
        }
        const body = await readJson(request);
        const given = String(body.token ?? "").trim();
        let access = simpleFinAccess(given) === null ? null : given;
        if (access === null) {
          const claim = simpleFinClaimUrl(given);
          if (claim === null) {
            send(response, 400, { error: "that is not a SimpleFIN Setup Token" });
            return;
          }
          try {
            const claimed = await fetch(claim, { method: "POST", headers: { "content-length": "0" }, redirect: "manual" });
            if (claimed.status >= 300 && claimed.status < 400) {
              send(response, 400, { error: "the Bridge no longer answers at that token's address. Make a new Setup Token" });
              return;
            }
            const text = (await claimed.text()).trim();
            if (claimed.status === 403) {
              send(response, 400, {
                error:
                  "the Bridge says that token was already claimed. If you did not claim it, disable it at the " +
                  "Bridge, then make a new one.",
              });
              return;
            }
            if (!claimed.ok || simpleFinAccess(text) === null) {
              send(response, 400, { error: `the Bridge did not give access (HTTP ${claimed.status})` });
              return;
            }
            access = text;
          } catch (error) {
            send(response, 502, { error: `could not reach the Bridge: ${error.message}` });
            return;
          }
        }
        // Checked before it is kept, as Wise's token is.
        try {
          await simpleFin(access, new URLSearchParams({ "balances-only": "1", version: "2" }));
        } catch (error) {
          send(response, 400, { error: `SimpleFIN said: ${error.message}` });
          return;
        }
        const existing = readSimpleFin(ledgerRoot, current);
        writeSimpleFin(ledgerRoot, current, { access, accounts: existing?.accounts ?? {}, from: existing?.from ?? "" });
        send(response, 200, { configured: true });
        return;
      }

      if (path === "/api/simplefin" && request.method === "DELETE") {
        writeSimpleFin(ledgerRoot, current, null);
        send(response, 200, { configured: false });
        return;
      }

      // Every account the access reaches, with its balance and no lines.
      if (path === "/api/simplefin/accounts" && request.method === "GET") {
        const held = readSimpleFin(ledgerRoot, current);
        if (held === null) {
          send(response, 400, { error: "SimpleFIN is not connected" });
          return;
        }
        try {
          const set = await simpleFin(held.access, new URLSearchParams({ "balances-only": "1", version: "2" }));
          const names = new Map((set.connections ?? []).map((c) => [c.conn_id, c.org_name ?? c.name ?? ""]));
          send(response, 200, {
            accounts: set.accounts.map((a) => ({
              id: String(a.id),
              name: String(a.name ?? ""),
              institution: String(names.get(a.conn_id) ?? a.org?.name ?? ""),
              currency: String(a.currency ?? ""),
              balance: String(a.balance ?? ""),
              balanceDate: Number(a["balance-date"] ?? 0),
            })),
            errors: simpleFinErrors(set),
          });
        } catch (error) {
          send(response, 502, { error: `SimpleFIN said: ${error.message}` });
        }
        return;
      }

      if (path === "/api/simplefin/accounts" && request.method === "PUT") {
        if (!/^application\/json/.test(request.headers["content-type"] ?? "")) {
          send(response, 415, { error: "expected application/json" });
          return;
        }
        const held = readSimpleFin(ledgerRoot, current);
        if (held === null) {
          send(response, 400, { error: "SimpleFIN is not connected" });
          return;
        }
        const body = await readJson(request);
        const from = typeof body.from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.from) ? body.from : held.from;
        const accounts = body.accounts && typeof body.accounts === "object" ? body.accounts : held.accounts ?? {};
        writeSimpleFin(ledgerRoot, current, { ...held, accounts, ...(from ? { from } : {}) });
        send(response, 200, { accounts, from: from ?? "" });
        return;
      }

      // One account's lines from a day on, asked for in the windows the Bridge
      // accepts.
      if (path === "/api/simplefin/transactions" && request.method === "GET") {
        const held = readSimpleFin(ledgerRoot, current);
        if (held === null) {
          send(response, 400, { error: "SimpleFIN is not connected" });
          return;
        }
        const account = url.searchParams.get("account") ?? "";
        const start = url.searchParams.get("start") ?? "";
        if (account === "" || (start !== "" && Number.isNaN(Date.parse(start)))) {
          send(response, 400, { error: "which account, from when?" });
          return;
        }
        try {
          const to = Math.ceil(Date.now() / 1000) + 86_400;
          const from = Math.floor((start !== "" ? Date.parse(start) : Date.now() - 90 * 86_400_000) / 1000);
          let found = null;
          const transactions = [];
          const errors = [];
          for (const window of simpleFinWindows(from, to)) {
            const set = await simpleFin(
              held.access,
              new URLSearchParams({ account, "start-date": String(window.start), "end-date": String(window.end), version: "2" }),
            );
            errors.push(...simpleFinErrors(set));
            const one = set.accounts.find((a) => String(a.id) === account);
            if (one === undefined) continue;
            found = one;
            transactions.push(...(Array.isArray(one.transactions) ? one.transactions : []));
          }
          if (found === null) {
            send(response, 404, { error: "the Bridge no longer lists that account" });
            return;
          }
          // One line asked for twice, at a window's edge, is one line.
          const seen = new Set();
          const unique = transactions.filter((t) => {
            const key = String(t.id);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
          const latest = readSimpleFin(ledgerRoot, current) ?? held;
          writeSimpleFin(ledgerRoot, current, { ...latest, lastFetch: new Date().toISOString() });
          send(response, 200, { account: { ...found, transactions: unique }, errors: [...new Set(errors)] });
        } catch (error) {
          send(response, 502, { error: `SimpleFIN said: ${error.message}` });
        }
        return;
      }

      if (path === "/api/ai" && request.method === "GET") {
        const ai = readAi(ledgerRoot, current);
        send(response, 200, {
          configured: ai !== null,
          // Enough to recognise which key it is, and not enough to use it.
          key: ai ? `${ai.key.slice(0, 6)}\u2026${ai.key.slice(-4)}` : "",
          model: ai?.model ?? "",
          models: ai?.models ?? [],
          usedToday: aiUsedToday(ai),
          limit: AI_DAILY_LIMIT,
        });
        return;
      }

      if (path === "/api/ai" && request.method === "PUT") {
        if (!/^application\/json/.test(request.headers["content-type"] ?? "")) {
          send(response, 415, { error: "expected application/json" });
          return;
        }
        const body = await readJson(request);
        const key = String(body.key ?? "").trim();
        const wanted = String(body.model ?? "").trim();
        const targetLedger = current;
        const existing = readAi(ledgerRoot, targetLedger);

        // Changing only which model, on a key already kept. No reason to ask
        // for the key again to answer a question about the model.
        if (key === "" && wanted !== "" && existing !== null) {
          if (!(existing.models ?? []).some((model) => model.name === wanted)) {
            send(response, 400, { error: "that is not a model this key offers" });
            return;
          }
          await withAiLock(targetLedger, () => {
            const latest = readAi(ledgerRoot, targetLedger);
            if (latest !== null) writeAi(ledgerRoot, targetLedger, { ...latest, model: wanted });
          });
          send(response, 200, { configured: true, model: wanted });
          return;
        }

        if (key === "") {
          send(response, 400, { error: "no key given" });
          return;
        }

        // Checked before it is kept, so a key that was mistyped is said to be
        // wrong now rather than the first time somebody needs it -- and the
        // check is the list of models, which costs nothing and is the thing we
        // wanted anyway.
        let models;
        try {
          models = await listAiModels(detectProvider(key), key, fetch);
        } catch (error) {
          send(response, 400, { error: String(error.message ?? error) });
          return;
        }
        if (models.length === 0) {
          send(response, 400, { error: "that key works but has no models this can use" });
          return;
        }
        const model = pickAiModel(detectProvider(key), models, wanted);
        await withAiLock(targetLedger, () => {
          const latest = readAi(ledgerRoot, targetLedger);
          writeAi(ledgerRoot, targetLedger, { key, model, models, used: latest?.used ?? {} });
        });
        send(response, 200, { configured: true, model, models });
        return;
      }

      if (path === "/api/ai" && request.method === "DELETE") {
        const targetLedger = current;
        await withAiLock(targetLedger, () => forgetAi(ledgerRoot, targetLedger));
        send(response, 200, { configured: false });
        return;
      }

      if (path === "/api/ai/suggest" && request.method === "POST") {
        if (!/^application\/json/.test(request.headers["content-type"] ?? "")) {
          send(response, 415, { error: "expected application/json" });
          return;
        }
        const targetLedger = current;
        const ai = readAi(ledgerRoot, targetLedger);
        if (ai === null) {
          send(response, 400, { error: "no key set for these books" });
          return;
        }
        // A model the list no longer offers is not a choice any more: it is
        // the error it is about to produce. Quietly moved to the one we would
        // have picked, rather than failing and saying so to somebody who did
        // not choose it in the first place.
        const offered = ai.models ?? [];
        if (offered.length > 0 && !offered.some((model) => model.name === ai.model)) {
          ai.model = pickAiModel(detectProvider(ai.key), offered, "");
          await withAiLock(targetLedger, () => {
            const latest = readAi(ledgerRoot, targetLedger);
            if (latest !== null) writeAi(ledgerRoot, targetLedger, { ...latest, model: ai.model });
          });
        }
        const body = await readJson(request);
        const prompt = String(body.prompt ?? "");
        const asking = Number(body.asking ?? 0);
        if (prompt === "" || !Number.isInteger(asking) || asking < 1) {
          send(response, 400, { error: "nothing to ask about" });
          return;
        }
        if (prompt.length > AI_MAX_PROMPT_CHARS) {
          send(response, 413, { error: "That prompt is too large." });
          return;
        }
        if (asking > AI_MOST_AT_ONCE) {
          send(response, 400, {
            error: `ask about between 1 and ${AI_MOST_AT_ONCE} at a time`,
          });
          return;
        }
        // The cap is on transactions rather than on calls, because a call can
        // carry one or a hundred and it is the hundred that costs.
        const used = aiUsedToday(ai);
        if (used + asking > AI_DAILY_LIMIT) {
          send(response, 429, {
            error:
              `That would be ${used + asking} transactions today, and the daily limit is ` +
              `${AI_DAILY_LIMIT}. ${AI_DAILY_LIMIT - used} left.`,
            usedToday: used,
            limit: AI_DAILY_LIMIT,
          });
          return;
        }

        let said;
        try {
          const provider = detectProvider(ai.key);
          if (provider === "jev") {
            // Jev is asked about each line itself rather than given the prompt,
            // so it needs the lines the prompt describes -- the same fields,
            // nothing more -- and the chart's account labels to choose from.
            const lines = Array.isArray(body.lines) ? body.lines : [];
            const codes = Array.isArray(body.codes) ? body.codes.map(String) : [];
            if (lines.length !== asking) {
              send(response, 400, { error: "Reload the page and ask again: Jev needs the lines themselves." });
              return;
            }
            const text = (value) => String(value ?? "");
            said = await jevSuggest({
              key: ai.key,
              model: ai.model ?? "jev-latest",
              lines: lines.map((line) => ({
                id: text(line.id),
                date: text(line.date),
                direction: line.direction === "money in" ? "money in" : "money out",
                amount: text(line.amount),
                payee: text(line.payee),
                details: text(line.details),
                paidFrom: text(line.paidFrom),
                options: Array.isArray(line.options)
                  ? line.options.map((option) => ({ label: text(option.label), about: text(option.about) }))
                  : [],
                context: text(line.context),
                examples: Array.isArray(line.examples) ? line.examples.slice(0, 5).map(text) : [],
              })),
              codes,
              about: text(body.about),
              fetcher: fetch,
            });
          } else {
            said = await askAiModel(
              provider,
              ai.key,
              ai.model ?? pickAiModel(provider, ai.models ?? [], ""),
              prompt,
              fetch,
            );
          }
        } catch (error) {
          send(response, 502, { error: String(error.message ?? error) });
          return;
        }
        // Counted against what was asked, answered or not: the tokens were
        // spent either way.
        const nextUsed = (await recordAiUsage(targetLedger, asking)) ?? used + asking;
        send(response, 200, { text: said, usedToday: nextUsed, limit: AI_DAILY_LIMIT });
        return;
      }

      // A question asked in full with these books' own key: a spreadsheet to be
      // read into lines, or a check of what was read. Only ever the person's
      // own key -- never the shared allowance, which a year of spreadsheet
      // would empty for everybody -- and counted as five against the day's
      // allowance, since a part of a sheet is many lines at once.
      if (path === "/api/ai/ask" && request.method === "POST") {
        if (!/^application\/json/.test(request.headers["content-type"] ?? "")) {
          send(response, 415, { error: "expected application/json" });
          return;
        }
        const targetLedger = current;
        const ai = readAi(ledgerRoot, targetLedger);
        if (ai === null) {
          send(response, 400, { error: "no key set for these books" });
          return;
        }
        const provider = detectProvider(ai.key);
        if (provider === "jev") {
          send(response, 400, { error: "A Jev key cannot read a spreadsheet. Use a Claude, Gemini or OpenAI key." });
          return;
        }
        const body = await readJson(request);
        const prompt = String(body.prompt ?? "");
        if (prompt === "") {
          send(response, 400, { error: "nothing to ask" });
          return;
        }
        if (prompt.length > AI_MAX_PROMPT_CHARS) {
          send(response, 413, { error: "That prompt is too large." });
          return;
        }
        const used = aiUsedToday(ai);
        const cost = 5;
        if (used + cost > AI_DAILY_LIMIT) {
          send(response, 429, {
            error: `That would pass the day's limit of ${AI_DAILY_LIMIT}. Try again tomorrow, or copy the prompt into your own AI.`,
            usedToday: used,
            limit: AI_DAILY_LIMIT,
          });
          return;
        }
        let said;
        try {
          said = await askAiModel(
            provider,
            ai.key,
            ai.model ?? pickAiModel(provider, ai.models ?? [], ""),
            prompt,
            fetch,
          );
        } catch (error) {
          send(response, 502, { error: String(error.message ?? error) });
          return;
        }
        const nextUsed = (await recordAiUsage(targetLedger, cost)) ?? used + cost;
        send(response, 200, { text: said, usedToday: nextUsed, limit: AI_DAILY_LIMIT });
        return;
      }

      // A document -- a filed return's PDF -- read with these books' own key.
      //
      // Only ever sent because somebody chose the file and agreed, on the page,
      // to its going to this provider: the whole of it, identifiers and all.
      // Counted as ten against the day's allowance, because a whole return is
      // many times the size of a line of coding.
      if (path === "/api/ai/document" && request.method === "POST") {
        if (!/^application\/json/.test(request.headers["content-type"] ?? "")) {
          send(response, 415, { error: "expected application/json" });
          return;
        }
        const targetLedger = current;
        const ai = readAi(ledgerRoot, targetLedger);
        if (ai === null) {
          send(response, 400, { error: "no key set for these books" });
          return;
        }
        const provider = detectProvider(ai.key);
        if (provider === "jev") {
          send(response, 400, { error: "A Jev key cannot read a document. Use a Claude, Gemini or OpenAI key." });
          return;
        }
        const body = await readJson(request);
        const prompt = String(body.prompt ?? "");
        const pdf = String(body.pdf ?? "");
        const filename = String(body.filename ?? "document.pdf").slice(0, 120);
        const rawMediaType = typeof body.mediaType === "string" ? body.mediaType.trim().toLowerCase() : "application/pdf";
        const ALLOWED_MEDIA_TYPES = new Set([
          "application/pdf",
          "image/jpeg",
          "image/png",
          "image/webp",
          "image/gif",
          "image/heic",
        ]);
        const mediaType = rawMediaType === "" ? "application/pdf" : rawMediaType;
        if (!ALLOWED_MEDIA_TYPES.has(mediaType)) {
          send(response, 415, { error: "Unsupported document type. Use a PDF or a JPEG, PNG, WebP, GIF, or HEIC image." });
          return;
        }
        // Only Gemini reads HEIC (an iPhone's own photo format); Claude and
        // OpenAI refuse it, and the refusal read as a failed scan.
        if (mediaType === "image/heic" && provider !== "gemini") {
          send(response, 415, { error: "This AI key cannot read HEIC photos. Save the photo as JPEG or PNG and try again." });
          return;
        }
        if (prompt === "" || pdf === "" || !/^[A-Za-z0-9+/=]+$/.test(pdf)) {
          send(response, 400, { error: "nothing to read" });
          return;
        }
        if (prompt.length > AI_MAX_PROMPT_CHARS) {
          send(response, 413, { error: "That prompt is too large." });
          return;
        }
        // About ten megabytes of PDF or image.
        if (pdf.length > 14_000_000) {
          send(response, 413, { error: "That file is too large to send (keep it under 10 MB)." });
          return;
        }
        const cost = mediaType.startsWith("image/") ? 3 : 10;
        const used = aiUsedToday(ai);
        if (used + cost > AI_DAILY_LIMIT) {
          send(response, 429, {
            error: `Reading a document counts as ${cost}, and ${AI_DAILY_LIMIT - used} of today's ${AI_DAILY_LIMIT} are left.`,
          });
          return;
        }
        let said;
        try {
          said = await askAiModel(
            provider,
            ai.key,
            ai.model ?? pickAiModel(provider, ai.models ?? [], ""),
            prompt,
            fetch,
            { document: { base64: pdf, filename, mediaType } },
          );
        } catch (error) {
          send(response, 502, { error: String(error.message ?? error) });
          return;
        }
        const nextUsed = (await recordAiUsage(targetLedger, cost)) ?? used + cost;
        send(response, 200, { text: said, usedToday: nextUsed, limit: AI_DAILY_LIMIT });
        return;
      }

      if (path === "/api/ai/converse" && request.method === "POST") {
        if (!/^application\/json/.test(request.headers["content-type"] ?? "")) {
          send(response, 415, { error: "expected application/json" });
          return;
        }
        const targetLedger = current;
        const ai = readAi(ledgerRoot, targetLedger);
        if (ai === null) {
          send(response, 400, { error: "no key set for these books" });
          return;
        }
        const body = await readJson(request);
        const contents = Array.isArray(body.contents) ? body.contents : [];
        const tools = Array.isArray(body.tools) ? body.tools : [];
        if (detectProvider(ai.key) !== "gemini") {
          send(response, 400, { error: "This runs on a Google Gemini key only." });
          return;
        }
        if (contents.length === 0) {
          send(response, 400, { error: "nothing to say" });
          return;
        }
        if (contents.length > AI_MAX_CONVERSE_TURNS || JSON.stringify(contents).length > AI_MAX_CONVERSE_CHARS) {
          send(response, 413, { error: "That conversation is too large." });
          return;
        }
        // Counted as one, whatever the conversation costs, because a review
        // is one question however many times the model looks something up.
        // The transaction cap is for coding and does not fit here; this is
        // the same allowance so that a loop that will not end still stops.
        const used = aiUsedToday(ai);
        if (used >= AI_DAILY_LIMIT) {
          send(response, 429, {
            error: `The daily limit of ${AI_DAILY_LIMIT} is used up.`,
            usedToday: used,
            limit: AI_DAILY_LIMIT,
          });
          return;
        }
        let turn;
        try {
          turn = await talkToGemini(
            ai.key,
            ai.model ?? pickAiModel("gemini", ai.models ?? [], ""),
            contents,
            tools,
          );
        } catch (error) {
          send(response, 502, { error: String(error.message ?? error) });
          return;
        }
        const nextUsed = (await recordAiUsage(targetLedger, 1)) ?? used + 1;
        send(response, 200, { ...turn, usedToday: nextUsed, limit: AI_DAILY_LIMIT });
        return;
      }

      if (path === "/api/ledger/archives" && request.method === "GET") {
        const named = (url.searchParams.get("ledger") ?? "").trim();
        const target = named === "" ? current : named;
        if (!isLedgerName(target)) {
          send(response, 400, { error: "not a ledger name" });
          return;
        }
        send(response, 200, { archives: listArchives(folderOf(target)), ledger: target });
        return;
      }

      if (path === "/api/ledger/restore" && request.method === "POST") {
        const body = await readJson(request);
        const named = String(body.ledger ?? "").trim();
        const target = named === "" ? current : named;
        if (!isLedgerName(target)) {
          send(response, 400, { error: "not a ledger name" });
          return;
        }
        if (target !== current) {
          const busy = heldBy(folderOf(target));
          if (busy !== null) {
            send(response, 409, {
              error: `Those books are open in another OsaBooks (process ${busy.pid}).`,
            });
            return;
          }
        }
        const result = restoreArchive(folderOf(target), String(body.stamp ?? ""));
        send(response, result.ok ? 200 : 400, result);
        return;
      }

      if (path === "/api/ledger/copy" && request.method === "POST") {
        const body = await readJson(request, "{}");
        const from = String(body.from ?? "").trim() || current;
        const to = String(body.ledger ?? "").trim();
        const name = typeof body.name === "string" && body.name.trim() !== "" ? body.name.trim() : to;
        if (!isLedgerName(from) || !isLedgerName(to)) {
          send(response, 400, { error: "a ledger name may hold letters, digits, dot, dash and underscore" });
          return;
        }
        try {
          const result = copyLedger(folderOf(from), folderOf(to), name);
          send(response, 200, { ...result, ledger: to, name });
        } catch (error) {
          send(response, 409, { error: error.message });
        }
        return;
      }

      if (path === "/api/ledger/switch" && request.method === "POST") {
        const body = await readJson(request);
        const id = String(body.ledger ?? "").trim();
        if (!isLedgerName(id)) {
          send(response, 400, { error: "a ledger name may hold letters, digits, dot, dash and underscore" });
          return;
        }
        const busy = heldBy(folderOf(id));
        if (busy !== null) {
          send(response, 409, {
            error: `Those books are open in another OsaBooks (process ${busy.pid}).`,
          });
          return;
        }
        releaseLock(folderOf(current));
        current = id;
        mkdirSync(folderOf(current), { recursive: true });
        if (!readMeta(folderOf(current)).created) {
          const label = typeof body.name === "string" && body.name.trim() !== "" ? body.name.trim() : id;
          writeMeta(folderOf(current), { name: label, created: new Date().toISOString() });
        }
        tidy(folderOf(current));
        takeLock(folderOf(current), listening);
        send(response, 200, { ledger: current, folder: folderOf(current) });
        return;
      }

      send(response, 404, { error: "no such endpoint" });
    } catch (error) {
      const code = error instanceof PayloadTooLarge ? 413 : error instanceof BadRequest ? 400 : 500;
      send(response, code, { error: error.message });
    }
  });

  const stop = () => {
    releaseLock(folderOf(current));
    server.close();
  };
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { stop(); process.exit(0); });
  process.on("exit", () => releaseLock(folderOf(current)));

  return new Promise((resolvePromise, reject) => {
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      listening = server.address().port;
      takeLock(folderOf(current), listening);
      resolvePromise({ server, stop, port: listening });
    });
  });
}

/** Rebuild on change, so editing a source file is enough. */
export async function watch(options) {
  const ctx = await context(options);
  // The first build is waited for before anything is served. ctx.watch()
  // starts it and returns at once, so the launcher opened the browser on a
  // folder with no app.js yet: a page with no books, until a refresh.
  await ctx.rebuild();
  await ctx.watch();
  return ctx;
}

export { readPart };
