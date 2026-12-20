import { postedJournals, resetPostedSyncBaseline, varianceInput } from "./books.js";
import { computeOurReturns } from "./variance.js";
import { state } from "./state.js";
import { booksReadOnly, setRulesGuard, setSaveGuard } from "./store.js";
import type { StoredLedger, StoredRules } from "./store.js";
import { accountEntityKey, emptyEntityModel, lockBroken, lockedDifferences, lockedFigures } from "@nzosa/core";
import { noteLockedMove } from "./locked-changes.js";
import type { Account, LockDates, LockedFigures, RuleSet } from "@nzosa/core";
import { tellOnPage } from "./ui.js";

/**
 * Keeping locked periods as they were locked.
 *
 * Every save passes through the guard below. It works out what the locked
 * periods hold -- every posting up to the year lock, every GST return up to
 * the GST lock -- for the books about to be written and for the books last
 * written, and refuses the save when the two differ. Refusing puts the books
 * back as they were, so the screen and the file never disagree.
 *
 * Measured against the last books that were allowed, under the locks being
 * saved: moving a lock, which changes no figure, is allowed; anything that
 * moves a figure inside a lock is not, whichever page did it.
 */

/**
 * A save refused before anything was written. Every kind is handled alike:
 * the books in memory go back to the last ones saved, the page is drawn
 * again, and the reason is said. Catch this, not one kind, to pass a refusal
 * on (P6: never swallowed).
 */
export class RefusedChange extends Error {}

/** A change that would move a figure in a locked period. */
export class LockedChange extends RefusedChange {}

/** A change by somebody who may only read these books (see booksReadOnly). */
export class ReadOnlyChange extends RefusedChange {}

/** A foreign-currency posting with no exchange rate to post it at (P9). */
export class MissingRateChange extends RefusedChange {}

/**
 * The books as last saved, back in memory: so a refused change, whichever
 * check refused it, leaves nothing on screen that is not on file.
 */
function backToLastSaved(): void {
  if (baseline === null) return;
  state.ledger = baseline.ledger;
  state.chart = baseline.chart;
  state.rules = baseline.rules;
  state.filed = baseline.ledger.filedReturns ?? [];
}

interface Baseline {
  ledger: StoredLedger;
  chart: Account[];
  rules: RuleSet | undefined;
  /** The figures of `ledger`, under the locks named by `key`. */
  figures: LockedFigures | null;
  key: string;
}

let baseline: Baseline | null = null;

function keyOf(locks: LockDates | undefined): string {
  return `${locks?.gst ?? ""}|${locks?.year ?? ""}`;
}

function hasLocks(locks: LockDates | undefined): boolean {
  return (locks?.gst ?? "") !== "" || (locks?.year ?? "") !== "";
}

/** The locked figures of the books in `state`, under `locks`. */
function figuresNow(locks: LockDates | undefined): LockedFigures {
  // Every entity, whichever is chosen on screen: the choice changes how often
  // GST is filed, and with it the periods, which is not a change to the books.
  const chosen = state.entityFilter;
  state.entityFilter = "";
  try {
    return figuresForAll(locks);
  } finally {
    state.entityFilter = chosen;
  }
}

function figuresForAll(locks: LockDates | undefined): LockedFigures {
  const journals = locks?.year ? postedJournals() : [];
  let returns: ReturnType<typeof computeOurReturns> = [];
  if (locks?.gst) {
    const dates = state.ledger.transactions.map((t) => t.date);
    const from = dates.length === 0 ? locks.gst : dates.reduce((a, b) => (a < b ? a : b));
    returns = computeOurReturns({ ...varianceInput(), accounts: [] }, from, locks.gst);
  }
  return lockedFigures(locks, journals, returns, state.ledger.openingBalances, accountDescriber());
}

/**
 * An account's type and entity, in words, for the year lock: "Expense, Larch
 * Street". Changing either moves its history (between the profit and loss and
 * the balance sheet, or to another entity), so the lock compares them too.
 */
function accountDescriber(): (code: string) => string {
  const model = state.ledger.entities ?? emptyEntityModel();
  const names = new Map(model.entities.map((e) => [e.id, e.name]));
  const byCode = new Map<string, string>();
  for (const account of state.chart) {
    const entity = names.get(model.accounts[accountEntityKey(account)] ?? "") ?? "";
    const said = [account.type.trim(), entity].filter((x) => x !== "").join(", ");
    if (account.code.trim() !== "") byCode.set(account.code.trim(), said);
    if (account.name.trim() !== "" && !byCode.has(account.name.trim())) byCode.set(account.name.trim(), said);
  }
  return (code) => byCode.get(code) ?? "";
}

/** The figures of some other books, worked out by borrowing the state for a moment. */
function figuresOf(
  ledger: StoredLedger,
  chart: Account[],
  rules: RuleSet | undefined,
  locks: LockDates | undefined,
): LockedFigures {
  const held = { ledger: state.ledger, chart: state.chart, rules: state.rules };
  state.ledger = ledger;
  state.chart = chart;
  state.rules = rules;
  try {
    return figuresNow(locks);
  } finally {
    state.ledger = held.ledger;
    state.chart = held.chart;
    state.rules = held.rules;
  }
}

/** Start again from the books as they are: on opening, restoring or clearing them. */
export function resetLockBaseline(): void {
  baseline = { ledger: state.ledger, chart: state.chart, rules: state.rules, figures: null, key: "" };
  resetPostedSyncBaseline(state.ledger);
}

/**
 * Whether this save moved figures in a period that had been locked and has
 * been opened again, to be put on record. The furthest the locks ever
 * reached is kept on the books; a lock moved back to make a change leaves
 * that span unguarded, and so watched.
 */
function noteOnceLocked(ledger: StoredLedger): void {
  if (baseline === null) return;
  const high = ledger.lockHighWater;
  if (!hasLocks(high)) return;
  const now = ledger.lockDates;
  // Nothing beyond the locks in force: those the guard itself keeps.
  if ((high?.year ?? "") <= (now?.year ?? "") && (high?.gst ?? "") <= (now?.gst ?? "")) return;
  const before = figuresOf(baseline.ledger, baseline.chart, baseline.rules, high);
  const after = ledger === state.ledger ? figuresNow(high) : figuresOf(ledger, state.chart, state.rules, high);
  const moved = lockedDifferences(before, after);
  if (moved.length > 0) noteLockedMove(moved);
}

function lockedLineUnconfirmed(
  was: StoredLedger,
  now: StoredLedger,
  locks: LockDates | undefined,
): string | null {
  const upto =
    locks?.year && locks?.gst
      ? locks.year > locks.gst
        ? locks.year
        : locks.gst
      : (locks?.year || locks?.gst || "");
  if (upto === "") return null;
  const oldOv = was.overrides ?? {};
  const newOv = now.overrides ?? {};
  for (const tx of was.transactions) {
    if (tx.date > upto) continue;
    if (oldOv[tx.id]?.confirmed === true && newOv[tx.id]?.confirmed !== true) {
      return locks?.year && tx.date <= locks.year
        ? `That would unconfirm a bank line on ${tx.date}, which is inside the year lock (${locks.year}).`
        : `That would unconfirm a bank line on ${tx.date}, which is inside the GST lock (${locks?.gst}).`;
    }
  }
  return null;
}

/**
 * A document or manual journal dated inside a lock, changed: what the server
 * refuses (lock_watch_changes compares the same fields). Asked here first, so
 * the change is refused with the lock's own words before it is sent. Under a
 * GST lock alone the figures check let a No-GST journal or invoice through,
 * the server refused it, and the page said only that nobody had permission.
 */
function lockedDocumentChanged(was: StoredLedger, now: StoredLedger, locks: LockDates | undefined): string | null {
  const upto =
    locks?.year && locks?.gst ? (locks.year > locks.gst ? locks.year : locks.gst) : (locks?.year || locks?.gst || "");
  if (upto === "") return null;
  const said = (date: string, what: string): string =>
    locks?.year && date <= locks.year
      ? `That would change ${what} dated ${date}, which is inside the year lock (${locks.year}).`
      : `That would change ${what} dated ${date}, which is inside the GST lock (${locks?.gst}): documents and journals in a filed period stay as they were filed.`;

  const docAsLocked = (i: NonNullable<StoredLedger["invoices"]>[number]): string => {
    const status = (i.status ?? "").toLowerCase();
    return JSON.stringify([i.kind, i.issued, i.total, (i as { tax?: unknown }).tax ?? null, i.lines, ["draft", "voided", "deleted", "estimate"].includes(status) ? i.status : null]);
  };
  const docs = (l: StoredLedger): Map<string, NonNullable<StoredLedger["invoices"]>[number]> =>
    new Map((l.invoices ?? []).filter((i) => i.issued <= upto).map((i) => [`${i.kind}:${i.number}`, i]));
  const before = docs(was);
  const after = docs(now);
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(key);
    const b = after.get(key);
    if (a !== undefined && b !== undefined && docAsLocked(a) === docAsLocked(b)) continue;
    const doc = (b ?? a)!;
    return said(doc.issued, doc.number);
  }

  const journalAsLocked = (j: NonNullable<StoredLedger["manualJournals"]>[number]): string =>
    JSON.stringify([j.date, j.lines, (j as { deleted?: unknown }).deleted ?? null]);
  const journals = (l: StoredLedger): Map<string, NonNullable<StoredLedger["manualJournals"]>[number]> =>
    new Map((l.manualJournals ?? []).filter((j) => j.date <= upto).map((j) => [j.id, j]));
  const jBefore = journals(was);
  const jAfter = journals(now);
  for (const id of new Set([...jBefore.keys(), ...jAfter.keys()])) {
    const a = jBefore.get(id);
    const b = jAfter.get(id);
    if (a !== undefined && b !== undefined && journalAsLocked(a) === journalAsLocked(b)) continue;
    return said((b ?? a)!.date, "a manual journal");
  }
  return null;
}

function guard(ledger: StoredLedger): void {
  // Read only refuses everything, and the same way a lock does: the books go
  // back as they were opened, so nothing on screen pretends to be saved.
  if (booksReadOnly() && baseline !== null) {
    state.ledger = baseline.ledger;
    state.chart = baseline.chart;
    state.rules = baseline.rules;
    throw new ReadOnlyChange("You can read these books but not change them.");
  }
  const locks = ledger.lockDates;
  if (baseline === null || (!hasLocks(locks) && !hasLocks(baseline.ledger.lockDates))) {
    noteOnceLocked(ledger);
    baseline = { ledger, chart: state.chart, rules: state.rules, figures: null, key: "" };
    return;
  }
  const key = keyOf(locks);
  const before =
    baseline.figures !== null && baseline.key === key
      ? baseline.figures
      : figuresOf(baseline.ledger, baseline.chart, baseline.rules, locks);
  const after = ledger === state.ledger ? figuresNow(locks) : figuresOf(ledger, state.chart, state.rules, locks);
  const broken =
    lockBroken(locks, before, after) ??
    lockedLineUnconfirmed(baseline.ledger, ledger, locks) ??
    lockedDocumentChanged(baseline.ledger, ledger, locks);
  if (broken !== null) {
    // Back as they were, so what is on the screen is what is on file.
    state.ledger = baseline.ledger;
    state.chart = baseline.chart;
    state.rules = baseline.rules;
    throw new LockedChange(broken);
  }
  noteOnceLocked(ledger);
  baseline = { ledger, chart: state.chart, rules: state.rules, figures: after, key };
}

function rulesGuard(stored: StoredRules | null): void {
  if (booksReadOnly() && baseline !== null) {
    state.rules = baseline.rules;
    throw new ReadOnlyChange("You can read these books but not change them.");
  }
  const nextRules = stored?.rules;
  const locks = state.ledger.lockDates;
  if (baseline === null || !hasLocks(locks)) {
    if (baseline !== null) baseline = { ...baseline, rules: nextRules, figures: null, key: "" };
    return;
  }
  const key = keyOf(locks);
  const before =
    baseline.figures !== null && baseline.key === key
      ? baseline.figures
      : figuresOf(baseline.ledger, baseline.chart, baseline.rules, locks);
  const after = figuresOf(state.ledger, state.chart, nextRules, locks);
  const broken = lockBroken(locks, before, after);
  if (broken !== null) {
    state.rules = baseline.rules;
    throw new LockedChange(broken);
  }
  baseline = { ...baseline, rules: nextRules, figures: after, key };
}

/**
 * Install the guard, and say plainly when it refuses.
 *
 * A refused save throws, which stops whatever the page was doing next --
 * recording it in History included -- and arrives here.
 */
export function installLockGuard(redrawPage: () => void): void {
  setSaveGuard(guard);
  setRulesGuard(rulesGuard);
  window.addEventListener("unhandledrejection", (event) => {
    // The page is put back first, so what is behind the message is the books
    // as they still are.
    if (!(event.reason instanceof RefusedChange)) return;
    event.preventDefault();
    backToLastSaved();
    if (event.reason instanceof ReadOnlyChange) {
      redrawPage();
      void tellOnPage(
        `${event.reason.message}

Nothing was changed. An owner of these books can give you ` +
          "more than read-only access.",
      );
      return;
    }
    redrawPage();
    if (event.reason instanceof MissingRateChange) {
      void tellOnPage(
        `${event.reason.message}

Nothing was changed. Load or type the rate on Currencies, then make the change again.`,
      );
      return;
    }
    if (event.reason instanceof LockedChange) {
      void tellOnPage(
        `${event.reason.message}

Nothing was changed. To change it, move the lock first ` +
          "(Settings → Lock dates).",
      );
      return;
    }
    void tellOnPage(`${event.reason.message}

Nothing was changed.`);
  });
}
