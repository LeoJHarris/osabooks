import { accountsForEditing, bankLabel, ledgerAccountFor, postedJournals } from "../books.js";
import { subTypesNotice } from "./subtype-review.js";
import { state } from "../state.js";
import { note } from "../ui.js";
import { accountEntityKey, canonicalType, cashFlowFromJournals, emptyEntityModel, indirectCashFlowFromJournals, isLoanBank } from "@nzosa/core";
import type { CashFlowStatement, DateRange } from "@nzosa/core";
import { taxYearEndSaid, monthsOfTaxYear } from "../tax-year.js";
import { booksLocale, reportMoney } from "../country.js";
import { periodHeading, reportRange, wholeYear } from "./report-period.js";

/** A day in words: "1 April 2025". */
function daySaid(date: string): string {
  return new Date(`${date}T00:00:00`).toLocaleDateString(booksLocale(), { day: "numeric", month: "long", year: "numeric" });
}

/**
 * The statement of cash flows, for the entity the page is filtered to.
 *
 * Built from the same coding as the profit and loss, splits expanded, so a
 * line coded to sales is operating cash here and sales there. The entity's
 * own bank accounts are the ones it holds money in -- as ticked on Entities &
 * accounts -- and with no entity chosen, every account in these books.
 */

function money(cents: number): string {
  return reportMoney(cents);
}

function statementFor(period: DateRange, banks: ReadonlySet<string>, excludeAdjusting = false): CashFlowStatement | null {
  const rows = accountsForEditing();
  const types = new Map(rows.map(({ account, label }) => [label, account.type]));
  const typesByCode = new Map(rows.map(({ account }) => [account.code, account.type]));
  const names = new Map(rows.map(({ account, label }) => [label, account.name]));
  const namesByCode = new Map(rows.map(({ account }) => [account.code, account.name]));
  const opening = state.ledger.openingBalances;
  const allJournals = postedJournals();
  const journals = excludeAdjusting ? allJournals.filter((j) => j.adjusting !== true) : allJournals;
  if (journals.length === 0) return null;
  // Every other bank account, a loan or another entity's: money moved to
  // one is a transfer, named as the account is.
  const everyBank = new Set(state.ledger.transactions.map((t) => t.account));
  const otherBanks = new Map([...everyBank].filter((b) => !banks.has(b) || isLoanAccount(b)).map((b) => [b, bankLabel(b)]));
  const model = state.ledger.entities ?? emptyEntityModel();
  const activeEntity = model.entities.find((e) => e.id === state.entityFilter);
  const accountByCode = new Map(rows.map(({ account }) => [account.code, account]));
  const belongsToEntity = activeEntity === undefined
    ? undefined
    : (code: string): boolean => {
        const acc = accountByCode.get(code);
        if (acc === undefined) return false;
        const owner = model.accounts[accountEntityKey(acc)];
        return owner === activeEntity.id;
      };
  const opts = {
    journals,
    period,
    banks,
    loanAccounts: new Set([...everyBank].filter(isLoanAccount)),
    otherBanks,
    typeOf: (code: string) => typesByCode.get(code) ?? types.get(code) ?? null,
    detailTypeOf: (code: string) => accountByCode.get(code)?.detailType,
    nameOf: (code: string) => namesByCode.get(code) ?? names.get(code) ?? code,
    ...(opening !== undefined ? { opening: { asAt: opening.asAt, accounts: opening.accounts } } : {}),
    ...(belongsToEntity !== undefined ? { belongsToEntity } : {}),
  };
  return method === "indirect" ? indirectCashFlowFromJournals(opts) : cashFlowFromJournals(opts);
}

/**
 * Whether a bank account is a loan rather than cash: as ticked on Entities &
 * accounts, or else by what it is called (a home loan, a mortgage, TotalMoney).
 */
function isLoanAccount(account: string): boolean {
  return isLoanBank(state.ledger.entities, account, bankLabel(account));
}

/**
 * The chart's own bank accounts that no statement is linked to -- a savings
 * account kept by opening balance and journals, with no lines imported -- by
 * the code they are posted under. The balance sheet counts them as cash, so
 * the cash flow has to: left out, its closing cash fell short of the balance
 * sheet's by exactly their balance.
 */
function chartOnlyBanks(entityId?: string): string[] {
  const model = state.ledger.entities ?? emptyEntityModel();
  return state.chart
    .filter((a) => a.code.trim() !== "" && canonicalType(a.type) === "bank" && ledgerAccountFor(a.name, a) === null)
    .filter((a) => entityId === undefined || model.accounts[accountEntityKey(a)] === entityId)
    .map((a) => a.code.trim());
}

/** The bank accounts the page's entity holds money in, or every one. */
function banksNow(): { banks: Set<string>; title: string } {
  const model = state.ledger.entities ?? emptyEntityModel();
  const entity = model.entities.find((e) => e.id === state.entityFilter);
  const all = new Set([...state.ledger.transactions.map((t) => t.account), ...chartOnlyBanks()]);
  if (entity === undefined) return { banks: all, title: "All accounts" };
  const mine = new Set([
    ...Object.entries(model.banks)
      .filter(([, ids]) => ids.includes(entity.id))
      .map(([bank]) => bank),
    ...chartOnlyBanks(entity.id),
  ]);
  return { banks: mine, title: entity.name };
}

let byMonth = false;
let method: "direct" | "indirect" = "direct";

export function renderCashFlow(body: HTMLElement, year: number, excludeAdjusting = false): void {
  const { banks, title } = banksNow();
  const heading = document.createElement("h3");
  heading.textContent = wholeYear(year)
    ? `${title} — Statement of cash flows, year to ${taxYearEndSaid(year)}`
    : `${title} — Statement of cash flows, ${periodHeading(year)}`;
  body.append(heading);
  if (banks.size === 0) {
    body.append(
      note(
        `No bank account is ticked for ${title}, so it holds no cash here. Tick its accounts on ` +
          "Entities & accounts, or choose all entities.",
      ),
    );
    return;
  }
  const period = reportRange(year);
  const statement = statementFor(period, banks, excludeAdjusting);

  const toggleBar = document.createElement("div");
  toggleBar.style.display = "flex";
  toggleBar.style.gap = "1rem";
  toggleBar.style.flexWrap = "wrap";
  toggleBar.style.marginBottom = "0.5rem";

  const methodLabel = document.createElement("label");
  methodLabel.textContent = "Method ";
  const methodPick = document.createElement("select");
  methodPick.setAttribute("aria-label", "Cash flow method");
  for (const [val, label] of [["direct", "Direct"], ["indirect", "Indirect (from Net Profit)"]] as const) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = label;
    opt.selected = method === val;
    methodPick.append(opt);
  }
  methodPick.addEventListener("change", () => {
    method = methodPick.value === "indirect" ? "indirect" : "direct";
    body.textContent = "";
    renderCashFlow(body, year, excludeAdjusting);
  });
  methodLabel.append(methodPick);
  toggleBar.append(methodLabel);

  const toggle = document.createElement("label");
  const tick = document.createElement("input");
  tick.type = "checkbox";
  tick.checked = byMonth;
  tick.addEventListener("change", () => {
    byMonth = tick.checked;
    body.textContent = "";
    renderCashFlow(body, year, excludeAdjusting);
  });
  toggle.append(tick, " Month by month");
  toggleBar.append(toggle);
  body.append(toggleBar);
  const unconfirmed = subTypesNotice("the cash flow");
  if (unconfirmed !== null) body.append(unconfirmed);

  // After the switches, so the other source can still be chosen.
  if (statement === null) {
    body.append(note("No transactions yet."));
    return;
  }

  if (byMonth) {
    body.append(monthly(year, banks, excludeAdjusting));
  } else {
    const table = document.createElement("table");
    table.className = "report-table";
    const tbody = document.createElement("tbody");
    const row = (label: string, amount: number | null, cls = ""): void => {
      const tr = document.createElement("tr");
      if (cls !== "") tr.className = cls;
      const name = document.createElement("td");
      name.className = "report-name";
      name.textContent = label;
      const value = document.createElement("td");
      value.className = "report-amount";
      value.textContent = amount === null ? "" : money(amount);
      tr.append(name, value);
      tbody.append(tr);
    };
    for (const section of statement.sections) {
      row(section.title, null, "report-section");
      for (const line of section.lines) row(line.label, line.amount);
      if (section.activity === "operating" && statement.uncodedCount > 0) {
        row(`Not coded to an account yet (${statement.uncodedCount} lines)`, statement.uncoded);
      }
      row(`Net cash from ${section.activity} activities`, section.total, "report-total");
    }
    row("Net increase (decrease) in cash", statement.netChange, "report-total");
    row(`Cash at ${daySaid(period.from)}`, statement.openingCash);
    row(`Cash at ${daySaid(period.to)}`, statement.closingCash, "report-total");
    table.append(tbody);
    body.append(table);
  }

  if (!statement.openingKnown) {
    body.append(
      note(
        "Not every bank account has an opening balance, so cash at the start counts only the ones " +
          "that do. Enter them on Opening balances.",
      ),
    );
  }
  if (statement.uncodedCount > 0) {
    body.append(
      note(
        `${statement.uncodedCount} bank lines in the year are not coded yet, so they are shown on their ` +
          "own under operating activities. Coding them puts each under its proper heading.",
      ),
    );
  }
  const cash = [...banks].filter((b) => !isLoanAccount(b));
  const loans = [...banks].filter(isLoanAccount);
  body.append(
    note(
      `Cash is the money in ${cash.map((b) => bankLabel(b)).join(", ")}. A transfer between two of ` +
        "these is not cash moving and is left out; one to another entity's account is financing." +
        (loans.length > 0
          ? ` ${loans.map((b) => bankLabel(b)).join(", ")} ${loans.length === 1 ? "is a loan" : "are loans"}, ` +
            "not cash: money paid into or drawn from one is shown under financing."
          : ""),
    ),
  );
}

/** The three headings, the change and the closing cash, a column for each month. */
function monthly(year: number, banks: ReadonlySet<string>, excludeAdjusting = false): HTMLElement {
  const months: { label: string; s: CashFlowStatement | null }[] = [];
  // The books' own year: April to March in New Zealand, July to June in Australia.
  // The months of the period chosen, or of the whole year.
  const period = reportRange(year);
  for (const { label, from, to } of monthsOfTaxYear(year, booksLocale())) {
    if (to < period.from || from > period.to) continue;
    months.push({ label, s: statementFor({ from, to }, banks, excludeAdjusting) });
  }
  const table = document.createElement("table");
  table.className = "report-table cash-flow-months";
  const head = document.createElement("thead");
  head.innerHTML = `<tr><th></th>${months.map((m) => `<th class="report-amount">${m.label}</th>`).join("")}</tr>`;
  const tbody = document.createElement("tbody");
  const row = (label: string, pick: (s: CashFlowStatement) => number, cls = ""): void => {
    const tr = document.createElement("tr");
    if (cls !== "") tr.className = cls;
    const name = document.createElement("td");
    name.className = "report-name";
    name.textContent = label;
    tr.append(name);
    for (const m of months) {
      const td = document.createElement("td");
      td.className = "report-amount";
      td.textContent = m.s === null ? "" : money(pick(m.s));
      tr.append(td);
    }
    tbody.append(tr);
  };
  row("Operating", (s) => s.sections[0]?.total ?? 0);
  row("Investing", (s) => s.sections[1]?.total ?? 0);
  row("Financing", (s) => s.sections[2]?.total ?? 0);
  row("Net change", (s) => s.netChange, "report-total");
  row("Cash at month end", (s) => s.closingCash, "report-total");
  table.append(head, tbody);
  const wrap = document.createElement("div");
  wrap.className = "table-scroll";
  wrap.append(table);
  return wrap;
}
