import { redraw } from "../app.js";
import { persistRules, recomputeVariance, reclassify, record } from "../books.js";
import { KIND_LABELS, MAX_EVENTS, canReverse, isCreditNoteLinks, isGlUpgrade, movableBooks, reverse, reverseRule } from "../events.js";
import type { DepositHeld, LedgerEvent } from "../events.js";
import type { RuleFileShape } from "../rules-ui.js";
import { $, state } from "../state.js";
import { save } from "../store.js";
import { askOnPage, note, tellOnPage, download } from "../ui.js";
import { currentSession } from "../cloud.js";
import { postingAuthor } from "../posted-gl.js";
import type { Account, Attachment, Invoice, RuleSet } from "@nzosa/core";
import { depositUses, isPosted, PostedLedgerError, spreadsheetCell } from "@nzosa/core";
import { voidDocument } from "./invoices.js";
import { deleteFile } from "../files.js";
import { accountInUse, renameAccountBack } from "./entities.js";
import { postedJournals } from "../books.js";
import { daysWork, formatAmount, localDay, moveStillHolds, sourceIdsOf, transactionIdsIn, localStamp } from "@nzosa/core";
import type { MoveSnapshot } from "@nzosa/core";
import type { PostedJournal } from "@nzosa/core";
import { amountCell, nameCell } from "../ui.js";
import { applyModules } from "../modules.js";
import { booksLocale, booksMoney } from "../country.js";

/**
 * Every change, and the ability to take one back.
 *
 * Books somebody else can check are books that say who changed what and when.
 * Each entry holds the state before and after, so undoing is replacing the
 * after with the before rather than guessing at an inverse -- there is no
 * arithmetic to get wrong, and undoing a bulk acceptance of two hundred
 * codings is the same operation as undoing one.
 */

/** Put one change back, ledger or rules depending on what it touched. */
export async function undo(event: LedgerEvent): Promise<void> {
  const allowed = canReverse(state.events, event);
  if (!allowed.ok) {
    await tellOnPage(allowed.why);
    return;
  }
  // Undoing a document or a journal posts to the ledger (or reverses what was
  // posted), so it is asked once; the smaller undos happen at once as before.
  if (
    (event.kind === "manualJournal" || (event.kind === "invoice" && !isCreditNoteLinks(event)) || event.kind === "openingBalance" || event.kind === "disposal" || event.kind === "postingRun") &&
    !(await askOnPage(`Undo this change?

${event.summary}

This changes what is posted to the ledger.`, "Undo it", "Cancel"))
  ) {
    return;
  }
  // Undoing a coding puts the line back on Reconcile, and a confirmed line's
  // posting is reversed in the ledger: one click on a batch appended dozens of
  // reversals. Said what it does, and asked.
  if (
    (event.kind === "coding" || event.kind === "codingBatch" || event.kind === "split" || event.kind === "transferBatch") &&
    !(await askOnPage(`Undo this change?

${event.summary}

The ${event.kind === "codingBatch" || event.kind === "transferBatch" ? "lines go" : "line goes"} back to how ${event.kind === "codingBatch" || event.kind === "transferBatch" ? "they were" : "it was"} before, and back on Reconcile to confirm again. Anything this posted to the ledger is reversed by a new entry beside it; nothing is deleted, and you can code ${event.kind === "codingBatch" || event.kind === "transferBatch" ? "them" : "it"} again at any time.`, "Undo it", "Cancel"))
  ) {
    return;
  }
  // Moved lines come back only while each is as the move left it: a line
  // coded again since would lose that later coding.
  if (event.kind === "reclassify" && !moveStillHolds(movableBooks(state.ledger), event.after as MoveSnapshot)) {
    await tellOnPage("Some of these lines have been changed again since they were moved. Undo those changes first, or move the lines back on Entities & accounts.");
    return;
  }

  // A file removed was deleted with it: undoing would list a file that is not
  // there. Undoing an attach takes the file away again, bytes and all.
  if (event.kind === "attachments") {
    const now = new Set((state.ledger.attachments ?? []).map((a) => a.id));
    const before = (event.before ?? []) as Attachment[];
    const after = (event.after ?? []) as Attachment[];
    if (before.some((a) => !after.some((b) => b.id === a.id))) {
      await tellOnPage("A removed file was deleted with it and cannot be brought back. Attach it again.");
      return;
    }
    const added = after.filter((a) => !before.some((b) => b.id === a.id) && now.has(a.id));
    state.ledger = { ...state.ledger, attachments: (state.ledger.attachments ?? []).filter((a) => !added.some((b) => b.id === a.id)) };
    state.persistent = await save(state.ledger);
    for (const a of added) await deleteFile(a.id);
    await markUndone(event);
    redraw("history");
    return;
  }

  // An invoice or bill put into the books -- made approved, or approved from a
  // draft -- is not taken back out of existence by undoing that: it is voided,
  // as the Void button does, so it stays listed and the numbers keep no gap.
  if (event.kind === "invoice" && postedBy(event)) {
    const made = event.after as Invoice;
    const now = (state.ledger.invoices ?? []).find((i) => i.kind === made.kind && i.number === made.number);
    if (now !== undefined && isPosted(now)) {
      if (!(await voidDocument(now, { ask: true, why: "undone from History" }))) return;
    }
    await markUndone(event);
    reclassify();
    redraw("history");
    return;
  }

  if (event.kind === "invoiceBatch" && Array.isArray(event.after)) {
    const made = event.after as Invoice[];
    const posted = made
      .map((m) => (state.ledger.invoices ?? []).find((i) => i.kind === m.kind && i.number === m.number))
      .filter((i): i is Invoice => i !== undefined && isPosted(i));
    for (const one of posted) {
      if (!(await voidDocument(one, { ask: true, why: "undone from History" }))) return;
    }
    await markUndone(event);
    reclassify();
    redraw("history");
    return;
  }

  // A rename is undone by renaming back, which carries its codings, rules,
  // journals and documents with it; the chart row alone would orphan them.
  if (event.kind === "chart" && / renamed to /.test(event.summary) && event.before !== null && event.after !== null && event.after !== undefined) {
    if (!(await renameAccountBack(event.after as Account, event.before as Account))) {
      await tellOnPage("That account has been changed again since. Rename it on Entities & accounts instead.");
      return;
    }
    await markUndone(event);
    redraw("history");
    return;
  }

  // An account added is not taken back out while something uses it: a
  // posting, coding, document or payment would be left naming an account the
  // chart no longer has.
  if (event.kind === "chart" && (event.before === null || event.before === undefined) && event.after !== null && event.after !== undefined) {
    const added = (Array.isArray(event.after) ? event.after : [event.after]).filter(
      (a): a is Account => typeof a === "object" && a !== null && typeof (a as Account).name === "string",
    );
    const busy = added.filter((x) => state.chart.some((a) => a.code === x.code && a.name === x.name) && accountInUse(x));
    if (busy.length > 0) {
      const names = busy.map((x) => `${x.code} ${x.name}`.trim()).join(", ");
      // A voided document counts: undoing its void would post to the account again.
      const one = busy.length === 1;
      await tellOnPage(
        `${names} ${one ? "is" : "are"} still used in these books: by a posting, coding, rule or document, a voided one included. ` +
          `Make ${one ? "it" : "them"} inactive on Entities & accounts instead.`,
      );
      return;
    }
  }

  // A deposit recorded is not undone while an invoice is paid from it: the
  // payment would be left drawing on a deposit that is gone.
  if (event.kind === "deposit") {
    const made = (event.after as DepositHeld | null)?.prepayment ?? null;
    const was = (event.before as DepositHeld | null)?.prepayment ?? null;
    if (made !== null && was === null && depositUses(made, state.ledger.invoices ?? []).length > 0) {
      await tellOnPage("That deposit has been used on an invoice. Take it off the invoice on Invoices first.");
      return;
    }
  }

  // Accounts taken out together, with the GST treatments that went with them.
  if (event.kind === "chartRemoved") {
    const held = event.before as { treatments?: Record<string, unknown> } | null;
    const treatments = held !== null && !Array.isArray(held) ? (held.treatments ?? {}) : {};
    if (Object.keys(treatments).length > 0) {
      const file = (state.rules ?? {}) as RuleFileShape;
      state.rules = { ...file, codeTreatments: { ...(file.codeTreatments ?? {}), ...treatments } } as RuleSet;
      await persistRules();
    }
  }

  if (event.kind === "rule" || event.kind === "codeTreatment") {
    const file = state.rules as RuleFileShape | undefined;
    if (!file) return;
    state.rules = reverseRule(file, event) as RuleSet;
    await persistRules();
  } else {
    try {
      state.ledger = reverse(state.ledger, event, postingAuthor());
    } catch (error) {
      // A posting run's entries in a locked period: refused, nothing changed.
      if (!(error instanceof PostedLedgerError)) throw error;
      await tellOnPage(`Not undone: ${error.message}`);
      return;
    }
    state.chart = state.ledger.chart ?? [];
    state.filed = state.ledger.filedReturns ?? [];
    state.persistent = await save(state.ledger);
    if (event.kind === "filedReturn") recomputeVariance();
  }

  await markUndone(event);
  reclassify();
  // An undone module choice, or an entity, can change what the menu offers.
  applyModules();
  redraw("history");
}

/**
 * Mark an event undone, and say so in History as an event of its own: who
 * pressed Undo, and when. The original row keeps its "undone" mark.
 */
async function markUndone(event: LedgerEvent): Promise<void> {
  state.events = state.events.map((e) => (e.id === event.id ? { ...e, reverted: true } : e));
  await record("undo", `Undid: ${event.summary}`, null, { undid: event.id, kind: event.kind, target: event.targetId ?? null });
}

/** Whether an invoice event is the one that put a document into the books. */
function postedBy(event: LedgerEvent): boolean {
  const after = event.after as Invoice | null | undefined;
  const before = event.before as Invoice | null | undefined;
  if (after === null || after === undefined || typeof after !== "object" || !("number" in after) || !("status" in after)) return false;
  if (!isPosted(after)) return false;
  return before === null || before === undefined || (typeof before === "object" && "status" in before && !isPosted(before));
}

export function renderHistory(): void {
  const body = $("history-body");
  body.textContent = "";
  const whoInput = $<HTMLInputElement>("who");
  const signedInEmail = currentSession()?.email ?? "";
  whoInput.value = state.who;
  if (signedInEmail !== "") whoInput.placeholder = signedInEmail;

  const kindSelect = $<HTMLSelectElement>("history-kind");
  kindSelect.setAttribute("aria-label", "Kind of change");
  const chosen = kindSelect.value;
  const kinds = [...new Set(state.events.map(kindOf))];
  kindSelect.textContent = "";
  const all = document.createElement("option");
  all.value = "";
  all.textContent = "Everything";
  kindSelect.append(all);
  for (const kind of kinds) {
    const option = document.createElement("option");
    option.value = kind;
    option.textContent = labelOf(kind);
    option.selected = kind === chosen;
    kindSelect.append(option);
  }

  todaySection(body);

  if (state.events.length === 0) {
    body.append(
      note(
        "Nothing recorded yet. Every change is recorded here with your name and can be undone.",
      ),
    );
    return;
  }

  const shown = state.events.filter((e) => chosen === "" || kindOf(e) === chosen);
  // Say what the log costs. A deep history is only a good idea while it stays
  // small, and the number is the thing that tells you whether it has.
  const bytes = new Blob([JSON.stringify(state.events)]).size;
  const size =
    bytes > 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
  body.append(
    note(
      `${shown.length} of ${state.events.length} changes, ${size}. ` +
        `The last ${MAX_EVENTS.toLocaleString(booksLocale())} are kept; older ones fall off.`,
    ),
  );

  const exportBtn = document.createElement("button");
  exportBtn.type = "button";
  exportBtn.className = "small";
  exportBtn.style.marginBottom = "10px";
  exportBtn.textContent = "Download history (CSV)";
  exportBtn.addEventListener("click", () => {
    const headRow = ["When", "Who", "Category", "Change", "Reverted"];
    const rows = shown.map((ev) => [
      localStamp(ev.at),
      ev.who,
      labelOf(kindOf(ev)),
      ev.summary,
      ev.reverted === true ? "Yes" : "No",
    ]);
    const csv = [headRow, ...rows].map((r) => r.map(spreadsheetCell).join(",")).join("\r\n") + "\r\n";
    download(csv, `audit-history-${localDay(new Date().toISOString())}.csv`, "text/csv");
  });
  body.append(exportBtn);

  const table = document.createElement("table");
  table.className = "report-table owner-table";
  const head = document.createElement("thead");
  head.innerHTML = "<tr><th>When</th><th>Who</th><th>What</th><th>Change</th><th></th></tr>";
  const tbody = document.createElement("tbody");

  for (const event of shown) {
    const tr = document.createElement("tr");
    if (event.reverted === true) tr.className = "event-reverted";
    const when = localStamp(event.at);
    for (const [text, cls] of [
      [when, "report-name"],
      // Nobody's name typed in "You are": said as such, not as a code word.
      [event.who === "unattributed" ? "(no name given)" : event.who, "report-name"],
      [labelOf(kindOf(event)), "report-name"],
      [event.summary, "report-name"],
    ] as const) {
      const td = document.createElement("td");
      td.textContent = text;
      td.className = cls;
      tr.append(td);
    }

    const actions = document.createElement("td");
    actions.className = "report-amount";
    const allowed = canReverse(state.events, event);
    if (event.reverted === true) {
      const label = document.createElement("span");
      label.className = "event-undone";
      label.textContent = "undone";
      actions.append(label);
    } else {
      if (allowed.ok) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = "Undo";
        button.addEventListener("click", () => void undo(event));
        actions.append(button);
      } else {
        // Why it cannot be undone, on the row itself: a disabled "Undo" with
        // the reason only in a tooltip reads as if it could be pressed, and
        // keyboard and touch users never see the tooltip.
        const blocked = document.createElement("span");
        blocked.className = "event-undone";
        blocked.textContent = event.kind === "restore" || event.kind === "undo" || isGlUpgrade(event) ? "Can't be undone" : "Undo the later change first";
        blocked.title = allowed.why;
        actions.append(blocked);
      }
    }
    tr.append(actions);
    tbody.append(tr);
  }

  table.append(head, tbody);
  body.append(table);
}

/** Filtering the change log by what kind of change it was. */
/**
 * What a change is, as History lists it: a bill is kept as an invoice of the
 * purchase kind, and said as a bill, with a filter of its own.
 */
function kindOf(event: { kind: string; before?: unknown; after?: unknown }): string {
  if (event.kind !== "invoice") return event.kind;
  if (isCreditNoteLinks(event as LedgerEvent)) return "creditNoteLinks";
  const items = [event.before, event.after].flatMap((v) => (Array.isArray(v) ? v : v === null || v === undefined ? [] : [v]));
  return items.length > 0 && items.every((i) => (i as { kind?: string } | null)?.kind === "purchase") ? "bill" : "invoice";
}

function labelOf(kind: string): string {
  return kind === "bill" ? "Bill" : (KIND_LABELS as Record<string, string>)[kind] ?? kind;
}

export function wireHistory(): void {
  $<HTMLSelectElement>("history-kind").addEventListener("change", () => redraw("history"));
}

/**
 * What today's decisions did to the accounts.
 *
 * The log below records changes -- a code replaced, a transfer paired -- and a
 * change is not an answer to "what have I done to the books today". That
 * answer is the journals: the debits and credits those decisions caused, which
 * are what the reports are built from and what an accountant would ask to see.
 *
 * Shown at the top and only when there is something, because on a day nobody
 * has coded anything an empty panel is noise.
 */
function todaySection(body: HTMLElement): void {
  const today = localDay(new Date().toISOString(), -new Date().getTimezoneOffset());
  const work = daysWork({
    events: state.events,
    transactions: state.ledger.transactions,
    // Only what is posted: an unconfirmed line's live preview is not
    // something today's decisions posted.
    journals: postedJournals({ includeProvisional: false }),
    on: today,
    offsetMinutes: -new Date().getTimezoneOffset(),
    transfers: state.ledger.transfers ?? {},
  });
  if (!state.events.some((e) => localDay(e.at, -new Date().getTimezoneOffset()) === today)) return;

  // Folded by default: the change log below is what this page is opened for,
  // and a day's journals in full pushed it off the screen. The summary stays
  // visible, so the day's totals -- and any fault in them -- are still seen.
  const fold = document.createElement("details");
  fold.className = "history-today";
  const heading = document.createElement("summary");
  const title = document.createElement("strong");
  title.textContent = "Today: ";
  heading.append(title);
  fold.append(heading);
  body.append(fold);

  // Counted from the posted ledger itself: what was committed today, each
  // reversal included, so the figure cannot lag behind the change that made
  // it or count only some kinds of change. Every change listed below counts.
  const offsetMinutes = -new Date().getTimezoneOffset();
  const changes = state.events.filter((e) => localDay(e.at, offsetMinutes) === today).length;
  const postedToday = Object.values(state.ledger.posted?.entries ?? {}).filter(
    (e) => localDay(e.postedAt, offsetMinutes) === today,
  );
  const reversals = postedToday.filter((e) => e.reversesId !== undefined).length;
  let debits = 0;
  let credits = 0;
  for (const entry of postedToday) {
    for (const line of entry.lines) {
      if (line.amount > 0) debits += line.amount;
      else credits -= line.amount;
    }
  }
  heading.append(
    document.createTextNode(
      `${changes} change${changes === 1 ? "" : "s"} today` +
        (postedToday.length === 0
          ? ", posting nothing to the ledger."
          : `, posting ${postedToday.length} journal${postedToday.length === 1 ? "" : "s"}` +
            (reversals > 0 ? ` (${reversals} of them reversal${reversals === 1 ? "" : "s"})` : "") +
            `: ${booksMoney(debits)} of debits and ${booksMoney(credits)} of credits.`) +
        (debits !== credits ? " These should agree; report this as a fault." : "") +
        (work.missing.length > 0
          ? ` ${work.missing.length} decision${work.missing.length === 1 ? " names a line" : "s name lines"}` +
            " no longer in the books, usually because they were cleared and reloaded."
          : ""),
    ),
  );

  const table = document.createElement("table");
  table.className = "report-table owner-table match-table";
  const head = document.createElement("thead");
  head.innerHTML =
    "<tr><th>Date</th><th>Bank line</th><th>Amount</th><th>Posted to</th><th>Debit</th><th>Credit</th></tr>";
  const tbody = document.createElement("tbody");

  // A journal can belong to two lines at once: a transfer posts once for the
  // pair, and showing it against both legs would double what the day appears
  // to have posted. So it is listed against the first leg that claims it.
  const byTransaction = new Map<string, PostedJournal[]>();
  const claimed = new Set<PostedJournal>();
  for (const transaction of work.transactions) {
    for (const journal of work.journals) {
      if (claimed.has(journal)) continue;
      if (!sourceIdsOf(journal.transactionId).includes(transaction.id)) continue;
      claimed.add(journal);
      const held = byTransaction.get(transaction.id);
      if (held) held.push(journal);
      else byTransaction.set(transaction.id, [journal]);
    }
  }

  // Most recently decided first, like the change log below: the work's lines
  // come in bank-date order, and the one just done was far down the list.
  const decidedAt = new Map<string, string>();
  for (const event of work.events) {
    for (const id of transactionIdsIn(event)) {
      if (!decidedAt.has(id) || event.at > (decidedAt.get(id) ?? "")) decidedAt.set(id, event.at);
    }
  }
  const newestFirst = [...work.transactions].sort(
    (a, b) =>
      (decidedAt.get(b.id) ?? "").localeCompare(decidedAt.get(a.id) ?? "") ||
      b.date.localeCompare(a.date) ||
      a.id.localeCompare(b.id),
  );

  for (const transaction of newestFirst) {
    const journals = byTransaction.get(transaction.id) ?? [];
    const rows = journals.flatMap((j) => j.lines);
    // A line with no journal of its own is worth seeing rather than hiding. A
    // transfer posts once for the pair, so one leg is explained by the other
    // and says so; anything else means a decision was made and nothing
    // posted, which is a fault worth noticing.
    if (rows.length === 0) {
      const tr = document.createElement("tr");
      tr.append(nameCell(transaction.date));
      tr.append(nameCell(transaction.otherParty || transaction.particulars || ""));
      tr.append(amountCell(formatAmount(transaction.amount)));
      const pairHasIt = work.journals.some((j) =>
        sourceIdsOf(j.transactionId).includes(transaction.id),
      );
      tr.append(
        nameCell(
          pairHasIt || work.postedWithPair.has(transaction.id)
            ? "posted once, shown against the other leg of this transfer"
            : "nothing posted",
        ),
      );
      tr.append(amountCell(""));
      tr.append(amountCell(""));
      tbody.append(tr);
      continue;
    }
    rows.forEach((line, index) => {
      const tr = document.createElement("tr");
      tr.append(nameCell(index === 0 ? transaction.date : ""));
      tr.append(nameCell(index === 0 ? transaction.otherParty || transaction.particulars || "" : ""));
      tr.append(amountCell(index === 0 ? formatAmount(transaction.amount) : ""));
      tr.append(nameCell(`${line.accountCode} ${line.accountName}`.trim()));
      tr.append(amountCell(line.amount > 0 ? formatAmount(line.amount) : ""));
      tr.append(amountCell(line.amount < 0 ? formatAmount(-line.amount) : ""));
      tbody.append(tr);
    });
  }

  // Invoices and manual journals: no bank line behind them, so listed by
  // their own date and narration. Also include any postedToday entries (such as
  // manual journals and audit reversals) that were not part of bank codings.
  const shownRefs = new Set<string>([...claimed].map((j) => j.transactionId));
  for (const journal of work.journals.filter((j) => !claimed.has(j))) {
    shownRefs.add(journal.transactionId);
    journal.lines.forEach((line, index) => {
      const tr = document.createElement("tr");
      tr.append(nameCell(index === 0 ? journal.date : ""));
      tr.append(nameCell(index === 0 ? journal.narration ?? journal.transactionId : ""));
      tr.append(amountCell(""));
      tr.append(nameCell(`${line.accountCode} ${line.accountName}`.trim()));
      tr.append(amountCell(line.amount > 0 ? formatAmount(line.amount) : ""));
      tr.append(amountCell(line.amount < 0 ? formatAmount(-line.amount) : ""));
      tbody.append(tr);
    });
  }
  for (const entry of postedToday) {
    if (entry.sourceRef !== undefined && shownRefs.has(entry.sourceRef)) continue;
    entry.lines.forEach((line, index) => {
      const tr = document.createElement("tr");
      tr.append(nameCell(index === 0 ? entry.date : ""));
      tr.append(nameCell(index === 0 ? entry.narration ?? (entry.reversesId ? "Reversal" : entry.sourceRef ?? "Journal") : ""));
      tr.append(amountCell(""));
      tr.append(nameCell(`${line.accountCode} ${line.accountName}`.trim()));
      tr.append(amountCell(line.amount > 0 ? formatAmount(line.amount) : ""));
      tr.append(amountCell(line.amount < 0 ? formatAmount(-line.amount) : ""));
      tbody.append(tr);
    });
  }

  if (tbody.children.length > 0) {
    table.append(head, tbody);
    fold.append(table);
  }
}