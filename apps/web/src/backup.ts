import { localToday, validateEntryLines } from "@nzosa/core";
import { currentSession } from "./cloud.js";
import type { LedgerEvent } from "./events.js";
import { appendEvent, makeEvent } from "./events.js";
import { resetLockBaseline } from "./lock.js";
import { upgradeAfterRestore } from "./daily/lock-dates.js";
import { redraw } from "./app.js";
import { state } from "./state.js";
import {
  ledgerName,
  loadEvents,
  loadRules,
  loadRulesArchive,
  partChanged,
  save,
  saveEvents,
  saveRules,
  saveRulesArchive,
} from "./store.js";
import type { RulesArchive, StoredLedger, StoredRules } from "./store.js";
import { askOnPage, note, tellOnPage } from "./ui.js";

/**
 * A copy of everything, in one file, on the person's own computer.
 *
 * Books kept on a server are only as safe as somebody's willingness to pay for
 * the backups, and this project starts on a plan that has none worth the name.
 * A file the person holds themselves needs no plan, no company still being in
 * business, and no trust in either: it opens in any copy of OsaBooks, including
 * the one that runs from a folder on their own machine.
 *
 * It replaced "Export ledger", which wrote the ledger alone -- leaving out the
 * coding rules, the rule sets they replaced and the history -- and whose import
 * read back only part of what it wrote, so a round trip into new books quietly
 * lost opening balances, manual journals, invoice matches, transfers and filed
 * returns. Both places now make and read this one file, and a ledger file from
 * before still restores.
 */

const FORMAT = "nzosa-backup";

/** Everything a set of books is made of, whichever way they are stored. */
const BACKUP_PARTS = [
  "transactions",
  "decisions",
  "chart",
  "entities",
  "rules",
  "rulesarchive",
  "invoices",
  "allocations",
  "assets",
  "journals",
  "reference",
  "filed",
  "events",
  "payroll",
  "posted",
] as const;

export interface Backup {
  format: string;
  version: 1;
  takenAt: string;
  /** Which books this was taken from, for the person reading the file later. */
  books: string;
  ledger: StoredLedger;
  rules: StoredRules | null;
  rulesArchive: RulesArchive;
  events: LedgerEvent[];
}

const LAST_BACKUP_KEY = "nzosa:last-backup";

function backupTimes(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(LAST_BACKUP_KEY) ?? "{}");
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

/** When these books were last written to a file here, if ever. */
export function lastBackupAt(books: string): string {
  return backupTimes()[books] ?? "";
}

function markBackedUp(books: string): void {
  try {
    localStorage.setItem(
      LAST_BACKUP_KEY,
      JSON.stringify({ ...backupTimes(), [books]: new Date().toISOString() }),
    );
  } catch {
    // Not remembered. The backup still happened, which is the part that counts.
  }
}

export async function buildBackup(): Promise<Backup> {
  const [rules, rulesArchive, events] = await Promise.all([
    loadRules(),
    loadRulesArchive(),
    loadEvents(),
  ]);
  return {
    format: FORMAT,
    version: 1,
    takenAt: new Date().toISOString(),
    books: ledgerName(),
    ledger: state.ledger,
    rules,
    rulesArchive,
    events,
  };
}

/**
 * The day of a stored moment, where the person is: the moment is kept in UTC,
 * so its first ten characters are yesterday in New Zealand until about noon.
 */
function dayOf(at: string): string {
  const when = new Date(at);
  return Number.isNaN(when.getTime()) ? at.slice(0, 10) : localToday(when);
}

function download(backup: Backup): void {
  const stamp = dayOf(backup.takenAt);
  const books = (backup.books === "" ? "books" : backup.books)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  const blob = new Blob([`${JSON.stringify(backup, null, 2)}\n`], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `osabooks-backup-${books}-${stamp}.json`;
  link.click();
  URL.revokeObjectURL(url);
}

/** What a ledger holds, counted in the words people check it by. */
function ledgerSaid(ledger: Partial<StoredLedger>): string {
  const invoices = ledger.invoices ?? [];
  const parts: [number, string][] = [
    [(ledger.transactions ?? []).length, "bank line"],
    [invoices.filter((i) => i.kind === "sales").length, "invoice"],
    [invoices.filter((i) => i.kind === "purchase").length, "bill"],
    [(ledger.manualJournals ?? []).length, "journal"],
    [(ledger.assets ?? []).length, "fixed asset"],
    [(ledger.payroll?.payRuns ?? []).length, "pay run"],
  ];
  return parts
    .filter(([n], index) => n > 0 || index === 0)
    .map(([n, word]) => `${n} ${word}${n === 1 ? "" : "s"}`)
    .join(", ");
}

/**
 * Read a backup file and say what is in it, before anything is asked or
 * changed: it asked "replace everything?" and only then found the file was
 * not a backup at all.
 */
export async function inspectBackup(
  file: File,
): Promise<{ ok: true; said: string; here: string } | { ok: false; why: string }> {
  let parsed: Partial<Backup>;
  try {
    parsed = JSON.parse(await file.text()) as Partial<Backup>;
  } catch {
    return { ok: false, why: `${file.name} is not readable as a backup. Nothing was changed.` };
  }
  const isBackup = parsed.format === FORMAT && Array.isArray(parsed.ledger?.transactions);
  const old = parsed as unknown as Partial<StoredLedger>;
  const isOldLedger = !isBackup && old.version === 1 && Array.isArray(old.transactions);
  if (!isBackup && !isOldLedger) {
    return { ok: false, why: `${file.name} is not an OsaBooks backup, or a ledger file from an earlier version. Nothing was changed.` };
  }
  const ledger = (isBackup ? parsed.ledger : old) ?? {};
  const taken = isBackup && typeof parsed.takenAt === "string" ? `, taken ${dayOf(parsed.takenAt)}` : "";
  const name = isBackup && typeof parsed.books === "string" && parsed.books !== "" ? ` of ${parsed.books}` : "";
  return {
    ok: true,
    said: `${file.name} is ${isBackup ? `a backup${name}${taken}` : "a ledger file from an earlier version"}: ${ledgerSaid(ledger)}.`,
    here: ledgerSaid(state.ledger),
  };
}

/**
 * Put a backup back.
 *
 * Everything, not the ledger alone: rules, the rule sets they replaced and the
 * history go back too, or a restore would quietly cost somebody their coding
 * rules and any record of how the books got to where they were.
 *
 * Every part is marked as changed first. A save writes only what this session
 * read or touched -- which is what stops a coding from rewriting megabytes of
 * transactions -- and a restore has touched all of it by definition.
 */
export async function restoreBackup(
  file: File,
): Promise<{ ok: true } | { ok: false; why: string }> {
  let parsed: Partial<Backup>;
  try {
    parsed = JSON.parse(await file.text()) as Partial<Backup>;
  } catch {
    return { ok: false, why: "That file is not readable as a backup." };
  }
  const isBackup = parsed.format === FORMAT && Array.isArray(parsed.ledger?.transactions);
  // A ledger file from the old "Export ledger" is the ledger on its own. People
  // have these, so it still restores -- and every field in it comes back now.
  const old = parsed as unknown as Partial<StoredLedger>;
  const isOldLedger = !isBackup && old.version === 1 && Array.isArray(old.transactions);
  if (!isBackup && !isOldLedger) {
    return {
      ok: false,
      why:
        "That is not an OsaBooks backup, or a ledger file from an earlier version. " +
        "Nothing was changed.",
    };
  }
  const incomingPosted = (isBackup ? parsed.ledger?.posted : old.posted);
  if (incomingPosted !== undefined) {
    try {
      for (const entry of Object.values(incomingPosted.entries ?? {})) {
        validateEntryLines(entry.lines);
      }
    } catch (err) {
      return {
        ok: false,
        why: `That backup's General Ledger failed integrity validation: ${(err as Error).message}. Nothing was changed.`,
      };
    }
  }

  partChanged(...BACKUP_PARTS);
  const prevLedger = state.ledger;
  const prevChart = state.chart;
  // A backup is everything, so it replaces everything. An old ledger file holds
  // the ledger alone, so whatever it does not mention is kept rather than wiped.
  const nextLedger = (isBackup
    ? { ...parsed.ledger, version: 1 }
    : { ...state.ledger, ...old, version: 1 }) as StoredLedger;
  if (!isBackup && old.posted === undefined) delete nextLedger.posted;
  state.ledger = nextLedger;
  state.chart = state.ledger.chart ?? [];
  // A restore replaces the books, locks and all: the comparison starts again.
  resetLockBaseline();
  const saved = await save(state.ledger);
  if (!saved) {
    state.ledger = prevLedger;
    state.chart = prevChart;
    resetLockBaseline();
    return { ok: false, why: "Some of it could not be written. Nothing was cleared first." };
  }
  // Books restored on the derived ledger move to the Immutable General Ledger
  // when they next open, once their own rules are loaded to check against.
  if (state.ledger.posted?.migratedAt === undefined) upgradeAfterRestore();
  // A backup is everything: one with no rules puts back books with none,
  // rather than keeping the rules of the books it replaced. Kept, the last
  // books' accounts came back into the chart through their rules: 105 New
  // Zealand accounts in restored Korean books. An old ledger file holds no
  // rules, so the rules there are kept.
  if (isBackup) {
    await saveRules(parsed.rules ?? null);
    await saveRulesArchive(parsed.rulesArchive && Array.isArray(parsed.rulesArchive.entries) ? parsed.rulesArchive : { version: 1, entries: [] });
  }
  // History becomes the backup's own, so nothing from the books it replaced is
  // left there, and it ends with the restore itself. An old ledger file has no
  // history: what was here is kept, and the restore added to it.
  const restored = makeEvent(
    state.who.trim() || currentSession()?.email?.trim() || "",
    "restore",
    `Restored from ${file.name}${isBackup && typeof parsed.takenAt === "string" ? `, a backup taken ${dayOf(parsed.takenAt)}` : ""}`,
    null,
    null,
  );
  const history = isBackup ? (Array.isArray(parsed.events) ? parsed.events : []) : await loadEvents();
  await saveEvents(appendEvent(history, restored));
  rememberRestoredName(isBackup && typeof parsed.books === "string" ? parsed.books : "");
  return { ok: true };
}

/**
 * The name of the books a backup was taken from, once restored.
 *
 * Kept so the books carry it on: saving restored books to the server offers it
 * as the new set's name, rather than asking somebody to remember what the
 * folder on their own computer was called.
 */
const RESTORED_NAME_KEY = "nzosa:restored-name";
function rememberRestoredName(name: string): void {
  try {
    if (name === "") localStorage.removeItem(RESTORED_NAME_KEY);
    else localStorage.setItem(RESTORED_NAME_KEY, name);
  } catch {
    // Not remembered: the name is simply asked for.
  }
}
export function restoredName(): string {
  try {
    return localStorage.getItem(RESTORED_NAME_KEY) ?? "";
  } catch {
    return "";
  }
}

/** Take a backup of the books open now and save it to this computer. */
export async function downloadBackupNow(books: string): Promise<void> {
  download(await buildBackup());
  markBackedUp(books);
}

/**
 * Restore from a file somebody picked, having said first what it replaces.
 *
 * What is open now is named and counted rather than described: "these books"
 * is not a thing anybody can check before agreeing to replace it.
 */
export async function restoreWithConfirm(file: File, books: string): Promise<void> {
  const count = state.ledger.transactions.length;
  if (
    !await askOnPage(
      `Restore from ${file.name}?\n\n` +
        `This replaces what is in ${books === "" ? "the books open now" : books} ` +
        `(${count} transaction${count === 1 ? "" : "s"}) with what is in that file.`,
    )
  ) {
    return;
  }
  const result = await restoreBackup(file);
  if (result.ok) {
    location.reload();
    return;
  }
  await tellOnPage(result.why);
}

/**
 * The backup controls, for wherever books are chosen.
 *
 * Said plainly rather than hidden behind a tidy label: what it holds, where it
 * goes, and when one was last taken from these books. A backup nobody
 * remembers to take is the same as no backup, so the page keeps score.
 */
export function backupTools(body: HTMLElement, books: string, hosted: boolean): void {
  const heading = document.createElement("h3");
  // Named, so it is plain which books a backup takes and a restore replaces.
  heading.textContent = books === "" ? "Backup" : `Backup: ${books}`;
  body.append(heading);

  body.append(
    note(
      hosted
        ? "One file with everything in these books, including rules and history. It saves to " +
          "this computer and opens in any copy of OsaBooks. Take one after any significant work."
        : "One file with everything in these books, including rules and history, for keeping " +
          "a copy elsewhere: another disk or computer.",
    ),
  );

  const when = lastBackupAt(books);
  const said = document.createElement("p");
  said.className = "cloud-said";
  if (when === "") {
    said.textContent = "No backup taken from this browser yet.";
    said.classList.add("bad");
  } else {
    const [year, month, day] = when.slice(0, 10).split("-");
    const days = Math.floor((Date.now() - new Date(when).getTime()) / 86_400_000);
    said.textContent = `Last backup ${day}/${month}/${year}` + (days > 7 ? ` — ${days} days ago.` : ".");
    if (days > 7) said.classList.add("bad");
  }

  const take = document.createElement("button");
  take.type = "button";
  take.className = "primary";
  take.textContent = "Download a backup";
  take.addEventListener("click", () => {
    take.disabled = true;
    take.textContent = "Gathering…";
    void buildBackup()
      .then((backup) => {
        download(backup);
        markBackedUp(books);
        said.textContent = "Backup saved to this computer just now.";
        said.classList.remove("bad");
      })
      .finally(() => {
        take.disabled = false;
        take.textContent = "Download a backup";
      });
  });

  const pick = document.createElement("button");
  pick.type = "button";
  pick.textContent = "Restore from a backup…";
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".json,application/json";
  input.hidden = true;
  pick.addEventListener("click", () => input.click());
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    // Read and checked first, then asked, with what is in the file and what
    // is open now -- named and counted rather than described: "these books"
    // is not a thing anybody can check.
    const seen = await inspectBackup(file);
    if (!seen.ok) {
      said.textContent = seen.why;
      said.classList.add("bad");
      await tellOnPage(seen.why);
      return;
    }
    if (
      !await askOnPage(
        `${seen.said}\n\n` +
          `Restoring it replaces everything in ${books === "" ? "the books open now" : books} ` +
          `(${seen.here}) with what is in that file.`,
        "Restore",
      )
    ) {
      return;
    }
    pick.disabled = true;
    pick.textContent = "Restoring…";
    void restoreBackup(file)
      .catch((error: unknown) => ({ ok: false as const, why: `The backup could not be restored: ${(error as Error).message}` }))
      .then(async (result) => {
        if (result.ok) {
          location.reload();
          return;
        }
        // Said in a message, not only on the page: the restore can redraw the
        // Books page while it works, and a reason written into the old one
        // was never seen -- the page was left blank, as though nothing had
        // happened. Then the page is drawn again as it now is.
        pick.disabled = false;
        pick.textContent = "Restore from a backup…";
        said.textContent = result.why;
        said.classList.add("bad");
        await tellOnPage(result.why);
        redraw("books");
      });
  });

  const row = document.createElement("div");
  row.className = "backup-tools";
  row.append(take, pick, input);
  body.append(said, row);
}
