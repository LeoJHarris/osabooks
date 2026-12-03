import {
  accountEntityKey,
  annualToMonthly,
  emptyEntityModel,
  isCostType,
  isIncomeType,
  localToday,
  monthlyBudgetVsActual,
  parseAmount,
} from "@nzosa/core";
import type { Cents } from "@nzosa/core";
import { redraw } from "../app.js";
import { bookYears, postedJournals, record } from "../books.js";
import type { BudgetsHeld } from "../events.js";
import { booksCurrency, booksMoney } from "../country.js";
import { $, state } from "../state.js";
import { savePart } from "../store.js";
import { monthsOfTaxYear, taxYearEndShort, taxYearOf, taxYearStart } from "../tax-year.js";
import { note } from "../ui.js";

/**
 * Budgets: annual and 12-month per-account budgets with live YTD variance.
 */

let year: number | null = null;
let mode: "annual" | "monthly" = "annual";

const isIncome = (type: string): boolean => isIncomeType(type);
const isCost = (type: string): boolean => isCostType(type);

/**
 * Both kinds of budget, for History. Undoing a monthly edit has to put the
 * year's total back as well, and undoing an annual edit the months: recorded
 * as annual budgets alone, undoing a monthly edit wrote the months into the
 * annual budgets.
 */
function budgetsNow(): BudgetsHeld {
  return { annual: state.ledger.budgets ?? {}, monthly: state.ledger.monthlyBudgets ?? {} };
}

/** The months of the year that have begun, for a year-to-date figure: all 12 of a past year. */
function monthsBegun(fy: number): number {
  const today = localToday();
  const start = taxYearStart(fy);
  const elapsed = (Number(today.slice(0, 4)) - Number(start.slice(0, 4))) * 12 + (Number(today.slice(5, 7)) - Number(start.slice(5, 7))) + 1;
  return Math.min(12, Math.max(1, elapsed));
}

/** Put focus back on the box it was in, after the page is drawn again. */
function redrawKeepingFocus(): void {
  const label = document.activeElement instanceof HTMLInputElement ? document.activeElement.getAttribute("aria-label") : null;
  redraw("budgets");
  if (label === null) return;
  const again = [...$("budgets-body").querySelectorAll<HTMLInputElement>("input[aria-label]")].find((box) => box.getAttribute("aria-label") === label);
  again?.focus();
}

export function renderBudgets(): void {
  const body = $("budgets-body");
  body.textContent = "";
  // With an entity chosen at the top, its own accounts and those given to none.
  const model = state.ledger.entities ?? emptyEntityModel();
  const accounts = state.chart.filter(
    (a) =>
      (isIncome(a.type) || isCost(a.type)) &&
      (state.entityFilter === "" || (model.accounts[accountEntityKey(a)] ?? state.entityFilter) === state.entityFilter),
  );
  if (accounts.length === 0) {
    body.append(note("No income or expense accounts yet. Set up the chart of accounts first."));
    return;
  }

  const controls = document.createElement("div");
  controls.className = "contacts-controls";
  const pick = document.createElement("select");
  pick.setAttribute("aria-label", "Year");
  const now = taxYearOf(localToday());
  const reached = bookYears().filter((y) => y <= now);
  if (year === null) year = reached.includes(now) || reached.length === 0 ? now : Math.max(...reached);
  for (const y of [...new Set([year, now - 1, now, now + 1])].sort((a, b) => a - b)) {
    const option = document.createElement("option");
    option.value = String(y);
    option.textContent = `Year to ${taxYearEndShort(y)}`;
    option.selected = y === year;
    pick.append(option);
  }
  pick.addEventListener("change", () => {
    year = Number(pick.value);
    redraw("budgets");
  });

  const modeBtn = document.createElement("button");
  modeBtn.type = "button";
  modeBtn.textContent = mode === "annual" ? "Switch to monthly (12 months)" : "Switch to annual";
  modeBtn.addEventListener("click", () => {
    mode = mode === "annual" ? "monthly" : "annual";
    redraw("budgets");
  });
  controls.append(pick, modeBtn);

  const yearKey = String(year);
  const heldAnnual = state.ledger.budgets?.[yearKey] ?? {};
  const heldMonthly = state.ledger.monthlyBudgets?.[yearKey] ?? {};

  if (mode === "monthly") {
    const splitBtn = document.createElement("button");
    splitBtn.type = "button";
    splitBtn.textContent = "Split annual budgets evenly across 12 months";
    splitBtn.addEventListener("click", () => {
      const held = budgetsNow();
      const before = held.monthly;
      const nextForYear: Record<string, Cents[]> = { ...(before[yearKey] ?? {}) };
      for (const [code, annual] of Object.entries(heldAnnual)) {
        if (annual && annual !== 0) nextForYear[code] = annualToMonthly(annual as Cents);
      }
      const next = { ...before, [yearKey]: nextForYear };
      state.ledger = { ...state.ledger, monthlyBudgets: next };
      void savePart(state.ledger).then(() => {
        void record("budgets", `Split annual budgets across 12 months for ${yearKey}`, held, budgetsNow());
        redraw("budgets");
      });
    });
    controls.append(splitBtn);
  }

  body.append(controls);

  if (mode === "annual") {
    renderAnnualTable(body, accounts, yearKey, heldAnnual);
  } else {
    renderMonthlyTable(body, accounts, year, yearKey, heldAnnual, heldMonthly);
  }
}

function renderAnnualTable(
  body: HTMLElement,
  accounts: typeof state.chart,
  yearKey: string,
  held: Record<string, number>,
): void {
  const table = document.createElement("table");
  table.className = "report-table owner-table";
  table.innerHTML = "<thead><tr><th>Account</th><th>Type</th><th>Budget for the year</th></tr></thead>";
  const tbody = document.createElement("tbody");
  for (const account of accounts) {
    const tr = document.createElement("tr");
    const name = document.createElement("td");
    name.className = "report-name";
    name.textContent = `${account.code} ${account.name}`.trim();
    const type = document.createElement("td");
    type.className = "report-name";
    type.textContent = isIncome(account.type) ? "Income" : "Expense";
    const cell = document.createElement("td");
    const box = document.createElement("input");
    box.type = "text";
    box.inputMode = "decimal";
    box.value = held[account.code] === undefined ? "" : (held[account.code]! / 100).toFixed(2);
    box.placeholder = "0.00";
    box.setAttribute("aria-label", `Budget for ${account.name}`);
    box.addEventListener("change", () => {
      const text = box.value.trim();
      const parsed = text === "" ? 0 : parseAmount(text, booksCurrency());
      if (parsed === null) {
        box.value = held[account.code] === undefined ? "" : (held[account.code]! / 100).toFixed(2);
        return;
      }
      const both = budgetsNow();
      const before = both.annual;
      const forYear = { ...(before[yearKey] ?? {}) };
      if (parsed === 0) delete forYear[account.code];
      else forYear[account.code] = parsed;
      const next = { ...before, [yearKey]: forYear };
      // Months set for the account added to the old total: a new total is
      // spread evenly again, rather than the months saying one thing and the
      // year another.
      const monthsForYear = { ...(both.monthly[yearKey] ?? {}) };
      const hadMonths = monthsForYear[account.code] !== undefined;
      delete monthsForYear[account.code];
      const monthly = hadMonths ? { ...both.monthly, [yearKey]: monthsForYear } : both.monthly;
      state.ledger = { ...state.ledger, budgets: next, monthlyBudgets: monthly };
      box.value = parsed === 0 ? "" : (parsed / 100).toFixed(2);
      void savePart(state.ledger).then(() =>
        record("budgets", `Budget ${yearKey} for ${account.name}: ${booksMoney(parsed)}`, both, budgetsNow()),
      );
    });
    cell.append(box);
    tr.append(name, type, cell);
    tbody.append(tr);
  }
  table.append(tbody);
  body.append(table);
  body.append(note("Compare against actuals on Reports → Budget vs actual, or switch to monthly mode for a 12-month grid."));
}

function renderMonthlyTable(
  body: HTMLElement,
  accounts: typeof state.chart,
  fy: number,
  yearKey: string,
  heldAnnual: Record<string, number>,
  heldMonthly: Record<string, Cents[]>,
): void {
  const months = monthsOfTaxYear(fy);
  const byCode = new Map(accounts.map((a) => [a.code, a]));
  const combined: Record<string, readonly Cents[]> = {};
  for (const a of accounts) {
    if (heldMonthly[a.code] !== undefined) combined[a.code] = heldMonthly[a.code]!;
    else if (heldAnnual[a.code]) combined[a.code] = annualToMonthly(heldAnnual[a.code]! as Cents);
  }
  const varianceRows = new Map(
    monthlyBudgetVsActual({ year: fy, accounts: combined }, postedJournals(), {
      yearStart: taxYearStart(fy),
      isIncome: (code) => isIncome(byCode.get(code)?.type ?? ""),
      // Year to date against the budget for the same months, not the year's.
      throughMonth: monthsBegun(fy),
    }).map((r) => [r.accountCode, r]),
  );

  const wrap = document.createElement("div");
  wrap.style.overflowX = "auto";
  const table = document.createElement("table");
  table.className = "report-table";
  const headRow = document.createElement("tr");
  for (const label of [
    "Account",
    ...months.map((m) => m.label),
    "Annual budget",
    "YTD actual",
    "Variance",
  ]) {
    const th = document.createElement("th");
    th.textContent = label;
    headRow.append(th);
  }
  const thead = document.createElement("thead");
  thead.append(headRow);
  const tbody = document.createElement("tbody");

  for (const account of accounts) {
    const tr = document.createElement("tr");
    const name = document.createElement("td");
    name.className = "report-name";
    name.textContent = `${account.code} ${account.name}`.trim();
    tr.append(name);

    const rowMonths: Cents[] = Array.from(
      { length: 12 },
      (_, i) => (combined[account.code]?.[i] ?? 0) as Cents,
    );
    for (let i = 0; i < 12; i++) {
      const td = document.createElement("td");
      const box = document.createElement("input");
      box.type = "text";
      box.inputMode = "decimal";
      box.style.width = "5.5rem";
      box.value = rowMonths[i] === 0 ? "" : (rowMonths[i]! / 100).toFixed(2);
      box.placeholder = "0.00";
      box.setAttribute("aria-label", `${account.name} ${months[i]?.label ?? `M${i + 1}`}`);
      box.addEventListener("change", () => {
        const text = box.value.trim();
        const parsed = text === "" ? (0 as Cents) : parseAmount(text, booksCurrency());
        if (parsed === null) {
          box.value = rowMonths[i] === 0 ? "" : (rowMonths[i]! / 100).toFixed(2);
          return;
        }
        const held = budgetsNow();
        const beforeMonthly = held.monthly;
        const nextMonths = [...rowMonths];
        nextMonths[i] = parsed;
        const forYear = { ...(beforeMonthly[yearKey] ?? {}), [account.code]: nextMonths };
        const annualSum = nextMonths.reduce((s, x) => s + x, 0);
        const beforeAnnual = held.annual;
        const nextAnnualForYear = { ...(beforeAnnual[yearKey] ?? {}) };
        if (annualSum === 0) delete nextAnnualForYear[account.code];
        else nextAnnualForYear[account.code] = annualSum;

        state.ledger = {
          ...state.ledger,
          monthlyBudgets: { ...beforeMonthly, [yearKey]: forYear },
          budgets: { ...beforeAnnual, [yearKey]: nextAnnualForYear },
        };
        void savePart(state.ledger).then(() => {
          void record("budgets", `Monthly budget ${yearKey} for ${account.name}`, held, budgetsNow());
          redrawKeepingFocus();
        });
      });
      td.append(box);
      tr.append(td);
    }

    const v = varianceRows.get(account.code);
    const annualTotal = rowMonths.reduce((s, x) => s + x, 0);
    const ytdBudget = rowMonths.slice(0, monthsBegun(fy)).reduce((s, x) => s + x, 0);
    for (const val of [annualTotal, v?.ytdActual ?? 0, v?.ytdVariance ?? -ytdBudget]) {
      const td = document.createElement("td");
      td.className = "report-amount";
      td.textContent = booksMoney(val);
      tr.append(td);
    }
    tbody.append(tr);
  }

  table.append(thead, tbody);
  wrap.append(table);
  body.append(wrap);
}
