import { importFile, planXeroAsBank } from "@nzosa/core";
import type { IsoDate, Transaction, XeroAccountPlan } from "@nzosa/core";
import { asCsvText, bankLabel } from "../books.js";
import { booksCurrency } from "../country.js";
import { addTransactions } from "../daily/bank-import.js";
import { openReport } from "../menu.js";
import { state } from "../state.js";
import { askOnPage, note, tellOnPage } from "../ui.js";
import { fileAccountHere } from "./coding-reconciliation.js";
import { booksKey, chosenStartDate } from "./onboarding-state.js";
import { keepExport, keptExports } from "./xero-export-store.js";
import type { KeptExport } from "./xero-export-store.js";

/**
 * Start here's choice, account by account, of Xero's lines for the bank's.
 *
 * The usual way over is the bank's own lines with Xero's coding lined up
 * against them, which is what proves Xero had everything. Where there is no
 * bank file for an account, or the bank file starts after the books do, the
 * person can say Xero's record of the account is the statement: its Account
 * Transactions export is read as bank lines (the `xero-bank` importer, the
 * same read Bank import gives it), up to the day before the first bank line
 * the account holds. Coding reconciliation then finds each one agreeing with
 * Xero, and accepting them all codes them as Xero did -- splits and invoice
 * payments included -- with the person's press, not this step's.
 *
 * Only safe where everything was reconciled in Xero first: an Account
 * Transactions export holds only what Xero reconciled, and a statement line
 * still waiting in Xero's Reconcile screen is in no export at all. Said
 * before the files are exported (the files step, setup-wizard), and asked
 * again when lines are taken, not as a paragraph here.
 */

/**
 * The exports read here: those kept in this browser when the coded history
 * was loaded, or one picked here. Planned again on every draw, so a bank file
 * imported since moves where Xero's lines stop.
 */
let chosen: KeptExport[] | null = null;
/** Which books the kept exports were looked for, so another set's are not shown. */
let lookedFor = "";
/** A look in this browser's store is under way. */
let looking = false;

const SAID_DATE = (iso: string): string =>
  iso === "" ? "" : new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-NZ", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** The chosen exports read as bank lines, kept while they stay chosen: reading a year's export is not free. */
let read: { from: KeptExport[]; lines: Transaction[] } | null = null;

function plans(): XeroAccountPlan[] {
  if (chosen === null) return [];
  if (read?.from !== chosen) {
    read = {
      from: chosen,
      lines: chosen.flatMap(
        (one) =>
          importFile(one.text, {
            file: one.file,
            importer: "xero-bank",
            defaultCurrency: booksCurrency(),
            dayFirst: true,
          }).transactions,
      ),
    };
  }
  const fileLines = read.lines;
  const start = (chosenStartDate() ?? state.ledger.openingBalances?.asAt) as IsoDate | undefined;
  return planXeroAsBank({
    fileLines,
    held: state.ledger.transactions,
    accountFor: (xeroName, own) => {
      const here = fileAccountHere(xeroName);
      return here.kind === "here" ? here.account : own;
    },
    ...(start !== undefined ? { booksStart: start } : {}),
  });
}

/** Accounts here holding lines taken from Xero, with how many. */
export function accountsTakenFromXero(): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of state.ledger.transactions) {
    if (t.source.importer === "xero-bank") out.set(t.account, (out.get(t.account) ?? 0) + 1);
  }
  return out;
}

/**
 * Lines taken from Xero on days a bank file came to cover afterwards: a bank
 * file imported later that starts earlier than the cut-off did. Said, not
 * undone here: the bank import's duplicate check holds the matching copies
 * for review, and removing a line that is already coded is that page's to do.
 */
export function overlapWithBank(): { account: string; from: IsoDate; lines: number }[] {
  const firstBank = new Map<string, IsoDate>();
  for (const t of state.ledger.transactions) {
    if (t.source.importer === "xero-bank") continue;
    const was = firstBank.get(t.account);
    if (was === undefined || t.date < was) firstBank.set(t.account, t.date);
  }
  const over = new Map<string, number>();
  for (const t of state.ledger.transactions) {
    if (t.source.importer !== "xero-bank") continue;
    const from = firstBank.get(t.account);
    if (from !== undefined && t.date >= from) over.set(t.account, (over.get(t.account) ?? 0) + 1);
  }
  return [...over].map(([account, lines]) => ({ account, from: firstBank.get(account) as IsoDate, lines }));
}

/**
 * Lines Xero has before the cut-off that are already in OsaBooks, dated a day
 * apart (Stripe's days differ between the two), said with how each was known.
 */
function alreadyHereSaid(plan: XeroAccountPlan): string {
  if (plan.alreadyHere.length === 0) return "";
  const shown = plan.alreadyHere
    .map((m) => `${SAID_DATE(m.line.date)} ${m.line.otherParty || m.line.particulars} ${(m.line.amount / 100).toFixed(2)}: ${m.why}`)
    .join("; ");
  const n = plan.alreadyHere.length;
  return `. ${n} line${n === 1 ? " is" : "s are"} already in OsaBooks, where Stripe dates them up to a day later, so not taken (${shown})`;
}

/**
 * Xero's export is known and no account has anything left to take: every
 * line it has is in the books' years only where a bank file or feed already
 * covers the day. Without the export it cannot be known, so false.
 */
export function nothingLeftToTake(redraw: () => void): boolean {
  lookForKept(redraw);
  if (chosen === null) return false;
  try {
    const found = plans();
    return found.length > 0 && found.every((plan) => plan.take.length === 0);
  } catch {
    return false;
  }
}

/**
 * The exports kept when the coded history was loaded: looked for on each
 * draw until found, since the coded history can be loaded after this step
 * was first drawn. Found, the step is drawn again from them; nothing found
 * draws nothing again, so this cannot go round.
 */
function lookForKept(redraw: () => void): void {
  if (lookedFor !== booksKey()) {
    lookedFor = booksKey();
    chosen = null;
  }
  if (chosen === null && !looking) {
    looking = true;
    const books = booksKey();
    void keptExports()
      .then((kept) => {
        if (kept.length === 0 || chosen !== null || books !== booksKey()) return;
        chosen = kept;
        redraw();
      })
      .finally(() => {
        looking = false;
      });
  }
}

export function xeroAsBankContent(redraw: () => void): HTMLElement {
  lookForKept(redraw);
  const wrap = document.createElement("div");
  wrap.className = "xero-as-bank";
  wrap.append(
    note(
      "Usually each account's bank lines are imported and Xero's coding is checked against them, which shows Xero " +
        "had everything. For an account with no bank file (a credit card, an account since closed), or where the bank " +
        "file starts after the books do, Xero's lines can stand in for the bank's: from the books' start to the day " +
        "before the account's first bank line, so no day is counted twice.",
    ),
  );

  const pick = document.createElement("label");
  pick.className = "file-pick";
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".csv,.xlsx";
  pick.append(
    document.createTextNode(
      chosen !== null
        ? `Read from ${chosen.map((k) => k.file).join(", ")}, kept in this browser when the coded history was loaded. A newer export instead: `
        : "Xero's Account Transactions export (the one loaded for the coded history): ",
    ),
    input,
  );
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (file === undefined) return;
    const text = await asCsvText(file.name, new Uint8Array(await file.arrayBuffer()));
    chosen = [{ file: file.name, text }];
    let read: XeroAccountPlan[] = [];
    try {
      read = plans();
    } catch (error) {
      chosen = null;
      await tellOnPage(`That file could not be read as Xero's Account Transactions: ${(error as Error).message}`);
    }
    if (chosen !== null && read.length === 0) {
      chosen = null;
      await tellOnPage("That file has no bank account rows. Export Account Transactions with all columns and grouping None.");
    }
    if (chosen !== null) await keepExport({ file: file.name, text });
    redraw();
  });
  wrap.append(pick);

  const taken = accountsTakenFromXero();
  if (taken.size > 0) {
    wrap.append(
      note(
        "Taken from Xero so far: " +
          [...taken.entries()].map(([account, count]) => `${bankLabel(account)}, ${count} line${count === 1 ? "" : "s"}`).join("; ") +
          ".",
      ),
    );
  }

  const overlap = overlapWithBank();
  if (overlap.length > 0) {
    const said = document.createElement("p");
    said.className = "journal-out";
    said.textContent =
      "A bank file now covers days already taken from Xero, so those days are in the books twice: " +
      overlap
        .map((o) => `${bankLabel(o.account)}, ${o.lines} line${o.lines === 1 ? "" : "s"} from Xero on or after ${SAID_DATE(o.from)}`)
        .join("; ") +
      ". Bank import's Differences & review holds the bank's copies that matched as duplicates: keep one copy of each " +
      "day, and remove any Xero line left on a day the bank file has.";
    wrap.append(said);
  }

  if (chosen === null) return wrap;
  const found = plans();
  const table = document.createElement("table");
  table.className = "report-table owner-table";
  table.innerHTML =
    "<thead><tr><th></th><th>Account in Xero</th><th>Lines in Xero</th><th>Bank lines already in OsaBooks</th><th>Would take from Xero</th></tr></thead>";
  const body = document.createElement("tbody");
  const ticks = new Map<XeroAccountPlan, HTMLInputElement>();
  for (const plan of found) {
    const tr = document.createElement("tr");
    const tickCell = document.createElement("td");
    const tick = document.createElement("input");
    tick.type = "checkbox";
    tick.disabled = plan.take.length === 0;
    tick.setAttribute("aria-label", `Take ${plan.xeroName} from Xero`);
    ticks.set(plan, tick);
    tickCell.append(tick);
    const cells = [
      plan.xeroName,
      `${plan.inFile}, ${SAID_DATE(plan.first)} to ${SAID_DATE(plan.last)}`,
      plan.bankFrom === "" ? "none" : `from ${SAID_DATE(plan.bankFrom)}`,
      (plan.take.length === 0
        ? plan.alreadyHere.length > 0
          ? "nothing"
          : plan.bankFrom !== ""
            ? "nothing: the bank's lines cover it"
            : "nothing in the books' years"
        : `${plan.take.length} line${plan.take.length === 1 ? "" : "s"}, ${SAID_DATE(plan.take[0]?.date ?? "")} to ` +
          `${SAID_DATE(plan.take[plan.take.length - 1]?.date ?? "")}` +
          (plan.bankFrom !== "" ? " (the bank's from then)" : "") +
          (plan.alreadyFromXero > 0 ? `; ${plan.alreadyFromXero} already taken, not taken twice` : "")) +
        alreadyHereSaid(plan),
    ];
    tr.append(tickCell);
    for (const text of cells) {
      const td = document.createElement("td");
      td.textContent = text;
      tr.append(td);
    }
    body.append(tr);
  }
  table.append(body);
  wrap.append(table);

  const take = document.createElement("button");
  take.type = "button";
  take.className = "primary";
  take.textContent = "Take Xero's lines for the ticked accounts";
  take.addEventListener("click", async () => {
    const ticked = found.filter((plan) => ticks.get(plan)?.checked === true);
    if (ticked.length === 0) {
      await tellOnPage("Tick the accounts to take from Xero first.");
      return;
    }
    const lines = ticked.flatMap((plan) => plan.take);
    const yes = await askOnPage(
      `Take ${lines.length} line${lines.length === 1 ? "" : "s"} from Xero as bank lines for ` +
        `${ticked.map((p) => p.xeroName).join(", ")}? Only if every bank line in ${ticked.length === 1 ? "it" : "them"} ` +
        "was reconciled in Xero to the last day taken.",
      "Yes, everything was reconciled in Xero",
      "Cancel",
    );
    if (!yes) return;
    const file = chosen?.map((k) => k.file).join(", ") || "Xero Account Transactions";
    await addTransactions(lines, { importer: "xero-bank", file, problems: [] });
    await tellOnPage(
      `${lines.length} line${lines.length === 1 ? "" : "s"} taken from Xero. Next: on the Coding reconciliation step, ` +
        "Accept everything that agrees with Xero codes them as Xero did. Then check each account's balance on the last day taken against " +
        "the bank statement, on the Bank reconciliation report.",
    );
    redraw();
  });
  const check = document.createElement("button");
  check.type = "button";
  check.textContent = "Bank reconciliation report";
  check.addEventListener("click", () => openReport("bankreconcile"));
  const actions = document.createElement("div");
  actions.className = "page-actions";
  actions.append(take, check);
  wrap.append(actions);
  return wrap;
}
