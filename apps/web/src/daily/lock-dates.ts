import { redraw, showPage } from "../app.js";
import { assetCostsNotPosted, bankLabel, confirmedDerivedJournalsNow, depreciationAsAt, depreciationWaiting, depreciationWaitingSaid, fxRevaluationWaiting, postedJournals, postDepreciationRun, type PostingRunResult, postFxRevaluationRun, postYearEndAdjustmentsRun, isPostedBankLine, record, yearEndWaiting } from "../books.js";
import { isPersistedGl, migrateBookToPosted } from "../posted-gl.js";
import { taxYearEnd, taxYearOf } from "../tax-year.js";
import { rpc } from "../cloud.js";
import { state } from "../state.js";
import { backendKind, booksReadOnly, openCloudBookId, save } from "../store.js";
import { addTransactions } from "./bank-import.js";
import { askOnPage, nameCell, note, tellOnPage } from "../ui.js";
import { booksLocale, booksMoney, moneyPlaces, noSalesTax, sayTax } from "../country.js";
import { emptyEntityModel, firstOpenDay, formatJournalNumber, furthestLocks, heldByLock, localToday, spreadsheetCell } from "@nzosa/core";
import { costGapQuestion } from "./assets.js";
import type { IsoDate, LockDates, LockedChange, PostedJournal, Transaction } from "@nzosa/core";

/**
 * Setting the lock dates, and the bank lines that arrive for a locked period.
 *
 * The locks themselves are kept by the save guard in lock.ts; this is where a
 * person sets them. Locking needs every line up to the date confirmed: a line
 * still on a suggestion would move with the next rule or AI answer, and a
 * finished period cannot have figures that move on their own.
 */

function today(): string {
  return localToday();
}

/** For books online, an owner or the accountant moves a lock. Elsewhere there is one person. */
async function mayMoveLocks(): Promise<boolean> {
  if (backendKind() !== "cloud") return true;
  const book = openCloudBookId();
  if (book === "") return true;
  return (await rpc<boolean>("has_role", { book, roles: ["owner", "accountant"] })) === true;
}

interface Noticed {
  noticed_at: string;
  part: string;
  by_email: string | null;
  what: { locks?: { year?: string | null; gst?: string | null }; changed?: { kind: string; key: string; date: string }[] };
}

let watched: { book: string; rows: Noticed[] | null; denied?: boolean } | null = null;

/**
 * What the server noticed: each save that changed something dated in a locked
 * period, whoever made it and from wherever. For now it only notices; it
 * refuses nothing. Shown to the owner and the accountant.
 */
function serverWatch(): HTMLElement {
  const box = document.createElement("div");
  box.className = "locked-changes";
  const heading = document.createElement("h4");
  heading.textContent = "Noticed by the server";
  box.append(heading);
  const book = openCloudBookId();
  if (watched === null || watched.book !== book) {
    watched = { book, rows: null };
    void rpc<Noticed[]>("lock_watch_list", { p_book: book })
      .then((rows) => {
        if (watched?.book === book) watched.rows = Array.isArray(rows) ? rows : [];
      })
      .catch(() => {
        // Not the owner or the accountant: the list is theirs.
        if (watched?.book === book) watched = { book, rows: [], denied: true };
      })
      .finally(() => redraw("settings"));
    box.append(note("Asking the server…"));
    return box;
  }
  if (watched.denied === true) return document.createElement("div");
  const rows = watched.rows ?? [];
  box.append(
    note(
      "The server notes every save that changes a record dated in a locked period: a bank line, its coding, an invoice or a manual journal. " +
        "For now it only notices; the page refuses such changes as before. " +
        (rows.length === 0 ? "Nothing noticed." : `${rows.length} noticed, newest first:`),
    ),
  );
  for (const row of rows.slice(0, 20)) {
    const changed = row.what.changed ?? [];
    const kinds = [...new Set(changed.map((c) => c.kind))].join(", ");
    const dates = changed.map((c) => c.date).sort();
    box.append(
      note(
        `${new Date(row.noticed_at).toLocaleString(booksLocale())}${row.by_email ? `, ${row.by_email}` : ""}: ` +
          `${changed.length} ${kinds || "change"}${changed.length === 1 ? "" : "s"} dated ${dates[0] ?? ""}${dates.length > 1 ? ` to ${dates[dates.length - 1]}` : ""}` +
          ` (locked to ${row.what.locks?.year ?? row.what.locks?.gst ?? "?"}).`,
      ),
    );
  }
  return box;
}

/**
 * Lines dated up to `day` that are not in the ledger yet: still waiting to be
 * confirmed on Reconcile.
 *
 * Every bank account's, whatever Reconcile is narrowed to: counted through the
 * Reconcile page's own list, a GST lock was saved over lines in the accounts
 * not chosen there, and they were then stuck (F25). For the GST lock, only
 * lines a return could hold: an entity not registered for GST files none.
 */
function unconfirmedThrough(day: string, lock: "gst" | "year" = "year"): number {
  const model = state.ledger.entities ?? emptyEntityModel();
  return state.ledger.transactions.filter(
    (t) =>
      t.date <= day &&
      !isPostedBankLine(t.id) &&
      (lock === "year" || heldByLock({ gst: day as IsoDate }, model, { date: t.date, account: t.account })),
  ).length;
}

/**
 * Offered once a GST return is marked as filed: lock GST up to the end of its
 * period, so nothing can change a return already with the tax office. Asked,
 * not done, and only where the lock is not already that far.
 */
export async function offerGstLock(periodEnd: string): Promise<void> {
  const locks = state.ledger.lockDates ?? {};
  if (locks.gst !== undefined && locks.gst >= periodEnd) return;
  if (!(await mayMoveLocks())) return;
  const open = unconfirmedThrough(periodEnd, "gst");
  if (open > 0) {
    await tellOnPage(
      `Recorded here as filed. To lock GST up to ${periodEnd} as well, confirm the ${open} line${open === 1 ? "" : "s"} ` +
        "still waiting on Reconcile up to that date, then set the GST lock under Lock dates.",
    );
    return;
  }
  if (
    !(await askOnPage(
      `Lock GST up to ${periodEnd} as well? A change that would alter a return up to then is refused. ` +
        "The lock can be moved back later, and that is recorded.",
    ))
  ) {
    return;
  }
  await setLocks({ ...locks, gst: periodEnd as IsoDate });
}

/**
 * Move books onto the Immutable General Ledger: every confirmed posting
 * committed as a numbered journal, checked first to the cent against the
 * books as they are worked out now. Nothing changes when the check finds a
 * difference.
 */
export async function upgradeToPostedLedger(): Promise<{ ok: true; count: number } | { ok: false; diffs: string[] }> {
  const res = migrateBookToPosted(state.ledger, confirmedDerivedJournalsNow());
  if (!res.parityOk) return { ok: false, diffs: res.diffs };
  state.ledger = res.ledger;
  state.persistent = await save(state.ledger);
  const count = Object.keys(res.ledger.posted?.entries ?? {}).length;
  await record("settings", `Upgraded to immutable General Ledger (${count} entries, 0c parity)`, null, { count });
  return { ok: true, count };
}

const UPGRADE_AFTER_RESTORE = "nzosa:upgrade-after-restore";

/** Ask for restored books to be upgraded when they next open, with their own rules loaded. */
export function upgradeAfterRestore(): void {
  try {
    localStorage.setItem(UPGRADE_AFTER_RESTORE, "1");
  } catch {
    // Not remembered: the upgrade stays offered on Actions required.
  }
}

/**
 * Restored or freshly seeded books that came back on the derived ledger,
 * upgraded now that the page has opened with them and their own rules. Said
 * once if the check finds a difference; the upgrade stays offered on Actions
 * required either way.
 */
export async function upgradeRestoredBooks(): Promise<void> {
  // Only books a restore or a seed asked to be upgraded: nothing enters the
  // posted ledger on opening books without that (principle P5). Other books
  // keep the Upgrade button under Lock dates, where a person chooses it.
  let asked = false;
  try {
    asked = localStorage.getItem(UPGRADE_AFTER_RESTORE) === "1";
    localStorage.removeItem(UPGRADE_AFTER_RESTORE);
  } catch {
    asked = false;
  }
  // Books that can only be read cannot be saved upgraded.
  if (!asked || booksReadOnly()) return;
  // An empty persisted GL left from brand-new books before the restore holds
  // nothing of what was restored: drop it so the upgrade runs cleanly.
  const held = state.ledger.posted;
  if (held !== undefined && Object.keys(held.entries).length === 0) {
    const { posted: _empty, ...rest } = state.ledger;
    state.ledger = rest;
  }
  if (isPersistedGl(state.ledger)) return;
  const res = await upgradeToPostedLedger();
  if (!res.ok) {
    await tellOnPage(
      "These books stay on the derived ledger for now: moving them to the Immutable General Ledger " +
        `found ${res.diffs.length} difference${res.diffs.length === 1 ? "" : "s"}.\n\n` +
        res.diffs.slice(0, 5).join("\n") +
        "\n\nNothing was changed. The upgrade stays on Actions required.",
    );
    return;
  }
  redraw(state.page as Parameters<typeof redraw>[0]);
}

/**
 * Books filled from shipped files in one go (the demo, or a copy's own seed):
 * moved to the Immutable General Ledger once loaded, with the parity check.
 * An empty ledger left from the empty books they replaced is not the books'
 * own: it holds none of what was just loaded.
 */
export function postSeededBooks(): void {
  const held = state.ledger.posted;
  if (held !== undefined && Object.keys(held.entries).length === 0) {
    const { posted: _empty, ...rest } = state.ledger;
    state.ledger = rest;
  }
  // Upgraded once everything the books use -- rules, chart, entities -- is
  // loaded: as the page opens, or by the caller once it has drawn them.
  if (!isPersistedGl(state.ledger)) upgradeAfterRestore();
}

export function renderLockDates(): void {
  // On Settings, under its own row's name: lock dates are kept up as the
  // books go, not set once.
  const body = document.getElementById("settings-locks");
  if (body === null) return;
  body.textContent = "";
  const locks = state.ledger.lockDates ?? {};

  body.append(
    note(
      "Finished periods stay as they were finished. " +
        (noSalesTax()
          ? "The year lock keeps everything up to a signed-off year end from changing. "
          : sayTax("The GST lock keeps filed GST returns from changing; the year lock keeps everything " +
            "up to a signed-off year end from changing. ")) +
        "A change that would alter a locked figure is refused, whichever page it comes from.",
    ),
  );

  const lastFiled = state.filed.map((f) => f.periodEnd).sort().pop();
  const fields = document.createElement("div");
  fields.className = "agent-fields";
  const field = (label: string, value: string | undefined, hint: string): HTMLInputElement => {
    const wrap = document.createElement("label");
    wrap.append(label);
    const input = document.createElement("input");
    input.type = "date";
    input.value = value ?? "";
    input.max = today();
    wrap.append(input);
    if (hint !== "") {
      const small = document.createElement("small");
      small.textContent = hint;
      wrap.append(small);
    }
    fields.append(wrap);
    return input;
  };
  const gst = field(
    sayTax("GST locked up to"),
    locks.gst,
    lastFiled === undefined ? "" : sayTax(`Last GST return marked as filed: period to ${lastFiled}.`),
  );
  // No sales tax, no returns to lock.
  if (noSalesTax()) gst.closest("label")!.hidden = true;
  const year = field("Year locked up to", locks.year, "The last day of the last year signed off.");
  body.append(fields);

  const said = document.createElement("p");
  said.className = "feed-said";
  const saveIt = document.createElement("button");
  saveIt.type = "button";
  saveIt.className = "primary";
  saveIt.textContent = "Save lock dates";
  saveIt.disabled = true;
  void mayMoveLocks().then((may) => {
    saveIt.disabled = !may;
    if (!may) said.textContent = "Only an owner or the accountant of these books can move a lock.";
  });
  saveIt.addEventListener("click", () => {
    const next: LockDates = {
      ...(gst.value !== "" ? { gst: gst.value as IsoDate } : {}),
      ...(year.value !== "" ? { year: year.value as IsoDate } : {}),
    };
    // Moving a lock later takes in more of the books: they have to be finished.
    for (const [which, was, now] of [
      ["gst", locks.gst, next.gst],
      ["year", locks.year, next.year],
    ] as const) {
      if (now === undefined || (was !== undefined && now <= was)) continue;
      const open = unconfirmedThrough(now, which);
      if (open > 0) {
        // Nothing was saved, so the boxes go back to the saved dates: left
        // showing the refused ones, the page looked locked.
        gst.value = locks.gst ?? "";
        year.value = locks.year ?? "";
        said.textContent =
          `Not saved: ${open} line${open === 1 ? " is" : "s are"} dated up to ${now} and not yet confirmed on ` +
          "Reconcile. Confirm them first: a locked period cannot hold figures that may still change. ";
        const show = document.createElement("button");
        show.type = "button";
        show.className = "link-button";
        show.textContent = "Show the lines to confirm";
        show.addEventListener("click", () => {
          // Every account, so the lines counted are the lines shown.
          state.reconcileFilter = "todo";
          state.reconcileAccounts = [];
          showPage("reconcile");
        });
        said.append(show);
        return;
      }
    }
    void setLocks(next);
  });
  body.append(saveIt, said);
  body.append(persistedGlPanel());
  body.append(lockedChangesList());
  // Books online: what the server noticed changing in a locked period.
  if (backendKind() === "cloud" && openCloudBookId() !== "") body.append(serverWatch());
}

/**
 * Immutable General Ledger (Option 2): one-click 0-cent parity upgrade for
 * existing derived books, plus explicit posting actions (depreciation, FX
 * revaluation, year-end adjustments) once active.
 */
function persistedGlPanel(): HTMLElement {
  const box = document.createElement("div");
  box.className = "locked-changes";
  box.id = "immutable-ledger";
  const heading = document.createElement("h4");
  heading.textContent = "Immutable General Ledger";
  box.append(heading);

  if (!isPersistedGl(state.ledger) || state.ledger.posted === undefined) {
    box.append(
      note(
        "These books currently derive their General Ledger on the fly. Upgrade to store every confirmed " +
          "posting as an immutable, sequentially numbered journal entry (JNL-0001+) with append-only reversals " +
          "so future settings changes can never shift prior periods.",
      ),
    );
    const upgrade = document.createElement("button");
    upgrade.type = "button";
    upgrade.className = "primary-button";
    upgrade.textContent = "Upgrade to immutable General Ledger";
    const status = document.createElement("p");
    status.className = "note";
    upgrade.addEventListener("click", () => {
      void (async () => {
        const ok = await askOnPage(
          "Upgrade these books to the immutable General Ledger? Existing confirmed postings will be " +
            "committed with a 0-cent parity check across all accounts and GST returns.\n\n" +
            "This can't be undone: going back would lose the ledger's history. Make a backup first if you may want the books as they are now.",
          "Upgrade",
        );
        if (!ok) return;
        const res = await upgradeToPostedLedger();
        if (!res.ok) {
          await tellOnPage(
            `Migration aborted: parity check found ${res.diffs.length} difference(s):\n${res.diffs.slice(0, 10).join("\n")}`,
          );
          return;
        }
        status.textContent = `Upgraded cleanly: ${res.count} entries committed with 0c parity.`;
        redraw("settings");
      })();
    });
    box.append(upgrade, status);
    return box;
  }

  const posted = state.ledger.posted;
  const total = Object.keys(posted.entries).length;
  const revCount = Object.keys(posted.reversals).length;
  const lastSeq = Math.max(0, posted.nextSeq - 1);
  box.append(
    note(
      `Active — ${total} immutable journal entr${total === 1 ? "y" : "ies"} ` +
        (lastSeq > 0 ? `(${formatJournalNumber(1)}–${formatJournalNumber(lastSeq)})` : "") +
        (revCount > 0 ? `, ${revCount} reversal${revCount === 1 ? "" : "s"}` : "") +
        ". Edits in unlocked periods append mirror reversals; locked periods are enforced on client and server.",
    ),
  );

  // What each run would post now, so the buttons are not pressed blind.
  const now = today() as IsoDate;
  const waiting: string[] = [];
  const dep = depreciationWaiting(depreciationAsAt(now));
  if (dep !== null) waiting.push(`${depreciationWaitingSaid(dep, booksMoney)}, in ${dep.count} journal${dep.count === 1 ? "" : "s"}`);
  const fx = fxRevaluationWaiting(now);
  if (fx !== null) waiting.push(`foreign-currency revaluation at ${fx.through}`);
  const ye = yearEndWaiting(now);
  if (ye !== null) waiting.push(`FY${ye.year} year-end adjustments (${ye.count} to post or replace)`);
  box.append(
    note(
      waiting.length === 0
        ? "Nothing waiting: depreciation, revaluations and year-end adjustments due so far are posted."
        : `Not posted yet, so left out of every report: ${waiting.join("; ")}.`,
    ),
  );

  const actions = document.createElement("div");
  actions.style.display = "flex";
  actions.style.flexWrap = "wrap";
  actions.style.gap = "0.5rem";

  const depBtn = document.createElement("button");
  depBtn.type = "button";
  // The same date as Fixed assets says: only month-ends before today are posted.
  depBtn.textContent = dep !== null ? `Post depreciation to ${dep.through}` : "Post depreciation (none waiting)";
  depBtn.addEventListener("click", () => {
    void (async () => {
      const gaps = assetCostsNotPosted(today() as IsoDate);
      if (gaps.length > 0 && !(await askOnPage(costGapQuestion(gaps), "Post anyway", "Cancel"))) return;
      await runAndSay(() => postDepreciationRun(depreciationAsAt(today() as IsoDate)), "depreciation", "No new depreciation to post.");
    })();
  });

  const fxBtn = document.createElement("button");
  fxBtn.type = "button";
  fxBtn.textContent = `Post FX revaluation (${today()})`;
  fxBtn.addEventListener("click", () => {
    void (async () => {
      await runAndSay(() => postFxRevaluationRun(today() as IsoDate), "FX revaluation", "No FX revaluation to post.");
    })();
  });

  // The year the prompt says is waiting, where one is.
  const fy = ye?.year ?? taxYearOf(today() as IsoDate);
  const yeBtn = document.createElement("button");
  yeBtn.type = "button";
  yeBtn.textContent = `Post FY${fy} year-end adjustments`;
  // A year still running has no year end to post: offered, it posted
  // adjustments for a year not yet over.
  if (ye === null && taxYearEnd(fy) >= today()) {
    yeBtn.disabled = true;
    yeBtn.textContent = `No year-end adjustments due: FY${fy} ends ${taxYearEnd(fy)}`;
  }
  yeBtn.addEventListener("click", () => {
    void (async () => {
      await runAndSay(() => postYearEndAdjustmentsRun(fy), `FY${fy} year-end adjustment`, `No year-end adjustments to post for FY${fy}.`);
    })();
  });

  // The posted ledger set beside what these books would post today, account
  // by account: a difference is a change made after posting (which the posted
  // figure rightly keeps), or something not posted yet.
  const checkBtn = document.createElement("button");
  checkBtn.type = "button";
  checkBtn.textContent = "Check against the books";
  const checked = document.createElement("div");
  checkBtn.addEventListener("click", () => {
    checked.textContent = "";
    const differ = postedAgainstBooks();
    if (differ.length === 0) {
      checked.append(note("The posted ledger agrees with the books to the cent, account by account."));
      return;
    }
    checked.append(
      note(
        `${differ.length} account${differ.length === 1 ? " differs" : "s differ"} between the posted ledger and what the books would post today. ` +
          "Usually that is a run not made yet (depreciation, revaluation, year end) or a rule, account or setting changed after posting: " +
          "the posted figure stands, as filed returns and locked years need it to. Saving a record again posts it as it is now.",
      ),
    );
    const table = document.createElement("table");
    table.className = "report-table";
    table.innerHTML = "<thead><tr><th>Account</th><th>Posted</th><th>The books now</th><th>Difference</th></tr></thead>";
    const tbody = document.createElement("tbody");
    for (const row of differ.slice(0, 30)) {
      const tr = document.createElement("tr");
      tr.append(nameCell(row.account));
      for (const cents of [row.posted, row.books, row.books - row.posted]) {
        const td = document.createElement("td");
        td.className = "report-amount";
        td.textContent = booksMoney(cents);
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(tbody);
    checked.append(table);
    if (differ.length > 30) checked.append(note(`And ${differ.length - 30} more.`));
  });

  actions.append(depBtn, fxBtn, yeBtn, checkBtn);
  box.append(actions, checked);
  return box;
}

/**
 * Each account's total in the posted ledger and in what the books would post
 * now (confirmed lines only, as posting takes them), where the two differ.
 * Largest difference first.
 */
function postedAgainstBooks(): { account: string; posted: number; books: number }[] {
  const totals = (journals: readonly PostedJournal[]): Map<string, number> => {
    const out = new Map<string, number>();
    for (const journal of journals) {
      for (const line of journal.lines) {
        const key = `${line.accountCode} ${line.accountName}`.trim();
        out.set(key, (out.get(key) ?? 0) + line.amount);
      }
    }
    return out;
  };
  const posted = totals(postedJournals({ includeProvisional: false }));
  const books = totals(confirmedDerivedJournalsNow());
  const out: { account: string; posted: number; books: number }[] = [];
  for (const account of new Set([...posted.keys(), ...books.keys()])) {
    const p = posted.get(account) ?? 0;
    const b = books.get(account) ?? 0;
    if (p !== b) out.push({ account, posted: p, books: b });
  }
  return out.sort((a, b) => Math.abs(b.books - b.posted) - Math.abs(a.books - a.posted));
}

/**
 * Every change made in a period after it had been locked: the lock moved
 * back, and each change made while it was, with what it moved. An accountant
 * reviewing a signed-off year reads this first.
 */
function lockedChangesList(): HTMLElement {
  const box = document.createElement("div");
  box.className = "locked-changes";
  const list = state.ledger.lockedChanges ?? [];
  const heading = document.createElement("h4");
  heading.textContent = `Changes in locked periods (${list.length})`;
  box.append(heading);
  if (list.length === 0) {
    box.append(note("None. Nothing has been changed in a period after it was locked."));
    return box;
  }
  box.append(
    note(
      "A locked period can only be changed by moving its lock back. Each time that happened is listed, " +
        "with every change made in the period while it was open and the figures it moved.",
    ),
  );
  const table = document.createElement("table");
  table.className = "report-table owner-table";
  const head = document.createElement("thead");
  head.innerHTML = "<tr><th>When</th><th>Who</th><th>What</th><th>Figures moved</th></tr>";
  const tbody = document.createElement("tbody");
  for (const one of [...list].reverse()) {
    const tr = document.createElement("tr");
    tr.append(
      nameCell(new Date(one.at).toLocaleString(booksLocale(), { dateStyle: "medium", timeStyle: "short" })),
      nameCell(one.who),
      nameCell(one.summary),
    );
    const moved = document.createElement("td");
    moved.className = "report-name";
    for (const line of one.moved.slice(0, 12)) {
      const div = document.createElement("div");
      div.textContent = line;
      moved.append(div);
    }
    if (one.moved.length > 12) {
      const more = document.createElement("div");
      more.textContent = `and ${one.moved.length - 12} more`;
      moved.append(more);
    }
    tr.append(moved);
    tbody.append(tr);
  }
  table.append(head, tbody);
  box.append(table);
  return box;
}

/** Standalone printable Lock-Date Exceptions report for the Reports page. */
export function renderLockDateExceptionsReport(body: HTMLElement): void {
  const heading = document.createElement("h3");
  heading.textContent = "Lock-date exceptions";
  body.append(heading);
  const locks = state.ledger.lockDates ?? {};
  const high = state.ledger.lockHighWater ?? {};
  const lockParts = [
    locks.gst ? `${sayTax("GST")} lock: ${locks.gst}` : `${sayTax("GST")} lock: not set`,
    locks.year ? `Year-end lock: ${locks.year}` : "Year-end lock: not set",
    ...(high.gst && high.gst !== locks.gst ? [`Highest ${sayTax("GST")} lock set: ${high.gst}`] : []),
    ...(high.year && high.year !== locks.year ? [`Highest year-end lock set: ${high.year}`] : []),
  ];
  body.append(note(lockParts.join(" · ")));
  body.append(lockedChangesList());
  if (backendKind() === "cloud" && openCloudBookId() !== "") {
    body.append(serverWatch());
  }
}

/** CSV export for the Lock-Date Exceptions report. */
export function lockDateExceptionsCsv(): { text: string; name: string } {
  const list = [...(state.ledger.lockedChanges ?? [])].reverse();
  const rows = [
    ["When", "Who", "What", "Figures moved"],
    ...list.map((one) => [one.at, one.who, one.summary, one.moved.join("; ")]),
  ];
  const text = `${rows.map((r) => r.map((c) => spreadsheetCell(c)).join(",")).join("\r\n")}\r\n`;
  return { text, name: `lock-date-exceptions-${localToday()}.csv` };
}

async function setLocks(next: LockDates): Promise<void> {
  const before = state.ledger.lockDates ?? null;
  const empty = next.gst === undefined && next.year === undefined;
  // How far the books had been finished, kept when a lock is moved back.
  const high = furthestLocks(furthestLocks(state.ledger.lockHighWater, before ?? undefined), next);
  // A lock moved back opens a finished period: that goes on record too.
  const opened: LockedChange[] = [];
  const by = state.who.trim() === "" ? "unattributed" : state.who.trim();
  for (const [name, was, now] of [
    ["GST lock", before?.gst, next.gst],
    ["Year lock", before?.year, next.year],
  ] as const) {
    if (was === undefined || (now !== undefined && now >= was)) continue;
    opened.push({
      at: new Date().toISOString(),
      who: by,
      summary: now === undefined ? `${name} taken off; it was at ${was}` : `${name} moved back from ${was} to ${now}`,
      moved: [],
    });
  }
  const kept = {
    ...state.ledger,
    lockHighWater: high,
    ...(opened.length > 0 ? { lockedChanges: [...(state.ledger.lockedChanges ?? []), ...opened] } : {}),
  };
  if (empty) {
    const { lockDates: _gone, ...rest } = kept;
    state.ledger = rest;
  } else {
    state.ledger = { ...kept, lockDates: next };
  }
  state.persistent = await save(state.ledger);
  const words = (l: LockDates | null): string =>
    l === null || (l.gst === undefined && l.year === undefined)
      ? "none"
      : [l.gst ? `GST to ${l.gst}` : "", l.year ? `year to ${l.year}` : ""].filter((p) => p !== "").join(", ");
  await record("lockDates", `Lock dates: ${words(before)} → ${words(empty ? null : next)}`, before, empty ? null : next);
  redraw("settings");
  redraw("actionsBadge");
}

/**
 * The bank lines that arrived dated in a locked period, each to be brought in
 * dated the first open day, or kept out.
 */
export function renderLockedArrivals(): void {
  const body = document.getElementById("locked-arrivals");
  if (body === null) return;
  body.textContent = "";
  const held = state.ledger.lockedArrivals ?? [];
  if (held.length === 0) return;
  const open = firstOpenDay(state.ledger.lockDates);

  const heading = document.createElement("h4");
  heading.textContent = `Lines dated in a locked period (${held.length})`;
  body.append(heading);
  body.append(
    note(
      "These arrived after their period was locked, so they were kept out of it. Bring one in " +
        `dated ${open ?? "the first open day"}, the first day not locked; leave it out; or move the ` +
        "lock (Settings → Lock dates) to put it in its own period.",
    ),
  );
  const table = document.createElement("table");
  table.className = "report-table owner-table match-table";
  const head = document.createElement("thead");
  head.innerHTML = "<tr><th>Date</th><th>Account</th><th>Payee</th><th>Amount</th><th></th></tr>";
  const tbody = document.createElement("tbody");
  for (const line of held) {
    const tr = document.createElement("tr");
    tr.append(nameCell(line.date), nameCell(bankLabel(line.account)), nameCell(line.otherParty || line.particulars || ""));
    const amount = document.createElement("td");
    amount.className = "report-amount";
    amount.textContent = (line.amount / 100).toLocaleString(booksLocale(), {
      minimumFractionDigits: moneyPlaces(),
      maximumFractionDigits: moneyPlaces(),
    });
    tr.append(amount);
    const actions = document.createElement("td");
    actions.className = "report-amount";
    if (open !== undefined) {
      const bring = document.createElement("button");
      bring.type = "button";
      bring.textContent = `Bring in, dated ${open}`;
      bring.addEventListener("click", () => void decide(line, open));
      actions.append(bring, " ");
    }
    const leave = document.createElement("button");
    leave.type = "button";
    leave.className = "link-button";
    leave.textContent = "Leave out";
    leave.addEventListener("click", () => void decide(line, undefined));
    actions.append(leave);
    tr.append(actions);
    tbody.append(tr);
  }
  table.append(head, tbody);
  body.append(table);
}

async function decide(line: Transaction, dated: IsoDate | undefined): Promise<void> {
  const lockedArrivals = (state.ledger.lockedArrivals ?? []).filter((t) => t.id !== line.id);
  state.ledger = { ...state.ledger, lockedArrivals };
  if (dated === undefined) {
    // Remembered as removed, so the next fetch does not hold it again.
    const removed = new Set(state.ledger.removedDuplicates ?? []);
    removed.add(line.id);
    state.ledger = { ...state.ledger, removedDuplicates: [...removed] };
    state.persistent = await save(state.ledger);
  } else {
    await addTransactions(
      [{ ...line, date: dated, extras: { ...(line.extras ?? {}), bankDate: line.date } }],
      { importer: line.source?.importer ?? "bank", file: "dated after a locked period", problems: [] },
    );
  }
  renderLockedArrivals();
  redraw("actionsBadge");
}

/**
 * Run one of the explicit posting runs and say what it did: how many entries
 * it posted, how many it left because their period is locked, or why it could
 * not run. Before, a refusal left the button doing nothing at all.
 */
async function runAndSay(run: () => Promise<PostingRunResult>, what: string, none: string): Promise<void> {
  try {
    const { posted, locked } = await run();
    const said = posted > 0 ? `Posted ${posted} ${what} entr${posted === 1 ? "y" : "ies"}.` : none;
    const held = locked > 0 ? ` ${locked} in a locked period ${locked === 1 ? "was" : "were"} left as ${locked === 1 ? "it was" : "they were"}: move the lock date first to post ${locked === 1 ? "it" : "them"}.` : "";
    await tellOnPage(said + held);
  } catch (error) {
    await tellOnPage(`Could not post ${what}: ${error instanceof Error ? error.message : String(error)}`);
  }
  redraw("settings");
}
