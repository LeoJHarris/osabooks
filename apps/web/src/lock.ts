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

export class LockedChange extends Error {}

/** A change by somebody who may only read these books (see booksReadOnly). */
export class ReadOnlyChange extends Error {}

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
  const broken = lockBroken(locks, before, after) ?? lockedLineUnconfirmed(baseline.ledger, ledger, locks);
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
    if (event.reason instanceof ReadOnlyChange) {
      event.preventDefault();
      redrawPage();
      void tellOnPage(
        `${event.reason.message}

Nothing was changed. An owner of these books can give you ` +
          "more than read-only access.",
      );
      return;
    }
    if (!(event.reason instanceof LockedChange)) return;
    event.preventDefault();
    redrawPage();
    void tellOnPage(
      `${event.reason.message}

Nothing was changed. To change it, move the lock first ` +
        "(Settings → Lock dates).",
    );
  });
}
