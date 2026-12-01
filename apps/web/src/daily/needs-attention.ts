/**
 * What needs attention in the books: one list, worked out from the books
 * themselves (book-problems.ts in core), above the reports and on Entities &
 * accounts.
 *
 * For books online, the list is also noted beside them on the server -- the
 * kinds, the codes, the account names and how many lines, never amounts,
 * narrations, contacts or descriptions -- so the people who keep the app hear of a fault the moment
 * it reaches somebody's books, not when a figure is found wrong at year end.
 * Sent only when it changes.
 */
import { bookProblems, bookProblemsFingerprint, type BookProblem } from "@nzosa/core";
import { redraw, showPage } from "../app.js";
import { addPostedAccount, banks, postedJournals } from "../books.js";
import { rpc, signedIn } from "../cloud.js";
import { state } from "../state.js";
import { openCloudBookId } from "../store.js";
import { ACCOUNT_TYPES } from "./entities.js";

let cached: { ledger: unknown; chart: unknown; rules: unknown; problems: BookProblem[] } | null = null;

/** The books' problems now, worked out once per change to them. */
export function problemsNow(): BookProblem[] {
  // The postings come from the ledger, the chart and the coding rules: a
  // change to any of them can change what is wrong.
  if (cached !== null && cached.ledger === state.ledger && cached.chart === state.chart && cached.rules === state.rules) return cached.problems;
  let problems: BookProblem[];
  try {
    problems = bookProblems({ chart: state.chart, journals: postedJournals(), bankAccounts: banks().accounts });
  } catch (error) {
    // The list is a check on the books; failing to make it must never stop a
    // page. Said in the console, where a fault report would look. Not kept and
    // not sent: an empty list sent now would mark every open problem resolved
    // on the server at the very moment something went wrong.
    console.error("needs attention:", error);
    return [];
  }
  cached = { ledger: state.ledger, chart: state.chart, rules: state.rules, problems };
  noteOnServer(problems);
  return problems;
}

/**
 * The list as a section for the top of a page, or null when nothing needs
 * attention. Each item says what is wrong and, where the app can put it
 * right, offers to.
 */
export function needsAttentionSection(page: "reports" | "entities"): HTMLElement | null {
  const problems = problemsNow();
  if (problems.length === 0) return null;
  const box = document.createElement("details");
  box.className = "needs-attention needs-linking";
  box.open = problems.length <= 3;
  const summary = document.createElement("summary");
  summary.textContent = `${problems.length === 1 ? "One thing needs" : `${problems.length} things need`} attention in these books`;
  box.append(summary);
  const list = document.createElement("ul");
  for (const problem of problems) {
    const item = document.createElement("li");
    const said = document.createElement("span");
    // On Entities & accounts itself, where to go is where the person already is.
    said.textContent = page === "entities" ? problem.said.replace(/ on Entities & accounts\./, " below.") : problem.said;
    item.append(said);
    const action = actionFor(problem, page);
    if (action !== null) item.append(" ", action);
    list.append(item);
  }
  box.append(list);
  return box;
}

function actionFor(problem: BookProblem, page: "reports" | "entities"): HTMLElement | null {
  if (problem.kind === "missing-account") return addAccountControl(problem, page);
  if (problem.kind === "unbalanced-journal") return null;
  if (page === "entities") return null;
  const go = document.createElement("button");
  go.type = "button";
  go.textContent = "Open Entities & accounts";
  go.addEventListener("click", () => showPage("entities"));
  return go;
}

/** Add the missing account, at the code already posted to, once a type is chosen. */
function addAccountControl(problem: BookProblem, page: "reports" | "entities"): HTMLElement {
  const wrap = document.createElement("span");
  wrap.className = "needs-attention-add";
  const type = document.createElement("select");
  type.setAttribute("aria-label", `Type for ${problem.code} ${problem.name}`);
  for (const [value, caption] of ACCOUNT_TYPES) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = caption;
    type.append(option);
  }
  const add = document.createElement("button");
  add.type = "button";
  add.textContent = `Add ${problem.code} to the chart`;
  // A stand-in the app posted to has a known type: chosen already, still
  // open to change.
  if (problem.type !== undefined && ACCOUNT_TYPES.some(([value]) => value === problem.type)) type.value = problem.type;
  add.disabled = type.value === "";
  type.addEventListener("change", () => {
    add.disabled = type.value === "";
  });
  add.addEventListener("click", () => {
    if (type.value === "") return;
    add.disabled = true;
    void addPostedAccount(problem.code, problem.name, type.value).then(() => redraw(page));
  });
  wrap.append(type, " ", add);
  return wrap;
}

// --- Noting them on the server. ---

const SENT_KEY = "nzosa:problems-sent:";
let sending: string | null = null;

/** What is sent: no amounts, and not the wording, which the server need not keep. */
function payload(problems: readonly BookProblem[]): unknown[] {
  return problems.slice(0, 100).map((p) => ({
    key: p.key,
    kind: p.kind,
    code: p.code,
    name: p.name,
    sources: p.sources,
    count: p.count,
    accounts: p.accounts,
    from: p.from ?? null,
    to: p.to ?? null,
  }));
}

function noteOnServer(problems: readonly BookProblem[]): void {
  const book = openCloudBookId();
  if (book === "" || !signedIn()) return;
  const print = bookProblemsFingerprint(problems);
  let last: string | null = null;
  try {
    last = localStorage.getItem(SENT_KEY + book);
  } catch {
    // Not remembered: sent again, which the server takes as the same list.
  }
  if (last === print || sending === `${book}|${print}`) return;
  sending = `${book}|${print}`;
  void rpc<unknown>("book_problems_note", { book, problems: payload(problems) })
    .then((answer) => {
      if (answer === null) return;
      try {
        localStorage.setItem(SENT_KEY + book, print);
      } catch {
        // As above.
      }
    })
    .catch(() => {
      // Best effort: the list on the page is what matters to the person here.
    })
    .finally(() => {
      sending = null;
    });
}
