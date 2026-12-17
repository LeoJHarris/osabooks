import { type AccountDetailType, canonicalType, detailTypeLabel, detailTypesForAccountType, parseAccountDetailType, suggestDetailType } from "@nzosa/core";
import { subTypeReview } from "./subtype-review.js";
import { needsAttentionSection } from "./needs-attention.js";
import { isIncomeType, isProfitAndLossType, placeOfType } from "@nzosa/core";
import { moduleOn } from "../modules.js";
import { bankWithId } from "./balance-sheet-label.js";
import { openMoveLines } from "./move-lines-ui.js";
import { redraw, showPage } from "../app.js";
import {
  NOT_IN_LEDGER,
  accountsForEditing,
  banks,
  chartBalances,
  chartTreatmentOf,
  codingProgress,
  ledgerAccountFor,
  persistRules,
  reclassify,
  gstUsually,
  record,
  saveEntities,
  bankLabel,
  bankReach,
  betweenLinesDiffering,
  postedJournals,
} from "../books.js";
import { GST_OPTIONS } from "../reconcile.js";
import { openStandardAccounts, standardPanel } from "./standard-accounts-panel.js";
import { formSelect, nonProfitSettings } from "./non-profit-panel.js";
import { applyButton } from "./between-settings.js";
import { trustSettings } from "./trust-panel.js";
import type { RuleFileShape } from "../rules-ui.js";
import { accountNamedIn, usedAccountLabels } from "../account-uses.js";
import { $, state } from "../state.js";
import { save, savePart } from "../store.js";
import { askChoiceOnPage, askOnPage, askTextOnPage, download, note, tellOnPage, wideTable } from "../ui.js";
import {
  feedAccountForNumber,
  parseXeroBankAccountList,
  mergeAccount,
  BUSINESS_STRUCTURES,
  DEFAULT_ENTITY_NAME,
  accountEntityKey,
  accountLabel,
  emptyEntityModel,
  applyChartPlan,
  formatChartOfAccounts,
  chartImportPlan,
  readChartFile,
  entityCoverage,
  entityId,
  formatOwners,
  isKnownType,
  nonProfitDefaults,
  emptyTrust,
  nonProfitFormName,
  ownersTotal,
  parseOwners,
  rateForTreatment,
  relabelOpeningBalances,
  renameAccount,
  renameProblem,
  reportsNetOfGst,
  sectionForType,
  banksNeedingOwner,
  suggestedBankOwner,
  LOGO_MAX_BYTES,
  cleanLogo,
  recodeElsewhere,
  treatmentsAfterRename,
  isGstControlCode,
  isLoanBank,
  localToday,
  ownerRenamed,
  renameOwnerInModel,
  sharesFrom,
} from "@nzosa/core";
import type { Account, BusinessStructure, Cents, Entity, EntityKind, EntityModel, IsoDate, NonProfitForm, Owner, RuleSet } from "@nzosa/core";
import { booksCountry, booksLocale, moneyPlaces, noSalesTax, gstPercent, invoiceDetailWords, sayTax } from "../country.js";

/**
 * Account types offered on the accounts page.
 *
 * Xero's own vocabulary, so a chart written here still reads as a Xero chart,
 * plus a blank for "not on the profit and loss at all" -- which is the right
 * answer for a bank account, a loan or drawings.
 */
export const ACCOUNT_TYPES: readonly (readonly [string, string])[] = [
  // No type: no report can place the account until one is chosen.
  ["", "— choose a type —"],
  ["Revenue", "Revenue (income)"],
  ["Other Income", "Other Income"],
  ["Direct Costs", "Direct Costs (expense)"],
  ["Expense", "Expense"],
  ["Overhead", "Overhead (expense)"],
  ["Depreciation", "Depreciation (expense)"],
  ["Bank", "Bank"],
  ["Current Asset", "Current Asset"],
  ["Fixed Asset", "Fixed Asset"],
  ["Non-current Asset", "Non-current Asset"],
  ["Inventory", "Inventory"],
  ["Current Liability", "Current Liability"],
  ["Non-current Liability", "Non-current Liability"],
  ["Equity", "Equity"],
];

/**
 * Entities, and the chart of accounts as it is edited.
 *
 * One set of books can hold more than one thing: a company, a rental, a
 * partnership, a sole trader's own affairs. Each has its own bank accounts and
 * its own share of the chart, and a report that mixes two of them is wrong in
 * a way that is hard to see, so every account belongs to exactly one entity
 * and the reports filter on it.
 *
 * The chart is edited here too, because the two questions are asked together:
 * what is this account, and whose is it. Renaming an account has to carry the
 * coding already done under the old name -- a rename that quietly orphans
 * three years of transactions looks like a tidy-up and is a loss of data -- so
 * renaming rewrites the rules and the overrides with it.
 */

/** The form for starting another entity, under the ones that already exist. */
/** A new account asked for from elsewhere, to start the add row with. */
let pendingNewAccount: string | null = null;
/** Where an account added from a picker goes back to; once only. */
let afterNewAccount: ((label: string) => void) | null = null;

/** Entities whose settings are showing, kept across redraws. */
const openEntitySettings = new Set<string>();

/** A menu closes when somebody clicks anywhere else, as menus do. Installed once. */
let menusWatched = false;
function closeMenusOnOutsideClick(): void {
  if (menusWatched) return;
  menusWatched = true;
  document.addEventListener("click", (event) => {
    for (const menu of document.querySelectorAll<HTMLDetailsElement>("details.entity-menu[open]")) {
      if (!menu.contains(event.target as Node)) menu.open = false;
    }
  });
}

const KIND_CAPTION: Record<EntityKind, string> = {
  business: "Business",
  residential: "Residential rental",
  commercial: "Commercial rental",
  personal: "Personal",
  nonprofit: "Non-profit",
  trust: "Trust or estate",
};

/** Open the chart of accounts ready to add an account, named as typed. */
/**
 * Open the new-account form from an account picker, with the name typed there.
 * Given `then`, the account once added goes back to where it was asked for:
 * from a Reconcile line the user was left on Entities & accounts, with the
 * line still uncoded.
 */
export function startNewAccount(name: string, then?: (label: string) => void): void {
  pendingNewAccount = name;
  afterNewAccount = then ?? null;
  showPage("entities");
}

export function addEntityForm(): HTMLElement {
  const row = document.createElement("div");
  row.className = "entity-add-row";

  const name = document.createElement("input");
  name.type = "text";
  name.placeholder = "New entity name";
  name.setAttribute("aria-label", "New entity name");

  // Kind and registration are asked for here rather than left to be found
  // later: they decide whether losses are ring-fenced and whether reports are
  // net of GST, and an entity made without them is one whose first report is
  // wrong with nothing to prompt anybody.
  const kind = document.createElement("select");
  for (const [value, caption] of [
    ["business", "Business"],
    ["residential", "Residential rental"],
    ["commercial", "Commercial rental"],
    ["personal", "Personal"],
    ["nonprofit", "Non-profit (charity, society, club)"],
    ["trust", "Trust or estate"],
  ] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = caption;
    kind.append(option);
  }
  kind.title = rentalLossWords();

  // What sort of non-profit, asked only when one is chosen: it sets the usual
  // answers (registered charity or not) that can be changed afterwards.
  let nonProfitForm: NonProfitForm = "society";
  const form = formSelect(nonProfitForm, (chosen) => {
    nonProfitForm = chosen;
  });
  form.hidden = true;

  const gstWrap = document.createElement("label");
  gstWrap.className = "entity-add-gst";
  const gst = document.createElement("input");
  gst.type = "checkbox";
  gst.checked = !noSalesTax();
  gstWrap.hidden = noSalesTax();
  gstWrap.append(gst, document.createTextNode(` ${sayTax("GST registered")}`));
  // The usual answer for the kind chosen, still a tick to change: a household
  // is never registered and a residential rental almost never is, and a tick
  // left on from "Business" claimed GST on the groceries.
  kind.addEventListener("change", () => {
    gst.checked = gstUsually(kind.value);
    form.hidden = kind.value !== "nonprofit";
  });

  const add = document.createElement("button");
  add.type = "button";
  add.textContent = "Add entity";
  add.addEventListener("click", async () => {
    const wanted = name.value.trim();
    // Said, not ignored: an empty name did nothing and said nothing.
    if (wanted === "") {
      await tellOnPage("Type the entity's name first: the business, rental or person these books keep accounts for.");
      name.focus();
      return;
    }
    const model = state.ledger.entities ?? emptyEntityModel();
    const id = entityId(wanted);
    if (model.entities.some((e) => e.id === id)) {
      await tellOnPage(`There is already an entity called "${wanted}".`);
      return;
    }
    name.value = "";
    // Books of one entity show every bank account nobody was asked about as
    // that entity's, without it being saved. Adding a second took that away,
    // and the accounts read "nobody yet": so it is saved now, as it was shown.
    const only = model.entities.length === 1 ? model.entities[0]?.id : undefined;
    const owned = { ...model.banks };
    if (only !== undefined) {
      // The accounts the bank table lists: those the transactions are on.
      for (const account of new Set(state.ledger.transactions.map((t) => t.account))) {
        if ((owned[account] ?? []).length === 0) owned[account] = [only];
      }
    }
    // Straight to its accounts: an entity with none is the next thing to fix.
    openStandardAccounts(id);
    void saveEntities({
      ...model,
      banks: owned,
      entities: [
        ...model.entities,
        {
          id,
          name: wanted,
          kind: kind.value as EntityKind,
          gstRegistered: gst.checked,
          // As the picker shows it now: a choice made without a change event
          // reaching it (a form filled in by a tool) came out a society.
          ...(kind.value === "nonprofit" ? { nonprofit: nonProfitDefaults((form.value as NonProfitForm) || nonProfitForm) } : {}),
          ...(kind.value === "trust" ? { trust: emptyTrust() } : {}),
        },
      ],
    });
  });

  row.append(name, kind, form, gstWrap, add);
  return row;
}

/**
 * Which bank accounts serve which entities.
 *
 * A column per entity, so with none defined there is no grid to draw -- which
 * is why the caller skips it rather than rendering an empty one.
 */
/** Which entities each bank account pays for, as ticks: here and in the guided start. */
export function bankEntityTable(): HTMLElement {
  return bankTable(state.ledger.entities ?? emptyEntityModel());
}

function bankTable(model: EntityModel): HTMLElement {
  const accounts = [...new Set(state.ledger.transactions.map((t) => t.account))].sort();
  const wrap = document.createElement("div");
  const nameOf = (id: string): string => model.entities.find((e) => e.id === id)?.name ?? id;

  // Accounts from before an account had one owner, still ticked for several:
  // each gets a suggested owner, confirmed here, one at a time or all at once.
  const waiting = banksNeedingOwner(model);
  if (waiting.length > 0) {
    const box = document.createElement("div");
    box.className = "journal-card";
    box.append(
      note(
        `Choose who ${waiting.length === 1 ? "this bank account belongs" : `these ${waiting.length} bank accounts belong`} to. ` +
          "A suggested owner is shown: change any that is wrong, or confirm them all.",
      ),
    );
    const all = document.createElement("button");
    all.type = "button";
    all.className = "primary";
    all.textContent = "Confirm the suggested owners";
    all.addEventListener("click", () => {
      const live = state.ledger.entities ?? emptyEntityModel();
      const banks = { ...live.banks };
      const said: string[] = [];
      for (const one of banksNeedingOwner(live)) {
        if (one.suggested === undefined) continue;
        banks[one.account] = [one.suggested];
        said.push(`${bankLabel(one.account)} → ${nameOf(one.suggested)}`);
      }
      void saveEntities({ ...live, banks }, `Bank accounts given one owner each: ${said.join("; ")}`);
    });
    box.append(all);
    wrap.append(box);
  }

  const bankTable = document.createElement("table");
  bankTable.className = "entity-table";
  const bankHead = document.createElement("thead");
  // The chart's bank rows, so each bank account says here which of them it is,
  // beside whose it is: one row per account rather than two tables to match up.
  const chartBanks = state.chart.filter((a) => canonicalType(a.type) === "bank");
  bankHead.innerHTML =
    "<tr><th>Bank account</th><th>Belongs to</th>" +
    (chartBanks.length > 0 ? "<th>In the chart</th>" : "") +
    "<th>Lines</th>" +
    '<th title="Money owed, such as a home loan: not counted as cash in the cash flow statement">A loan</th>' +
    "<th></th></tr>";
  const bankBody = document.createElement("tbody");

  for (const account of accounts) {
    const tr = document.createElement("tr");
    const label = document.createElement("td");
    label.className = "entity-left";
    const named = state.ledger.transactions.find((t) => t.account === account)?.extras?.[
      "accountLabel"
    ];
    label.textContent = named !== undefined ? bankWithId(named, account) : account;
    tr.append(label);

    // Books of one entity: everything in them is that entity's, as the guided
    // start says, so an account nobody has been asked about is shown as its.
    const only = model.entities.length === 1 ? model.entities[0]?.id : undefined;
    const given = model.banks[account] ?? [];
    const ticked = given.length === 0 && only !== undefined ? [only] : given;
    const several = ticked.length > 1;
    const chosen = several ? suggestedBankOwner(model, account) : ticked[0];
    const cell = document.createElement("td");
    const pick = document.createElement("select");
    pick.title = "Whose money this account holds. Lines on it can still be coded to any entity.";
    pick.setAttribute("aria-label", `${bankLabel(account)} belongs to`);
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "— nobody yet —";
    pick.append(none);
    for (const entity of model.entities) {
      const option = document.createElement("option");
      option.value = entity.id;
      option.textContent = entity.name;
      option.selected = entity.id === chosen;
      pick.append(option);
    }
    if (several) pick.classList.add("needs-choice");
    pick.addEventListener("change", () => {
      // Read the model as it is now, not as it was when this row was drawn.
      const live = state.ledger.entities ?? emptyEntityModel();
      const banks = { ...live.banks };
      if (pick.value === "") delete banks[account];
      else banks[account] = [pick.value];
      void saveEntities(
        { ...live, banks },
        `${bankLabel(account)} belongs to ${pick.value === "" ? "nobody yet" : nameOf(pick.value)}`,
      );
    });
    cell.append(pick);
    tr.append(cell);

    if (chartBanks.length > 0) tr.append(chartLinkCell(account, chartBanks));

    const onIt = state.ledger.transactions.filter((t) => t.account === account);
    const lines = document.createElement("td");
    lines.className = "cell-said-elsewhere";
    const latest = onIt.reduce((at, t) => (t.date > at ? t.date : at), "");
    lines.textContent = `${onIt.length}${latest !== "" ? `, latest ${latest}` : ""}`;
    lines.title = "Bank lines in these books for this account, and the date of the newest";
    tr.append(lines);

    // Whether the account is money owed rather than cash. Starts as its name
    // suggests; ticking either way is kept.
    const loanCell = document.createElement("td");
    const loan = document.createElement("input");
    loan.type = "checkbox";
    loan.className = "bank-loan";
    loan.checked = isLoanBank(model, account, `${bankLabel(account)} ${named ?? ""}`);
    loan.title = "A loan (money owed, such as a home loan), not cash. Money paid into or drawn from it is financing in the cash flow statement.";
    loan.setAttribute("aria-label", `${bankLabel(account)} is a loan`);
    loan.addEventListener("change", () => {
      const live = state.ledger.entities ?? emptyEntityModel();
      void saveEntities(
        { ...live, loans: { ...(live.loans ?? {}), [account]: loan.checked } },
        `${bankLabel(account)} ${loan.checked ? "is a loan, not cash" : "is cash, not a loan"}`,
      );
    });
    loanCell.append(loan);
    tr.append(loanCell);

    const said = document.createElement("td");
    said.className = "cell-said-elsewhere";
    if (several) {
      said.textContent = "Suggested: choose to confirm";
    } else {
      const reach = bankReach(account).filter((id) => id !== ticked[0]);
      if (reach.length > 0) said.textContent = `Also pays for ${reach.map(nameOf).join(", ")}`;
      // Only an owner somebody chose: the one implied above has nothing to apply.
      const owner = given[0];
      const lines = new Set(state.ledger.transactions.filter((t) => t.account === account).map((t) => t.id));
      const earlier = owner === undefined ? [] : betweenLinesDiffering((id, c) => lines.has(id) && c.owner !== owner);
      if (earlier.length > 0) {
        said.append(" ", applyButton(earlier, `${bankLabel(account)} and its owner`, `belonging to ${nameOf(owner!)}`));
      }
    }
    tr.append(said);
    bankBody.append(tr);
  }
  bankTable.append(bankHead, bankBody);
  wrap.append(bankTable);
  wrap.append(note("Tick \"A loan\" for money owed, such as a home loan or a business loan: it is then not counted as cash in the cash flow statement."));
  return wrap;
}

/** Whether any bank account in these books has no chart row saying it is that account. */
function bankAccountsUnlinked(): boolean {
  const rows = state.chart.filter((a) => canonicalType(a.type) === "bank");
  const linked = new Set(rows.map((row) => ledgerAccountFor(row.name, row)).filter((id) => id !== null));
  return [...banks().accounts].some((id) => !linked.has(id));
}

/**
 * Which of the chart's bank rows a bank account in these books is: the same
 * link the chart's own picker sets, asked from the bank account's side.
 */
function chartLinkCell(account: string, chartBanks: Account[], after?: () => void): HTMLTableCellElement {
  const cell = document.createElement("td");
  const pick = document.createElement("select");
  pick.className = "bank-link";
  const linked = chartBanks.filter((row) => ledgerAccountFor(row.name, row) === account);
  const labelOf = (row: Account): string => (row.code.trim() === "" ? row.name : `${row.code} ${row.name}`);
  const none = document.createElement("option");
  none.value = "";
  none.textContent = "— which chart account? —";
  none.selected = linked.length === 0;
  pick.append(none);
  chartBanks.forEach((row, index) => {
    const option = document.createElement("option");
    option.value = String(index);
    const elsewhere = ledgerAccountFor(row.name, row);
    option.textContent =
      elsewhere !== null && elsewhere !== account
        ? `${labelOf(row)} (now ${banks().labels.get(elsewhere) ?? elsewhere})`
        : labelOf(row);
    option.selected = linked[0] === row;
    pick.append(option);
  });
  if (linked.length === 0) pick.classList.add("needs-choice");
  pick.title = "The account in the chart that this bank account is";
  pick.addEventListener("change", async () => {
    const scroller = document.scrollingElement;
    const at = scroller?.scrollTop ?? 0;
    // Whatever row said this account before stops saying it, then the chosen one does.
    for (const row of linked) {
      const live = state.chart.find((a) => a.code === row.code && a.name === row.name) ?? row;
      await setLedgerAccount(live, "");
      const still = state.chart.find((a) => a.code === row.code && a.name === row.name);
      // A row that names the account word for word would match it again by itself.
      if (still !== undefined && ledgerAccountFor(still.name, still) === account) await setLedgerAccount(still, NOT_IN_LEDGER);
    }
    const chosen = pick.value === "" ? undefined : chartBanks[Number(pick.value)];
    if (chosen !== undefined) {
      const live = state.chart.find((a) => a.code === chosen.code && a.name === chosen.name) ?? chosen;
      await setLedgerAccount(live, account);
    }
    if (scroller) scroller.scrollTop = at;
    after?.();
  });
  cell.append(pick);
  return cell;
}

/**
 * The chart picker for some bank accounts only, for Start here: the same
 * picker as on Entities & accounts, boxed the same while unchosen, so the
 * accounts still to link stand out there too rather than as a list of names.
 * Null when the chart has no bank rows to choose from.
 */
export function bankChartLinks(accounts: readonly string[], after?: () => void): HTMLElement | null {
  const chartBanks = state.chart.filter((a) => canonicalType(a.type) === "bank");
  if (chartBanks.length === 0 || accounts.length === 0) return null;
  const table = document.createElement("table");
  table.className = "entity-table";
  table.innerHTML = "<thead><tr><th>Bank account</th><th>In the chart</th></tr></thead>";
  const body = document.createElement("tbody");
  for (const account of accounts) {
    const tr = document.createElement("tr");
    const label = document.createElement("td");
    label.className = "entity-left";
    label.textContent = bankLabel(account);
    tr.append(label, chartLinkCell(account, chartBanks, after));
    body.append(tr);
  }
  table.append(body);
  return table;
}

/**
 * Which account in this ledger a chart's bank row actually is.
 *
 * A chart brings bank accounts with it, under the names the other system used.
 * Import the transactions and the same accounts arrive again under the names
 * the bank issues, and now one card is two rows: one with a name and no money,
 * one with money and no name. Nothing can safely join them by their words, so
 * this asks the one person who knows, once.
 *
 * Its own function because the guided start asks the same question, and a
 * second picker built beside this one is a second thing to keep in step.
 */
export function bankLinkSelect(account: Account): HTMLSelectElement {
  const id = ledgerAccountFor(account.name, account);
  const link = document.createElement("select");
  link.className = "bank-link";

  const unsaid = document.createElement("option");
  unsaid.value = "";
  unsaid.textContent = "— which account is this? —";
  unsaid.selected = account.ledgerAccount === undefined && id === null;
  link.append(unsaid);

  const { accounts: held, labels } = banks();
  for (const bank of [...held].sort()) {
    const option = document.createElement("option");
    option.value = bank;
    const label = labels.get(bank);
    option.textContent = label !== undefined ? bankWithId(label, bank) : bank;
    option.selected = bank === id;
    link.append(option);
  }

  const none = document.createElement("option");
  none.value = NOT_IN_LEDGER;
  none.textContent = "not in this ledger";
  none.selected = account.ledgerAccount === NOT_IN_LEDGER;
  link.append(none);

  link.title =
    "Link this chart account to its bank account in these books, or mark it as not used.";
  link.addEventListener("change", () => {
    // Where you were, afterwards: saving redraws the page, and with seven
    // rows to link each choice put you back at the top to find the next.
    const scroller = document.scrollingElement;
    const at = scroller?.scrollTop ?? 0;
    void setLedgerAccount(account, link.value).then(() => {
      if (scroller) scroller.scrollTop = at;
    });
  });
  return link;
}

/**
 * Link the chart's bank rows whose names plainly contain a bank account's.
 *
 * Deliberately narrow. The picker matches nothing looser than the same name,
 * because "Platinum Credit Card used for Business Transactions" and "BNZ
 * Advantage Visa Platinum" are the same card to a person and a guess to a
 * computer. But "BNZ 01 - Kowhai Coffee Account" containing the bank's
 * own "Kowhai Coffee", word for word, is not a guess -- so a row is
 * linked when exactly one account in these books is named inside it, that
 * account is linked to no other row, and the row has not been answered.
 * Everything else is still asked.
 */
export async function autoLinkBankRows(): Promise<number> {
  const { accounts: held, labels } = banks();
  const rows = state.chart.filter(
    (a) => canonicalType(a.type) === "bank" && (a.ledgerAccount ?? "") === "",
  );
  const taken = new Set(state.chart.map((a) => (a.ledgerAccount ?? "").trim()).filter((id) => id !== ""));
  const words = (text: string): string =>
    ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  // Xero's number for each of its bank accounts, where its list was loaded:
  // the surest link there is, since the feed often names a card after its
  // holder and Xero names it after what it is for.
  const numbers = state.ledger.xeroBankNumbers ?? {};
  const tidyName = (text: string): string => text.trim().toLowerCase().replace(/\s+/g, " ");
  const numberFor = new Map(Object.entries(numbers).map(([name, n]) => [tidyName(name), n]));
  let linked = 0;
  for (const row of rows) {
    if (ledgerAccountFor(row.name, row) !== null) continue;
    const number = numberFor.get(tidyName(row.name));
    if (number !== undefined) {
      const feed = [...held]
        .filter((bank) => !taken.has(bank))
        .map((bank) => ({ id: bank, label: labels.get(bank) ?? "" }));
      const byNumber = feedAccountForNumber(number, feed);
      if (byNumber !== null) {
        await setLedgerAccount(row, byNumber);
        taken.add(byNumber);
        linked += 1;
        continue;
      }
    }
    const name = words(row.name);
    const within = [...held].filter((bank) => {
      const label = (labels.get(bank) ?? "").trim();
      // Two words or more: "Payment" or "Spending" alone would be found
      // inside too many things to mean anything.
      return label.split(/\s+/).length >= 2 && name.includes(words(label)) && !taken.has(bank);
    });
    const only = within.length === 1 ? within[0] : undefined;
    if (only === undefined) continue;
    await setLedgerAccount(row, only);
    taken.add(only);
    linked += 1;
  }
  return linked;
}

/**
 * Load Xero's list of its bank accounts, keep their numbers, and link by them.
 *
 * Kept with the books rather than used once: the bank feed often arrives after
 * the Xero files, and the links can only be made once its accounts exist.
 */
export async function loadXeroBankAccounts(file: File): Promise<string> {
  const accounts = parseXeroBankAccountList(await file.text());
  if (accounts.length === 0) return `${file.name} lists no bank accounts.`;
  const xeroBankNumbers = Object.fromEntries(accounts.map((a) => [a.name, a.number]));
  const before = state.ledger.xeroBankNumbers ?? null;
  state.ledger = { ...state.ledger, xeroBankNumbers };
  state.persistent = await save(state.ledger);
  await record("xeroBankNumbers", `Xero's numbers for ${accounts.length} bank accounts`, before, xeroBankNumbers);
  const linked = await autoLinkBankRows();
  redraw("entities");
  redraw("migration");
  redraw("setupBody");
  return (
    `${accounts.length} bank accounts read from ${file.name}` +
    (linked > 0 ? `; ${linked} linked to their bank feed by number.` : "; none newly linked.")
  );
}

/**
 * Every bank row in the chart, with its picker, as a table of its own.
 *
 * For the guided start, which asks this as one of its steps: the answer is a
 * handful of rows, and sending somebody to another page to find them among
 * sixty-six others is how a step gets left undone.
 */
export function bankLinkTable(): HTMLElement | null {
  const rows = accountsForEditing().filter(
    ({ account }) => canonicalType(account.type) === "bank",
  );
  if (rows.length === 0) return null;

  const table = document.createElement("table");
  table.className = "report-table accounts-table bank-link-table";
  const head = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const text of ["From the chart", "Is this account"]) {
    const th = document.createElement("th");
    th.textContent = text;
    headRow.append(th);
  }
  head.append(headRow);

  const body = document.createElement("tbody");
  for (const { account } of rows) {
    const tr = document.createElement("tr");
    const name = document.createElement("td");
    name.className = "report-name";
    name.textContent = account.code.trim() === ""
      ? account.name
      : `${account.code} ${account.name}`;
    const picker = document.createElement("td");
    picker.append(bankLinkSelect(account));
    tr.append(name, picker);
    body.append(tr);
  }
  table.append(head, body);
  return table;
}

export function renderEntities(): void {
  const body = $("entities-body");
  body.textContent = "";
  const model = state.ledger.entities ?? emptyEntityModel();

  const list = document.createElement("div");
  list.className = "entity-list";
  if (model.entities.length === 0) {
    list.append(
      note(
        "No entities are needed for a single business. Add entities to report separately " +
          "on, for example, a company and its rental properties.",
      ),
    );
  }
  for (const entity of model.entities) {
    const row = document.createElement("div");
    row.className = "entity-chip";

    // Still called by the placeholder name. Marked on the row itself rather
    // than shown once as a first-visit bubble: a bubble needs somewhere to
    // remember it has been seen, and is gone for good if it was dismissed by
    // somebody not ready to act on it. This clears itself the moment the
    // entity is renamed, which is exactly when it stops being true -- and it
    // is the same fact the Setup page counts as this step being done.
    const unnamed = entity.name === DEFAULT_ENTITY_NAME;
    if (unnamed) row.classList.add("needs-name");

    const name = document.createElement("span");
    const coverage = entityCoverage(model, state.chart);
    const count = coverage.byEntity.get(entity.id) ?? 0;
    const allBankIds = [...banks().accounts];
    const bankCount =
      allBankIds.length > 0
        ? allBankIds.filter((id) => {
            const owners = model.banks[id];
            return owners !== undefined && owners.length > 0 ? owners.includes(entity.id) : model.entities.length === 1;
          }).length
        : Object.entries(model.banks).filter(([, ids]) => ids.includes(entity.id)).length;
    name.textContent =
      `${entity.name} — ${count} account${count === 1 ? "" : "s"}, ` +
      `${bankCount} bank account${bankCount === 1 ? "" : "s"}`;

    if (unnamed) {
      const hint = document.createElement("span");
      hint.className = "entity-rename-hint";
      hint.textContent =
        "Rename this to your company, trust or personal name.";
      name.append(hint);
    }

    // Ownership decides whose tax return a rental's profit reaches, so it is
    // edited beside the entity rather than buried in a file.
    const ownersWrap = document.createElement("div");
    ownersWrap.className = "entity-owners-wrap";
    const owners = document.createElement("input");
    owners.type = "text";
    owners.className = "entity-owners";
    owners.placeholder = "Owners, e.g. Ana Whitcombe 50%, Tom Whitcombe 50%";
    owners.value = formatOwners(entity.owners ?? []);
    owners.title =
      "Names and shares. Separate them with a comma, a semicolon or the word " +
      "'and'. Shares should total 100%.";

    // What it understood, said back.
    //
    // The parsing is forgiving and therefore capable of being forgiving in the
    // wrong direction -- reading two owners as one, or a name as a share. That
    // used to happen silently, and a wrong share reaches somebody's return
    // looking exactly like a right one. So the reading is shown, and the total
    // with it: there has been a check that shares add to 100 since entities
    // existed, and nothing ever called it.
    const said = document.createElement("span");
    said.className = "entity-owners-said";
    const sayOwners = (text: string): void => {
      const parsed = parseOwners(text);
      const total = ownersTotal(parsed);
      said.textContent = total.said;
      said.classList.toggle("owners-wrong", !total.ok);
      said.title = total.ok
        ? "How this was read."
        : "Shares that do not total 100% mean somebody's income is unreported, or reported twice.";
    };
    sayOwners(owners.value);

    owners.addEventListener("input", () => sayOwners(owners.value));
    owners.addEventListener("change", () => void changeOwners(entity.id, parseOwners(owners.value)));
    // Two boxes of names and shares looked like the same question asked
    // twice, and a company's shareholders typed into Owners split nothing on
    // the IR4. So each box says what it is for, and a company -- which pays
    // its own tax, so has no owners to carry its profit to -- is shown only
    // its shareholders. An LTC is taxed through its owners, so keeps both;
    // owners already set on a company stay visible, to be cleared.
    const isCompany = (entity.kind ?? "business") === "business" && entity.structure === "company";
    const lookThrough = isCompany && entity.lookThrough === true;
    const ownersLabel = document.createElement("span");
    ownersLabel.className = "entity-owners-label";
    ownersLabel.textContent = lookThrough
      ? "Owners: taxed on its income, by these shares"
      : isCompany
        ? "Owners: not used for a company, which pays its own tax. Its shareholders are below; this can be cleared."
        : "Owners: whose own returns its profit goes on, by these shares";
    const ownersBox = document.createElement("div");
    ownersBox.className = "entity-owners-part";
    ownersBox.append(ownersLabel, owners, said);
    ownersBox.hidden = isCompany && !lookThrough && (entity.owners ?? []).length === 0;
    ownersWrap.append(ownersBox);
    // A charity, society or club has no owners to carry its income to.
    ownersWrap.hidden = entity.kind === "nonprofit";

    // A company's shareholders, for the IR4's split of the current account.
    // Kept apart from owners, whose shares carry profit to their own returns.
    const holders = document.createElement("input");
    holders.type = "text";
    holders.className = "entity-owners";
    holders.placeholder = "e.g. Ana Whitcombe 50%, Tom Whitcombe 50%";
    holders.value = formatOwners(entity.shareholders ?? []);
    // A company's, or a business not yet said to be one or not.
    const holdersShown =
      (entity.kind ?? "business") === "business" && (entity.structure === undefined || entity.structure === "company");
    holders.title =
      (booksCountry().id === "nz"
        ? "Companies only: the shareholder current account is split between them on the IR4. "
        : "Companies only: who holds its shares, and in what part. ") +
      "Leave empty for a sole trader, partnership or trust.";
    const holdersSaid = document.createElement("span");
    holdersSaid.className = "entity-owners-said";
    const sayHolders = (text: string): void => {
      if (text.trim() === "") {
        holdersSaid.textContent = "";
        return;
      }
      const total = ownersTotal(parseOwners(text));
      holdersSaid.textContent = total.said;
      holdersSaid.classList.toggle("owners-wrong", !total.ok);
    };
    sayHolders(holders.value);
    holders.addEventListener("input", () => sayHolders(holders.value));
    holders.addEventListener("change", () => {
      const live = state.ledger.entities ?? emptyEntityModel();
      const parsed = parseOwners(holders.value);
      void saveEntities(
        {
          ...live,
          entities: live.entities.map((e) => {
            if (e.id !== entity.id) return e;
            const { shareholders: _gone, ...rest } = e;
            return parsed.length > 0 ? { ...rest, shareholders: parsed } : rest;
          }),
        },
        `${entity.name} shareholders set`,
      );
    });
    const holdersLabel = document.createElement("span");
    holdersLabel.className = "entity-owners-label";
    holdersLabel.textContent = isCompany
      ? "Shareholders: the current account is split between them on the IR4"
      : "Shareholders, if a company: the current account is split between them on the IR4";
    const holdersBox = document.createElement("div");
    holdersBox.className = "entity-owners-part";
    holdersBox.append(holdersLabel, holders, holdersSaid);
    holdersBox.hidden = !holdersShown;
    ownersWrap.append(holdersBox);

    const kind = document.createElement("select");
    for (const [value, caption] of [
      ["business", "Business"],
      ["residential", "Residential rental"],
      ["commercial", "Commercial rental"],
      ["personal", "Personal"],
      ["nonprofit", "Non-profit (charity, society, club)"],
      ["trust", "Trust or estate"],
    ] as const) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = caption;
      option.selected = (entity.kind ?? "business") === value;
      kind.append(option);
    }
    kind.title = rentalLossWords();
    kind.addEventListener("change", () => {
      const live = state.ledger.entities ?? emptyEntityModel();
      void saveEntities({
        ...live,
        entities: live.entities.map((e) =>
          e.id === entity.id
            ? {
                ...e,
                kind: kind.value as EntityKind,
                // A non-profit starts with a form's usual answers, to be changed.
                ...(kind.value === "nonprofit" && e.nonprofit === undefined
                  ? { nonprofit: nonProfitDefaults("society") }
                  : {}),
                ...(kind.value === "trust" && e.trust === undefined ? { trust: emptyTrust() } : {}),
              }
            : e,
        ),
      });
    });

    // Who a business is in law: it decides the return it files and what its
    // owner taking money out is. Only a business is asked.
    const structure = document.createElement("select");
    structure.className = "entity-structure";
    const unsaid = document.createElement("option");
    unsaid.value = "";
    unsaid.textContent = "Company or sole trader?";
    structure.append(unsaid);
    for (const [value, caption] of BUSINESS_STRUCTURES) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = caption;
      option.selected = entity.structure === value;
      structure.append(option);
    }
    structure.hidden = (entity.kind ?? "business") !== "business";
    structure.addEventListener("change", async () => {
      const chosen = structure.value;
      const partners = chosen === "partnership" ? await shareholdersAsOwners(entity, "partners") : undefined;
      const live = state.ledger.entities ?? emptyEntityModel();
      void saveEntities({
        ...live,
        entities: live.entities.map((e) => {
          if (e.id !== entity.id) return e;
          const { structure: _was, ...rest } = e;
          const next = chosen === "" ? rest : { ...rest, structure: chosen as BusinessStructure };
          return partners === undefined ? next : { ...next, owners: partners };
        }),
      });
    });

    // A company can be a look-through company: its owners, not it, are taxed.
    const ltcWrap = document.createElement("label");
    ltcWrap.className = "entity-gst";
    const ltcBox = document.createElement("input");
    ltcBox.type = "checkbox";
    ltcBox.checked = entity.lookThrough === true;
    ltcWrap.title = "A look-through company files an IR7 and its owners include its income in their own returns.";
    ltcWrap.append(ltcBox, document.createTextNode(" Look-through company (LTC)"));
    ltcWrap.hidden = (entity.kind ?? "business") !== "business" || entity.structure !== "company";
    ltcBox.addEventListener("change", async () => {
      const ticked = ltcBox.checked;
      const owners = ticked ? await shareholdersAsOwners(entity, "owners") : undefined;
      const live = state.ledger.entities ?? emptyEntityModel();
      void saveEntities(
        {
          ...live,
          entities: live.entities.map((e) => {
            if (e.id !== entity.id) return e;
            const { lookThrough: _was, ...rest } = e;
            const next = ticked ? { ...rest, lookThrough: true } : rest;
            return owners === undefined ? next : { ...next, owners };
          }),
        },
        `${entity.name} ${ltcBox.checked ? "is" : "is not"} a look-through company`,
      );
    });

    // Registration decides whether this entity's own reports are net of GST,
    // so it lives beside the entity rather than as a switch on the report:
    // one ledger can hold a registered company and an unregistered rental,
    // and the report cannot be both at once for both of them.
    const gstWrap = document.createElement("label");
    gstWrap.className = "entity-gst";
    const gstBox = document.createElement("input");
    gstBox.type = "checkbox";
    gstBox.checked = reportsNetOfGst(entity);
    gstWrap.title = sayTax(
      "Registered: reports exclude GST. Not registered: GST paid is part of the cost, and reports include it.",
    );
    gstWrap.append(gstBox, document.createTextNode(` ${sayTax("GST registered")}`));
    gstWrap.hidden = noSalesTax();
    gstBox.addEventListener("change", async () => {
      const sure = await askOnPage(
        sayTax(
          `${entity.name} ${gstBox.checked ? "is" : "is not"} registered for GST?\n\n` +
            `Lines not yet confirmed will be suggested ${gstBox.checked ? "with GST" : "with no GST"}. Lines already ` +
            "confirmed keep the GST they were confirmed with: change any that need it on Reconcile, where the filter " +
            '"GST differs from registration" lists them.',
        ),
      );
      if (!sure) {
        gstBox.checked = !gstBox.checked;
        return;
      }
      const live = state.ledger.entities ?? emptyEntityModel();
      void saveEntities(
        {
          ...live,
          entities: live.entities.map((e) =>
            e.id === entity.id ? { ...e, gstRegistered: gstBox.checked } : e,
          ),
        },
        sayTax(`${entity.name} ${gstBox.checked ? "is" : "is not"} GST registered`),
      );
    });

    // How often its GST return is filed, which sets every return's period.
    const frequency = document.createElement("select");
    frequency.className = "entity-gst-frequency";
    // New Zealand's three periods; Australia's BAS is worked quarterly here.
    const au = booksCountry().id === "au";
    const periods: readonly (readonly [string, string])[] = au
      ? [["3", "Quarterly BAS"]]
      : [
          ["1", sayTax("Monthly GST")],
          ["2", sayTax("Two-monthly GST")],
          ["6", sayTax("Six-monthly GST")],
        ];
    for (const [value, caption] of periods) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = caption;
      option.selected = String(entity.gstFrequency ?? (au ? 3 : 2)) === value;
      frequency.append(option);
    }
    frequency.hidden = !reportsNetOfGst(entity);
    frequency.title = au
      ? "The BAS is worked out quarterly. Monthly GST reporting, required from $20 million turnover, is not worked out here."
      : booksCountry().id === "kr"
        ? "How often the VAT return is filed."
        : "How often the GST return is filed. Six-monthly is only for sales under $500,000 in " +
        "any 12 months; its periods end 30 September and 31 March.";
    frequency.addEventListener("change", () => {
      const live = state.ledger.entities ?? emptyEntityModel();
      const months = Number(frequency.value) as 1 | 2 | 3 | 6;
      void saveEntities(
        {
          ...live,
          entities: live.entities.map((e) => (e.id === entity.id ? { ...e, gstFrequency: months } : e)),
        },
        `${entity.name} files ${sayTax("GST")} ${months === 1 ? "monthly" : months === 3 ? "quarterly" : months === 6 ? "six-monthly" : "two-monthly"}`,
      );
    });
    gstWrap.append(frequency);

    // Australia's BAS on the cash or the accruals basis; New Zealand's GST on
    // the payments or the invoice basis, the same two with their own names.
    const nzBooks = booksCountry().id === "nz";
    if (au || nzBooks) {
      const basis = document.createElement("select");
      basis.className = "entity-gst-frequency";
      for (const [value, caption] of [
        ["cash", nzBooks ? "Payments basis" : "Cash basis"],
        ["accruals", nzBooks ? "Invoice basis" : "Accruals basis"],
      ] as const) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = caption;
        option.selected = (entity.gstBasis ?? "cash") === value;
        basis.append(option);
      }
      basis.hidden = !reportsNetOfGst(entity);
      basis.title = nzBooks
        ? "When GST falls due: when the money moves (payments basis), or when the invoice or bill is issued (invoice basis), as registered with Inland Revenue. The hybrid basis is not offered."
        : "When GST falls due: when the money moves (cash), or when the invoice or bill is issued (accruals), " +
          "as the business is registered with the ATO.";
      basis.addEventListener("change", () => {
        const live = state.ledger.entities ?? emptyEntityModel();
        const chosen = basis.value === "accruals" ? "accruals" : "cash";
        void saveEntities(
          { ...live, entities: live.entities.map((e) => (e.id === entity.id ? { ...e, gstBasis: chosen } : e)) },
          `${entity.name} reports GST on the ${nzBooks ? (chosen === "cash" ? "payments" : "invoice") : chosen} basis`,
        );
      });
      gstWrap.append(basis);
    }
    // New Zealand's ratio option: provisional tax paid with the GST return.
    if (nzBooks) {
      const ratio = document.createElement("input");
      ratio.type = "number";
      ratio.min = "0";
      ratio.max = "100";
      ratio.step = "0.1";
      ratio.className = "payroll-tiny-input";
      ratio.placeholder = "ratio %";
      ratio.value = entity.provisionalRatio === undefined ? "" : String(entity.provisionalRatio);
      ratio.hidden = !reportsNetOfGst(entity);
      ratio.title =
        "Provisional tax by the ratio option, paid with the GST return (GST103): the ratio Inland Revenue gave, as a percentage. Empty if not on the ratio option.";
      ratio.setAttribute("aria-label", "Provisional tax ratio");
      ratio.addEventListener("change", () => {
        const live = state.ledger.entities ?? emptyEntityModel();
        const n = ratio.value.trim() === "" ? undefined : Math.floor(Math.min(100, Math.max(0, Number(ratio.value))) * 10) / 10;
        void saveEntities(
          {
            ...live,
            entities: live.entities.map((e) => {
              if (e.id !== entity.id) return e;
              const { provisionalRatio: _drop, ...rest } = e;
              return n === undefined || Number.isNaN(n) ? rest : { ...rest, provisionalRatio: n };
            }),
          },
          n === undefined ? `${entity.name}: not on the ratio option` : `${entity.name}: provisional tax ratio ${n}%`,
        );
      });
      gstWrap.append(ratio);
    }

    // Co-owners who each register for their own share, rather than together:
    // each files their share of this entity's return under their own number.
    const ownerGst = document.createElement("div");
    ownerGst.className = "entity-owner-gst";
    ownerGst.hidden = noSalesTax() || !reportsNetOfGst(entity) || (entity.owners ?? []).length < 2;
    if (!ownerGst.hidden) {
      const byOwnersWrap = document.createElement("label");
      byOwnersWrap.className = "entity-gst";
      const byOwners = document.createElement("input");
      byOwners.type = "checkbox";
      byOwners.checked = entity.gstByOwners === true;
      byOwnersWrap.title = sayTax(
        "Each owner is registered for GST for their own share and files a return of their own: the GST return then shows each owner's share, to file under their own GST number.",
      );
      byOwnersWrap.append(byOwners, document.createTextNode(` ${sayTax("Each owner files GST for their own share")}`));
      byOwners.addEventListener("change", () => {
        const live = state.ledger.entities ?? emptyEntityModel();
        void saveEntities(
          { ...live, entities: live.entities.map((e) => (e.id === entity.id ? { ...e, gstByOwners: byOwners.checked } : e)) },
          sayTax(`${entity.name}: ${byOwners.checked ? "each owner files GST for their own share" : "one GST return for the entity"}`),
        );
      });
      ownerGst.append(byOwnersWrap);
      if (entity.gstByOwners === true) {
        for (const owner of entity.owners ?? []) {
          const wrap = document.createElement("label");
          wrap.className = "entity-billing-field";
          const caption = document.createElement("span");
          caption.textContent = sayTax(`${owner.name}'s GST number (${owner.percent}%)`);
          const input = document.createElement("input");
          input.value = entity.ownerGstNumbers?.[owner.name] ?? "";
          input.placeholder = "e.g. 123-456-789";
          input.addEventListener("change", () => {
            const live = state.ledger.entities ?? emptyEntityModel();
            const value = input.value.trim();
            void saveEntities(
              {
                ...live,
                entities: live.entities.map((e) => {
                  if (e.id !== entity.id) return e;
                  const numbers = { ...(e.ownerGstNumbers ?? {}) };
                  if (value === "") delete numbers[owner.name];
                  else numbers[owner.name] = value;
                  const { ownerGstNumbers: _drop, ...rest } = e;
                  return Object.keys(numbers).length > 0 ? { ...rest, ownerGstNumbers: numbers } : rest;
                }),
              },
              sayTax(`${entity.name}: ${owner.name}'s GST number ${value === "" ? "removed" : "set"}`),
            );
          });
          wrap.append(caption, input);
          ownerGst.append(wrap);
        }
      }
    }

    // Only a residential property is caught by the interest limitation rules,
    // so only one is asked. Exempt means its interest is claimed in full in
    // every year, including the year to 31 March 2025 when others got 80%.
    const exemptWrap = document.createElement("label");
    exemptWrap.className = "entity-gst";
    // New Zealand's rules: elsewhere there is nothing to be exempt from.
    exemptWrap.hidden = entity.kind !== "residential" || booksCountry().id !== "nz";
    const exemptBox = document.createElement("input");
    exemptBox.type = "checkbox";
    exemptBox.checked = entity.interestExempt === true;
    exemptWrap.title =
      "A new build, or another property exempt from the interest limitation rules. " +
      "Mortgage interest is then claimed in full every year.";
    exemptWrap.append(exemptBox, document.createTextNode(" Interest exempt (new build)"));
    exemptBox.addEventListener("change", () => {
      const live = state.ledger.entities ?? emptyEntityModel();
      void saveEntities(
        {
          ...live,
          entities: live.entities.map((e) =>
            e.id === entity.id ? { ...e, interestExempt: exemptBox.checked } : e,
          ),
        },
        `${entity.name} ${exemptBox.checked ? "is" : "is not"} exempt from the interest limit`,
      );
    });

    const rename = document.createElement("button");
    rename.type = "button";
    rename.textContent = "Rename";
    rename.addEventListener("click", async () => {
      const next = await askTextOnPage("Name for this entity", entity.name);
      if (next === null || next.trim() === "") return;
      const live = state.ledger.entities ?? emptyEntityModel();
      void saveEntities({
        ...live,
        entities: live.entities.map((e) =>
          e.id === entity.id ? { ...e, name: next.trim() } : e,
        ),
      });
    });

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "danger";
    remove.textContent = "Delete";
    remove.addEventListener("click", async () => {
      if (!await askOnPage(`Delete "${entity.name}"? Everything assigned to it becomes unassigned.`)) {
        return;
      }
      // Assignments pointing at a deleted entity are removed rather than left
      // dangling: a mapping to something that no longer exists would drop out
      // of a per-entity total silently.
      const live = state.ledger.entities ?? emptyEntityModel();
      const accounts: Record<string, string> = {};
      for (const [code, id] of Object.entries(live.accounts)) {
        if (id !== entity.id) accounts[code] = id;
      }
      const banks: Record<string, string[]> = {};
      for (const [account, ids] of Object.entries(live.banks)) {
        const kept = ids.filter((id) => id !== entity.id);
        if (kept.length > 0) banks[account] = kept;
      }
      void saveEntities({
        ...live,
        entities: live.entities.filter((e) => e.id !== entity.id),
        accounts,
        banks,
      });
    });

    const standard = document.createElement("button");
    standard.type = "button";
    standard.textContent = "Standard accounts…";
    standard.title = "Add the accounts this kind of entity usually needs.";
    standard.addEventListener("click", () => {
      openStandardAccounts(entity.id);
      redraw("entities");
    });

    // One line per entity. What is set once -- owners, kind, GST, invoice
    // details -- is behind Settings, and the actions used now and then are in
    // a menu: six entities used to take 1,200 pixels before the chart began.
    const summary = document.createElement("span");
    summary.className = "entity-summary";
    summary.textContent = [
      (entity.kind ?? "business") === "business" && entity.structure !== undefined
        ? (BUSINESS_STRUCTURES.find(([value]) => value === entity.structure)?.[1] ?? "Business")
        : entity.kind === "nonprofit" && entity.nonprofit !== undefined
          ? nonProfitFormName(entity.nonprofit.form)
          : KIND_CAPTION[entity.kind ?? "business"],
      noSalesTax() ? "" : sayTax(reportsNetOfGst(entity) ? "GST registered" : "not GST registered"),
      formatOwners(entity.owners ?? []),
    ]
      .filter((part) => part !== "")
      .join(" · ");

    const settings = document.createElement("div");
    settings.className = "entity-settings";
    settings.hidden = !(unnamed || openEntitySettings.has(entity.id));
    const settingsButton = document.createElement("button");
    settingsButton.type = "button";
    settingsButton.textContent = settings.hidden ? "Settings" : "Hide settings";
    settingsButton.setAttribute("aria-expanded", String(!settings.hidden));
    settingsButton.addEventListener("click", () => {
      settings.hidden = !settings.hidden;
      if (settings.hidden) openEntitySettings.delete(entity.id);
      else openEntitySettings.add(entity.id);
      settingsButton.textContent = settings.hidden ? "Settings" : "Hide settings";
      settingsButton.setAttribute("aria-expanded", String(!settings.hidden));
    });

    const menu = document.createElement("details");
    menu.className = "entity-menu";
    const menuLabel = document.createElement("summary");
    menuLabel.textContent = "Options ▾";
    const items = document.createElement("div");
    items.className = "entity-menu-items";
    standard.textContent = "Standard accounts…";
    rename.textContent = "Rename…";
    remove.textContent = "Delete…";
    for (const item of [standard, rename, remove]) {
      item.addEventListener("click", () => {
        menu.open = false;
      });
    }
    items.append(standard, rename, remove);
    menu.append(menuLabel, items);
    closeMenusOnOutsideClick();

    const head = document.createElement("div");
    head.className = "entity-head";
    head.append(name, summary, settingsButton, menu);
    settings.append(ownersWrap, kind, structure, ltcWrap, gstWrap, ownerGst, exemptWrap, nonProfitSettings(entity), trustSettings(entity));
    row.append(head, settings);

    // What goes at the top of an invoice you send somebody. Nothing else in
    // these books knows any of it, and without it an invoice cannot be sent:
    // one over $200 has to carry the supplier's GST number, and a customer
    // needs somewhere to pay.
    // Collapsed by default. These three are wanted once, when an invoice is
    // first sent, and never looked at again -- but they were open on every
    // entity for ever, and each one costs a full-width row with a two-line
    // address box in it. On a ledger with a few entities that pushed the
    // opening balances, which this page also holds, off the bottom of the
    // screen entirely. The summary counts what is still empty, so collapsing
    // them does not hide that they are missing.
    const billingDetails = document.createElement("details");
    billingDetails.className = "entity-billing-details";
    const billingSummary = document.createElement("summary");
    const words = invoiceDetailWords();
    const asked = (["gstNumber", "address", "payTo"] as const).filter((field) => field !== "gstNumber" || words.taxId !== null);
    const missing = asked.filter((field) => (entity[field] ?? "").trim() === "").length;
    billingSummary.textContent =
      missing === 0 ? "Invoice details" : `Invoice details — ${missing} of ${asked.length} not filled in`;
    billingSummary.title =
      `The ${words.taxId === null ? "" : `${words.taxId}, `}address and bank account shown on invoices you send.` +
      (words.note === "" ? "" : ` ${words.note}`);
    billingDetails.append(billingSummary);

    const billing = document.createElement("div");
    billing.className = "entity-billing";
    for (const [key, label, hint, wide] of [
      ...(words.taxId === null ? [] : ([["gstNumber", words.taxId, words.taxIdExample, false]] as const)),
      ["legalName", "Legal name, if not the name above", "e.g. Kea Coffee Roasters Limited", true],
      ...(booksCountry().id === "nz" ? ([["nzbn", "NZBN", "9429041234567", false]] as const) : []),
      ["address", "Address", words.address, true],
      ["phone", "Phone", "e.g. 03 548 1234", false],
      ["email", "Email", "accounts@example.co.nz", false],
      ["website", "Website", "www.example.co.nz", false],
      ["payTo", "Payment", words.payTo, true],
    ] as const) {
      const wrap = document.createElement("label");
      wrap.className = "entity-billing-field";
      const caption = document.createElement("span");
      caption.textContent = label;
      const input = key === "address"
        ? document.createElement("textarea")
        : document.createElement("input");
      if (input instanceof HTMLTextAreaElement) input.rows = 2;
      input.value = entity[key] ?? "";
      input.placeholder = hint;
      if (wide) wrap.classList.add("wide");
      input.addEventListener("change", () => {
        const live = state.ledger.entities ?? emptyEntityModel();
        const value = input.value.trim();
        void saveEntities({
          ...live,
          entities: live.entities.map((e) => {
            if (e.id !== entity.id) return e;
            const { [key]: _drop, ...rest } = e;
            return value === "" ? rest : { ...rest, [key]: value };
          }),
        });
      });
      wrap.append(caption, input);
      billing.append(wrap);
    }
    // The logo: one small image, kept inside the entity as text rather than
    // as a file, so there is no upload to fill anybody's storage.
    const logoWrap = document.createElement("div");
    logoWrap.className = "entity-billing-field wide";
    const logoCaption = document.createElement("span");
    logoCaption.textContent = "Logo";
    const logoPick = document.createElement("input");
    logoPick.type = "file";
    logoPick.accept = "image/png,image/jpeg,image/webp,image/gif";
    const logoSay = document.createElement("small");
    logoSay.textContent = "PNG, JPEG, WebP or GIF, up to 1 MB. Shown on invoices, quotes, statements, reminders, payslips, donation receipts, and emails.";
    const saveLogo = (value: string | null): void => {
      const live = state.ledger.entities ?? emptyEntityModel();
      void saveEntities({
        ...live,
        entities: live.entities.map((e) => {
          if (e.id !== entity.id) return e;
          const { logo: _drop, ...rest } = e;
          return value === null ? rest : { ...rest, logo: value };
        }),
      });
    };
    logoPick.addEventListener("change", () => {
      const file = logoPick.files?.[0];
      if (file === undefined) return;
      if (file.size > LOGO_MAX_BYTES) {
        logoSay.textContent = "That image is over 1 MB. Choose a smaller one.";
        logoPick.value = "";
        return;
      }
      const reader = new FileReader();
      reader.addEventListener("load", () => {
        const clean = cleanLogo(typeof reader.result === "string" ? reader.result : "");
        if (clean === null) {
          logoSay.textContent = "That file is not a PNG, JPEG, WebP or GIF image.";
          return;
        }
        saveLogo(clean);
      });
      reader.readAsDataURL(file);
    });
    logoWrap.append(logoCaption);
    if (entity.logo !== undefined && cleanLogo(entity.logo) !== null) {
      const preview = document.createElement("img");
      preview.src = entity.logo;
      preview.alt = "Logo";
      preview.style.maxHeight = "3.5rem";
      preview.style.maxWidth = "12rem";
      preview.style.width = "auto";
      preview.style.height = "auto";
      preview.style.objectFit = "contain";
      preview.style.alignSelf = "flex-start";
      preview.style.display = "block";
      logoPick.hidden = true;
      const change = document.createElement("button");
      change.type = "button";
      change.textContent = "Change logo";
      change.addEventListener("click", () => logoPick.click());
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Remove logo";
      remove.addEventListener("click", () => saveLogo(null));
      const buttons = document.createElement("div");
      buttons.style.display = "flex";
      buttons.style.gap = "0.5rem";
      buttons.style.marginTop = "0.35rem";
      buttons.append(change, remove, logoPick);
      logoWrap.append(preview, buttons);
    } else {
      logoWrap.append(logoPick);
    }
    logoWrap.append(logoSay);
    billing.append(logoWrap);
    billingDetails.append(billing);
    if (moduleOn("business") || entity.kind !== "personal") settings.append(billingDetails);
    list.append(row);
  }
  body.append(list);
  const standardAccounts = standardPanel(model);
  if (standardAccounts) {
    body.append(standardAccounts);
    requestAnimationFrame(() => standardAccounts.scrollIntoView({ block: "nearest" }));
  }
  // Built here rather than moved here. It used to live in the markup and be
  // moved into this container, which worked exactly once: the next render
  // begins by emptying the container, so the element was destroyed and every
  // render after the first threw looking for it -- taking the bank section and
  // the whole accounts table down with it, and making a chart that had loaded
  // look like a chart that had not.
  body.append(addEntityForm());

  // --- bank accounts ---
  if (model.entities.length > 0) {
    const bankHeading = document.createElement("h3");
    bankHeading.textContent = "Bank accounts";
    body.append(bankHeading);
    body.append(
      note(
        "Each bank account belongs to one entity: whose money it holds. A line on it is for whichever " +
          "entity it is coded to, so the household's card can pay a rental's repair, and the books record " +
          "the money passing between them.",
      ),
    );
    body.append(bankTable(model));
  }

  // Bank rows in a chart carry no account number, so nothing can tell which
  // of the ledger's bank accounts each one is -- and until somebody says, the
  // reports cannot put a payment on the right entity. The control for it is a
  // column in the accounts table below, which on a chart of sixty-six accounts
  // is not somewhere anybody looks. So the count is said up here, where the
  // rest of the setting up is.
  const unlinked = accountsForEditing().filter(
    ({ account }) =>
      canonicalType(account.type) === "bank" &&
      account.ledgerAccount === undefined &&
      ledgerAccountFor(account.name, account) === null,
  );
  if (unlinked.length > 0) {
    const say = document.createElement("p");
    say.className = "needs-linking";
    say.textContent =
      `${unlinked.length} bank account${unlinked.length === 1 ? "" : "s"} in the chart ` +
      `${unlinked.length === 1 ? "is" : "are"} not linked yet: ` +
      unlinked.map(({ account }) => account.name).join(", ") +
      (model.entities.length > 0 && bankAccountsUnlinked()
        ? ". Choose each one under “In the chart” in the bank accounts above, or as “not in this ledger” below."
        : ". Link each one under “Entity, or which account” below, or choose “not in this ledger” if these books hold no money in it.");
    body.append(say);
  }

  // What needs attention -- types no report knows, tax codes nothing reads,
  // postings to codes not in the chart -- said up here as the unlinked banks
  // are: the amber on each row is easy to miss in a chart of sixty accounts.
  const attention = needsAttentionSection("entities");
  if (attention !== null) body.append(attention);

  // --- accounts ---
  const chartHeading = document.createElement("h3");
  chartHeading.textContent = "Accounts";
  body.append(chartHeading);

  const accountRows = accountsForEditing();
  if (accountRows.length === 0) {
    body.append(
      note(
        "No accounts yet. Load a chart of accounts from a file, or add accounts below.",
      ),
    );
  } else {
    const coverage = entityCoverage(model, accountRows.map((r) => r.account));
    const untreated = accountRows.filter((r) => treatmentOf(r.label) === null).length;
    // "0 assigned to an entity" on books that have no entities reads as a job
    // half done, and most books are one entity and will never have any. The
    // count is worth saying once there is something to be assigned to.
    const entityPart =
      model.entities.length === 0
        ? ""
        : `, ${coverage.assigned} assigned to an entity`;
    body.append(
      note(
        `${accountRows.length} accounts${entityPart}` +
          (untreated > 0 && !noSalesTax() ? `, ${untreated} with no GST treatment set` : "") +
          (model.entities.length === 0 ? "." : ". An account belongs to one entity only."),
      ),
    );
  }


  // Accounts from a file, shown as a plan before anything changes. Offered on
  // an empty chart too: that is when a chart is most wanted from a file.
  const load = document.createElement("button");
  load.type = "button";
  load.textContent = "Load accounts…";
  load.title = "A chart of accounts, a spreadsheet of accounts, or hledger's accounts: see what it would add and change first";
  const loadInput = document.createElement("input");
  loadInput.type = "file";
  loadInput.accept = ".csv,.txt,.journal,.ledger,.hledger,text/csv,text/plain";
  loadInput.hidden = true;
  load.addEventListener("click", () => loadInput.click());
  loadInput.addEventListener("change", () => {
    const file = loadInput.files?.[0];
    loadInput.value = "";
    if (file !== undefined) void file.text().then((text) => openChartImport(file.name, text));
  });
  if (accountRows.length === 0) {
    body.append(actionsRow(load, loadInput), addAccountForm(model, accountRows));
    return;
  }

  // Accounts nothing uses -- a starter chart's, mostly -- to take out together.
  const tidy = document.createElement("button");
  tidy.type = "button";
  tidy.textContent = "Remove unused accounts";
  tidy.title = "Accounts nothing is coded to, posted to or set up with, to take out of the chart together";
  tidy.addEventListener("click", () => openRemoveUnused());
  const saveChart = document.createElement("button");
  saveChart.type = "button";
  saveChart.textContent = "Download (CSV)";
  saveChart.title = "The chart as a spreadsheet, in Xero's layout with this app's columns after";
  saveChart.addEventListener("click", () => download(formatChartOfAccounts(state.chart), "chart-of-accounts.csv", "text/csv"));
  body.append(actionsRow(tidy, load, loadInput, saveChart));
  // Sub-types nobody has confirmed yet, straight after a chart is loaded and
  // until each has been: suggested, to confirm all at once or one by one.
  const review = subTypeReview();
  if (review !== null) body.append(review);

  // Search / filter input for the Chart of Accounts table.
  const searchBar = document.createElement("div");
  searchBar.className = "toolbar";
  searchBar.style.margin = "10px 0";
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.placeholder = "Filter accounts by code, name, or type…";
  searchInput.setAttribute("aria-label", "Filter chart of accounts");
  searchInput.style.minWidth = "260px";
  searchBar.append(searchInput);
  body.append(searchBar);

  const chartTable = document.createElement("table");
  chartTable.className = "entity-table accounts-table";
  const chartHead = document.createElement("thead");
  chartHead.innerHTML =
    `<tr><th>Code</th><th>Name</th><th>Type</th><th>${sayTax("GST")}</th>` +
    "<th>Entity, or which account</th><th></th></tr>";
  // YTD after the name, where an accounting system's chart has it.
  const yearly = chartHead.querySelector("th:nth-child(2)");
  if (yearly) {
    const ytd = document.createElement("th");
    ytd.textContent = "YTD";
    ytd.title =
      "Income and expenses: this financial year to date. Assets, liabilities and equity: " +
      "the balance today. Shown as each account normally runs; brackets mean the other way.";
    yearly.after(ytd);
  }
  const balances = chartBalances();
  const chartBody = document.createElement("tbody");

  for (const item of groupedAccounts(model, accountRows)) {
    if ("heading" in item) {
      const group = document.createElement("tr");
      group.className = "account-group";
      const th = document.createElement("th");
      th.colSpan = 7;
      th.textContent = item.heading;
      const count = document.createElement("span");
      count.textContent = ` ${item.count}`;
      th.append(count);
      group.append(th);
      chartBody.append(group);
      continue;
    }
    const { account, label } = item;
    const tr = document.createElement("tr");

    // Code and name are editable in place. A dialog would be tidier to build
    // and worse to use: the whole reason to change a code is that you can see
    // the ones around it, and a dialog covers them up.
    const codeCell = document.createElement("td");
    const nameCell = document.createElement("td");
    codeCell.className = "entity-left";
    nameCell.className = "entity-left";
    codeCell.textContent = account.code;
    nameCell.textContent = account.name;
    tr.append(codeCell, nameCell, balanceCell(account, balances));

    // The type decides whether an account is income, an expense, or neither.
    // Chart accounts arrive with Xero's; accounts that exist only as a rule
    // have none, and a profit figure cannot be built until they do.
    const typeCell = document.createElement("td");
    typeCell.className = "entity-left";
    const typeSelect = document.createElement("select");
    // Each named for its account: three unnamed pickers a row, read aloud as
    // "combo box" two hundred times on a chart of seventy accounts.
    const accountSaid = `${account.code} ${account.name}`.trim();
    typeSelect.setAttribute("aria-label", `Type of ${accountSaid}`);
    for (const [value, caption] of ACCOUNT_TYPES) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = caption;
      option.selected = value === account.type;
      typeSelect.append(option);
    }
    // A type the picker does not offer -- Xero has more of them than a profit
    // and loss needs -- is kept as its own option rather than lost, and only
    // called out when nothing can place it.
    const placeable = isKnownType(account.type);
    if (account.type !== "" && !ACCOUNT_TYPES.some(([v]) => v === account.type)) {
      const option = document.createElement("option");
      option.value = account.type;
      option.textContent = account.type + (placeable ? "" : " (not recognised)");
      option.selected = true;
      typeSelect.append(option);
    }
    // Amber means "no report can place this", not "this is not income".
    // Accounts Receivable and Inventory are balance-sheet accounts doing
    // exactly what they should, and colouring them as problems taught people
    // to ignore the colour, which is worse than not having it.
    if (!placeable) typeSelect.className = "type-unset";
    typeSelect.addEventListener("change", () => {
      void setAccountType(account, label, typeSelect.value);
    });
    typeCell.append(typeSelect);
    const detailChoices = detailTypesForAccountType(account.type);
    {
      const detailSelect = document.createElement("select");
      detailSelect.className = "account-detail-select";
      detailSelect.setAttribute("aria-label", `Sub-type of ${accountSaid}`);
      detailSelect.title = "Sub-type for Cash Flow, Fixed Assets, and Tax";
      // Not yet confirmed: said, not shown as Standard, which is itself a choice.
      if (account.detailType === undefined) {
        const unset = document.createElement("option");
        unset.value = "";
        unset.textContent = `Not confirmed (suggested: ${detailTypeLabel(suggestDetailType(account))})`;
        unset.selected = true;
        unset.disabled = true;
        detailSelect.append(unset);
        detailSelect.classList.add("type-unset");
      }
      for (const choice of detailChoices) {
        const opt = document.createElement("option");
        opt.value = choice.value;
        opt.textContent = choice.label;
        opt.selected = account.detailType === choice.value;
        detailSelect.append(opt);
      }
      if (account.detailType !== undefined && !detailChoices.some((c) => c.value === account.detailType)) {
        const extra = document.createElement("option");
        extra.value = account.detailType;
        extra.textContent = account.detailType.replace(/_/g, " ");
        extra.selected = true;
        detailSelect.append(extra);
      }
      detailSelect.addEventListener("change", () => {
        if (detailSelect.value === "") return;
        void setAccountDetailType(account, detailSelect.value);
      });
      typeCell.append(detailSelect);
    }
    tr.append(typeCell);

    // GST treatment. This is the value the returns actually use, so an account
    // with none is called out rather than defaulted quietly.
    //
    // Except on a bank account, which has none to set. Money moving into or
    // out of your own account is not a supply: the treatment belongs to the
    // income or expense code the other side of it was coded to. Asking for
    // one here put an amber "not set" against every bank account in the
    // chart, which was a job that could never be finished.
    const isBankAccount = canonicalType(account.type) === "bank";
    const gstCell = document.createElement("td");
    if (isBankAccount) {
      const none = document.createElement("span");
      none.className = "cell-not-applicable";
      none.textContent = "—";
      none.title = "A bank account has no GST treatment: moving your own money is not a supply.";
      gstCell.append(none);
      tr.append(gstCell);
    } else {
    const gst = document.createElement("select");
    gst.setAttribute("aria-label", `${sayTax("GST")} on ${accountSaid}`);
    const current = treatmentOf(label);
    const fromChart =
      current !== null &&
      ((state.rules as RuleFileShape | undefined)?.codeTreatments ?? {})[label] === undefined;
    const unset = document.createElement("option");
    unset.value = "";
    unset.textContent = "— not set —";
    unset.selected = current === null;
    gst.append(unset);
    for (const rate of GST_OPTIONS) {
      const option = document.createElement("option");
      option.value = rate.value;
      // Xero Australia's name for no GST: off the BAS altogether.
      option.textContent =
        rate.value === "15" ? `${gstPercent()}%` : rate.value === "0" && booksCountry().id === "au" ? "BAS excluded" : rate.label;
      option.title = rate.hint;
      option.selected = current === rate.value;
      gst.append(option);
    }
    // Australia's GST-free and input taxed, each its own place on the BAS;
    // New Zealand's zero-rated, for an exports account (Box 5 and Box 6), and
    // exempt, for residential rent and interest. Exempt is always offered: it
    // used to appear only while an account already had it, so changing it
    // once left no way back.
    const auExtra: readonly (readonly [string, string])[] =
      booksCountry().id === "au"
        ? [["zero-rated", "GST-free"], ["exempt", "Input taxed"]]
        : booksCountry().id === "nz"
          ? [["zero-rated", "0% zero-rated"], ["exempt", "Exempt (residential rent, interest)"]]
          : [];
    for (const [value, words] of auExtra) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = words;
      option.selected = current === value;
      gst.append(option);
    }
    if (current !== null && !GST_OPTIONS.some((r) => r.value === current) && !auExtra.some(([v]) => v === current)) {
      // A treatment this picker cannot express -- half-deductible
      // entertainment, for instance -- is shown and left alone rather than
      // being flattened by the act of looking at it.
      const option = document.createElement("option");
      option.value = current;
      // Australia's words for the same treatments.
      option.textContent =
        booksCountry().id === "au" ? ({ "zero-rated": "GST-free", exempt: "input taxed" }[current] ?? current) : current;
      option.selected = true;
      gst.append(option);
    }
    if (current === null) gst.className = "gst-unset";
    else if (fromChart) {
      // Shown as what it is: the chart's own tax code, not a decision taken
      // here. Choosing anything writes a real treatment and the mark goes.
      gst.className = "gst-from-chart";
      gst.title = `From the chart: ${account.taxCode}`;
    }
    let gstWas = gst.value;
    gst.addEventListener("change", () => {
      const ownerId = model.accounts[accountEntityKey(account)];
      const owner = model.entities.find((e) => e.id === ownerId);
      const charges = gst.value !== "" && gst.value !== "0" && gst.value !== "exempt" && gst.value !== "zero-rated";
      if (owner?.gstRegistered === false && charges) {
        void askOnPage(
          `${owner.name} is not ${sayTax("GST")} registered, so ${accountSaid} would not normally carry ${sayTax("GST")}. ` +
            `Set it to ${gst.selectedOptions[0]?.textContent ?? gst.value} anyway?`,
          "Set it",
          "Keep it as it was",
        ).then((yes) => {
          if (yes) {
            gstWas = gst.value;
            setTreatment(label, gst.value);
          } else {
            gst.value = gstWas;
          }
        });
        return;
      }
      gstWas = gst.value;
      setTreatment(label, gst.value);
    });
    gstCell.append(gst);
    tr.append(gstCell);
    }

    // --- Which entity it belongs to. ---
    //
    // Two controls used to write this, and they could not agree. A chart
    // account belongs to one entity and is set here; a bank account may serve
    // several -- one current account pays the rates on two properties and the
    // company's suppliers -- and is set in the entity list above, which is
    // the only one of the two that can say "both". They were even keyed
    // differently, so assigning a bank account above left this reading
    // "unassigned" for ever. There is now one place to set it, and this shows
    // what it says.
    const cell = document.createElement("td");
    if (isBankAccount) {
      // Not which entity -- that is set above, where a bank account can serve
      // several -- but which account in this ledger this row *is*.
      //
      // A chart brings bank accounts with it, under the names the other system
      // used. Import the transactions and the same accounts arrive again under
      // the names the bank issues, and now one card is two rows: one with a
      // name and no money, one with money and no name. Nothing can safely join
      // them by their words, so this asks the one person who knows, once.
      const id = ledgerAccountFor(account.name, account);
      cell.append(bankLinkSelect(account));

      // And, quietly beside it, which entities that account serves -- decided
      // above, shown here so the row is not half an answer.
      const serves = (id === null ? [] : (model.banks[id] ?? []))
        .map((entityId) => model.entities.find((e) => e.id === entityId)?.name)
        .filter((name): name is string => name !== undefined);
      if (serves.length > 0) {
        const shown = document.createElement("span");
        shown.className = "cell-said-elsewhere bank-serves";
        shown.textContent = serves.join(", ");
        shown.title = "Which entities it serves, set in the list above.";
        cell.append(shown);
      }

      tr.dataset["search"] = `${account.code} ${account.name} ${account.type} ${serves.join(" ")}`.toLowerCase();
      tr.append(cell);
      tr.append(removalCell(account, label));
      chartBody.append(tr);
      continue;
    }
    const select = document.createElement("select");
    select.setAttribute("aria-label", `Entity of ${accountSaid}`);
    const blank = document.createElement("option");
    blank.value = "";
    blank.textContent = "— unassigned —";
    select.append(blank);
    for (const entity of model.entities) {
      const option = document.createElement("option");
      option.value = entity.id;
      option.textContent = entity.name;
      option.selected = model.accounts[accountEntityKey(account)] === entity.id;
      select.append(option);
    }
    select.addEventListener("change", async () => {
      const to = model.entities.find((e) => e.id === select.value)?.name ?? "no entity";
      if (!(await changeReaching(account, `All of them move to ${to}, in every year.`))) {
        redraw("entities");
        return;
      }
      const live = state.ledger.entities ?? emptyEntityModel();
      const accountsMap = { ...live.accounts };
      const key = accountEntityKey(account);
      if (select.value === "") delete accountsMap[key];
      else accountsMap[key] = select.value;
      void saveEntities({ ...live, accounts: accountsMap });
    });
    cell.append(select);
    tr.append(cell);

    // Edit is offered here and not on the bank rows above. A bank row's name
    // is the ledger's own account id -- the string every transaction on that
    // account carries -- so letting somebody type over it would detach the
    // account from its own transactions, which is not a rename.
    const actions = removalCell(account, label);
    const move = document.createElement("button");
    move.type = "button";
    move.className = "small";
    move.textContent = "Move lines";
    move.title = "Move some of this account's lines to another account.";
    move.addEventListener("click", () => openMoveLines(account, label));
    const sleep = document.createElement("button");
    sleep.type = "button";
    sleep.className = "small";
    sleep.textContent = account.inactive === true ? "Make active" : "Make inactive";
    sleep.title =
      account.inactive === true
        ? "Offer it again when coding."
        : "Keep what is in it, and stop offering it when coding. Reports show it as before.";
    sleep.addEventListener("click", () => void setAccountInactive(account, account.inactive !== true));
    const under = document.createElement("button");
    under.type = "button";
    under.className = "small";
    under.textContent = account.parent !== undefined ? "Sub-account" : "Make sub-account";
    under.title =
      account.parent !== undefined
        ? `A sub-account of ${account.parent}. Change or undo that.`
        : "Show it under another account, with a total for the two, in the chart and the profit and loss.";
    under.addEventListener("click", () => void chooseParent(account));
    // Edit on the row, the rest under Options as on the entity rows: five
    // buttons side by side stacked into a narrow column on a phone, three
    // accounts to a screen.
    const menu = document.createElement("details");
    menu.className = "entity-menu chart-row-menu";
    const menuLabel = document.createElement("summary");
    menuLabel.textContent = "Options ▾";
    menuLabel.setAttribute("aria-label", `Options for ${label}`);
    const items = document.createElement("div");
    items.className = "entity-menu-items";
    items.append(move, sleep, under, ...actions.childNodes);
    for (const item of items.querySelectorAll("button")) {
      item.addEventListener("click", () => {
        menu.open = false;
      });
    }
    menu.append(menuLabel, items);
    actions.textContent = "";
    actions.append(editCell({ code: codeCell, name: nameCell }, account, label), " ", menu);
    if (account.inactive === true) tr.classList.add("account-inactive");
    if (account.parent !== undefined && state.chart.some((a) => a.code === account.parent)) nameCell.classList.add("account-sub");
    tr.dataset["search"] = `${account.code} ${account.name} ${account.type}`.toLowerCase();
    tr.append(actions);
    chartBody.append(tr);
  }
  searchInput.addEventListener("input", () => {
    const q = searchInput.value.trim().toLowerCase();
    const rows = [...chartBody.querySelectorAll<HTMLTableRowElement>("tr")];
    let currentGroup: HTMLTableRowElement | null = null;
    let groupHasVisible = false;
    for (const row of rows) {
      if (row.classList.contains("account-group")) {
        if (currentGroup !== null) currentGroup.hidden = !groupHasVisible;
        currentGroup = row;
        groupHasVisible = false;
        continue;
      }
      const match = q === "" || (row.dataset["search"] ?? "").includes(q);
      row.hidden = !match;
      if (match) groupHasVisible = true;
    }
    if (currentGroup !== null) currentGroup.hidden = !groupHasVisible;
  });
  chartTable.append(chartHead, chartBody);
  // No sales tax, no GST column: taken out by its heading, wherever the
  // column has come to sit.
  if (noSalesTax()) {
    const at = [...chartHead.querySelectorAll("th")].findIndex((th) => th.textContent === sayTax("GST"));
    if (at >= 0) for (const row of chartTable.rows) row.cells[at]?.remove();
  }
  body.append(wideTable(chartTable));
  body.append(addAccountForm(model, accountRows));
}

/**
 * The chart in groups: accounts not yet given an entity, then each entity's
 * own, then the bank accounts, by code within each.
 *
 * With several entities in one ledger a chart sorted only by code interleaves
 * a rental's rates with a person's donations, and reading one set of books
 * means reading all of them. Grouped, each entity reads as its own small
 * chart. Unassigned comes first because those are the ones still to do; bank
 * accounts come last because they may serve several entities and are set in
 * the list above. With an entity chosen at the top, only its accounts show,
 * with any still unassigned. With no entities, the plain list as before.
 */
function groupedAccounts<Row extends { account: Account }>(
  model: EntityModel,
  rows: readonly Row[],
): (Row | { heading: string; count: number })[] {
  if (model.entities.length === 0) return subAccountsUnder(rows);
  const isBank = (row: Row): boolean => canonicalType(row.account.type) === "bank";
  const known = new Set(model.entities.map((e) => e.id));
  const entityOf = (row: Row): string => {
    const id = model.accounts[accountEntityKey(row.account)] ?? "";
    return known.has(id) ? id : "";
  };
  const only = state.entityFilter;
  const banks = rows.filter((row) => {
    if (!isBank(row)) return false;
    if (only === "") return true;
    const id = ledgerAccountFor(row.account.name, row.account);
    return id !== null && (model.banks[id] ?? []).includes(only);
  });

  const groups: { heading: string; rows: Row[] }[] = [
    { heading: "Not yet given an entity", rows: rows.filter((r) => !isBank(r) && entityOf(r) === "") },
    ...model.entities
      .filter((e) => only === "" || e.id === only)
      .map((e) => ({ heading: e.name, rows: rows.filter((r) => !isBank(r) && entityOf(r) === e.id) })),
    { heading: "Bank accounts", rows: banks },
  ];
  return groups
    .filter((g) => g.rows.length > 0)
    .flatMap((g) => [{ heading: g.heading, count: g.rows.length }, ...subAccountsUnder(g.rows)]);
}

/** Rows with each sub-account moved to just after its parent, where both are listed. */
function subAccountsUnder<Row extends { account: Account }>(rows: readonly Row[]): Row[] {
  const codes = new Set(rows.map((r) => r.account.code));
  const placed = new Set<Row>();
  const out: Row[] = [];
  for (const row of rows) {
    const parent = row.account.parent;
    if (parent !== undefined && codes.has(parent)) continue;
    out.push(row);
    placed.add(row);
    for (const child of rows) {
      if (child.account.parent === row.account.code && row.account.code !== "" && !placed.has(child)) {
        out.push(child);
        placed.add(child);
      }
    }
  }
  // Any left over -- a parent listed under another heading -- keep their place at the end.
  for (const row of rows) if (!placed.has(row)) out.push(row);
  return out;
}

/**
 * An account's YTD figure, the way it normally runs: income, liabilities and
 * equity are credits and shown positive as credits, everything else as
 * debits. The other way round is in brackets. Bank rows are left blank: their
 * figure belongs to the bank feed and its reconciliation, not to a code.
 */
function balanceCell(
  account: Account,
  balances: { yearToDate: Map<string, Cents>; today: Map<string, Cents> },
): HTMLTableCellElement {
  const cell = document.createElement("td");
  cell.className = "account-ytd";
  const code = account.code.trim();
  const type = account.type.trim().toLowerCase();
  if (code === "" || type === "bank") return cell;
  const profitAndLoss = sectionForType(account.type) !== null;
  const raw = (profitAndLoss ? balances.yearToDate : balances.today).get(code) ?? 0;
  if (raw === 0) return cell;
  const place = placeOfType(type);
  const creditNormal =
    place === null
      ? /revenue|income|sales|liabilit|equity|payable|retained|gst|historical|rounding|tracking|unpaid/.test(type)
      : isIncomeType(type) || place.place === "current-liability" || place.place === "non-current-liability" || place.place === "equity" || place.place === "gst";
  const shown = creditNormal ? -raw : raw;
  const text = (Math.abs(shown) / 100).toLocaleString(booksLocale(), {
    minimumFractionDigits: moneyPlaces(),
    maximumFractionDigits: moneyPlaces(),
  });
  cell.textContent = shown < 0 ? `(${text})` : text;
  cell.title = profitAndLoss ? "This financial year to date" : "Balance today";
  return cell;
}

/**
 * What each account type means, said where the choice is made. Three of them
 * are the ones people mix up: all three are costs on the profit and loss, but
 * they land in different places on it.
 */
const TYPE_GUIDE: Readonly<Record<string, { help: string; codes: string; gst: string }>> = {
  Revenue: { help: "Income from what the business sells.", codes: "200–299, e.g. 200 Sales", gst: "15" },
  "Other Income": { help: "Income outside normal trading: interest received, a grant, an insurance payout.", codes: "200–299, e.g. 260 Other income", gst: "15" },
  "Direct Costs": { help: "Costs of making or buying what you sell — stock, materials, subcontractors. Taken off sales to give gross profit.", codes: "300–399, e.g. 310 Cost of goods sold", gst: "15" },
  Overhead: { help: "Running costs of the business whatever the sales: rent, power, insurance, phone, accounting fees. The usual type for everyday expenses.", codes: "400–499, e.g. 429 General expenses", gst: "15" },
  Expense: { help: "The same place as Overhead on the profit and loss; either suits an everyday cost. Use the one your chart already uses.", codes: "400–499, e.g. 453 Office expenses", gst: "15" },
  Depreciation: { help: "The year's depreciation on fixed assets. Posted from the asset register rather than coded.", codes: "400–499, e.g. 416 Depreciation", gst: "0" },
  Bank: { help: "A bank, card or loan account. Link it to its account number in the table once added.", codes: "090–099, e.g. 090 Business cheque", gst: "0" },
  "Current Asset": { help: "Owned and used up or collected within a year: prepayments, money owed to you, bonds held.", codes: "600–699, e.g. 620 Prepayments", gst: "0" },
  "Fixed Asset": { help: "Kept and used for more than a year: vehicles, equipment, computers. Depreciated through the asset register.", codes: "700–799, e.g. 710 Plant and equipment", gst: "15" },
  "Current Liability": { help: "Owed and due within a year: GST, PAYE, credit cards, money owed to suppliers.", codes: "800–899, e.g. 820 GST", gst: "0" },
  "Non-current Liability": { help: "Owed over more than a year: a mortgage or term loan.", codes: "900–959, e.g. 900 Loan", gst: "0" },
  Equity: { help: "The owners' stake: capital put in, drawings, retained earnings.", codes: "960–999, e.g. 980 Drawings", gst: "0" },
};

/**
 * Add an account, asking everything an account needs at once: what it is,
 * its number, its name, its GST and whose it is.
 */
function addAccountForm(model: EntityModel, accountRows: readonly { label: string }[]): HTMLElement {
  const box = document.createElement("div");
  box.className = "account-add-form";
  const heading = document.createElement("h3");
  heading.textContent = "Add an account";
  box.append(heading);

  const grid = document.createElement("div");
  grid.className = "account-add-grid";
  const field = (label: string, control: HTMLElement, hint?: HTMLElement): HTMLElement => {
    const wrap = document.createElement("label");
    wrap.className = "account-add-field";
    const caption = document.createElement("span");
    caption.textContent = label;
    wrap.append(caption, control);
    if (hint) wrap.append(hint);
    return wrap;
  };
  const hintEl = (): HTMLElement => {
    const h = document.createElement("small");
    h.className = "field-hint";
    return h;
  };

  const type = document.createElement("select");
  const blank = document.createElement("option");
  blank.value = "";
  blank.textContent = "Choose…";
  type.append(blank);
  for (const t of Object.keys(TYPE_GUIDE)) {
    const option = document.createElement("option");
    option.value = t;
    option.textContent = t;
    type.append(option);
  }
  const typeHint = hintEl();

  const code = document.createElement("input");
  code.type = "text";
  code.placeholder = "e.g. 429";
  const codeHint = hintEl();
  codeHint.textContent =
    booksCountry().id === "nz"
      ? "Usually 2xx income, 3xx direct costs, 4xx expenses, 6xx–7xx assets, 8xx–9xx liabilities and equity."
      : "Choose a type to see the numbers the chart uses for it.";

  const name = document.createElement("input");
  name.type = "text";
  name.placeholder = "e.g. Entertainment - Non deductible";

  // Every account has a sub-type: suggested from the type, code and name as
  // they are typed, until the person picks one themselves.
  const subType = document.createElement("select");
  let subTypePicked = false;
  subType.addEventListener("change", () => {
    subTypePicked = true;
  });
  const fillSubTypes = (): void => {
    const keep = subTypePicked ? subType.value : "";
    const choices = detailTypesForAccountType(type.value);
    const suggested = suggestDetailType({ code: code.value, name: name.value, type: type.value });
    subType.textContent = "";
    for (const choice of choices) {
      const option = document.createElement("option");
      option.value = choice.value;
      option.textContent = choice.label;
      subType.append(option);
    }
    subType.value = keep !== "" && choices.some((c) => c.value === keep) ? keep : suggested;
  };
  type.addEventListener("change", fillSubTypes);
  code.addEventListener("input", fillSubTypes);
  name.addEventListener("input", fillSubTypes);
  fillSubTypes();

  const gst = document.createElement("select");
  for (const [value, caption] of [
    ["15", `${gstPercent()}% — GST charged or claimed`],
    ["0", booksCountry().id === "au" ? "No GST — not a supply (BAS excluded)" : "No GST — exempt, zero-rated or not a supply"],
    ...(booksCountry().id === "au"
      ? ([
          ["zero-rated", "GST-free — exports, basic food, health, education"],
          ["exempt", "Input taxed — residential rent, interest, financial supplies"],
        ] as const)
      : []),
    ["100", "All GST — e.g. GST on imports"],
  ] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = sayTax(caption);
    gst.append(option);
  }
  const gstField = field(sayTax("GST"), gst);

  const entity = document.createElement("select");
  const none = document.createElement("option");
  none.value = "";
  none.textContent = model.entities.length === 0 ? "— no entities —" : "— unassigned —";
  entity.append(none);
  for (const e of model.entities) {
    const option = document.createElement("option");
    option.value = e.id;
    option.textContent = e.name;
    // Books for one entity: the account is that one's. It was left
    // "unassigned" unless changed, unlike every account in the starter chart.
    option.selected = e.id === state.entityFilter || model.entities.length === 1;
    entity.append(option);
  }
  const entityField = field("Entity", entity);

  // Arrived from an account picker's "Add new account": the name typed there.
  // Taken now: a form drawn later, or opened from the menu, does not go back.
  const goBack = afterNewAccount;
  afterNewAccount = null;
  if (pendingNewAccount !== null) {
    name.value = pendingNewAccount;
    pendingNewAccount = null;
    requestAnimationFrame(() => {
      box.scrollIntoView({ block: "center" });
      type.focus();
    });
  }

  const onType = (): void => {
    const guide = TYPE_GUIDE[type.value];
    typeHint.textContent = (guide?.help ?? "Choose what kind of account this is.").replace(
      "GST, PAYE",
      booksCountry().id === "nz" ? "GST, PAYE" : noSalesTax() ? "sales tax, payroll taxes" : "GST, payroll taxes",
    );
    if (guide) {
      // Outside New Zealand the numbering is the books' own chart's, not Xero's.
      const own =
        booksCountry().id === "nz"
          ? []
          : state.chart.filter((a) => a.type === type.value && /^\d+$/.test(a.code)).sort((a, b) => Number(a.code) - Number(b.code));
      const first = own[0];
      const last = own[own.length - 1];
      const codes =
        first !== undefined && last !== undefined
          ? `${first.code === last.code ? first.code : `${first.code}–${last.code}`}, e.g. ${first.code} ${first.name}`
          : booksCountry().id === "nz"
            ? guide.codes
            : "";
      code.placeholder = codes === "" ? "" : `e.g. ${codes.split("e.g. ")[1]?.split(" ")[0] ?? ""}`;
      codeHint.textContent = codes === "" ? "" : `Usually ${codes}.`;
      gst.value = noSalesTax() ? "0" : guide.gst;
    }
    // A bank account has no GST, and its entities are set in the list above.
    const bank = type.value === "Bank";
    gstField.hidden = bank || noSalesTax();
    entityField.hidden = bank || model.entities.length === 0;
  };
  // An entity not registered for GST charges and claims none, whatever the type.
  const onEntity = (): void => {
    const chosen = model.entities.find((e) => e.id === entity.value);
    if (chosen?.gstRegistered === false || noSalesTax()) gst.value = "0";
    else gst.value = TYPE_GUIDE[type.value]?.gst ?? gst.value;
  };
  type.addEventListener("change", () => {
    onType();
    onEntity();
  });
  entity.addEventListener("change", onEntity);
  onType();
  onEntity();

  grid.append(
    field("Type", type, typeHint),
    field("Code", code, codeHint),
    field("Name", name),
    field("Sub-type", subType),
    gstField,
    entityField,
  );
  box.append(grid);

  const said = document.createElement("p");
  said.className = "cloud-said";
  const add = document.createElement("button");
  add.type = "button";
  add.className = "primary";
  add.textContent = "Add account";
  add.addEventListener("click", () => {
    if (type.value === "") {
      said.textContent = "Choose the type first.";
      return;
    }
    const wrong = renameProblem(state.chart, { code: "", name: "" }, { code: code.value, name: name.value });
    if (wrong !== null) {
      said.textContent = wrong;
      return;
    }
    const housePrefixed = accountRows.some((r) => /^NB\s+/i.test(r.label));
    const label = accountLabel(code.value, name.value, housePrefixed);
    if (accountRows.some((r) => r.label === label)) {
      said.textContent = `"${label}" already exists.`;
      return;
    }
    add.disabled = true;
    void addChartAccount(
      { code: code.value.trim(), name: name.value.trim(), type: type.value, label, detailType: parseAccountDetailType(subType.value) ?? "standard" },
      type.value === "Bank" ? "" : gst.value,
      type.value === "Bank" ? "" : entity.value,
    ).then(() => {
      if (goBack !== null) goBack(label);
    });
  });
  box.append(actionsRow(add), said);
  return box;
}

function actionsRow(...buttons: HTMLElement[]): HTMLElement {
  const row = document.createElement("div");
  row.className = "migration-actions";
  row.append(...buttons);
  return row;
}

/** Put a new account in the chart with its GST treatment and entity, as one change. */
async function addChartAccount(
  made: { code: string; name: string; type: string; label: string; detailType: AccountDetailType },
  rate: string,
  entityId: string,
): Promise<void> {
  const account: Account = { code: made.code, name: made.name, type: made.type, detailType: made.detailType, taxCode: "", description: "" };
  const chart = [...state.chart, account];
  state.chart = chart;
  const model = state.ledger.entities ?? emptyEntityModel();
  const accounts = { ...model.accounts };
  if (entityId !== "") accounts[accountEntityKey(account)] = entityId;
  state.ledger = { ...state.ledger, chart, entities: { ...model, accounts } };
  state.persistent = await savePart(state.ledger, "chart", "entities");
  await record("chart", `${made.label} added (${made.type})`, null, account, `${account.code}|${account.name}`);
  if (rate !== "") setTreatment(made.label, rate);
  else {
    reclassify();
    redraw("entities");
  }
}

/**
 * Record which account in this ledger a chart's bank row is.
 *
 * Kept on the chart account, so it travels in the file with the rest of the
 * setup and survives a browser being cleared, the same way the entity
 * assignment and the GST treatment do.
 */
export async function setLedgerAccount(account: Account, to: string): Promise<void> {
  const chart = [...state.chart];
  const index = chart.findIndex((a) => a.code === account.code && a.name === account.name);
  if (index < 0) return;
  const was = chart[index];
  if (!was) return;
  const { ledgerAccount: _drop, ...rest } = was;
  chart[index] = to === "" ? rest : { ...rest, ledgerAccount: to };

  state.chart = chart;
  state.ledger = { ...state.ledger, chart };

  // Opening balances loaded before this link was made hold the bank row under
  // the name the other system gave it. Saying which account it is should
  // settle those too, rather than leaving a re-import as the only way to move
  // them onto the account they belong to.
  const held = state.ledger.openingBalances;
  if (held !== undefined && to !== "" && to !== NOT_IN_LEDGER) {
    const name = account.name.trim().toLowerCase();
    const { balances, moved } = relabelOpeningBalances(held, (key) =>
      key.trim().toLowerCase() === name ? to : undefined,
    );
    if (moved.length > 0) state.ledger = { ...state.ledger, openingBalances: balances };
  }

  // Naming the chart, because a save that names nothing writes only the parts
  // that are written every time -- the transactions and the decisions. The
  // opening balances moved just above ride along in the decisions; the link
  // itself lives in the chart, and without this it was held in memory until
  // the next reload threw it away.
  state.persistent = await savePart(state.ledger, "chart");
  await record(
    "chart",
    to === ""
      ? `${account.name} is no longer linked to a ledger account`
      : to === NOT_IN_LEDGER
        ? `${account.name} is not an account this ledger holds`
        : `${account.name} is ${to}`,
    was,
    chart[index] ?? null,
    `${account.code}|${account.name}`,
  );
  redraw("entities");
  // The guided start asks this as one of its steps and counts what is left.
  redraw("migration");
}

/**
 * Turn an account's code and name into fields, and back again.
 *
 * In place rather than in a dialog: the reason somebody is changing a code is
 * usually that they can see the codes around it, and a dialog covers them up.
 *
 * Enter saves, Escape abandons -- both because a two-field edit that can only
 * be finished by aiming at a button is slower than the typing it follows.
 */
function editCell(
  cells: { code: HTMLTableCellElement; name: HTMLTableCellElement },
  account: Account,
  label: string,
): HTMLButtonElement {
  const edit = document.createElement("button");
  edit.type = "button";
  edit.className = "small";
  edit.textContent = "Edit";
  edit.title = "Change this account's code or name.";

  let editing = false;
  const stop = (): void => {
    editing = false;
    cells.code.textContent = account.code;
    cells.name.textContent = account.name;
    edit.textContent = "Edit";
  };

  edit.addEventListener("click", () => {
    if (editing) {
      const code = (cells.code.firstElementChild as HTMLInputElement | null)?.value ?? "";
      const name = (cells.name.firstElementChild as HTMLInputElement | null)?.value ?? "";
      void renameChartAccount(account, label, { code, name });
      return;
    }

    editing = true;
    edit.textContent = "Save";
    for (const [cell, value, width, placeholder] of [
      [cells.code, account.code, "5em", "Code"],
      [cells.name, account.name, "14em", "Name"],
    ] as const) {
      const input = document.createElement("input");
      input.type = "text";
      input.value = value;
      input.placeholder = placeholder;
      input.style.width = width;
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") edit.click();
        if (event.key === "Escape") stop();
      });
      cell.textContent = "";
      cell.append(input);
    }
    (cells.code.firstElementChild as HTMLInputElement | null)?.focus();
  });

  return edit;
}

function removalCell(account: Account, label: string): HTMLTableCellElement {
  const cell = document.createElement("td");
  const coded = codedToEach().get(label) ?? 0;
  const posted =
    postedLineCounts().get(account.code.trim() !== "" ? `c:${account.code.trim()}` : `n:${account.name.trim()}`) ?? 0;

  const button = document.createElement("button");
  button.type = "button";
  button.className = "small remove";
  button.textContent = "Remove";
  if (coded > 0 || posted > 0) {
    button.disabled = true;
    // Every posted line on it -- invoices, bills and journals as well as bank
    // lines -- and said as text: a title on a disabled button reaches no
    // keyboard or touch user.
    const reason =
      coded === 0
        ? `In use: ${posted} posted line${posted === 1 ? "" : "s"} (journals, invoices or depreciation). Recode them to remove it.`
        : posted > coded
          ? `In use: ${coded} bank line${coded === 1 ? "" : "s"}, ${posted} posted line${posted === 1 ? "" : "s"} in all. Recode them to remove it.`
          : `In use: ${coded} line${coded === 1 ? "" : "s"} coded to it. Recode them to remove it.`;
    button.title = reason;
    const why = document.createElement("span");
    why.className = "cell-said-elsewhere";
    why.textContent = reason;
    cell.append(button, " ", why);
    return cell;
  } else {
    button.title = "Take this account out of the chart.";
    button.addEventListener("click", async () => {
      if (!await askOnPage(`Remove "${account.name}" from the chart of accounts?`)) return;
      void removeChartAccount(account, label);
    });
  }
  cell.append(button);
  return cell;
}

/** Posted lines on each account, by code (or name, where it has no code), worked out once per ledger. */
let postedCountsFor: { ledger: unknown; counts: Map<string, number> } | null = null;
function postedLineCounts(): Map<string, number> {
  if (postedCountsFor !== null && postedCountsFor.ledger === state.ledger) return postedCountsFor.counts;
  const counts = new Map<string, number>();
  for (const journal of postedJournals()) {
    for (const line of journal.lines) {
      if (line.amount === 0) continue;
      const key = line.accountCode.trim() !== "" ? `c:${line.accountCode.trim()}` : `n:${line.accountName.trim()}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  postedCountsFor = { ledger: state.ledger, counts };
  return counts;
}

function codedToEach(): Map<string, number> {
  return codingProgress().byCode;
}

/** Take one account out of the chart, and out of everything keyed to it. */
async function removeChartAccount(account: Account, label: string): Promise<void> {
  const chart = state.chart.filter(
    (a) => !(a.code === account.code && a.name === account.name),
  );
  state.chart = chart;

  // The entity assignment goes with it: an assignment keyed to an account that
  // is gone is a row nothing will ever read and something will one day count.
  const model = state.ledger.entities ?? emptyEntityModel();
  const accounts = { ...model.accounts };
  delete accounts[accountEntityKey(account)];

  state.ledger = { ...state.ledger, chart, entities: { ...model, accounts } };
  state.persistent = await savePart(state.ledger, "chart", "entities");
  await record("chart", `${account.name} removed from the chart`, account, null, `${account.code}|${account.name}`);

  // And its GST treatment, which lives with the rules.
  const file = state.rules as RuleFileShape | undefined;
  if (file?.codeTreatments?.[label] !== undefined) {
    const codeTreatments = { ...file.codeTreatments };
    delete codeTreatments[label];
    state.rules = { ...file, codeTreatments } as RuleSet;
    await persistRules();
  }
  reclassify();
  redraw("entities");
}

/**
 * Change an account's code or name, and everything that points at it.
 *
 * An account is stored in the chart and referred to everywhere else by a
 * label built from its code and name. Editing the chart row alone would leave
 * every transaction coded to a name no account has, its GST treatment
 * unfindable and its entity assignment keyed to a code nothing holds -- none
 * of which raises an error, and all of which quietly moves a return.
 *
 * So the whole move is worked out first, in the core where it can be tested,
 * and saved as one change. The user is told what came with it, because "also
 * moved 46 codings" is the part they would otherwise have to take on trust.
 */
async function renameChartAccount(
  account: Account,
  label: string,
  to: { code: string; name: string },
): Promise<void> {
  const code = to.code.trim();
  const name = to.name.trim();
  if (code === account.code && name === account.name) return;

  // Named the way this ledger already names accounts, so the new label is the
  // same string the coding picker will offer.
  const housePrefixed = accountsForEditing().some((r) => /^NB\s+/i.test(r.label));
  const newLabel = accountLabel(code, name, housePrefixed);

  // Given the name or the code of an account that is already there, the two
  // are one account -- an imported category and the chart's name for the same
  // thing. Refusing left the category as a second account, or to be recoded
  // line by line.
  const existing = accountsForEditing().find(
    (r) => r.label !== label && (r.label === newLabel || (code !== "" && r.account.code.trim() === code)),
  );
  if (existing !== undefined) {
    const ok = await askOnPage(
      `"${existing.label}" already exists. Merge "${label}" into it?\n\n` +
        "All coding, splits and rules move across; the account keeps its own GST treatment " +
        `and entity. Files that still say "${label}" will read as ${existing.label}.`,
    );
    if (ok) await mergeChartAccount(account, label, existing.account, existing.label);
    return;
  }

  const why = renameProblem(state.chart, account, to);
  if (why !== null) {
    await tellOnPage(why);
    return;
  }

  const model = state.ledger.entities ?? emptyEntityModel();
  const after = renameAccount(
    {
      chart: state.chart,
      overrides: state.ledger.overrides ?? {},
      splits: state.ledger.splits ?? {},
      rules: state.rules,
      accountEntities: model.accounts,
      manualJournals: state.ledger.manualJournals,
    },
    account,
    { code, name },
    label,
    newLabel,
  );

  state.chart = after.chart;
  state.ledger = {
    ...state.ledger,
    chart: after.chart,
    overrides: after.overrides,
    splits: after.splits,
    ...(after.manualJournals !== undefined ? { manualJournals: [...after.manualJournals] } : {}),
    entities: { ...model, accounts: after.accountEntities },
  };
  const elsewhere = carryCodeKeptStores(account, { code, name });
  // Saved whole rather than part by part: a rename moves the chart, the
  // codings, the splits and the entity assignment together, and a half-written
  // rename is the thing this function exists to prevent.
  state.persistent = await save(state.ledger);
  state.rules = after.rules;
  await persistRules();

  const { codings, splitParts, rules, treatment, journalLines } = after.moved;
  const carried = [
    codings > 0 ? `${codings} coding${codings === 1 ? "" : "s"}` : "",
    splitParts > 0 ? `${splitParts} split part${splitParts === 1 ? "" : "s"}` : "",
    rules > 0 ? `${rules} rule${rules === 1 ? "" : "s"}` : "",
    journalLines > 0 ? `${journalLines} journal line${journalLines === 1 ? "" : "s"}` : "",
    treatment ? "its GST treatment" : "",
    elsewhere > 0 ? `${elsewhere} other reference${elsewhere === 1 ? "" : "s"} (documents, budgets, opening balances, payroll)` : "",
  ].filter((part) => part !== "");

  await record(
    "chart",
    `${label} renamed to ${newLabel}` +
      (carried.length > 0 ? `, carrying ${carried.join(", ")}` : ""),
    account,
    after.chart.find((a) => a.code === code && a.name === name) ?? null,
    `${account.code}|${account.name}`,
  );

  reclassify();
  redraw("entities");
}

/**
 * Everything kept by the bare code -- documents, products, contacts, budgets,
 * opening balances, year-end adjustments, payroll -- carried from one account
 * to another, onto the books as they stand. How many references moved.
 */
function carryCodeKeptStores(from: { code: string; name: string }, to: { code: string; name: string }): number {
  const l = state.ledger;
  const { stores, moved } = recodeElsewhere(
    {
      invoices: l.invoices,
      recurring: l.recurring,
      items: l.items,
      contacts: l.contacts,
      openingBalances: l.openingBalances,
      budgets: l.budgets,
      vehicleUse: l.vehicleUse,
      prepayments: l.prepayments,
      payroll: l.payroll,
      purchaseOrders: l.purchaseOrders,
      monthlyBudgets: l.monthlyBudgets,
      customerPrepayments: l.customerPrepayments,
    },
    from,
    to,
  );
  if (moved === 0) return 0;
  state.ledger = {
    ...l,
    ...(stores.invoices !== undefined ? { invoices: [...stores.invoices] } : {}),
    ...(stores.recurring !== undefined ? { recurring: [...stores.recurring] } : {}),
    ...(stores.items !== undefined ? { items: [...stores.items] } : {}),
    ...(stores.contacts !== undefined ? { contacts: [...stores.contacts] } : {}),
    ...(stores.openingBalances !== undefined ? { openingBalances: stores.openingBalances } : {}),
    ...(stores.budgets !== undefined ? { budgets: stores.budgets as Record<string, Record<string, number>> } : {}),
    ...(stores.vehicleUse !== undefined ? { vehicleUse: [...stores.vehicleUse] } : {}),
    ...(stores.prepayments !== undefined ? { prepayments: [...stores.prepayments] } : {}),
    ...(stores.payroll !== undefined ? { payroll: stores.payroll } : {}),
    ...(stores.purchaseOrders !== undefined ? { purchaseOrders: [...stores.purchaseOrders] } : {}),
    ...(stores.monthlyBudgets !== undefined ? { monthlyBudgets: stores.monthlyBudgets as Record<string, Record<string, Cents[]>> } : {}),
    ...(stores.customerPrepayments !== undefined ? { customerPrepayments: [...stores.customerPrepayments] } : {}),
  };
  return moved;
}

/**
 * Undo a rename by renaming the account back, so everything the rename
 * carried -- codings, rules, journals, documents, budgets -- comes back with
 * it. Putting back the chart row alone left all of those on a name no account
 * had any more. False when the renamed account is no longer there to rename.
 */
export async function renameAccountBack(now: Account, was: Account): Promise<boolean> {
  const row = accountsForEditing().find((r) => r.account.code === now.code && r.account.name === now.name);
  if (row === undefined) return false;
  await renameChartAccount(row.account, row.label, { code: was.code, name: was.name });
  return true;
}

/** Fold an account into one that already exists, carrying what points at it. */
async function mergeChartAccount(
  account: Account,
  label: string,
  into: Account,
  intoLabel: string,
): Promise<void> {
  const model = state.ledger.entities ?? emptyEntityModel();
  const after = mergeAccount(
    {
      chart: state.chart,
      overrides: state.ledger.overrides ?? {},
      splits: state.ledger.splits ?? {},
      rules: state.rules,
      accountEntities: model.accounts,
      manualJournals: state.ledger.manualJournals,
    },
    account,
    into,
    label,
    intoLabel,
  );

  state.chart = after.chart;
  state.ledger = {
    ...state.ledger,
    chart: after.chart,
    overrides: after.overrides,
    splits: after.splits,
    ...(after.manualJournals !== undefined ? { manualJournals: [...after.manualJournals] } : {}),
    entities: { ...model, accounts: after.accountEntities },
  };
  const elsewhere = carryCodeKeptStores(account, into);
  // Saved whole, as a rename is: the codings and the chart move together.
  state.persistent = await save(state.ledger);
  state.rules = after.rules;
  await persistRules();

  const { codings, splitParts, rules, journalLines } = after.moved;
  const carried = [
    codings > 0 ? `${codings} coding${codings === 1 ? "" : "s"}` : "",
    splitParts > 0 ? `${splitParts} split part${splitParts === 1 ? "" : "s"}` : "",
    rules > 0 ? `${rules} rule${rules === 1 ? "" : "s"}` : "",
    journalLines > 0 ? `${journalLines} journal line${journalLines === 1 ? "" : "s"}` : "",
    elsewhere > 0 ? `${elsewhere} other reference${elsewhere === 1 ? "" : "s"} (documents, budgets, opening balances, payroll)` : "",
  ].filter((part) => part !== "");

  await record(
    "chart",
    `${label} merged into ${intoLabel}` + (carried.length > 0 ? `, carrying ${carried.join(", ")}` : ""),
    account,
    into,
    `${account.code}|${account.name}`,
  );

  reclassify();
  redraw("entities");
}

/**
 * Set an account's type, promoting it into the chart if it was only a rule.
 *
 * An account that exists solely as a coding rule has nowhere to keep a type.
 * Giving it one puts it in the chart, which is also what makes it survive a
 * reload and travel in the saved file.
 */
/** Make an account inactive, or active again: one change on History. */
/**
 * A dry run of bringing accounts in from a file: what would be added, what
 * would change, and what the file names differently, before anything does.
 */
function openChartImport(fileName: string, text: string): void {
  const read = readChartFile(text);
  if (read.accounts.length === 0) {
    void tellOnPage(`${fileName}: ${read.problems[0] ?? "no accounts could be read from it."}`);
    return;
  }
  const free = new Set(unusedAccounts());
  const plan = chartImportPlan(state.chart, read.accounts, (account) => free.has(account));
  const box = document.createElement("dialog");
  box.className = "ask-on-page payment-file-view";
  const heading = document.createElement("h3");
  heading.textContent = `${fileName}: ${read.accounts.length} accounts, read as ${read.read}`;
  const said = document.createElement("p");
  said.className = "payment-file-said";
  said.textContent =
    `${plan.added.length} would be added, ${plan.changed.length} would change type or tax code, ` +
    (plan.renamed.length > 0 ? `${plan.renamed.length} that nothing uses yet would take the file's name, ` : "") +
    `and ${plan.same} are here already. Nothing is taken out, and no account in use is renamed.`;
  box.append(heading, said);
  if (plan.clashes.length > 0) {
    const warn = document.createElement("p");
    warn.className = "payment-file-said chart-plan-clash";
    warn.textContent =
      `${plan.clashes.length} ${plan.clashes.length === 1 ? "code means" : "codes mean"} one thing here and another in the file, and ` +
      `${plan.clashes.length === 1 ? "is" : "are"} in use here, so ${plan.clashes.length === 1 ? "it stays as it is" : "they stay as they are"} ` +
      "and the file's account is not brought in. Give it another code in the file and load it again, " +
      "or rename the account on the chart if the two are the same thing.";
    box.append(warn);
  }
  const list = (title: string, rows: string[]): void => {
    if (rows.length === 0) return;
    const h = document.createElement("h4");
    h.textContent = title;
    const ul = document.createElement("ul");
    ul.className = "move-lines-scroll chart-plan";
    for (const r of rows.slice(0, 200)) {
      const li = document.createElement("li");
      li.textContent = r;
      ul.append(li);
    }
    if (rows.length > 200) {
      const li = document.createElement("li");
      li.textContent = `and ${rows.length - 200} more`;
      ul.append(li);
    }
    box.append(h, ul);
  };
  list("Added", plan.added.map((a) => `${a.code ? `${a.code} ` : ""}${a.name}${a.type ? ` · ${a.type}` : " · no type yet"}`));
  list(
    "Changed",
    plan.changed.map((c) => {
      const parts: string[] = [];
      if (c.before.type !== c.after.type) parts.push(`type ${c.before.type || "none"} to ${c.after.type}`);
      if (c.before.taxCode !== c.after.taxCode) parts.push(`tax ${c.before.taxCode || "none"} to ${c.after.taxCode}`);
      return `${c.before.code ? `${c.before.code} ` : ""}${c.before.name}: ${parts.join(", ")}`;
    }),
  );
  list(
    "The same code, another account in the file: in use here, left as they are",
    plan.clashes.map((n) => `${n.account.code ? `${n.account.code} ` : ""}${n.account.name}: the file's is ${n.fileName}`),
  );
  list(
    "Not used yet, taking the file's name",
    plan.renamed.map((r) => `${r.before.code ? `${r.before.code} ` : ""}${r.before.name} becomes ${r.after.name}`),
  );
  list(
    "Named differently in the file, kept as they are (rename on the chart to carry the coding with it)",
    plan.named.map((n) => `${n.account.code ? `${n.account.code} ` : ""}${n.account.name}: the file says ${n.fileName}`),
  );
  for (const problem of read.problems.slice(0, 5)) box.append(note(problem));
  const actions = document.createElement("div");
  actions.className = "ask-on-page-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Cancel";
  const go = document.createElement("button");
  go.type = "button";
  go.className = "primary";
  const doing = plan.added.length + plan.changed.length + plan.renamed.length;
  go.textContent =
    doing === 0
      ? "Nothing to do"
      : `Add ${plan.added.length}, change ${plan.changed.length}` + (plan.renamed.length > 0 ? `, rename ${plan.renamed.length}` : "");
  go.disabled = doing === 0;
  actions.append(cancel, go);
  box.append(actions);
  const finish = (): void => {
    box.close();
    box.remove();
  };
  cancel.addEventListener("click", finish);
  box.addEventListener("cancel", (event) => {
    event.preventDefault();
    finish();
  });
  go.addEventListener("click", () => {
    void (async () => {
      const before = state.chart;
      const chart = applyChartPlan(before, plan);
      state.chart = chart;
      state.ledger = { ...state.ledger, chart };
      state.persistent = await savePart(state.ledger, "chart");
      // An account that took the file's name keeps the GST treatment it had under the old one:
      // treatments are held by label, and a label left behind still names the account on reports.
      const file = state.rules as RuleFileShape | undefined;
      const held = file?.codeTreatments;
      if (held !== undefined && plan.renamed.length > 0) {
        const moved = treatmentsAfterRename(held, plan.renamed.map(({ before: was, after }) => ({ code: was.code, name: after.name })));
        state.rules = { ...file, codeTreatments: moved } as typeof state.rules;
        await persistRules();
      }
      await record(
        "chartImport",
        `${fileName}: ${plan.added.length} accounts added, ${plan.changed.length} changed` +
          (plan.renamed.length > 0 ? `, ${plan.renamed.length} renamed` : ""),
        before,
        chart,
      );
      finish();
      redraw("entities");
    })();
  });
  document.body.append(box);
  box.showModal();
}

/** Whether an account's type puts it in the profit and loss. */
function inProfitAndLoss(account: Account): boolean {
  return isProfitAndLossType(account.type);
}

/**
 * Set an account under another, or take it out from under one. One level: an
 * account with sub-accounts of its own stays at the top, and so does its
 * parent. The parent is on the same side, the profit and loss or the balance
 * sheet, so a group's total means something.
 */
async function chooseParent(account: Account): Promise<void> {
  const code = account.code.trim();
  if (code === "") {
    await tellOnPage("Give the account a code first: a sub-account names its parent by code.");
    return;
  }
  if (state.chart.some((a) => a.parent === code)) {
    await tellOnPage(`${code} ${account.name} has sub-accounts of its own, so it stays at the top.`);
    return;
  }
  const side = inProfitAndLoss(account);
  // Within one entity: a group spanning two would total two sets of books.
  const owners = (state.ledger.entities ?? emptyEntityModel()).accounts;
  const whose = (a: Account): string => owners[accountEntityKey(a)] ?? "";
  const parents = state.chart
    .filter(
      (a) =>
        whose(a) === whose(account) &&
        a.code.trim() !== "" &&
        a.code !== code &&
        a.parent === undefined &&
        a.type.trim().toLowerCase() !== "bank" &&
        inProfitAndLoss(a) === side,
    )
    .sort((a, b) => a.code.localeCompare(b.code));
  const choice = await askChoiceOnPage(
    `Show ${code} ${account.name} under which account?`,
    [["", "Not a sub-account"], ...parents.map((a) => [a.code, `${a.code} ${a.name}`] as const)],
    account.parent ?? "",
    "Save",
  );
  if (choice === null || choice === (account.parent ?? "")) return;
  const chart = state.chart.map((a) => {
    if (a.code !== account.code || a.name !== account.name) return a;
    const { parent: _was, ...rest } = a;
    return choice === "" ? rest : { ...rest, parent: choice };
  });
  const after = chart.find((a) => a.code === account.code && a.name === account.name) ?? null;
  state.chart = chart;
  state.ledger = { ...state.ledger, chart };
  state.persistent = await savePart(state.ledger, "chart");
  await record(
    "chart",
    choice === "" ? `${code} ${account.name} no longer a sub-account` : `${code} ${account.name} made a sub-account of ${choice}`,
    account,
    after,
    `${account.code}|${account.name}`,
  );
  redraw("entities");
}

async function setAccountInactive(account: Account, inactive: boolean): Promise<void> {
  const chart = state.chart.map((a) => {
    if (a.code !== account.code || a.name !== account.name) return a;
    const { inactive: _was, ...rest } = a;
    return inactive ? { ...rest, inactive: true } : rest;
  });
  const after = chart.find((a) => a.code === account.code && a.name === account.name) ?? null;
  state.chart = chart;
  state.ledger = { ...state.ledger, chart };
  state.persistent = await savePart(state.ledger, "chart");
  await record("chart", `${account.code || account.name} ${account.name} made ${inactive ? "inactive" : "active"}`, account, after, `${account.code}|${account.name}`);
  redraw("entities");
}

/**
 * The accounts nothing uses: no posting, rule, coding, product, contact,
 * budget, opening balance or payroll setting names them, and they are not a
 * bank account or one the books keep for themselves (GST, receivables,
 * payables, retained earnings).
 */
/**
 * Whether anything uses the account, for History: undoing the change that
 * added it would leave what uses it pointing at an account that is gone.
 */
export function accountInUse(account: Account): boolean {
  return accountNamedIn(usedAccountLabels(state.ledger, state.rules as RuleFileShape | undefined, postedJournals()), account);
}

function unusedAccounts(): Account[] {
  const used = usedAccountLabels(state.ledger, state.rules as RuleFileShape | undefined, postedJournals());
  return state.chart.filter((a) => {
    const code = a.code.trim();
    if (code === "" || (a.ledgerAccount ?? "").trim() !== "") return false;
    if (/bank|receivable|payable|retained|current year/i.test(`${a.type} ${a.name}`) || isGstControlCode(code) || /\bGST\b/i.test(a.name)) return false;
    return !accountNamedIn(used, a);
  });
}

/** The unused accounts, ticked, to take out of the chart in one change. */
function openRemoveUnused(): void {
  const unused = unusedAccounts();
  if (unused.length === 0) {
    void tellOnPage("Every account in the chart is used by something.");
    return;
  }
  const box = document.createElement("dialog");
  box.className = "ask-on-page payment-file-view";
  const heading = document.createElement("h3");
  heading.textContent = `${unused.length} ${unused.length === 1 ? "account is" : "accounts are"} not used`;
  const intro = document.createElement("p");
  intro.className = "payment-file-said";
  intro.textContent = "Nothing is coded or posted to these, and no rule, product, budget or opening balance names them. Untick any to keep.";
  const list = document.createElement("div");
  list.className = "move-lines-scroll unused-accounts";
  const ticks: { account: Account; box: HTMLInputElement }[] = [];
  for (const account of [...unused].sort((a, b) => a.code.localeCompare(b.code))) {
    const label = document.createElement("label");
    const tick = document.createElement("input");
    tick.type = "checkbox";
    tick.checked = true;
    label.append(tick, ` ${account.code} ${account.name}`, Object.assign(document.createElement("span"), { className: "unused-type", textContent: ` ${account.type}` }));
    list.append(label);
    ticks.push({ account, box: tick });
  }
  const actions = document.createElement("div");
  actions.className = "ask-on-page-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Cancel";
  const go = document.createElement("button");
  go.type = "button";
  go.className = "primary";
  go.textContent = "Remove the ticked accounts";
  actions.append(cancel, go);
  box.append(heading, intro, list, actions);
  const finish = (): void => {
    box.close();
    box.remove();
  };
  cancel.addEventListener("click", finish);
  box.addEventListener("cancel", (event) => {
    event.preventDefault();
    finish();
  });
  go.addEventListener("click", () => {
    const removed = ticks.filter((t) => t.box.checked).map((t) => t.account);
    if (removed.length === 0) {
      finish();
      return;
    }
    const gone = new Set(removed);
    void (async () => {
      // Their GST treatments go with them: kept, the page would list each
      // again from the rules that name it.
      const labels = new Set(accountsForEditing().filter((r) => gone.has(r.account)).map((r) => r.label));
      const file = state.rules as RuleFileShape | undefined;
      const treatments: Record<string, unknown> = {};
      if (file?.codeTreatments !== undefined) {
        const kept = { ...file.codeTreatments };
        for (const label of labels) {
          if (kept[label] !== undefined) {
            treatments[label] = kept[label];
            delete kept[label];
          }
        }
        state.rules = { ...file, codeTreatments: kept } as RuleSet;
        await persistRules();
      }
      const chart = state.chart.filter((a) => !gone.has(a));
      state.chart = chart;
      state.ledger = { ...state.ledger, chart };
      state.persistent = await savePart(state.ledger, "chart");
      await record("chartRemoved", `${removed.length} unused ${removed.length === 1 ? "account" : "accounts"} taken out of the chart`, { accounts: removed, treatments }, null);
      finish();
      redraw("entities");
    })();
  });
  document.body.append(box);
  box.showModal();
}

/** How much an account holds: entries posted to it, and the first and last of their dates. */
function historyOf(account: Account): { count: number; first: string; last: string } {
  let count = 0;
  let first = "";
  let last = "";
  for (const journal of postedJournals()) {
    for (const line of journal.lines) {
      const here = account.code.trim() !== "" ? line.accountCode === account.code.trim() : line.accountName === account.name.trim();
      if (!here || line.amount === 0) continue;
      count += 1;
      if (first === "" || journal.date < first) first = journal.date;
      if (journal.date > last) last = journal.date;
    }
  }
  return { count, first, last };
}

/**
 * Said, and asked, before changing what an account with history is: every
 * entry already in it moves, in every year, not only from now on.
 */
async function changeReaching(account: Account, change: string): Promise<boolean> {
  const held = historyOf(account);
  if (held.count === 0) return true;
  return askOnPage(
    `${account.code !== "" ? `${account.code} ` : ""}${account.name} has ${held.count} entr${held.count === 1 ? "y" : "ies"}, ` +
      `from ${held.first} to ${held.last}. ${change} Change it?`,
  );
}

async function setAccountType(account: Account, label: string, type: string): Promise<void> {
  const side = (t: string): string => (inProfitAndLoss({ ...account, type: t }) ? "the profit and loss" : "the balance sheet");
  const moves = side(account.type) !== side(type);
  if (
    !(await changeReaching(
      account,
      `As ${type === "" ? "no type" : type} all of them${moves ? ` move from ${side(account.type)} to ${side(type)}` : " change type"}, in every year. ` +
        // As Xero does: the type is where reports place the account, for past
        // and future dates alike, locked periods included. A return already
        // marked as filed keeps the figures it was filed with.
        "Changing the account type affects every report for past and future dates, including locked periods. " +
        "GST returns already marked as filed keep their figures.",
    ))
  ) {
    redraw("entities");
    return;
  }
  const validDetails = new Set(detailTypesForAccountType(type).map((d) => d.value));
  const cleanDetail = (acc: Account): Account => {
    if (acc.detailType !== undefined && !validDetails.has(acc.detailType)) {
      const { detailType: _dropped, ...rest } = acc;
      return { ...rest, type };
    }
    return { ...acc, type };
  };
  const chart = [...state.chart];
  const index = chart.findIndex((a) => a.code === account.code && a.name === account.name);
  if (index >= 0) {
    const existing = chart[index];
    if (existing) chart[index] = cleanDetail(existing);
  } else {
    chart.push(cleanDetail(account));
  }
  const wasAccount = index >= 0 ? (state.chart[index] ?? null) : null;
  state.chart = chart;
  state.ledger = { ...state.ledger, chart };
  state.persistent = await savePart(state.ledger, "chart");
  await record(
    "chart",
    `${account.code || account.name} type set to ${type === "" ? "no type" : type}`,
    wasAccount,
    chart[index >= 0 ? index : chart.length - 1] ?? null,
    `${account.code}|${account.name}`,
  );
  redraw("entities");
}

async function setAccountDetailType(account: Account, raw: string): Promise<void> {
  const detailType = parseAccountDetailType(raw);
  const chart = [...state.chart];
  const index = chart.findIndex((a) => a.code === account.code && a.name === account.name);
  const next = (base: Account): Account => {
    const { detailType: _drop, ...rest } = base;
    return detailType === undefined ? rest : { ...rest, detailType };
  };
  if (index >= 0) {
    const existing = chart[index];
    if (existing) chart[index] = next(existing);
  } else {
    chart.push(next(account));
  }
  const wasAccount = index >= 0 ? (state.chart[index] ?? null) : null;
  state.chart = chart;
  state.ledger = { ...state.ledger, chart };
  state.persistent = await savePart(state.ledger, "chart");
  await record(
    "chart",
    `${account.code || account.name} sub-type set to ${detailType === undefined ? "not confirmed" : detailTypeLabel(detailType)}`,
    wasAccount,
    chart[index >= 0 ? index : chart.length - 1] ?? null,
    `${account.code}|${account.name}`,
  );
  redraw("entities");
}

/**
 * The GST option this account's treatment corresponds to, or null if unset.
 *
 * A treatment set in this app wins; the chart's tax code is the default behind
 * it. Both are reported the same way, and `treatmentIsFromChart` says which,
 * so the page can show a default as a default.
 */
function treatmentOf(label: string): string | null {
  const file = state.rules as RuleFileShape | undefined;
  return rateForTreatment((file?.codeTreatments ?? {})[label] ?? chartTreatmentOf(label));
}

/**
 * Write a GST treatment for one account into the rule set.
 *
 * Started with none, if there are none. How an account is treated for GST is a
 * fact about the account, and having written no coding rules yet is no reason
 * to refuse to record it -- but the treatments are kept in the rule file, so
 * the page used to say "load a rule file first" to anybody who had not got one.
 * Which is everybody who starts from a bank feed rather than from another
 * accounting system, and they cannot get one: the rule file is something this
 * app writes, not something they have lying about.
 */
function setTreatment(label: string, rate: string): void {
  const file = (state.rules as RuleFileShape | undefined) ?? { rules: [] };
  if (state.rules === undefined) {
    state.rulesName = "rules.json";
    state.rulesLoadedAt = new Date().toISOString();
  }
  const codeTreatments = { ...(file.codeTreatments ?? {}) };
  const wasTreated = codeTreatments[label] ?? null;
  if (rate === "") delete codeTreatments[label];
  else if (rate === "0") codeTreatments[label] = "out-of-scope";
  else if (rate === "100") codeTreatments[label] = { treatment: "standard", side: "imports" };
  else if (rate === "15") codeTreatments[label] = "standard";
  else if (rate === "zero-rated" || rate === "exempt") codeTreatments[label] = rate;
  else return; // a treatment this picker does not express: left as it was

  // RuleSet is the shape core consumes; the file carries GST fields alongside
  // it, which is why the app works in terms of RuleFileShape throughout.
  state.rules = { ...file, codeTreatments } as RuleSet;
  reclassify();
  void persistRules().then(async () => {
    await record(
      "codeTreatment",
      `${label} GST set to ${rate === "" ? "not set" : rate + "%"}`,
      wasTreated,
      codeTreatments[label] ?? null,
      label,
    );
    redraw("entities");
  });
}

/** What the kind of entity changes about a loss, in the books' country. */
function rentalLossWords(): string {
  switch (booksCountry().id) {
    case "nz":
      return "Residential rental losses are ring-fenced; the others are not.";
    case "au":
      return "A residential rental's net loss reduces other income (negative gearing); from 1 July 2027 only for a new build or a property held at 12 May 2026.";
    default:
      return "Whether it is a business, a rental or a person's own affairs decides which schedule its figures go on.";
  }
}

/**
 * New owners or shares for an entity.
 *
 * Shares apply from a date: the years before it keep the shares they had, so
 * a change made today does not rewrite a return already filed. Asked only
 * where the entity already has history and owners; a correction can still
 * apply to every year. One name changed and nothing else is offered as the
 * same person renamed, carried everywhere their name is kept.
 */
async function changeOwners(entityId: string, next: Owner[]): Promise<void> {
  const live = state.ledger.entities ?? emptyEntityModel();
  const now = live.entities.find((e) => e.id === entityId);
  if (now === undefined) return;
  const was = now.owners ?? [];
  if (formatOwners(was) === formatOwners(next)) return;

  const renamed = ownerRenamed(was, next);
  if (
    renamed !== null &&
    (await askOnPage(
      `Is ${renamed.to} the same person as ${renamed.from}, renamed? OK renames them everywhere: their shares in every ` +
        "entity and year, their own accounts, and their returns and tax details. Cancel treats them as someone new.",
    ))
  ) {
    await renameOwner(renamed.from, renamed.to);
    return;
  }

  const save = async (entity: Entity, what: string): Promise<void> => {
    const latest = state.ledger.entities ?? emptyEntityModel();
    await saveEntities({ ...latest, entities: latest.entities.map((e) => (e.id === entityId ? entity : e)) }, what);
  };
  const lines = state.ledger.transactions.filter((t) => t.date < localToday());
  if (was.length === 0 || lines.length === 0) {
    await save({ ...now, owners: next }, `${now.name} owners set to ${formatOwners(next) || "none"}`);
    return;
  }
  const how = await askChoiceOnPage(
    `${now.name}: do the new shares apply from a date, or correct the shares for every year?`,
    [
      ["date", `From a date (the years before keep ${formatOwners(was)})`],
      ["all", "For every year: the old shares were wrong"],
    ],
    "date",
  );
  if (how === null) {
    redraw("entities");
    return;
  }
  if (how === "all") {
    const { earlierOwners: _gone, ...rest } = now;
    await save({ ...rest, owners: next }, `${now.name} owners corrected for every year to ${formatOwners(next) || "none"}`);
    return;
  }
  const from = await askTextOnPage("From what date? (YYYY-MM-DD, the first day of the new shares)", localToday());
  if (from === null || !/^\d{4}-\d{2}-\d{2}$/.test(from.trim())) {
    if (from !== null) await tellOnPage(`"${from}" is not a date written as YYYY-MM-DD. Nothing was changed.`);
    redraw("entities");
    return;
  }
  await save(
    sharesFrom(now, from.trim() as IsoDate, next),
    `${now.name} owners from ${from.trim()}: ${formatOwners(next) || "none"} (before: ${formatOwners(was)})`,
  );
}

/** Someone's name changed in every place it is kept, and their own accounts renamed with it. */
async function renameOwner(from: string, to: string): Promise<void> {
  const same = (name: string | undefined): boolean => (name ?? "").trim() === from;
  const answers = state.ledger.personalYearAnswers;
  const tripLog = state.ledger.tripLog;
  state.ledger = {
    ...state.ledger,
    entities: renameOwnerInModel(state.ledger.entities ?? emptyEntityModel(), from, to),
    ...(state.ledger.taxExtras ? { taxExtras: state.ledger.taxExtras.map((x) => (same(x.owner) ? { ...x, owner: to } : x)) } : {}),
    ...(state.ledger.ir3Details ? { ir3Details: state.ledger.ir3Details.map((x) => (same(x.owner) ? { ...x, owner: to } : x)) } : {}),
    ...(state.ledger.incomeReturns
      ? { incomeReturns: state.ledger.incomeReturns.map((x) => (same(x.owner) ? { ...x, owner: to } : x)) }
      : {}),
    ...(state.ledger.irdRecords ? { irdRecords: state.ledger.irdRecords.map((x) => (same(x.owner) ? { ...x, owner: to } : x)) } : {}),
    ...(answers
      ? {
          personalYearAnswers: Object.fromEntries(
            Object.entries(answers).map(([key, value]) => {
              const [who, ...rest] = key.split("\u0000");
              return [same(who) ? [to, ...rest].join("\u0000") : key, value];
            }),
          ),
        }
      : {}),
    ...(tripLog ? { tripLog: { ...tripLog, vehicles: tripLog.vehicles.map((v) => (same(v.owner) ? { ...v, owner: to } : v)) } } : {}),
  };
  state.persistent = await save(state.ledger);
  await record("entities", `${from} renamed ${to} everywhere`, null, { from, to });

  // Their own accounts: funds introduced, drawings, a current account.
  const theirs = (name: string): string | null => {
    for (const [pattern, make] of [
      [`${from}: funds introduced`, `${to}: funds introduced`],
      [`${from}: capital introduced`, `${to}: capital introduced`],
      [`${from}: drawings`, `${to}: drawings`],
      [`Current account: ${from}`, `Current account: ${to}`],
    ] as const) {
      if (name === pattern) return make;
    }
    return null;
  };
  for (const row of accountsForEditing()) {
    const name = theirs(row.account.name.trim());
    if (name !== null) await renameChartAccount(row.account, row.label, { code: row.account.code, name });
  }
  redraw("entities");
}

/**
 * A company's shareholders, offered as its partners or owners when it becomes
 * a partnership or a look-through company with none of those yet. They are
 * kept apart -- shareholders split a company's current account, owners carry
 * its income to their own returns -- so a company made a partnership kept
 * "Ana 50%, Tom 50%" as shareholders and its IR7 said no partners were set up.
 */
async function shareholdersAsOwners(entity: Entity, word: "partners" | "owners"): Promise<Owner[] | undefined> {
  const now = (state.ledger.entities ?? emptyEntityModel()).entities.find((e) => e.id === entity.id) ?? entity;
  const holders = now.shareholders ?? [];
  if ((now.owners ?? []).length > 0 || holders.length === 0) return undefined;
  const yes = await askOnPage(
    `Use its shareholders as its ${word}: ${formatOwners(holders)}? The IR7 shares out its income by them.`,
    `Yes, as ${word}`,
    "Not now",
  );
  return yes ? holders.map((o) => ({ ...o })) : undefined;
}
