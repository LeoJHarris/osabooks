import { record } from "./books.js";
import { showPage } from "./app.js";
import type { PageName } from "./app.js";
import { onboarding, sourceForTheseBooks } from "./migrate/onboarding-state.js";
import { state } from "./state.js";
import { savePart } from "./store.js";
import { emptyEntityModel, isForeign } from "@nzosa/core";
import type { JurisdictionId } from "@nzosa/core";
import { booksCountry } from "./country.js";

/**
 * Modules: what a set of books uses, so the rest can stay out of the way.
 *
 * Personal and rental books have no use for invoices, payroll, an IR10 or a
 * company's shareholders, and books that never came from Xero have no use for
 * its files and wording. Each module says whether it is on: explicitly, where
 * somebody has chosen, and otherwise from what the books already show -- the
 * entities' kinds and GST registration, where the books came from, whether
 * there are employees. Most modules follow the entities and are never asked.
 *
 * Off only ever hides. Nothing is posted, coded or reported differently, and
 * turning a module back on finds everything where it was.
 */

export type ModuleId =
  | "xero"
  | "sheet"
  | "rentals"
  | "personal"
  | "business"
  | "company"
  | "vehicle"
  | "payroll"
  | "gst"
  | "assets"
  | "nonprofit"
  | "trust"
  | "ir7"
  | "contacts"
  | "items"
  | "time"
  | "aupayroll"
  | "uspayroll"
  | "classes"
  | "jobs"
  | "currencies"
  | "budgets"
  | "register"
  | "statements";

/** Where an automatic answer comes from, said beside it. */
type Basis = "entities" | "source" | "data";

export type ModuleGroup = "business" | "planning" | "entities" | "personal" | "migration";

const MODULE_GROUPS: readonly { id: ModuleGroup; title: string }[] = [
  { id: "business", title: "Business & trading" },
  { id: "planning", title: "Planning, multi-currency & banking" },
  { id: "entities", title: "Trusts, partnerships & non-profits" },
  { id: "personal", title: "Personal & rentals" },
  { id: "migration", title: "Migration & imports" },
];

interface ModuleInfo {
  id: ModuleId;
  group: ModuleGroup;
  name: string;
  what: string;
  basis: Basis;
  inferred: () => boolean;
  /** What the books hold for it, said when it is off: "2 employees". */
  holds?: () => string | null;
  /**
   * The countries it exists in, where it is one country's forms and rules --
   * New Zealand's IR3, PAYE, GST return. Absent where it works anywhere.
   */
  countries?: readonly JurisdictionId[];
  /** The page it adds, opened from the Apps page. */
  opens?: string;
}

function entities() {
  return (state.ledger.entities ?? emptyEntityModel()).entities;
}

function source(): string | undefined {
  return sourceForTheseBooks() ?? onboarding().source;
}

const count = (n: number, one: string, many = `${one}s`): string | null => (n === 0 ? null : `${n} ${n === 1 ? one : many}`);

const xeroHeld = (): boolean => Object.keys(state.ledger.xeroBankNumbers ?? {}).length > 0;
const businesses = () => entities().filter((e) => (e.kind ?? "business") === "business");



export const MODULES: readonly ModuleInfo[] = [
  // --- Business & trading ---
  {
    id: "business",
    group: "business",
    opens: "invoices",
    name: "Business",
    what: "Invoices, money owed to you, prepayments, and the business's own tax return.",
    basis: "entities",
    inferred: () => businesses().length > 0,
    holds: () => count((state.ledger.invoices ?? []).length, "invoice"),
  },
  {
    id: "company",
    group: "business",
    opens: "bills",
    name: "Company",
    what: "Shareholders and their current accounts, and bills.",
    basis: "entities",
    inferred: () =>
      businesses().some((e) => e.structure === undefined || e.structure === "company") ||
      entities().some((e) => (e.shareholders ?? []).length > 0),
  },
  {
    id: "gst",
    group: "business",
    opens: "gst",
    countries: ["nz"],
    name: "GST",
    what: "GST returns, and reconciling them with what was filed.",
    basis: "entities",
    inferred: () => entities().some((e) => e.gstRegistered === true),
  },
  {
    id: "contacts",
    group: "business",
    name: "Customers & vendors",
    what: "Who the books deal with: addresses, terms and credit limits, statements, reminders and late fees.",
    basis: "data",
    // On for businesses outside New Zealand, where it came first; asked for in
    // New Zealand -- unless the books already raise invoices, which have
    // customers whether or not anybody has listed them.
    inferred: () =>
      (state.ledger.contacts ?? []).length > 0 ||
      (state.ledger.invoices ?? []).length > 0 ||
      (booksCountry().id !== "nz" && businesses().length > 0),
    holds: () => count((state.ledger.contacts ?? []).length, "customer or vendor", "customers and vendors"),
    opens: "contacts",
  },
  {
    id: "payroll",
    group: "business",
    opens: "payroll",
    countries: ["nz"],
    name: "Payroll",
    what: "Employees, pay runs, PAYE and employer filing.",
    basis: "data",
    inferred: () => (state.ledger.payroll?.employees ?? []).length > 0,
    holds: () => count((state.ledger.payroll?.employees ?? []).length, "employee"),
  },
  {
    id: "aupayroll",
    group: "business",
    opens: "aupayroll",
    countries: ["au"],
    name: "Payroll",
    what: "Employees, pay runs, PAYG withholding, super and Single Touch Payroll figures.",
    basis: "data",
    inferred: () => (state.ledger.auPayroll?.employees ?? []).length > 0,
    holds: () => count((state.ledger.auPayroll?.employees ?? []).length, "employee"),
  },
  {
    id: "uspayroll",
    group: "business",
    opens: "uspayroll",
    countries: ["us"],
    name: "Payroll",
    what: "Employees, pay runs with federal and state withholding, or a payroll service's register brought in; the W-2 figures.",
    basis: "data",
    inferred: () =>
      (state.ledger.usPayroll?.employees ?? []).length > 0 ||
      (state.ledger.manualJournals ?? []).some((j) => j.deleted === undefined && /payroll register/i.test(j.source ?? "")),
    holds: () =>
      count((state.ledger.manualJournals ?? []).filter((j) => j.deleted === undefined && /payroll register/i.test(j.source ?? "")).length, "payday"),
  },
  {
    id: "assets",
    group: "business",
    opens: "assets",
    name: "Fixed assets",
    what: "The asset register and depreciation.",
    basis: "data",
    inferred: () =>
      (state.ledger.assets ?? []).length > 0 ||
      businesses().length > 0 ||
      entities().some((e) => e.kind === "nonprofit" || e.kind === "trust"),
    holds: () => count((state.ledger.assets ?? []).length, "asset"),
  },
  {
    id: "items",
    group: "business",
    name: "Products & stock",
    what: "A price list that fills in invoice lines, and products kept in stock, tracked and counted.",
    basis: "data",
    inferred: () => (state.ledger.items ?? []).length > 0,
    holds: () => count((state.ledger.items ?? []).length, "product or service", "products and services"),
    opens: "items",
  },
  {
    id: "time",
    group: "business",
    name: "Time",
    what: "Hours worked for customers, and the invoice drafted from what is not billed yet.",
    basis: "data",
    inferred: () => (state.ledger.timeEntries ?? []).length > 0,
    holds: () => count((state.ledger.timeEntries ?? []).length, "time entry", "time entries"),
    opens: "time",
  },
  {
    id: "jobs",
    group: "business",
    name: "Jobs",
    what: "Work done for a customer, and what each job made: its invoices, bills and bank lines, income less costs.",
    basis: "data",
    inferred: () => (state.ledger.jobs?.jobs ?? []).length > 0,
    holds: () => count((state.ledger.jobs?.jobs ?? []).length, "job", "jobs"),
    opens: "jobs",
  },
  {
    id: "vehicle",
    group: "business",
    countries: ["nz"],
    name: "Company vehicle",
    what: "A vehicle's private use, taken out of a business's costs at year end.",
    basis: "data",
    inferred: () => (state.ledger.vehicleUse ?? []).length > 0,
    holds: () => count((state.ledger.vehicleUse ?? []).length, "vehicle entry", "vehicle entries"),
  },
  // --- Planning, multi-currency & banking ---
  {
    id: "budgets",
    group: "planning",
    name: "Budgets",
    what: "A budget for each income and expense account, and the budget beside what the books hold.",
    basis: "data",
    inferred: () => Object.keys(state.ledger.budgets ?? {}).length > 0,
    holds: () => count(Object.keys(state.ledger.budgets ?? {}).length, "year's budget", "years' budgets"),
    opens: "budgets",
  },
  {
    id: "classes",
    group: "planning",
    name: "Classes",
    what: "A second way to cut the profit and loss: by department, location or job.",
    basis: "data",
    inferred: () => (state.ledger.classes?.names ?? []).length > 0,
    holds: () => count((state.ledger.classes?.names ?? []).length, "class", "classes"),
    opens: "classes",
  },
  {
    id: "currencies",
    group: "planning",
    name: "Currencies",
    what: "Invoices, bills and bank accounts in other currencies, the exchange rates, and the gains and losses.",
    basis: "data",
    inferred: () =>
      Object.keys(state.ledger.fxRates ?? {}).length > 0 ||
      state.ledger.transactions.some((t) => isForeign(t.currency, booksCountry().currency)) ||
      (state.ledger.invoices ?? []).some((i) => isForeign(i.currency, booksCountry().currency)),
    holds: () => count(Object.keys(state.ledger.fxRates ?? {}).length, "currency", "currencies"),
    opens: "currencies",
  },
  {
    id: "register",
    group: "planning",
    name: "Registers",
    what: "Cash, petty cash and accounts with no bank feed, typed in line by line.",
    basis: "data",
    inferred: () => state.ledger.transactions.some((t) => t.source.importer === "register"),
    holds: () => count(state.ledger.transactions.filter((t) => t.source.importer === "register").length, "typed entry", "typed entries"),
    opens: "register",
  },
  {
    id: "statements",
    group: "planning",
    name: "Statement reconciliation",
    what: "Tick a bank statement's lines off against the books until the difference is nothing.",
    basis: "data",
    // New Zealand's books check each day's balance instead, so it is asked for there.
    inferred: () => booksCountry().id !== "nz" || (state.ledger.reconciliations ?? []).length > 0,
    holds: () => count((state.ledger.reconciliations ?? []).length, "statement"),
    opens: "statements",
  },
  // --- Trusts, partnerships & non-profits ---
  {
    id: "nonprofit",
    group: "entities",
    opens: "grants",
    countries: ["nz"],
    name: "Non-profit",
    what: "Grants and what became of them, and the reports a charity, society or club files.",
    basis: "entities",
    inferred: () => entities().some((e) => e.kind === "nonprofit"),
    holds: () => count((state.ledger.grants ?? []).length, "grant"),
  },
  {
    id: "trust",
    group: "entities",
    opens: "trustpeople",
    countries: ["nz"],
    name: "Trusts and estates",
    what: "A trust's people, beneficiary accounts and the IR6 return.",
    basis: "entities",
    inferred: () => entities().some((e) => e.kind === "trust"),
    holds: () => count(entities().filter((e) => e.kind === "trust").length, "trust"),
  },
  {
    id: "ir7",
    group: "entities",
    opens: "ir7",
    countries: ["nz"],
    name: "Partnerships and look-through companies",
    what: "The IR7 return and each partner or owner's share of the income.",
    basis: "entities",
    inferred: () => entities().some((e) => e.structure === "partnership" || (e.structure === "company" && e.lookThrough === true)),
  },
  // --- Personal & rentals ---
  {
    id: "personal",
    group: "personal",
    opens: "personalyear",
    countries: ["nz"],
    name: "Personal",
    what: "Personal year end and each person's IR3.",
    basis: "entities",
    inferred: () => entities().some((e) => e.kind === "personal"),
  },
  {
    id: "rentals",
    group: "personal",
    opens: "tenancies",
    countries: ["nz"],
    name: "Rentals",
    what: "Rental year end, rental information, property manager statements and rental schedules.",
    basis: "entities",
    inferred: () => entities().some((e) => e.kind === "residential" || e.kind === "commercial"),
  },
  // --- Migration & imports ---
  {
    id: "xero",
    group: "migration",
    opens: "check",
    name: "Xero import and check",
    what: "Bringing books across from Xero, and checking these against it.",
    basis: "source",
    inferred: () => source() === "xero" || xeroHeld(),
  },
  {
    id: "sheet",
    group: "migration",
    opens: "check",
    name: "Spreadsheet, QuickBooks, MYOB or GnuCash import",
    what: "Bringing in a coded spreadsheet, or books from QuickBooks, SlowBooks, MYOB or GnuCash, and checking these books' coding against it.",
    basis: "source",
    // Coded history from Xero is the Xero module's; this one is for a
    // spreadsheet. Loading Xero's files switched it on as well, and with it
    // the spreadsheet's steps and menus nobody needed.
    inferred: () =>
      source() === "sheet" ||
      (source() !== "xero" && !xeroHeld() && (state.ledger.reference ?? state.reference).length > 0),
  },
];

/** The modules Start here asks about: the ones nothing else answers. */
export const ASKED: readonly ModuleId[] = [
  "payroll",
  "aupayroll",
  "uspayroll",
  "vehicle",
  "assets",
  "business",
  "contacts",
  "items",
  "time",
  "classes",
  "jobs",
  "currencies",
  "budgets",
  "register",
  "statements",
];

const info = (id: ModuleId): ModuleInfo | undefined => MODULES.find((m) => m.id === id);

/** The modules that exist in these books' country: all of them in New Zealand. */
export function modulesHere(): readonly ModuleInfo[] {
  const here = booksCountry().id;
  return MODULES.filter((m) => m.countries === undefined || m.countries.includes(here));
}

/** Whether a module is on: as chosen, or as the books show. */
export function moduleOn(id: ModuleId): boolean {
  // A module belonging to another country's tax system is off, whatever was
  // chosen: these books cannot file that country's forms.
  const countries = info(id)?.countries;
  if (countries !== undefined && !countries.includes(booksCountry().id)) return false;
  const chosen = state.ledger.modules?.[id];
  return chosen ?? info(id)?.inferred() ?? true;
}

/**
 * Whether any of a space-separated list of modules is on. `!xero` stands for
 * Xero being off, for the words that take its place. `a+b` is a and b, and a
 * country's id (`nz`) is whether the books are kept there: the IR10 is
 * `business+nz`, a business's return in New Zealand.
 */
const COUNTRIES = new Set(["nz", "au", "us", "kr", "generic"]);
function termOn(term: string): boolean {
  if (term.startsWith("!")) return !termOn(term.slice(1));
  if (COUNTRIES.has(term)) return booksCountry().id === term;
  return moduleOn(term as ModuleId);
}
export function anyModuleOn(list: string): boolean {
  return list
    .split(/\s+/)
    .filter(Boolean)
    .some((either) => either.split("+").every(termOn));
}

/**
 * Starting profiles ("What best describes you?"): one click picks a clean set
 * of modules for common situations, leaving migration modules (`xero`, `sheet`)
 * untouched. Any individual module can still be toggled afterwards.
 */
export interface ModulePreset {
  id: string;
  name: string;
  what: string;
  on: readonly ModuleId[];
  countries?: readonly JurisdictionId[];
}

const MIGRATION_MODULES: ReadonlySet<ModuleId> = new Set(["xero", "sheet"]);

export const MODULE_PRESETS: readonly ModulePreset[] = [
  {
    id: "personal",
    name: "Personal",
    what: "Everyday personal accounts, spending and personal year end.",
    on: ["personal"],
  },
  {
    id: "personal-rental",
    name: "Personal + residential rental",
    what: "Personal accounts plus residential rental properties and rental schedules.",
    on: ["personal", "rentals"],
    countries: ["nz"],
  },
  {
    id: "commercial-rental",
    name: "Personal + commercial rental",
    what: "Personal accounts plus commercial rental property and GST returns.",
    on: ["personal", "rentals", "gst"],
    countries: ["nz"],
  },
  {
    id: "sole-trader",
    name: "Sole trader / Contractor",
    what: "Invoices, customers and fixed assets, without GST returns or payroll.",
    on: ["business", "contacts", "assets"],
  },
  {
    id: "sole-trader-gst",
    name: "Sole trader + GST",
    what: "Invoices, customers, fixed assets and GST returns.",
    on: ["business", "contacts", "assets", "gst"],
    countries: ["nz"],
  },
  {
    id: "company",
    name: "Trading company",
    what: "Invoices, bills, customers, fixed assets, GST and company tax.",
    on: ["business", "company", "contacts", "assets", "gst", "vehicle"],
  },
  {
    id: "company-payroll",
    name: "Business with staff",
    what: "Trading company modules plus payroll and employee filing.",
    on: ["business", "company", "contacts", "assets", "gst", "payroll", "aupayroll", "uspayroll", "vehicle"],
  },
  {
    id: "enterprise",
    name: "Medium / Multi-entity enterprise",
    what: "Full suite: payroll, products & stock, time, jobs, budgets, classes and multi-currency.",
    on: [
      "business",
      "company",
      "contacts",
      "assets",
      "gst",
      "payroll",
      "aupayroll",
      "uspayroll",
      "vehicle",
      "items",
      "time",
      "jobs",
      "budgets",
      "classes",
      "currencies",
    ],
  },
  {
    id: "trust",
    name: "Trust / Estate",
    what: "Trust people, beneficiary accounts, IR6 return and property or assets.",
    on: ["trust", "assets", "rentals"],
    countries: ["nz"],
  },
  {
    id: "partnership",
    name: "Partnership / Look-through company",
    what: "Invoices, customers, GST and the IR7 return.",
    on: ["business", "contacts", "assets", "gst", "ir7"],
    countries: ["nz"],
  },
  {
    id: "nonprofit",
    name: "Non-profit / Club / Charity",
    what: "Grants, donation receipts, annual performance report, IR9 and budgets.",
    on: ["nonprofit", "contacts", "assets", "budgets"],
    countries: ["nz"],
  },
];

/** The starting profiles relevant to these books' country. */
export function presetsHere(): readonly ModulePreset[] {
  const here = booksCountry().id;
  return MODULE_PRESETS.filter((p) => p.countries === undefined || p.countries.includes(here));
}

/** Whether the books' current non-migration modules match this profile. */
export function presetMatches(preset: ModulePreset): boolean {
  const want = new Set(preset.on);
  for (const m of modulesHere()) {
    if (MIGRATION_MODULES.has(m.id)) continue;
    if (moduleOn(m.id) !== want.has(m.id)) return false;
  }
  return true;
}

/** Apply a starting profile in one save, preserving migration modules (`xero`, `sheet`). */
export async function applyPreset(presetId: string): Promise<void> {
  const preset = presetsHere().find((p) => p.id === presetId);
  if (preset === undefined) return;
  const before = state.ledger.modules ?? {};
  const after: Partial<Record<ModuleId, boolean>> = {};
  for (const id of MIGRATION_MODULES) {
    if (before[id] !== undefined) after[id] = before[id];
  }
  const want = new Set(preset.on);
  for (const m of modulesHere()) {
    if (MIGRATION_MODULES.has(m.id)) continue;
    after[m.id] = want.has(m.id);
  }
  state.ledger = { ...state.ledger, modules: after };
  state.persistent = await savePart(state.ledger);
  await record("modules", `Profile: ${preset.name}`, before, after);
  applyModules();
}

/** Clear all manual module overrides so every module follows the books automatically. */
export async function resetModulesToAutomatic(): Promise<void> {
  const before = state.ledger.modules ?? {};
  if (Object.keys(before).length === 0) return;
  const after: Partial<Record<ModuleId, boolean>> = {};
  state.ledger = { ...state.ledger, modules: after };
  state.persistent = await savePart(state.ledger);
  await record("modules", "Modules: all automatic", before, after);
  applyModules();
}

/** Choose a module on or off, or -- with null -- back to following the books. */
export async function setModule(id: ModuleId, on: boolean | null): Promise<void> {
  const before = state.ledger.modules ?? {};
  const after: Partial<Record<ModuleId, boolean>> = { ...before };
  if (on === null) delete after[id];
  else after[id] = on;
  state.ledger = { ...state.ledger, modules: after };
  state.persistent = await savePart(state.ledger);
  const name = info(id)?.name ?? id;
  await record("modules", on === null ? `${name}: automatic` : `${name}: ${on ? "on" : "off"}`, before, after);
  applyModules();
}

/**
 * Hide everything marked for a module that is off: `data-module="payroll"`,
 * or several, any of which shows it, or `!xero` for what shows when it is off.
 */
export function applyModules(): void {
  for (const element of document.querySelectorAll<HTMLElement>("[data-module]")) {
    element.hidden = !anyModuleOn(element.dataset["module"] ?? "");
  }
  // A sidebar section with every page in it hidden goes too, rather than
  // leaving a heading with nothing under it (Year end, in books with no
  // rentals, no personal books and no adjustments to make).
  for (const group of document.querySelectorAll<HTMLElement>(".sidebar-group")) {
    group.hidden = ![...group.querySelectorAll<HTMLElement>(".sidebar-group-items > button")].some((b) => !b.hidden);
  }
  // Whatever else follows the modules: the reports a module adds.
  window.dispatchEvent(new Event("nzosa:modules-changed"));
}

/** How these books came, in words for a sentence: "Xero", "your spreadsheet". */
export function previousSystem(): string {
  if (moduleOn("xero")) return "Xero";
  if (moduleOn("sheet")) {
    // QuickBooks' and SlowBooks' files come through the same door.
    for (const t of state.ledger.transactions) {
      const importer = t.source?.importer ?? "";
      if (importer.startsWith("quickbooks")) return "QuickBooks";
      if (importer.startsWith("slowbooks")) return "SlowBooks";
      if (importer.startsWith("myob")) return "MYOB";
      if (importer.startsWith("gnucash")) return "GnuCash";
    }
    return "your spreadsheet";
  }
  return "your previous system";
}

/** What a year-end balance loaded from a trial balance is called: Xero's, where it came from Xero. */
export function yearEndFigure(): string {
  return moduleOn("xero") ? "Xero" : "Year-end figure";
}

/** The same, starting a sentence: "Xero", "Your spreadsheet". */
export function PreviousSystem(): string {
  const said = previousSystem();
  return said.charAt(0).toUpperCase() + said.slice(1);
}

const BASIS: Record<Basis, string> = {
  entities: "from your entities",
  source: "from where these books came from",
  data: "from what these books hold",
};

/**
 * Every module as a tile to click on or off, for Set up and Start here. Each
 * says whether it follows the books or was chosen, and a chosen one can go
 * back to following them.
 */
/**
 * `opening`: an Open button on each tile that is on, for the Modules page. Not
 * in Start here or Setup, where it would take somebody away part way through.
 */
export function modulesPanel(redraw: () => void, only?: readonly ModuleId[], opening = false): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "module-sections";

  if (only === undefined) {
    const presets = presetsHere();
    if (presets.length > 0) {
      const box = document.createElement("section");
      box.className = "module-presets";
      const head = document.createElement("div");
      head.className = "module-presets-head";
      const titleWrap = document.createElement("div");
      const h = document.createElement("h4");
      h.className = "module-group-heading";
      h.textContent = "What best describes you?";
      const sub = document.createElement("p");
      sub.className = "module-presets-note";
      sub.textContent =
        "Pick a starting profile to turn on just the modules you need. You can still toggle any module below, and nothing in your books is ever deleted.";
      titleWrap.append(h, sub);
      head.append(titleWrap);
      if (Object.keys(state.ledger.modules ?? {}).length > 0) {
        const resetAll = document.createElement("button");
        resetAll.type = "button";
        resetAll.className = "link-button";
        resetAll.textContent = "Reset all to automatic";
        resetAll.addEventListener("click", () => {
          resetAll.disabled = true;
          void resetModulesToAutomatic().then(redraw);
        });
        head.append(resetAll);
      }
      box.append(head);

      const grid = document.createElement("div");
      grid.className = "module-preset-grid";
      for (const preset of presets) {
        const active = presetMatches(preset);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `module-preset${active ? " on" : ""}`;
        btn.setAttribute("aria-pressed", String(active));
        const top = document.createElement("span");
        top.className = "module-top";
        const name = document.createElement("span");
        name.className = "module-name";
        name.textContent = preset.name;
        top.append(name);
        if (active) {
          const pill = document.createElement("span");
          pill.className = "module-state";
          pill.textContent = "Active";
          top.append(pill);
        }
        const what = document.createElement("span");
        what.className = "module-what";
        what.textContent = preset.what;
        btn.append(top, what);
        btn.addEventListener("click", () => {
          btn.disabled = true;
          void applyPreset(preset.id).then(redraw);
        });
        grid.append(btn);
      }
      box.append(grid);
      wrap.append(box);
    }
  }

  const visible = modulesHere().filter((m) => only === undefined || only.includes(m.id));
  for (const group of MODULE_GROUPS) {
    const items = visible.filter((m) => m.group === group.id);
    if (items.length === 0) continue;
    const section = document.createElement("section");
    section.className = "module-section";
    const heading = document.createElement("h4");
    heading.className = "module-group-heading";
    heading.textContent = group.title;
    section.append(heading);
    const grid = document.createElement("div");
    grid.className = "module-tiles";
    for (const module of items) {
      const chosen = state.ledger.modules?.[module.id];
      const on = moduleOn(module.id);
      const tile = document.createElement("div");
      tile.className = `module-tile ${on ? "on" : "off"}`;

      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "module-toggle";
      toggle.setAttribute("aria-pressed", String(on));
      toggle.title = on ? `Turn ${module.name} off` : `Turn ${module.name} on`;
      const top = document.createElement("span");
      top.className = "module-top";
      const name = document.createElement("span");
      name.className = "module-name";
      name.textContent = module.name;
      const pill = document.createElement("span");
      pill.className = "module-state";
      pill.textContent = on ? "On" : "Off";
      top.append(name, pill);
      const what = document.createElement("span");
      what.className = "module-what";
      what.textContent = module.what;
      toggle.append(top, what);
      toggle.addEventListener("click", () => {
        toggle.disabled = true;
        void setModule(module.id, !on).then(redraw);
      });

      tile.title = chosen === undefined ? `Automatic, ${BASIS[module.basis]}` : "";
      tile.append(toggle);
      if (chosen !== undefined) {
        const foot = document.createElement("div");
        foot.className = "module-foot";
        const reset = document.createElement("button");
        reset.type = "button";
        reset.className = "link-button";
        reset.textContent = "Make automatic";
        reset.addEventListener("click", () => {
          void setModule(module.id, null).then(redraw);
        });
        foot.append("Chosen · ", reset);
        tile.append(foot);
      }
      if (opening && on && module.opens !== undefined) {
        const opens = module.opens;
        const go = document.createElement("button");
        go.type = "button";
        go.className = "small module-open";
        go.textContent = "Open";
        go.addEventListener("click", () => showPage(opens as PageName));
        tile.append(go);
      }
      const held = on ? null : (module.holds?.() ?? null);
      if (held !== null) {
        const warn = document.createElement("div");
        warn.className = "module-held";
        warn.textContent = `Off, but these books hold ${held}. Nothing is lost; it is only hidden.`;
        tile.append(warn);
      }
      grid.append(tile);
    }
    section.append(grid);
    wrap.append(section);
  }
  return wrap;
}
