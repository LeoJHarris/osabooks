import type { Invoice } from "@nzosa/core";
import { signedMoney } from "./country.js";

/**
 * Presentation primitives, with no opinion about what is being presented.
 *
 * Everything here takes what it needs as an argument and returns an element.
 * Nothing reads the ledger, the page, or any module state, which is what makes
 * it safe for both halves of the app to share: a change here cannot alter what
 * a figure is, only how it looks.
 *
 * That is the test for belonging in this file. A helper that reaches for
 * `state` is not a primitive -- it is a piece of one of the pages wearing a
 * general-sounding name, and it belongs with that page.
 */

/** The theme a person chose, or that they want the system's. */
export type Theme = "system" | "light" | "dark";

export const THEME_KEY = "nzosa:theme";

/**
 * A table, in a box that scrolls sideways when the page is narrower than the
 * table -- rather than the whole page scrolling, sidebar and all.
 */
/**
 * Name every box in a table that has no name of its own, from its column's
 * heading and its row's first cell: "Other income, Ana Whitcombe". A screen
 * reader otherwise said "edit text", and a page reader saw the figures typed
 * there as blank (F3, the IR6 beneficiary table).
 */
export function nameTableInputs(table: HTMLElement): void {
  const heads = [...table.querySelectorAll("thead tr:last-child th")].map((th) => th.textContent?.trim() ?? "");
  // Rows appended by script sit straight in the table, with no tbody.
  for (const tr of [...table.querySelectorAll("tr")].filter((r) => r.closest("thead") === null)) {
    const cells = [...tr.children];
    const row = cells[0]?.textContent?.trim() ?? "";
    cells.forEach((cell, i) => {
      for (const box of cell.querySelectorAll("input, select")) {
        if (box.hasAttribute("aria-label") || box.id !== "" && table.ownerDocument.querySelector(`label[for="${box.id}"]`) !== null) continue;
        const said = [heads[i] ?? "", row].filter((s) => s !== "").join(", ");
        if (said !== "") box.setAttribute("aria-label", said);
      }
    });
  }
}

export function wideTable(table: HTMLElement): HTMLElement {
  const box = document.createElement("div");
  box.className = "wide-table";
  box.append(table);
  return box;
}

/** A line of explanation under a heading. */
export function note(text: string): HTMLElement {
  const p = document.createElement("p");
  p.className = "page-hint";
  p.textContent = text;
  return p;
}

/** The tints a page's panels take, so neighbouring ones read as separate. */
export type SectionTone = "account" | "books" | "open" | "keep" | "extra";

/**
 * A panel of a page: a heading over everything that belongs together, on a
 * faint background of its own, so where one part ends and the next begins
 * shows at a glance. What goes in it is appended to the returned element.
 */
export function pageSection(title: string, tone: SectionTone): HTMLElement {
  const section = document.createElement("section");
  section.className = `page-section tone-${tone}`;
  const heading = document.createElement("h2");
  heading.textContent = title;
  section.append(heading);
  return section;
}

/**
 * Ask on the page, and wait for the answer: true for the first button.
 *
 * The browser's own confirm box is not asked everywhere -- an embedded
 * browser can answer it "Cancel" at once without showing it, and a trial
 * balance loaded there was refused without a word. This is drawn in the page,
 * so it is shown wherever the page is. Escape, or the second button, is no.
 */
export function askOnPage(message: string, yes = "OK", no = "Cancel"): Promise<boolean> {
  return new Promise((resolve) => {
    const box = document.createElement("dialog");
    box.className = "ask-on-page";
    const text = document.createElement("p");
    text.className = "ask-on-page-text";
    text.textContent = message;
    const ok = document.createElement("button");
    ok.type = "button";
    ok.className = "primary";
    ok.textContent = yes;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = no;
    const actions = document.createElement("div");
    actions.className = "ask-on-page-actions";
    actions.append(cancel, ok);
    box.append(text, actions);
    let answered = false;
    const finish = (answer: boolean): void => {
      if (answered) return;
      answered = true;
      box.close();
      box.remove();
      resolve(answer);
    };
    ok.addEventListener("click", () => finish(true));
    cancel.addEventListener("click", () => finish(false));
    box.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(false);
    });
    document.body.append(box);
    box.showModal();
    ok.focus();
  });
}

/**
 * Say that something went as asked, without stopping anybody: a note in the
 * corner that goes by itself after a few seconds. For news that needs no
 * answer -- saved, added -- where a dialog to dismiss is only in the way.
 * Read aloud by screen readers as it appears.
 */
export function noteBriefly(message: string, seconds = 5): void {
  let shelf = document.getElementById("brief-notes");
  if (shelf === null) {
    shelf = document.createElement("div");
    shelf.id = "brief-notes";
    shelf.setAttribute("role", "status");
    shelf.setAttribute("aria-live", "polite");
    document.body.append(shelf);
  }
  const one = document.createElement("div");
  one.className = "brief-note";
  one.textContent = message;
  const close = document.createElement("button");
  close.type = "button";
  close.className = "brief-note-close";
  close.textContent = "×";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => one.remove());
  one.append(close);
  shelf.append(one);
  setTimeout(() => one.remove(), seconds * 1000);
}

/**
 * Say something on the page that needs reading before going on, with one
 * button. What alert() was used for -- which an embedded browser also skips
 * without showing. Resolves when it is closed.
 */
export function tellOnPage(message: string, done = "OK"): Promise<void> {
  return new Promise((resolve) => {
    const box = document.createElement("dialog");
    box.className = "ask-on-page";
    const text = document.createElement("p");
    text.className = "ask-on-page-text";
    text.textContent = message;
    const ok = document.createElement("button");
    ok.type = "button";
    ok.className = "primary";
    ok.textContent = done;
    const actions = document.createElement("div");
    actions.className = "ask-on-page-actions";
    actions.append(ok);
    box.append(text, actions);
    let answered = false;
    const finish = (): void => {
      if (answered) return;
      answered = true;
      box.close();
      box.remove();
      resolve();
    };
    ok.addEventListener("click", finish);
    box.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish();
    });
    document.body.append(box);
    box.showModal();
    ok.focus();
  });
}

/**
 * Ask for a line of text on the page, and wait for it: the typed text, or null
 * when it is dismissed. The same box as askOnPage, for what prompt() was used
 * for -- which an embedded browser also answers without showing.
 *
 * Enter is the first button, Escape the second. The field starts holding
 * `initial`, selected, so typing replaces it.
 */
export function askTextOnPage(
  message: string,
  initial = "",
  yes = "OK",
  no = "Cancel",
): Promise<string | null> {
  return new Promise((resolve) => {
    const box = document.createElement("dialog");
    box.className = "ask-on-page";
    const text = document.createElement("p");
    text.className = "ask-on-page-text";
    text.textContent = message;
    const field = document.createElement("input");
    field.type = "text";
    field.className = "ask-on-page-input";
    field.value = initial;
    const ok = document.createElement("button");
    ok.type = "button";
    ok.className = "primary";
    ok.textContent = yes;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = no;
    const actions = document.createElement("div");
    actions.className = "ask-on-page-actions";
    actions.append(cancel, ok);
    box.append(text, field, actions);
    let answered = false;
    const finish = (answer: string | null): void => {
      if (answered) return;
      answered = true;
      box.close();
      box.remove();
      resolve(answer);
    };
    ok.addEventListener("click", () => finish(field.value));
    cancel.addEventListener("click", () => finish(null));
    field.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        finish(field.value);
      }
    });
    box.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(null);
    });
    document.body.append(box);
    box.showModal();
    field.focus();
    field.select();
  });
}

/**
 * A name and a choice, asked on the page: a new set of books' name and the
 * country it is kept in. Null when cancelled.
 */
export function askNameAndChoiceOnPage(
  message: string,
  choiceLabel: string,
  options: readonly (readonly [string, string])[],
  initialChoice: string,
  yes = "OK",
  no = "Cancel",
): Promise<{ name: string; choice: string } | null> {
  return new Promise((resolve) => {
    const box = document.createElement("dialog");
    box.className = "ask-on-page";
    const text = document.createElement("p");
    text.className = "ask-on-page-text";
    text.textContent = message;
    const field = document.createElement("input");
    field.type = "text";
    field.className = "ask-on-page-input";
    const label = document.createElement("label");
    label.className = "ask-on-page-choice";
    const select = document.createElement("select");
    for (const [value, words] of options) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = words;
      option.selected = value === initialChoice;
      select.append(option);
    }
    label.append(document.createTextNode(`${choiceLabel} `), select);
    const ok = document.createElement("button");
    ok.type = "button";
    ok.className = "primary";
    ok.textContent = yes;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = no;
    const actions = document.createElement("div");
    actions.className = "ask-on-page-actions";
    actions.append(cancel, ok);
    box.append(text, field, label, actions);
    let answered = false;
    const finish = (answer: { name: string; choice: string } | null): void => {
      if (answered) return;
      answered = true;
      box.close();
      box.remove();
      resolve(answer);
    };
    ok.addEventListener("click", () => finish({ name: field.value, choice: select.value }));
    cancel.addEventListener("click", () => finish(null));
    field.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        finish({ name: field.value, choice: select.value });
      }
    });
    box.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(null);
    });
    document.body.append(box);
    box.showModal();
    field.focus();
  });
}

/** One choice from a list, asked on the page. Null when cancelled. */
export function askChoiceOnPage(
  message: string,
  options: readonly (readonly [string, string])[],
  initial: string,
  yes = "OK",
): Promise<string | null> {
  return new Promise((resolve) => {
    const box = document.createElement("dialog");
    box.className = "ask-on-page";
    const text = document.createElement("p");
    text.className = "ask-on-page-text";
    text.textContent = message;
    const select = document.createElement("select");
    select.className = "ask-on-page-input";
    for (const [value, words] of options) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = words;
      option.selected = value === initial;
      select.append(option);
    }
    const ok = document.createElement("button");
    ok.type = "button";
    ok.className = "primary";
    ok.textContent = yes;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    const actions = document.createElement("div");
    actions.className = "ask-on-page-actions";
    actions.append(cancel, ok);
    box.append(text, select, actions);
    let answered = false;
    const finish = (answer: string | null): void => {
      if (answered) return;
      answered = true;
      box.close();
      box.remove();
      resolve(answer);
    };
    ok.addEventListener("click", () => finish(select.value));
    cancel.addEventListener("click", () => finish(null));
    box.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(null);
    });
    document.body.append(box);
    box.showModal();
    select.focus();
  });
}

/** A left-aligned label in a report. */
export function nameCell(text: string): HTMLTableCellElement {
  const td = document.createElement("td");
  td.className = "report-name";
  td.textContent = text;
  return td;
}

/** A right-aligned figure. */
export function amountCell(text: string): HTMLTableCellElement {
  const td = document.createElement("td");
  td.className = "report-amount";
  td.textContent = text;
  return td;
}

/**
 * The invoice, with enough on screen to recognise it.
 *
 * A number alone is not evidence: deciding whether a receipt settles INV-0121
 * means knowing who it was to, what it was for and when it was raised. Showing
 * only the number made the page ask a question it had not given you the means
 * to answer.
 */
export function invoiceCell(
  invoice: Invoice | undefined,
  fallback: string,
): HTMLTableCellElement {
  const td = document.createElement("td");
  td.className = "report-name match-cell";
  const number = document.createElement("strong");
  number.textContent = invoice?.number ?? fallback;
  td.append(number);
  if (invoice === undefined) return td;

  const who = document.createElement("div");
  who.className = "match-sub";
  who.textContent = invoice.contact;
  td.append(who);

  const detail = [invoice.reference, invoice.issued].filter((p) => p !== "").join(" · ");
  if (detail !== "") {
    const line = document.createElement("div");
    line.className = "match-sub";
    line.textContent = detail;
    td.append(line);
  }
  return td;
}

/**
 * Escape before inserting into HTML.
 *
 * Payee and particulars fields are attacker-influenced in the sense that
 * anyone who can pay you can choose what appears in them, and a ledger is
 * exactly the kind of file people forward to an accountant.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Hand the browser a file to save. */
export function download(text: string, filename: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

/** What the splash says while the books are being read. */
export function setLoadingStatus(message: string): void {
  const el = document.getElementById("loading-msg");
  if (el) el.textContent = message;
}

/**
 * The theme chosen in this browser, light until somebody chooses: following
 * the computer is one of the choices, not the default, so a computer in dark
 * mode does not open the books dark unasked.
 */
export function currentTheme(): Theme {
  try {
    const held = localStorage.getItem(THEME_KEY);
    if (held === "light" || held === "dark" || held === "system") return held;
  } catch {
    // A browser refusing storage is not a reason to render nothing.
  }
  return "light";
}

/** Dollars as a person reads them: $1,234.50, or -$1,234.50. */
export function dollars(cents: number): string {
  return signedMoney(cents);
}

const FIELDS = "input, select, textarea, button";

/** The fields of a page that can take focus, in order. */
function focusable(scope: HTMLElement): HTMLElement[] {
  return [...scope.querySelectorAll<HTMLElement>(FIELDS)].filter(
    (f) => !(f as HTMLInputElement).disabled && !(f instanceof HTMLInputElement && f.type === "hidden") && f.getClientRects().length > 0,
  );
}

/**
 * Where the person was going when a field's change came: Tab or Shift+Tab, or
 * a press on another field. A browser sends the change before it moves focus,
 * so a page drawn again in that change loses the move unless it is noted. A
 * press anywhere else -- blank page, a label's words, the menu -- is noted as
 * going away: the person has left the field, and is not put back in it.
 */
let going:
  | { at: number; step: 1 | -1 }
  | { at: number; scope: HTMLElement; index: number }
  | { at: number; away: true }
  | null = null;
/**
 * The field whose change is being handled. By the time a change comes, focus
 * has already left the field (to nowhere yet), so it is taken from the event,
 * caught here before the page's own handler.
 */
let changing: { at: number; field: HTMLElement } | null = null;
if (typeof document !== "undefined") {
  document.addEventListener(
    "change",
    (event) => {
      changing = event.target instanceof HTMLElement && event.target.matches(FIELDS) ? { at: performance.now(), field: event.target } : null;
    },
    true,
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Tab") going = { at: performance.now(), step: event.shiftKey ? -1 : 1 };
    },
    true,
  );
  document.addEventListener(
    "pointerdown",
    (event) => {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>(FIELDS) : null;
      const scope = target?.closest<HTMLElement>('section[id^="page-"]') ?? null;
      going =
        target !== null && target !== undefined && scope !== null
          ? { at: performance.now(), scope, index: focusable(scope).indexOf(target) }
          : { at: performance.now(), away: true };
    },
    true,
  );
}

/**
 * Draw again without losing the field the person is in, or the one they were
 * moving to.
 *
 * Saving a field and drawing the page again threw away the field they had
 * just moved to with Tab or a click, and what they typed next went nowhere
 * (pay run hours, IR4's boxes). The field is found again in the new drawing
 * at the same place in its page -- the one that had focus, or the next or the
 * pressed one where the person was moving -- and given focus. Nothing is done
 * when the field survived the drawing.
 */
export function keepingFocus(draw: () => void): void {
  const active = document.activeElement;
  const recent = (at: number): boolean => performance.now() - at < 1000;
  // Focus has left the field only while its change is handled: then the
  // person is on the way somewhere, and the Tab or press says where. A field
  // still focused is where they are, and stays theirs whatever was pressed
  // before: a redraw while typing in it must not move them on.
  const leaving = !(active instanceof HTMLElement && active.matches(FIELDS));
  const field = !leaving
    ? (active as HTMLElement)
    : changing !== null && recent(changing.at) && changing.field.isConnected
      ? changing.field
      : null;
  const scope = field?.closest<HTMLElement>('section[id^="page-"]') ?? null;
  const index = field !== null && scope !== null ? focusable(scope).indexOf(field) : -1;
  const move = leaving && going !== null && recent(going.at) ? going : null;
  draw();
  if (field === null || scope === null || index < 0 || field.isConnected) return;
  // Pressed somewhere that is not a field: where focus goes is the browser's.
  if (move !== null && "away" in move) {
    going = null;
    return;
  }
  const wanted =
    move === null ? index : "step" in move ? index + move.step : move.scope === scope && move.index >= 0 ? move.index : index;
  const put = (): void => {
    const again = focusable(scope)[wanted];
    if (again !== undefined && document.activeElement !== again) again.focus({ preventScroll: move === null });
  };
  put();
  // The browser finishes its own move after the change: put it right after that.
  if (move !== null) {
    going = null;
    setTimeout(put, 0);
  }
}
