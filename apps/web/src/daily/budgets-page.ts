import {
  annualToMonthly,
  isCostType,
  isIncomeType,
  localToday,
  monthlyBudgetVsActual,
  parseAmount,
} from "@nzosa/core";
import type { Cents } from "@nzosa/core";
import { redraw } from "../app.js";
import { bookYears, postedJournals, record } from "../books.js";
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

export function renderBudgets(): void {
  const body = $("budgets-body");
  body.textContent = "";
  const accounts = state.chart.filter((a) => isIncome(a.type) || isCost(a.type));
  if (accounts.length === 0) {
    body.append(note("No income or expense accounts yet. Set up the chart of accounts first."));
    return;
  }

  const controls = document.createElement("div");
  controls.className = "contacts-controls";
  const pick = document.createElement("select");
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
      const before = state.ledger.monthlyBudgets ?? {};
      const nextForYear: Record<string, Cents[]> = { ...(before[yearKey] ?? {}) };
      for (const [code, annual] of Object.entries(heldAnnual)) {
        if (annual && annual !== 0) nextForYear[code] = annualToMonthly(annual as Cents);
      }
      const next = { ...before, [yearKey]: nextForYear };
      state.ledger = { ...state.ledger, monthlyBudgets: next };
      void savePart(state.ledger).then(() => {
        void record("budgets", `Split annual budgets across 12 months for ${yearKey}`, before, next);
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
      const before = state.ledger.budgets ?? {};
      const forYear = { ...(before[yearKey] ?? {}) };
      if (parsed === 0) delete forYear[account.code];
      else forYear[account.code] = parsed;
      const next = { ...before, [yearKey]: forYear };
      state.ledger = { ...state.ledger, budgets: next };
      box.value = parsed === 0 ? "" : (parsed / 100).toFixed(2);
      void savePart(state.ledger).then(() =>
        record("budgets", `Budget ${yearKey} for ${account.name}: ${booksMoney(parsed)}`, before, next),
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
        const beforeMonthly = state.ledger.monthlyBudgets ?? {};
        const nextMonths = [...rowMonths];
        nextMonths[i] = parsed;
        const forYear = { ...(beforeMonthly[yearKey] ?? {}), [account.code]: nextMonths };
        const annualSum = nextMonths.reduce((s, x) => s + x, 0);
        const beforeAnnual = state.ledger.budgets ?? {};
        const nextAnnualForYear = { ...(beforeAnnual[yearKey] ?? {}) };
        if (annualSum === 0) delete nextAnnualForYear[account.code];
        else nextAnnualForYear[account.code] = annualSum;

        state.ledger = {
          ...state.ledger,
          monthlyBudgets: { ...beforeMonthly, [yearKey]: forYear },
          budgets: { ...beforeAnnual, [yearKey]: nextAnnualForYear },
        };
        void savePart(state.ledger).then(() => {
          void record("budgets", `Monthly budget ${yearKey} for ${account.name}`, beforeMonthly, state.ledger.monthlyBudgets);
          redraw("budgets");
        });
      });
      td.append(box);
      tr.append(td);
    }

    const v = varianceRows.get(account.code);
    const annualTotal = rowMonths.reduce((s, x) => s + x, 0);
    for (const val of [annualTotal, v?.ytdActual ?? 0, v?.ytdVariance ?? -annualTotal]) {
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
