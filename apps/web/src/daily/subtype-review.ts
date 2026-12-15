/**
 * Every account's sub-type, suggested and confirmed by a person.
 *
 * A sub-type says how an account behaves in the Cash Flow, Fixed Assets and
 * tax: accumulated depreciation, a loan, the transit account, or Standard for
 * nothing special. Reports read only what was confirmed here, never what an
 * account is called (P4). An account's code and name make the suggestion;
 * the person confirms them all at once, changes any first, or confirms them
 * one by one. Shown at the top of the chart until none is left.
 */
import { accountsNeedingDetailType, detailTypeLabel, detailTypesForAccountType, parseAccountDetailType, suggestDetailType, type Account, type AccountDetailType } from "@nzosa/core";
import { redraw, showPage } from "../app.js";
import { record } from "../books.js";
import { state } from "../state.js";
import { savePart } from "../store.js";

const keyOf = (a: Pick<Account, "code" | "name">): string => `${a.code}|${a.name}`;

/** How many accounts still have no confirmed sub-type. */
export function subTypesToConfirm(): number {
  return accountsNeedingDetailType(state.chart).length;
}

/** Save the sub-types chosen, as one change in History. */
export async function confirmSubTypes(chosen: ReadonlyMap<string, AccountDetailType>): Promise<void> {
  if (chosen.size === 0) return;
  const before: Account[] = [];
  const after: Account[] = [];
  const chart = state.chart.map((a) => {
    const detailType = chosen.get(keyOf(a));
    if (detailType === undefined || a.detailType === detailType) return a;
    before.push(a);
    const next = { ...a, detailType };
    after.push(next);
    return next;
  });
  if (after.length === 0) return;
  state.chart = chart;
  state.ledger = { ...state.ledger, chart };
  state.persistent = await savePart(state.ledger, "chart");
  const said =
    after.length === 1
      ? `${after[0]!.code || after[0]!.name} sub-type confirmed as ${detailTypeLabel(after[0]!.detailType!)}`
      : `${after.length} account sub-types confirmed`;
  await record("chartSubTypes", said, before, after);
}

/** A sub-type picker for one account, the suggestion chosen. */
function picker(account: Account, suggested: AccountDetailType): HTMLSelectElement {
  const select = document.createElement("select");
  select.className = "account-detail-select";
  select.setAttribute("aria-label", `Sub-type of ${`${account.code} ${account.name}`.trim()}`);
  for (const choice of detailTypesForAccountType(account.type)) {
    const option = document.createElement("option");
    option.value = choice.value;
    option.textContent = choice.label;
    option.selected = choice.value === suggested;
    select.append(option);
  }
  return select;
}

/** The review, or null when every account's sub-type is confirmed. */
export function subTypeReview(): HTMLElement | null {
  const waiting = accountsNeedingDetailType(state.chart);
  if (waiting.length === 0) return null;

  const box = document.createElement("details");
  box.className = "needs-attention subtype-review";
  box.open = true;
  const summary = document.createElement("summary");
  summary.textContent =
    waiting.length === 1 ? "1 account needs its sub-type confirmed" : `${waiting.length} accounts need their sub-type confirmed`;
  box.append(summary);

  const about = document.createElement("p");
  about.className = "field-hint";
  about.textContent =
    "The sub-type decides where an account goes in the Cash Flow: accumulated depreciation is added back, a loan is financing, " +
    "the transit account sits with working capital. Each is suggested from the account's code and name. Change any that are wrong, " +
    "then confirm them all, or confirm them one by one. Until an account is confirmed, reports go by its type alone.";
  box.append(about);

  const table = document.createElement("table");
  table.className = "entity-table";
  table.innerHTML = "<thead><tr><th>Code</th><th>Name</th><th>Type</th><th>Sub-type</th><th></th></tr></thead>";
  const rows = document.createElement("tbody");
  const pickers: { account: Account; select: HTMLSelectElement }[] = [];
  for (const account of waiting) {
    const tr = document.createElement("tr");
    for (const text of [account.code, account.name, account.type]) {
      const td = document.createElement("td");
      td.textContent = text;
      tr.append(td);
    }
    const select = picker(account, suggestDetailType(account));
    const pickCell = document.createElement("td");
    pickCell.append(select);
    const confirmCell = document.createElement("td");
    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.textContent = "Confirm";
    confirm.addEventListener("click", () => {
      const detailType = parseAccountDetailType(select.value);
      if (detailType === undefined) return;
      confirm.disabled = true;
      void confirmSubTypes(new Map([[keyOf(account), detailType]])).then(() => redraw("entities"));
    });
    confirmCell.append(confirm);
    tr.append(pickCell, confirmCell);
    rows.append(tr);
    pickers.push({ account, select });
  }
  table.append(rows);
  box.append(table);

  const all = document.createElement("button");
  all.type = "button";
  all.className = "primary";
  all.textContent = waiting.length === 1 ? "Confirm" : `Confirm all ${waiting.length}`;
  all.addEventListener("click", () => {
    const chosen = new Map<string, AccountDetailType>();
    for (const { account, select } of pickers) {
      const detailType = parseAccountDetailType(select.value);
      if (detailType !== undefined) chosen.set(keyOf(account), detailType);
    }
    all.disabled = true;
    void confirmSubTypes(chosen).then(() => redraw("entities"));
  });
  const actions = document.createElement("div");
  actions.className = "migration-actions";
  actions.append(all);
  box.append(actions);
  return box;
}

/** A line saying some accounts are unconfirmed, with the way to them; null when none are. */
export function subTypesNotice(where: string): HTMLElement | null {
  const count = subTypesToConfirm();
  if (count === 0) return null;
  const p = document.createElement("p");
  p.className = "field-hint subtype-notice";
  p.textContent =
    `${count === 1 ? "1 account has" : `${count} accounts have`} no confirmed sub-type, so ${where} places ` +
    `${count === 1 ? "it" : "them"} by account type alone. `;
  const go = document.createElement("button");
  go.type = "button";
  go.className = "link-button";
  go.textContent = "Confirm sub-types";
  go.addEventListener("click", () => showPage("entities"));
  p.append(go);
  return p;
}
