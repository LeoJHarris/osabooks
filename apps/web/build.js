import { build } from "esbuild";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { startServer, watch } from "./server.js";

/**
 * Builds the web app to a folder of plain static files.
 *
 * The output is deliberately boring: one HTML file, one CSS file, one JS
 * bundle, no server and no runtime configuration. That is what makes it
 * deployable to GitHub Pages, Netlify, Cloudflare Pages, a free shared host,
 * or a USB stick, which is the point -- the tool has to be usable by someone
 * who has nowhere to run a backend.
 */
const root = dirname(fileURLToPath(import.meta.url));
// OSABOOKS_DIST builds (and serves) the app somewhere else: the test books
// do, so that a copy already running from dist is left alone.
const outdir = process.env.OSABOOKS_DIST ? resolve(process.env.OSABOOKS_DIST) : join(root, "dist");
const serve = process.argv.includes("--serve");

// A port option is not a convenience. Browser storage is per origin, so serving
// on another port gives a completely separate database — which is how a full
// test runs from an empty app without touching real work.
const portArg = process.argv.indexOf("--port");
const wanted = portArg >= 0 ? Number(process.argv[portArg + 1]) : 3210;
if (!Number.isInteger(wanted) || wanted < 1 || wanted > 65535) {
  process.stderr.write(`Not a port: ${process.argv[portArg + 1]}\n`);
  process.exit(2);
}

/**
 * Opens the app in whatever the machine calls a browser.
 *
 * The difference between "run this command, then find the URL" and
 * "double-click this". Failing to open is not worth an error: the URL is
 * always printed as well.
 */
function openBrowser(url) {
  const [command, args] =
    process.platform === "win32"
      ? ["cmd", ["/c", "start", "", url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    // No browser, or no shell to open one with. The URL is above.
  }
}

/** Is OsaBooks already answering on this port, or is it something else? */
/** The file the running server keeps its signed-in link in, one per port. */
function launchFileFor(port) {
  return join(root, "..", "..", `osabooks-launch-${port}.txt`);
}

/** The running server's signed-in link, or the plain address if it left none. */
function savedLaunchUrl(url, port) {
  try {
    const saved = readFileSync(launchFileFor(port), "utf8").trim();
    if (saved.startsWith(`${url}/?launch=`)) return saved;
  } catch {
    // None kept: the plain address, which says how to get back in.
  }
  return url;
}

async function nzosaIsOn(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
    const text = await response.text();
    return text.includes("<title>OsaBooks</title>") || text.includes("<title>NZOSA</title>");
  } catch {
    return false;
  }
}

rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });
// Everything in public/, which is now only the page, its styles and the
// invented demo. Real books used to sit in public/data and be seeded from
// there, and the filter below existed to keep them out of a build. They have
// been moved out of the web folder entirely -- a directory called "public" is
// the wrong place to keep somebody's ledger, however carefully the build is
// filtered -- so the guard stays as a guard rather than as a workaround.
const publicData = join(root, "public", "data");
cpSync(join(root, "public"), outdir, {
  recursive: true,
  filter: (from) => !from.startsWith(publicData),
});
// The licence and its additional terms travel with the app, so the footer's
// links work wherever the app runs, online or off.
cpSync(join(root, "..", "..", "LICENSE"), join(outdir, "LICENSE.txt"));
cpSync(join(root, "..", "..", "NOTICE"), join(outdir, "NOTICE.txt"));

// Which edition this is. "nz" is OsaBooks as it ships; "international" also lets
// a set of books be kept in another country (Setup, the country choice). Set
// with --edition international, or NZOSA_EDITION.
/** Every file under a folder, as paths from the app ("demo/au/bank.csv"). */
function shippedFiles(folder, prefix) {
  try {
    return readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => `${prefix}/${join(entry.parentPath ?? entry.path, entry.name).slice(folder.length + 1).replace(/\\/g, "/")}`);
  } catch {
    return [];
  }
}

const editionArg = process.argv.indexOf("--edition");
const edition = editionArg >= 0 ? process.argv[editionArg + 1] : (process.env.NZOSA_EDITION ?? "nz");

const options = {
  entryPoints: [join(root, "src/main.ts")],
  define: {
    __NZOSA_EDITION__: JSON.stringify(edition),
    // The copy left at an old address, pointing to the new one (moved.ts).
    __MOVED_TO__: JSON.stringify(process.env.OSABOOKS_MOVED_TO ?? ""),
    // The seed files this build ships (shipped.ts): the demo's, and no data/,
    // which is never copied. Not listed for a development server, whose
    // folder can change while it runs.
    __SHIPPED_FILES__: JSON.stringify(serve ? null : shippedFiles(join(root, "public", "demo"), "demo")),
  },
  bundle: true,
  format: "esm",
  target: ["es2022"],
  outfile: join(outdir, "app.js"),
  sourcemap: serve,
  minify: !serve,
  logLevel: "info",
};

const portalOptions = {
  entryPoints: [join(root, "src/portal/portal.ts")],
  bundle: true,
  format: "esm",
  target: ["es2022"],
  outfile: join(outdir, "portal", "portal.js"),
  sourcemap: serve,
  minify: !serve,
  logLevel: "info",
};

const feedbackOptions = {
  entryPoints: [join(root, "src/feedback/feedback.ts")],
  bundle: true,
  format: "esm",
  target: ["es2022"],
  outfile: join(outdir, "feedback", "feedback.js"),
  sourcemap: serve,
  minify: !serve,
  logLevel: "info",
};

const invoiceOptions = {
  entryPoints: [join(root, "src/invoice/invoice.ts")],
  bundle: true,
  format: "esm",
  target: ["es2022"],
  outfile: join(outdir, "invoice", "invoice.js"),
  sourcemap: serve,
  minify: !serve,
  logLevel: "info",
};

if (serve) {
  if (process.argv.includes("--rebuild-core")) {
    const repoRoot = join(root, "..", "..");
    const tscBin = join(repoRoot, "node_modules", "typescript", "bin", "tsc");
    try {
      execFileSync(process.execPath, [tscBin, "--build", join(repoRoot, "packages", "core")], {
        cwd: repoRoot,
        stdio: "inherit",
      });
    } catch {
      // Even if core typechecking fails (e.g. an in-progress edit), still start
      // the server so the browser doesn't hang waiting on Restart.
    }
  }
  // esbuild only rebuilds now; serving is ours, because the ledger folder needs
  // an API in front of it and esbuild's server has no room for one.
  const ctx = await watch(options);
  void watch(portalOptions);
  void watch(feedbackOptions);
  void watch(invoiceOptions);

  // Where the books live. A folder per ledger, so switching to the demo and
  // back is a different folder rather than a different browser.
  const folderArg = process.argv.indexOf("--ledgers");
  const ledgerRoot = folderArg >= 0 ? resolve(process.argv[folderArg + 1]) : join(root, "..", "..", "ledgers");
  const nameArg = process.argv.indexOf("--ledger");
  const ledgerId = nameArg >= 0 ? process.argv[nameArg + 1] : "my-books";

  // A port already in use is the likeliest thing to go wrong for someone who
  // just double-clicked a launcher, usually because they did it twice.
  // Deliberately no falling back to the next free port: a different port is a
  // different address, and the app would look like a stranger's.
  // Per-launch API token so other local processes on this machine cannot read
  // the ledger or call /api/ai without the browser session cookie. Inherited
  // across browser-triggered restarts via OSABOOKS_API_TOKEN.
  const apiToken = (process.env.OSABOOKS_API_TOKEN ?? "").trim() || randomBytes(24).toString("hex");
  let running;
  try {
    running = await startServer({ port: wanted, ledgerRoot, ledgerId, allowLifecycle: true, apiToken, cookieAuth: true });
  } catch (error) {
    // Books already open elsewhere is its own answer, and not a port clash.
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("already open in another OsaBooks") || message.includes("already open in another NZOSA")) {
      process.stderr.write(`
${message}

`);
      await ctx.dispose();
      process.exit(1);
    }

    const url = `http://127.0.0.1:${wanted}`;
    if (await nzosaIsOn(url)) {
      process.stdout.write(`\nOsaBooks is already running at ${url}\n`);
      process.stdout.write("Opening that one. You can close this window.\n");
      if (process.argv.includes("--open")) openBrowser(savedLaunchUrl(url, wanted));
      await ctx.dispose();
      process.exit(0);
    }
    process.stderr.write(
      [
        ``,
        `Something else on this computer is already using port ${wanted},`,
        `so OsaBooks cannot start there.`,
        ``,
        `Close that other program and try again, or start OsaBooks on a`,
        `different port with:  npm run dev -w @nzosa/web -- --port ${wanted + 1}`,
        ``,
        `(${error instanceof Error ? error.message : String(error)})`,
        ``,
      ].join("\n"),
    );
    await ctx.dispose();
    process.exit(1);
  }

  const url = `http://127.0.0.1:${wanted}`;
  const launchUrl = `${url}/?launch=${apiToken}`;
  // Where OsaBooks.cmd, or a second start, finds the signed-in link when this
  // one is already running: the sign-in is a browser cookie that goes when the
  // browser closes, and the plain address would open signed out. Beside the
  // log, readable only by whoever can already read the books folder.
  writeFileSync(launchFileFor(wanted), `${launchUrl}\n`);
  process.stdout.write(`\nOsaBooks: ${launchUrl}\n`);
  process.stdout.write(`Books: ${join(ledgerRoot, ledgerId)}\n`);
  if (process.argv.includes("--open")) openBrowser(launchUrl);
  void running;
} else {
  await Promise.all([build(options), build(portalOptions), build(feedbackOptions), build(invoiceOptions)]);
  // Which commit this build is, so a live site can be asked whether it is the
  // latest (tools/release-check.mjs). Nothing in it a visitor should not see:
  // the repository is public, and Pro's commit names nothing but itself.
  writeFileSync(join(outdir, "build.json"), `${JSON.stringify(buildStamp())}\n`);
}

function buildStamp() {
  const git = (...args) => {
    try {
      return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return "";
    }
  };
  return { commit: git("rev-parse", "HEAD"), dirty: git("status", "--porcelain", "--untracked-files=no") !== "", builtAt: new Date().toISOString() };
}
