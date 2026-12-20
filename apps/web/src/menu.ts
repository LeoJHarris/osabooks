import { refreshPresentation } from "./presentation.js";
import { afterPress } from "./busy.js";
import { showPage, type PageName } from "./app.js";
import { toggleNarrow } from "./chrome.js";
import { $, state } from "./state.js";
import { applyModules } from "./modules.js";
import { bankLabel, billsAvailable } from "./books.js";
import { editBill, editInvoice, startNewBill, startNewInvoice, startNewReceipt } from "./daily/invoices.js";
import { openQuickEntry } from "./daily/quick-entry.js";
import { booksMoney } from "./country.js";
import { searchBooks } from "@nzosa/core";
import type { SearchHit } from "@nzosa/core";
import { startNewJournal } from "./daily/reports.js";
import { showOneLine } from "./daily/reconcile-page.js";
import { openSetting, settingsItems } from "./daily/settings-page.js";

/**
 * The menu: which item is lit, which groups are open, and finding a page by
 * name.
 *
 * A flat list stopped being findable once it passed a dozen items, and it
 * mixed the one-off (loading a trial balance) with the every-day (coding a
 * line). So it is grouped by what somebody is doing, the groups fold, and
 * anything in it -- or any report -- can be found by typing.
 *
 * Three items are reports rather than pages: things typed in, or looked at
 * every period, that were only reachable through the report picker. They open
 * the Reports page on that report, and are lit instead of Reports while it
 * shows, so the menu never claims two places at once.
 */

const GROUPS_KEY = "nzosa:menu-groups";

/**
 * Infrequent or compliance-focused sidebar groups that start folded until the
 * user clicks to open them (which is then remembered in localStorage). Keeps
 * daily books uncluttered without hiding tools behind a separate view toggle.
 */
const DEFAULT_COLLAPSED_GROUPS: ReadonlySet<string> = new Set(["accounting", "yearend", "ai"]);

type GroupChoice = Partial<Record<string, "open" | "closed">>;

// Beside the narrow-menu setting, and for the same reason: which groups
// somebody keeps open is about them and this screen, not about the books.
function storedGroups(): GroupChoice {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(GROUPS_KEY) ?? "{}");
    return typeof parsed === "object" && parsed !== null ? (parsed as GroupChoice) : {};
  } catch {
    return {};
  }
}

function storeGroup(name: string, choice: "open" | "closed"): void {
  try {
    localStorage.setItem(GROUPS_KEY, JSON.stringify({ ...storedGroups(), [name]: choice }));
  } catch {
    // Not remembered, but still applied until the next page.
  }
}

function menuItems(): HTMLButtonElement[] {
  return [
    ...document.querySelectorAll<HTMLButtonElement>(
      ".sidebar-nav button[data-page], .sidebar-nav button[data-report]",
    ),
    // The set of books at the foot of the menu is the way to the Books page,
    // so it is lit, titled and searched like any other item on it.
    ...document.querySelectorAll<HTMLButtonElement>(".sidebar-foot button[data-page]"),
  ];
}

function isMenuReport(kind: string): boolean {
  return menuItems().some((button) => button.dataset["report"] === kind);
}

/** Open a report, from the menu or from a search. */
export function openReport(kind: string): void {
  const select = document.querySelector<HTMLSelectElement>("#report-kind");
  if (select) select.value = kind;
  showPage("reports", "top");
}

/**
 * Reports, from the menu, is the list of reports -- unless what is showing is
 * a report with no item of its own, which is left where it was, as it always
 * has been. Otherwise pressing Reports while Manual journals shows would light
 * Manual journals and appear to do nothing.
 */
export function reportsFromMenu(): void {
  const select = document.querySelector<HTMLSelectElement>("#report-kind");
  if (select && isMenuReport(select.value)) select.value = "home";
}

function setCollapsed(group: HTMLElement, collapsed: boolean): void {
  group.classList.toggle("collapsed", collapsed);
  group.querySelector(".sidebar-heading")?.setAttribute("aria-expanded", String(!collapsed));
}

/**
 * Light the item for this page, name the page in the topbar, and open or fold
 * the groups.
 *
 * Run after the set-up progress is marked, because Set up folds itself away
 * once nothing is left to do there -- until somebody opens it, which is then
 * remembered. The group holding the page on screen is always open: a lit item
 * inside a folded group is a menu hiding where you are.
 */
export function markSidebar(page: string): void {
  // What belongs to a module that is off stays out of the way (modules.ts).
  applyModules();
  // Presentation mode masks people's names: the books may have just loaded.
  refreshPresentation(page);
  // Bills, besides, only for the entities that keep them: companies and
  // commercial rentals.
  const billsItem = document.querySelector<HTMLElement>('.sidebar-nav button[data-page="bills"]');
  if (billsItem && !billsAvailable()) billsItem.hidden = true;
  const kind = page === "reports"
    ? (document.querySelector<HTMLSelectElement>("#report-kind")?.value ?? "")
    : "";
  const onMenuReport = page === "reports" && isMenuReport(kind);

  let active: HTMLButtonElement | undefined;
  for (const button of menuItems()) {
    const report = button.dataset["report"];
    const on = report !== undefined
      ? onMenuReport && report === kind
      : button.dataset["page"] === page && !onMenuReport;
    button.classList.toggle("active", on);
    if (on) active = button;
  }
  // The page name lives in the topbar rather than inside each section, so it
  // is read off the lit item rather than kept in a second list that could
  // drift from it.
  $("page-title").textContent = active?.querySelector("span")?.textContent ?? "";

  const stored = storedGroups();
  const setupLeft =
    document.querySelector('.sidebar-nav button[data-page="setup"]')?.classList.contains("needs-doing") === true;
  for (const group of document.querySelectorAll<HTMLElement>(".sidebar-group")) {
    const name = group.dataset["group"] ?? "";
    const choice = stored[name];
    let collapsed = choice !== undefined
      ? choice === "closed"
      : (name === "setup" && !setupLeft) || DEFAULT_COLLAPSED_GROUPS.has(name);
    if (active !== undefined && group.contains(active)) collapsed = false;
    setCollapsed(group, collapsed);
  }
}

// --- search ---------------------------------------------------------------

/**
 * Other words for the same place. Somebody looking for depreciation types
 * "depreciation", not "Fixed assets", and an accountant types "trial balance".
 */
const KEYWORDS: Readonly<Record<string, string>> = {
  reconcile: "code coding categorise transactions review",
  import: "bank feed akahu csv statements balances upload",
  invoices: "sales customers receivables owed allocations",
  statements: "bank statement reconcile tick cleared difference ending balance",
  time: "time tracking hours timesheet billable rate unbilled invoice time",
  uspayroll: "payroll pay run paycheck register gusto adp paychex wages employees w-4 w4 de 4 w-2 w2 941 withholding social security medicare futa suta sdi california texas",
  aupayroll: "payroll pay run wages employees payg withholding super superannuation stp single touch payroll w1 w2",
  apps: "modules apps features turn on off menu",
  classes: "class classes department location job project segment tag profit and loss by class",
  currencies: "currency currencies foreign exchange rate fx usd aud eur gbp wise revaluation gains losses",
  jobs: "jobs job costing project contract profitability margin customer work profit and loss by job",
  items: "products services price list catalog inventory sku",
  budgets: "budget plan forecast target spend limit variance",
  contacts: "customers vendors suppliers clients address email phone w-9 w9 1099 contact list",
  tenancies: "rent tenants bond overdue arrears tenancy rental information",
  rentalyear: "rental year end property manager statements agent management fees rent mileage trips vehicle kilometre rates schedule ir3r",
  personalyear: "ir3 individual income tax return personal year end pack provisional tax pie kiwisaver interest dividends",
  payroll: "wages salaries paye kiwisaver payday filing ird employee employer esct student loan",
  manual: "journal entries adjustments year end accountant",
  assets: "depreciation register disposals purchases",
  yearend: "vehicle logbook private use prepayments balance date adjustments",
  reports: "all reports",
  gstreturn: "gst return box refund pay ird",
  migration: "start begin setup migration xero convert move new first",
  setup: "start files load",
  opening: "trial balance conversion year end",
  gst: "filed returns mark as filed variance",
  check: "xero coding compare account transactions",
  entities: "chart of accounts owners company rental gst registered bank links",
  rules: "coding rules automatic",
  ai: "ai suggestions reconcile gemini unknown unrecognised model prompt copy paste",
  aisetup: "ai set-up setup turn on off key gemini claude openai openrouter model what is sent consent automatic morning",
  connector: "ai connector add books claude chatgpt mcp own ai app address extension sign in",
  aicheck: "ai accounts check review year end openaccountants quick questions profit unusual chase cash analyses",
  books: "ledger switch open new set clear archive",
  history: "undo changes log who",
  search: "find lookup filter full search",
  settings: "lock dates lock gst lock year lock payment terms due days invoices due bills due numbering invoice number colour time zone report basis cash accrual asset expense accounts immutable general ledger",
  pl: "profit and loss income statement p&l",
  balancesheet: "assets liabilities equity",
  cashflow: "cash flow statement operating investing financing money in out",
  depreciation: "fixed assets",
  shareholders: "current account drawings",
  ir10: "ird financial statements summary",
  journal: "trial balance",
  general: "general ledger",
  extract: "account transactions",
  rentals: "rental schedules ir3r",
  ir3: "individual tax return income tax",
  owner: "owners shares",
  charts: "analytics graphs",
  // Other countries' returns, in the words people search for them by.
  bas: "gst bas business activity statement g1 1a 1b g10 g11 payg instalment withholding w1 w2 quarterly ato",
  autax: "income tax return estimate medicare levy offset small business ato individual",
  aurental: "rental property schedule negative gearing landlord ato",
  schedulec: "schedule c 1040 business profit loss sole proprietor irs",
  schedulee: "schedule e 1040 rental real estate irs",
  ustax: "self-employment tax estimated tax 1040-es quarterly payments schedule se qbi 8995 irs",
  contractors: "1099 1099-nec contractors w-9 irs",
  salestax: "sales tax collected state",
  payrolltax: "941 payroll tax withholding social security medicare futa 940",
};

type SearchCategory = "pages" | "accounts" | "contacts" | "documents" | "lines" | "journals";

interface Destination {
  label: string;
  where: string;
  words: string;
  category?: SearchCategory;
  go: () => void;
}

/** Everything the menu and the report picker hold, read off them rather than listed twice. */
function destinations(): Destination[] {
  const found: Destination[] = [];
  const names = new Set<string>();
  for (const button of menuItems()) {
    // Not what the menu itself is hiding: a module that is off, say.
    if (button.hidden) continue;
    const label = button.querySelector("span")?.textContent?.trim() ?? "";
    const key = button.dataset["report"] ?? button.dataset["page"] ?? "";
    found.push({
      label,
      where: button.closest(".sidebar-group")?.querySelector(".sidebar-heading")?.textContent?.trim() ?? "",
      words: KEYWORDS[key] ?? "",
      go: () => button.click(),
    });
    names.add(label.toLowerCase());
  }
  for (const link of document.querySelectorAll<HTMLAnchorElement>("#sidebar-import-sublinks a")) {
    const target = link.getAttribute("href") ?? "";
    found.push({
      label: link.textContent?.trim() ?? "",
      where: "Bank import",
      words: "",
      go: () => {
        showPage("import");
        if (target.startsWith("#")) document.querySelector(target)?.scrollIntoView({ block: "start" });
      },
    });
  }
  for (const option of document.querySelectorAll<HTMLOptionElement>("#report-kind option")) {
    const label = option.textContent?.trim() ?? "";
    if (option.value === "home" || option.hidden || names.has(label.toLowerCase())) continue;
    const group = option.closest("optgroup")?.label ?? "";
    found.push({
      label,
      where: group === "" ? "Reports" : `Reports · ${group}`,
      words: KEYWORDS[option.value] ?? "",
      go: () => openReport(option.value),
    });
  }
  for (const item of settingsItems()) {
    if (names.has(item.name.toLowerCase())) continue;
    found.push({
      label: item.name,
      where: `Settings · ${item.group}`,
      words: item.what.toLowerCase(),
      go: () => openSetting(item.id),
    });
    names.add(item.name.toLowerCase());
  }
  return found;
}

/** Put a page's own search box to a query, as if typed. */
function searchOn(page: string, box: string, query: string, before?: () => void): void {
  showPage(page, "top");
  before?.();
  const input = document.getElementById(box);
  if (!(input instanceof HTMLInputElement)) return;
  input.value = query;
  input.dispatchEvent(new Event("input"));
}

const KIND_SAID: Record<SearchHit["kind"], string> = {
  contact: "Contact",
  invoice: "Invoice",
  bill: "Bill",
  line: "Bank line",
  journal: "Journal",
};

/** Things to do, found by what they are called and what people call them. */
function actions(): Destination[] {
  const bills = billsAvailable();
  const all: (Destination | null)[] = [
    { label: "New invoice", where: "Action · Alt+Shift+I", words: "create add make raise sale invoice", go: () => { showPage("invoices", "top"); startNewInvoice(); } },
    { label: "New sales receipt", where: "Action", words: "create add cash sale receipt counter walk-in", go: () => { showPage("invoices", "top"); startNewReceipt(); } },
    bills ? { label: "New bill", where: "Action · Alt+Shift+B", words: "create add enter bill supplier purchase", go: () => { showPage("bills", "top"); startNewBill(); } } : null,
    { label: "New journal", where: "Action · Alt+Shift+J", words: "create add write manual journal adjustment", go: () => startNewJournal() },
    { label: "Quick entry: invoices", where: "Action", words: "paper backlog many invoices type", go: () => { showPage("invoices", "top"); openQuickEntry("sales"); } },
    bills ? { label: "Quick entry: bills", where: "Action", words: "paper backlog many bills type", go: () => { showPage("bills", "top"); openQuickEntry("purchase"); } } : null,
    { label: "Load a bank file", where: "Action", words: "import upload csv statement ofx qif bank file", go: () => showPage("import") },
  ];
  return all.filter((a): a is Destination => a !== null);
}

/** Chart accounts by code or name: opened on the chart, the row found. */
function accountsMatching(query: string, limit = 4): Destination[] {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w !== "");
  if (words.length === 0) return [];
  return state.chart
    .filter((a) => a.code.trim() !== "" || a.name.trim() !== "")
    .filter((a) => words.every((w) => `${a.code} ${a.name}`.toLowerCase().includes(w)))
    .sort((a, b) => (a.code.toLowerCase().startsWith(words[0]!) ? 0 : 1) - (b.code.toLowerCase().startsWith(words[0]!) ? 0 : 1))
    .slice(0, limit)
    .flatMap((a) => [{
      label: `${a.code} ${a.name}`.trim(),
      where: `Account · ${a.type || "no type yet"}`,
      words: "",
      category: "accounts" as const,
      go: () => {
        showPage("entities");
        setTimeout(() => {
          const row = [...document.querySelectorAll<HTMLTableRowElement>(".accounts-table tbody tr")].find(
            (r) => r.cells[0]?.textContent === a.code && (r.cells[1]?.textContent ?? "") === a.name,
          );
          if (row === undefined) return;
          row.scrollIntoView({ block: "center" });
          row.classList.add("row-found");
          setTimeout(() => row.classList.remove("row-found"), 2500);
        }, 200);
      },
    },
    // The code typed in full: the bank lines coded to it as well.
    ...(a.code.trim() !== "" && a.code.trim().toLowerCase() === query.trim().toLowerCase()
      ? [{
          label: `Bank lines coded to ${a.code.trim()}`,
          where: "Reconcile",
          words: "",
          category: "lines" as const,
          go: () =>
            searchOn("reconcile", "reconcile-search", a.code.trim(), () => {
              state.reconcileFocus = null;
              const filter = document.getElementById("reconcile-filter");
              if (filter instanceof HTMLSelectElement && filter.value !== "all") {
                filter.value = "all";
                filter.dispatchEvent(new Event("change"));
              }
            }),
        }]
      : []),
    ]);
}

/** What the books hold that matches: contacts, documents, bank lines, journals. */
function inTheBooks(query: string, limit = 8): Destination[] {
  const hits = searchBooks(query, {
    contacts: state.ledger.contacts ?? [],
    invoices: state.ledger.invoices ?? [],
    transactions: state.ledger.transactions,
    journals: state.ledger.manualJournals ?? [],
    money: booksMoney,
    bankName: bankLabel,
  }, limit);
  return hits.map((hit) => ({
    label: hit.title,
    where: hit.detail.startsWith(KIND_SAID[hit.kind]) ? hit.detail : `${KIND_SAID[hit.kind]} · ${hit.detail}`,
    words: "",
    category:
      hit.kind === "contact" ? "contacts"
        : hit.kind === "invoice" || hit.kind === "bill" ? "documents"
        : hit.kind === "journal" ? "journals"
        : "lines",
    go: () => {
      if (hit.kind === "contact") searchOn("contacts", "contacts-search", hit.id);
      else if (hit.kind === "invoice") {
        searchOn("invoices", "invoice-search", hit.id);
        editInvoice(hit.id);
      } else if (hit.kind === "bill") {
        searchOn("bills", "bill-search", hit.id);
        editBill(hit.id);
      } else if (hit.kind === "journal") openReport("manual");
      else {
        // The line chosen, on its own and in focus: it opened every line
        // from the same payee, with nothing marked.
        showPage("reconcile", "top");
        showOneLine(hit.id);
      }
    },
  }));
}

function pageMatches(query: string, limit: number): Destination[] {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word !== "");
  if (words.length === 0) return [];
  const phrase = words.join(" ");
  return [...actions(), ...destinations()]
    .flatMap((destination) => {
      const label = destination.label.toLowerCase();
      const haystack = `${label} ${destination.where.toLowerCase()} ${destination.words}`;
      if (!words.every((word) => haystack.includes(word))) return [];
      // Names before other words for them, so "gst" finds the GST pages
      // ahead of a report that merely mentions GST among its keywords.
      const score = label.startsWith(phrase) ? 0 : label.includes(phrase) ? 1 : 2;
      return [{ destination: { ...destination, category: "pages" as const }, score }];
    })
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map((scored) => scored.destination);
}

function matches(query: string): Destination[] {
  if (query.trim() === "") return [];
  return pageMatches(query, 8)
    .concat(query.trim().length >= 2 ? [...accountsMatching(query, 4), ...inTheBooks(query, 8)] : []);
}

let searchPageQuery = "";
let searchPageCategory: "all" | SearchCategory = "all";

/** Open Search on its own full page, optionally pre-filled with a query. */
export function openSearchPage(initialQuery?: string): void {
  if (initialQuery !== undefined) {
    searchPageQuery = initialQuery;
    searchPageCategory = "all";
  }
  showPage("search", "top");
  const input = document.getElementById("search-page-input");
  if (input instanceof HTMLInputElement) {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
}

const SEARCH_GROUPS: readonly { key: SearchCategory; label: string }[] = [
  { key: "pages", label: "Pages, reports & settings" },
  { key: "accounts", label: "Accounts" },
  { key: "contacts", label: "Contacts" },
  { key: "documents", label: "Invoices & bills" },
  { key: "lines", label: "Bank lines" },
  { key: "journals", label: "Manual journals" },
];

export function renderSearchPage(): void {
  const host = document.getElementById("search-page-body");
  if (host === null) return;
  host.textContent = "";

  const bar = document.createElement("div");
  bar.className = "search-page-bar";
  const input = document.createElement("input");
  input.id = "search-page-input";
  input.type = "search";
  input.className = "search-page-input";
  input.placeholder = "Search pages, settings, accounts, contacts, invoices, bills, bank lines, journals, or amounts\u2026";
  input.value = searchPageQuery;
  input.autocomplete = "off";
  bar.append(input);

  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "ghost";
  clearBtn.textContent = "Clear";
  clearBtn.hidden = searchPageQuery.trim() === "";
  bar.append(clearBtn);
  host.append(bar);

  const filters = document.createElement("div");
  filters.className = "chips search-page-filters";
  host.append(filters);

  const resultsHost = document.createElement("div");
  resultsHost.className = "search-page-results";
  host.append(resultsHost);

  const drawResults = (): void => {
    const q = searchPageQuery.trim();
    clearBtn.hidden = q === "";
    filters.textContent = "";
    resultsHost.textContent = "";

    if (q === "") {
      const tip = document.createElement("p");
      tip.className = "hint";
      tip.textContent =
        "Type a payee, invoice number, exact dollar amount (e.g. 125.00), account code (e.g. 400), report, or setting name.";
      resultsHost.append(tip);
      return;
    }

    const allHits: Destination[] = [
      ...pageMatches(q, 40),
      ...(q.length >= 2 ? [...accountsMatching(q, 50), ...inTheBooks(q, 100)] : []),
    ];

    const byCategory = new Map<SearchCategory, Destination[]>();
    for (const g of SEARCH_GROUPS) byCategory.set(g.key, []);
    for (const hit of allHits) {
      const key = hit.category ?? "pages";
      byCategory.get(key)?.push(hit);
    }

    const addChip = (key: "all" | SearchCategory, label: string, count: number): void => {
      if (key !== "all" && count === 0) return;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = searchPageCategory === key ? "chip active" : "chip";
      chip.textContent = `${label} (${count})`;
      chip.addEventListener("click", () => {
        searchPageCategory = key;
        drawResults();
      });
      filters.append(chip);
    };

    addChip("all", "All", allHits.length);
    for (const g of SEARCH_GROUPS) {
      addChip(g.key, g.label, byCategory.get(g.key)?.length ?? 0);
    }

    if (allHits.length === 0) {
      const empty = document.createElement("p");
      empty.className = "hint";
      empty.textContent = `Nothing matches "${q}": no page, setting, account, or record.`;
      resultsHost.append(empty);
      return;
    }

    for (const g of SEARCH_GROUPS) {
      if (searchPageCategory !== "all" && searchPageCategory !== g.key) continue;
      const groupHits = byCategory.get(g.key) ?? [];
      if (groupHits.length === 0) continue;

      const section = document.createElement("section");
      section.className = "search-page-group";
      const heading = document.createElement("h3");
      heading.textContent = `${g.label} (${groupHits.length})`;
      section.append(heading);

      const list = document.createElement("div");
      list.className = "search-page-list";
      for (const hit of groupHits) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "search-page-hit";
        const main = document.createElement("span");
        main.className = "search-page-hit-main";
        const title = document.createElement("strong");
        title.textContent = hit.label;
        const detail = document.createElement("small");
        detail.textContent = hit.where;
        main.append(title, detail);
        const arrow = document.createElement("span");
        arrow.className = "search-page-hit-arrow";
        arrow.setAttribute("aria-hidden", "true");
        arrow.textContent = "\u2192";
        btn.append(main, arrow);
        btn.addEventListener("click", () => hit.go());
        list.append(btn);
      }
      section.append(list);
      resultsHost.append(section);
    }
  };

  input.addEventListener("input", () => {
    searchPageQuery = input.value;
    searchPageCategory = "all";
    drawResults();
  });
  clearBtn.addEventListener("click", () => {
    searchPageQuery = "";
    searchPageCategory = "all";
    input.value = "";
    input.focus();
    drawResults();
  });

  drawResults();
}

function wireSearch(): void {
  const input = $<HTMLInputElement>("menu-search");
  const results = $("menu-search-results");
  let shown: Destination[] = [];
  let selected = 0;

  const close = (): void => {
    input.value = "";
    results.textContent = "";
    results.hidden = true;
    input.setAttribute("aria-expanded", "false");
    shown = [];
    selected = 0;
  };
  const go = (destination: Destination | undefined): void => {
    if (destination === undefined) return;
    close();
    input.blur();
    destination.go();
  };
  const draw = (): void => {
    const q = input.value.trim();
    const openFull: Destination = {
      label: q === "" ? "Open Search page \u2192" : `Open full search for "${q}" \u2192`,
      where: q === "" ? "Search across all pages, accounts & records" : "View all results on the Search page",
      words: "",
      go: () => openSearchPage(q),
    };
    shown = q === "" ? [openFull] : [...matches(input.value), openFull];
    selected = Math.min(selected, Math.max(shown.length - 1, 0));
    results.textContent = "";
    results.hidden = false;
    input.setAttribute("aria-expanded", "true");
    input.removeAttribute("aria-activedescendant");
    if (q !== "" && shown.length === 1) {
      const none = document.createElement("div");
      none.className = "menu-search-empty";
      none.textContent = `Nothing matches "${q}": no page, account or record.`;
      none.setAttribute("role", "status");
      results.append(none);
    }
    shown.forEach((destination, index) => {
      const option = document.createElement("button");
      option.type = "button";
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(index === selected));
      option.id = `menu-search-option-${index}`;
      if (index === selected) input.setAttribute("aria-activedescendant", option.id);
      const isFullLink = destination === openFull;
      option.className = [index === selected ? "selected" : "", isFullLink ? "menu-search-full-link" : ""]
        .filter(Boolean)
        .join(" ");
      const name = document.createElement("span");
      name.textContent = destination.label;
      const where = document.createElement("small");
      where.textContent = destination.where;
      option.append(name, where);
      // Pressed rather than clicked would blur the input first, which hides
      // the list before the click lands on it.
      option.addEventListener("pointerdown", (event) => event.preventDefault());
      option.addEventListener("click", () => go(destination));
      results.append(option);
    });
  };

  input.addEventListener("input", () => {
    selected = 0;
    draw();
  });
  input.addEventListener("focus", () => {
    selected = 0;
    draw();
  });
  input.addEventListener("blur", () => {
    results.hidden = true;
    input.setAttribute("aria-expanded", "false");
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (shown.length === 0) return;
      selected = (selected + (event.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length;
      draw();
    } else if (event.key === "Enter") {
      event.preventDefault();
      go(shown[selected]);
    } else if (event.key === "Escape") {
      close();
      input.blur();
    }
  });

  // A new invoice, bill or journal from anywhere: Alt+Shift and its letter,
  // which no browser keeps for itself.
  document.addEventListener("keydown", (event) => {
    if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) return;
    const key = event.code;
    if (key === "KeyI") {
      event.preventDefault();
      showPage("invoices", "top");
      startNewInvoice();
    } else if (key === "KeyB") {
      if (!billsAvailable()) return;
      event.preventDefault();
      showPage("bills", "top");
      startNewBill();
    } else if (key === "KeyJ") {
      event.preventDefault();
      startNewJournal();
    }
  });

  // Ctrl+K, as most apps have it now. A menu narrowed to icons has no room for
  // the box, so it is widened first.
  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (document.querySelector(".shell")?.classList.contains("narrow")) toggleNarrow();
      input.focus();
      input.select();
    }
  });
}

export function wireMenu(): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>(".sidebar-nav button[data-report]")) {
    button.addEventListener("click", () => afterPress(button, () => openReport(button.dataset["report"] ?? "home")));
  }
  for (const heading of document.querySelectorAll<HTMLButtonElement>(".sidebar-nav .sidebar-heading")) {
    heading.addEventListener("click", () => {
      const group = heading.closest<HTMLElement>(".sidebar-group");
      if (!group) return;
      const collapse = !group.classList.contains("collapsed");
      setCollapsed(group, collapse);
      storeGroup(group.dataset["group"] ?? "", collapse ? "closed" : "open");
    });
  }
  // Choosing a report from the picker can move the light between Reports and
  // one of the report items.
  $("report-kind").addEventListener("change", () => markSidebar(state.page));
  wireSearch();
  wireQuickAdd();
}

function wireQuickAdd(): void {
  const btn = document.getElementById("quick-add-btn");
  const menu = document.getElementById("quick-add-menu");
  if (!(btn instanceof HTMLButtonElement) || !(menu instanceof HTMLElement)) return;
  const close = (): void => {
    menu.hidden = true;
    btn.setAttribute("aria-expanded", "false");
  };
  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    const opening = menu.hidden;
    menu.hidden = !opening;
    btn.setAttribute("aria-expanded", String(opening));
  });
  for (const item of menu.querySelectorAll<HTMLButtonElement>("button[role='menuitem']")) {
    item.addEventListener("click", () => {
      close();
      const page = item.dataset["quickPage"];
      const report = item.dataset["quickReport"];
      if (report === "manual") {
        startNewJournal();
      } else if (report) {
        openReport(report);
      } else if (page === "invoices") {
        startNewInvoice();
      } else if (page === "bills") {
        startNewBill();
      } else if (page) {
        showPage(page as PageName);
      }
    });
  }
  document.addEventListener("click", (event) => {
    if (!menu.hidden && event.target instanceof Node && !menu.contains(event.target) && event.target !== btn) {
      close();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !menu.hidden) close();
  });
}

/**
 * Where Bank import sits: under Daily, or under Getting started once a bank feed is
 * connected.
 *
 * With a feed, transactions arrive on their own each time the books open, and
 * Bank import becomes somewhere visited to set things up rather than every
 * day. Moved rather than drawn twice, so its click handlers and its sub-links
 * go with it.
 */
export function placeBankImport(connected: boolean): void {
  const button = document.querySelector<HTMLButtonElement>('.sidebar-nav button[data-page="import"]');
  const sublinks = document.getElementById("sidebar-import-sublinks");
  if (button === null) return;
  const moving = sublinks === null ? [button] : [button, sublinks];
  if (connected) {
    const setup = document.querySelector('.sidebar-group[data-group="setup"] .sidebar-group-items');
    const after =
      setup?.querySelector("#sidebar-setup-sublinks") ??
      setup?.querySelector('button[data-page="migration"]');
    if (after) after.after(...moving);
    else setup?.prepend(...moving);
    return;
  }
  const daily = document.querySelector('.sidebar-group[data-group="today"] .sidebar-group-items');
  const after =
    daily?.querySelector('button[data-page="actions"]') ??
    daily?.querySelector("#sidebar-rules-sublinks") ??
    daily?.querySelector("#sidebar-reconcile-sublinks") ??
    daily?.querySelector('button[data-page="reconcile"]');
  if (after) after.after(...moving);
}
