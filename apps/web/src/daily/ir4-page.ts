import { unconfirmedFor, unconfirmedWarning } from "./grants-page.js";
import { redraw, showPage } from "../app.js";
import { bookYears, depreciationWaiting, depreciationWaitingSaid, postedJournals, provisionalInstalmentCount, provisionalInstalmentsSaid, record, yearEndWaiting } from "../books.js";
import { $, state } from "../state.js";
import { savePart } from "../store.js";
import { amountCell, download, nameCell, note } from "../ui.js";
import {
  IR4_EXPENSE_PLACEMENTS,
  IR4_INCOME_CLASSES,
  accountEntityKey,
  defaultIr4ExpensePlacement,
  defaultIr4IncomeClass,
  dividendImputation,
  emptyEntityModel,
  icaRows,
  incomeAndExpenses,
  ir4Inputs,
  ir4Rows,
  ir4Worksheet,
  parseAmount,
  spreadsheetCell,
  localToday,
} from "@nzosa/core";
import type { Account, Cents, Entity, Ir4ExpensePlacement, Ir4IncomeClass, Ir4Inputs, IsoDate } from "@nzosa/core";
import { taxYearEnd, taxYearEndSaid, taxYearStart } from "../tax-year.js";
import { booksCurrency, booksMoney } from "../country.js";
import { openMyirCopyView, type MyirCopyRow } from "./myir-copy-ui.js";
import { companyAccountsFigures } from "./reports.js";
import { openCompanyAccounts } from "./company-accounts-pack.js";
import { accountingPolicies, accountsExemption, associateRows } from "@nzosa/core";
import type { AssociateDealings } from "@nzosa/core";

/**
 * The IR4: a company's income tax return and its imputation credit account,
 * worked out from the books in the order of the form, with the company's
 * choices -- what each account is, losses, credits, dividends paid -- beside
 * the figures they affect. See core's ir4.ts for what the guide says and what
 * is not covered. The company's accounts (IR10) are under Reports.
 */

let chosen = "";
let chosenYear = 0;

const key = (entity: Entity, year: number): string => `${entity.id}:${year}`;

/** Entities that file an IR4: businesses that are companies and not look-through companies. */
function companies(): Entity[] {
  const model = state.ledger.entities ?? emptyEntityModel();
  return model.entities.filter(
    (e) => (e.kind ?? "business") === "business" && (e.structure === undefined || e.structure === "company") && e.lookThrough !== true,
  );
}

function inputsFor(entity: Entity, year: number): Ir4Inputs {
  return ir4Inputs(state.ledger.ir4Returns?.[key(entity, year)]);
}

function money(cents: number): string {
  return booksMoney(cents);
}

async function saveInputs(entity: Entity, year: number, next: Ir4Inputs, what: string): Promise<void> {
  const before = state.ledger.ir4Returns ?? {};
  const after = { ...before, [key(entity, year)]: next };
  state.ledger = { ...state.ledger, ir4Returns: after };
  state.persistent = await savePart(state.ledger);
  await record("ir4Return", what, before, after);
}

function tick(label: string, checked: boolean, onChange: (value: boolean) => void): HTMLLabelElement {
  const wrap = document.createElement("label");
  wrap.className = "feed-auto";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = checked;
  box.addEventListener("change", () => onChange(box.checked));
  wrap.append(box, ` ${label}`);
  return wrap;
}

function dollarsBox(cents: number | undefined, onChange: (c: Cents | undefined) => void, title?: string): HTMLInputElement {
  const box = document.createElement("input");
  box.type = "text";
  box.className = "payroll-tiny-input";
  box.placeholder = "0.00";
  if (title !== undefined) box.title = title;
  box.value = cents === undefined || cents === 0 ? "" : (cents / 100).toFixed(2);
  box.addEventListener("change", () => {
    const parsed = parseAmount(box.value, booksCurrency());
    onChange(parsed === null || parsed === 0 ? undefined : (parsed as Cents));
  });
  return box;
}

let section = 0;
function heading(text: string): HTMLElement {
  const h = document.createElement("h3");
  section += 1;
  h.textContent = `${section}. ${text}`;
  return h;
}

function wrapTable(table: HTMLElement): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "table-scroll";
  wrap.append(table);
  return wrap;
}

function rowsTable(rows: { label: string; box: string; amount: number }[], strong: string[]): HTMLElement {
  const table = document.createElement("table");
  table.className = "report-table";
  table.innerHTML = "<thead><tr><th>Box</th><th></th><th>$</th></tr></thead>";
  const tbody = document.createElement("tbody");
  for (const r of rows) {
    const tr = document.createElement("tr");
    const label = nameCell(r.label);
    if (strong.includes(r.box)) label.style.fontWeight = "600";
    tr.append(nameCell(r.box), label, amountCell(money(r.amount)));
    tbody.append(tr);
  }
  table.append(tbody);
  return wrapTable(table);
}

export function renderIr4Page(): void {
  const body = $("ir4-body");
  body.textContent = "";
  section = 0;
  const model = state.ledger.entities ?? emptyEntityModel();
  const list = companies();
  if (list.length === 0) {
    body.append(note("No companies. On Entities & accounts, set a business's structure to Company. A look-through company files an IR7 instead."));
    return;
  }
  const entity = list.find((e) => e.id === chosen) ?? list.find((e) => e.id === state.entityFilter) ?? list[0];
  if (entity === undefined) return;
  chosen = entity.id;
  const years = bookYears();
  if (years.length === 0) {
    body.append(note("No transactions yet, so there is no year to report on."));
    return;
  }
  const today = localToday();
  if (!years.includes(chosenYear)) chosenYear = years.filter((y) => taxYearEnd(y) < today)[0] ?? years[0] ?? 0;
  const year = chosenYear;

  const pick = document.createElement("div");
  pick.className = "page-actions";
  if (list.length > 1) {
    const who = document.createElement("select");
    who.setAttribute("aria-label", "Company");
    for (const e of list) {
      const option = document.createElement("option");
      option.value = e.id;
      option.textContent = e.name;
      option.selected = e.id === entity.id;
      who.append(option);
    }
    who.addEventListener("change", () => {
      chosen = who.value;
      redraw("ir4");
    });
    pick.append(who);
  }
  const when = document.createElement("select");
  when.setAttribute("aria-label", "Year");
  for (const y of years) {
    const option = document.createElement("option");
    option.value = String(y);
    option.textContent = `Year ended ${taxYearEndSaid(y)}`;
    option.selected = y === year;
    when.append(option);
  }
  when.addEventListener("change", () => {
    chosenYear = Number(when.value);
    redraw("ir4");
  });
  pick.append(when);
  body.append(pick);
  // Said as IR9 says it (F44): a profit without them, or with only their
  // suggestions, disagrees with the balance sheet without a word.
  const waiting = unconfirmedWarning(unconfirmedFor(entity, taxYearStart(year), taxYearEnd(year)), "this IR4");
  if (waiting !== null) body.append(waiting);

  // In the immutable ledger, depreciation and the year-end adjustments are in
  // these figures once posted (Principle P5): said before the figures are used.
  const missing: string[] = [];
  const dep = depreciationWaiting(taxYearEnd(year));
  if (dep !== null) missing.push(depreciationWaitingSaid(dep, money));
  const ye = yearEndWaiting(today as IsoDate);
  if (ye !== null && ye.year === year) missing.push("the year-end adjustments");
  if (missing.length > 0) {
    const warn = document.createElement("p");
    warn.className = "warning";
    warn.textContent =
      `Not in these figures yet: ${missing.join(" and ")} up to this year's end, worked out but not posted. ` +
      "Post them before filing: depreciation on Fixed assets, the year-end adjustments under Immutable General Ledger in Settings. ";
    const link = (label: string, open: () => void): HTMLButtonElement => {
      const go = document.createElement("button");
      go.type = "button";
      go.className = "link-button";
      go.textContent = label;
      go.addEventListener("click", open);
      return go;
    };
    if (dep !== null) {
      warn.append(link("Open Fixed assets", () => {
        showPage("assets");
        document.getElementById("post-depreciation")?.focus();
      }));
    }
    if (ye !== null && ye.year === year) {
      if (dep !== null) warn.append(" ");
      warn.append(link("Open Settings", () => {
        showPage("settings");
        document.getElementById("immutable-ledger")?.scrollIntoView({ behavior: "smooth", block: "start" });
      }));
    }
    body.append(warn);
  }

  const patch = (change: (draft: Ir4Inputs) => void, what: string): void => {
    const next = structuredClone(inputsFor(entity, year));
    change(next);
    void saveInputs(entity, year, next, what);
    redraw("ir4");
  };
  const setScalar = (name: keyof Ir4Inputs, v: Cents | undefined, what: string): void =>
    patch((d) => {
      const target = d as unknown as Record<string, unknown>;
      if (v === undefined) delete target[name];
      else target[name] = v;
    }, what);

  const stored = inputsFor(entity, year);
  // The imputation account opens where last year's closed, unless it has been said.
  // Walk forward from the earliest stored IR4 year for this entity so Year 3+ carries
  // forward cleanly even when Year 2 left `icaOpening` unset.
  const allReturns = state.ledger.ir4Returns ?? {};
  const prefix = `${entity.id}:`;
  const priorYears = Object.keys(allReturns)
    .filter((k) => k.startsWith(prefix))
    .map((k) => Number(k.slice(prefix.length)))
    .filter((y) => Number.isInteger(y) && y < year)
    .sort((a, b) => a - b);
  let carried: Cents | undefined;
  for (const py of priorYears) {
    const prev = allReturns[key(entity, py)];
    if (prev === undefined) continue;
    const prevInputs = ir4Inputs(prev);
    const effective =
      prevInputs.icaOpening === undefined && carried !== undefined
        ? { ...prevInputs, icaOpening: carried }
        : prevInputs;
    carried = ir4Worksheet({ income: [], expenses: [], inputs: effective }).ica.closing;
  }
  const inputs: Ir4Inputs = stored.icaOpening === undefined && carried !== undefined ? { ...stored, icaOpening: carried } : stored;

  const owned = (accountKey: string): boolean => {
    const holder = model.accounts[accountKey];
    return holder === entity.id || (holder === undefined && model.entities.length <= 1);
  };
  const only = (account: Account): boolean => {
    const bank = (account.ledgerAccount ?? "").trim();
    if (bank !== "") return (model.banks[bank] ?? []).includes(entity.id) || (model.banks[bank] === undefined && model.entities.length <= 1);
    return owned(accountEntityKey(account));
  };
  const { income, expenses } = incomeAndExpenses({ journals: postedJournals(), chart: state.chart, from: taxYearStart(year), to: taxYearEnd(year), only });
  const sheet = ir4Worksheet({ income, expenses, inputs, provisionalInstalments: provisionalInstalmentCount(entity) });

  // 1. Who files
  body.append(heading("Does it have to file?"));
  body.append(
    note(
      "Every New Zealand resident company that is active files an IR4 each year, due 7 July for a 31 March balance date (later with a tax agent). It includes the annual imputation return, for the tax year 1 April to 31 March whatever the balance date. " +
        "A debit in the imputation account is payable by 20 June. The company's accounts, or an IR10, go with it.",
    ),
  );

  // 2. Income
  body.append(heading("What was earned"));
  body.append(note("Say what each income account is. Share capital, loans and GST are not income. Each kind goes in a box of its own on the form."));
  const incomeTable = document.createElement("table");
  incomeTable.className = "report-table";
  incomeTable.innerHTML = "<thead><tr><th>Account</th><th>For the year</th><th>It is</th></tr></thead>";
  const ibody = document.createElement("tbody");
  for (const a of income) {
    const tr = document.createElement("tr");
    const select = document.createElement("select");
    select.setAttribute("aria-label", `What ${a.code} ${a.name} is`);
    const held = inputs.classes[a.code] ?? defaultIr4IncomeClass(a);
    for (const [value, label] of IR4_INCOME_CLASSES) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      option.selected = value === held;
      select.append(option);
    }
    select.addEventListener("change", () =>
      patch((d) => {
        if (select.value === defaultIr4IncomeClass(a)) delete d.classes[a.code];
        else d.classes[a.code] = select.value as Ir4IncomeClass;
      }, `IR4: ${a.name}`),
    );
    const cell = document.createElement("td");
    cell.append(select);
    tr.append(nameCell(`${a.code} ${a.name}`), amountCell(money(a.amount)), cell);
    ibody.append(tr);
  }
  incomeTable.append(ibody);
  body.append(income.length === 0 ? note("Nothing earned in this year.") : wrapTable(incomeTable));

  // 3. Costs
  body.append(heading("What it cost"));
  body.append(
    note(
      "Business costs come off the business income, giving the net profit at box 20B. Residential rental deductions are kept apart: they come off residential income only. Anything not deductible, such as penalties and the company's own income tax, is left out. " +
        "Differences between the accounts and tax (entertainment, depreciation) go in the tax adjustment below.",
    ),
  );
  const costTable = document.createElement("table");
  costTable.className = "report-table";
  costTable.innerHTML = "<thead><tr><th>Account</th><th>For the year</th><th>It is</th></tr></thead>";
  const cbody = document.createElement("tbody");
  // Box 19E ring-fences a deduction against residential rental income, so it
  // is offered only where the company has some: chosen by mistake on an
  // ordinary cost, it would take the deduction off the business profit.
  const hasResidential =
    income.some((a) => /\brent/i.test(a.name)) ||
    (inputs.otherResidential ?? 0) !== 0 ||
    Object.values(inputs.placements).includes("residential");
  for (const a of expenses) {
    const tr = document.createElement("tr");
    const select = document.createElement("select");
    select.setAttribute("aria-label", `What ${a.code} ${a.name} is`);
    const held = inputs.placements[a.code] ?? defaultIr4ExpensePlacement(a);
    for (const [value, label] of IR4_EXPENSE_PLACEMENTS) {
      if (value === "residential" && !hasResidential && held !== "residential") continue;
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      option.selected = value === held;
      select.append(option);
    }
    select.addEventListener("change", () =>
      patch((d) => {
        if (select.value === defaultIr4ExpensePlacement(a)) delete d.placements[a.code];
        else d.placements[a.code] = select.value as Ir4ExpensePlacement;
      }, `IR4: ${a.name}`),
    );
    const cell = document.createElement("td");
    cell.append(select);
    tr.append(nameCell(`${a.code} ${a.name}`), amountCell(money(a.amount)), cell);
    cbody.append(tr);
  }
  costTable.append(cbody);
  body.append(expenses.length === 0 ? note("No costs in this year.") : wrapTable(costTable));

  // 4. Other figures
  body.append(heading("Other figures the return asks"));
  const field = (label: string, name: keyof Ir4Inputs, what: string, title?: string): HTMLLabelElement => {
    const wrap = document.createElement("label");
    wrap.className = "year-end-field";
    wrap.append(`${label} `, dollarsBox(inputs[name] as Cents | undefined, (v) => setScalar(name, v, `IR4: ${what}`), title));
    return wrap;
  };
  body.append(
    tick("The books record interest and dividends before tax (the credits below are already in them)", inputs.grossBooks === true, (v) =>
      patch((d) => {
        if (v) d.grossBooks = true;
        else delete d.grossBooks;
      }, "IR4: books gross"),
    ),
    field("Tax deducted from schedular payments $", "schedularTax", "schedular tax"),
    field("Tax withheld from interest (RWT) $", "rwtInterest", "RWT on interest"),
    field("Dividend imputation credits received $", "imputationReceived", "imputation credits received"),
    field("RWT on dividends $", "rwtDividends", "RWT on dividends"),
    field("Taxable Māori authority distributions $", "maori", "Māori authority"),
    field("Māori authority credits $", "maoriCredits", "Māori authority credits"),
    field("Income from a partnership, estate or trust $", "partnership", "partnership income"),
    field("Credits from a partnership, estate or trust $", "partnershipCredits", "partnership credits"),
    field("Tax paid overseas $", "overseasTax", "overseas tax"),
    field("Net bright-line profit $", "brightLine", "bright-line profit"),
    field("Other residential income $", "otherResidential", "other residential income"),
    field("Residential deductions brought forward $", "residentialBroughtForward", "residential deductions brought forward"),
    field("Taxable property sales, profit or loss $", "propertySales", "property sales"),
    field("Residential land withholding tax credit $", "rlwt", "RLWT credit"),
    field("Tax adjustments to the business profit $", "taxAdjustment", "tax adjustments", "Add back what the accounts deducted and tax does not allow; take off what tax allows and the accounts did not. Negative reduces profit."),
    field("Donations made to donee organisations $", "donations", "donations"),
    field("Net losses brought forward $", "lossBroughtForward", "losses brought forward"),
    tick("Shareholder continuity has broken (and the business continuity test is not met)", inputs.continuityBroken === true, (v) =>
      patch((d) => {
        if (v) d.continuityBroken = true;
        else delete d.continuityBroken;
      }, "IR4: continuity"),
    ),
    field("Losses from or to other group companies $", "lossOffsets", "group losses", "As the form has it: minus where the company received losses."),
    field("Subvention payments $", "subvention", "subvention payments", "As the form has it: minus where the company made a payment."),
    field("Foreign investor tax credit $", "foreignInvestorCredit", "foreign investor tax credit"),
    field(
      "Provisional tax paid for the year $",
      "provisionalPaid",
      "provisional tax paid",
      "The provisional tax instalments paid to Inland Revenue for this year, as your myIR income tax account shows them. Leave empty for none.",
    ),
  );

  // 5. Shareholders
  const holders = entity.shareholders ?? [];
  if (holders.length > 0) {
    body.append(heading("Shareholders, directors and relatives (question 40)"));
    body.append(
      note(
        "Anyone who was paid with no PAYE deducted, had shareholder AIM credits, or was lent money by the company. The current account balances are on the Shareholder current accounts report. Remuneration is liable for ACC earners' levy.",
      ),
    );
    const t = document.createElement("table");
    t.className = "report-table";
    t.innerHTML = "<thead><tr><th>Shareholder</th><th>IRD number</th><th>Remuneration, no PAYE</th><th>AIM credits</th><th>Loans from the company</th></tr></thead>";
    const tb = document.createElement("tbody");
    for (const h of holders) {
      const tr = document.createElement("tr");
      const cell = (control: HTMLElement | string): HTMLTableCellElement => {
        const td = document.createElement("td");
        td.append(control);
        return td;
      };
      const set = (name: "remuneration" | "aimCredits" | "loans", v: Cents | undefined): void =>
        patch((d) => {
          const all = { ...(d.shareholders ?? {}) };
          const mine = { ...(all[h.name] ?? {}) };
          if (v === undefined) delete mine[name];
          else mine[name] = v;
          if (Object.keys(mine).length === 0) delete all[h.name];
          else all[h.name] = mine;
          if (Object.keys(all).length === 0) delete d.shareholders;
          else d.shareholders = all;
        }, `IR4: ${h.name}`);
      const mine = inputs.shareholders?.[h.name];
      tr.append(
        nameCell(h.name),
        nameCell(entity.holderIrd?.[h.name] ?? "Not recorded"),
        cell(dollarsBox(mine?.remuneration, (v) => set("remuneration", v))),
        cell(dollarsBox(mine?.aimCredits, (v) => set("aimCredits", v))),
        cell(dollarsBox(mine?.loans, (v) => set("loans", v))),
      );
      tb.append(tr);
    }
    t.append(tb);
    body.append(wrapTable(t));
    // The return needs each shareholder's IRD number: said where it is
    // missing, with where to add it.
    const missing = holders.filter((h) => (entity.holderIrd?.[h.name] ?? "").trim() === "").map((h) => h.name);
    if (missing.length > 0) {
      const say = note(
        `The return needs each shareholder's IRD number, and none is recorded for ${missing.join(" and ")}. ` +
          `Add ${missing.length === 1 ? "it" : "them"} in ${entity.name}'s Settings, on Entities & accounts.`,
      );
      say.classList.add("journal-out");
      body.append(say);
    }
  }

  // 6. The return
  body.append(heading("The return"));
  const rows = ir4Rows(sheet).filter((r) => r.amount !== 0 || ["23", "25", "29", "30B", "30J", "30L"].includes(r.box));
  body.append(rowsTable(rows, ["23", "25", "29", "30B", "30J", "30L"]));
  for (const text of sheet.notes) body.append(note(text));
  if (sheet.lossCarriedForward > 0) {
    body.append(
      note(
        `Net losses of $${money(sheet.lossCarriedForward)} are carried forward to next year. ` +
          "A company keeps them only while at least 49% of its shareholding stays the same (or the business continuity test is met).",
      ),
    );
  }
  if (sheet.box.residentialCarried > 0) body.append(note(`Residential deductions of $${money(sheet.box.residentialCarried)} could not be used and are carried forward (box 19I).`));
  const p = sheet.provisionalNext;
  if (p.basis !== "not due") {
    body.append(
      note(
        `Provisional tax for next year, on the standard option (${p.basis}): $${money(p.amount)}, ${provisionalInstalmentsSaid(p.instalments, year + 1, (c) => `$${money(c)}`)}. ` +
          "The estimation and ratio options are on the form's worksheet.",
      ),
    );
  } else {
    body.append(note(p.why.startsWith("Residual income tax of $5,000 or less")
      ? "No provisional tax is due next year, because residual income tax is $5,000 or less."
      : `No provisional tax is due next year. ${p.why}`));
  }

  // 7. The imputation credit account
  body.append(heading("Imputation credit account (annual imputation return)"));
  body.append(
    note(
      stored.icaOpening === undefined && carried !== undefined
        ? "It opens with last year's closing balance. Credits are tax paid by the company and imputation credits on dividends it received; debits are refunds and credits attached to dividends it paid."
        : "Credits are tax paid by the company and imputation credits on dividends it received; debits are refunds and credits attached to dividends it paid. Enter the opening balance from last year's return: a debit is negative.",
    ),
  );
  body.append(
    field("Opening balance (debit is negative) $", "icaOpening", "imputation opening balance", "From last year's closing balance; negative for a debit"),
    field("Income tax paid between 1 April and 31 March, by the date paid $", "icaIncomeTaxPaid", "income tax paid", "Provisional tax and end-of-year tax, counted in the tax year the payment is made, whatever year it is for. Not use-of-money interest, imputation penalty tax or other penalties."),
    field("Other credits (not RWT on dividends or RLWT, which are added) $", "icaOtherCredits", "other imputation credits"),
    field("Income tax refunded $", "icaRefunds", "income tax refunded"),
    field("Imputation credits attached to dividends paid $", "icaDividendCredits", "credits attached to dividends"),
    field("Other debits (including a change of shareholding adjustment) $", "icaOtherDebits", "other imputation debits"),
    field("Adjustment to reduce further income tax $", "icaAdjustment", "imputation adjustment"),
  );
  body.append(rowsTable(icaRows(sheet), ["42E", "43D", "44", "44B"]));
  body.append(
    note(
      "The account runs from 1 April to 31 March whatever the balance date, and an entry is dated by the day the payment is made. Credits can only be passed on to shareholders if at least 66% of the voting or market value interests have stayed the same since the credits arose; " +
        "a change of shareholding of more than 34% needs a debit to remove any unused credit. A debit at the end of the tax year is further income tax with a 10% penalty, due 20 June, and a payment towards it goes first to any late payment penalty and interest.",
    ),
  );
  for (const problem of sheet.problems) {
    const warn = note(problem);
    warn.style.color = "var(--warn, #b45309)";
    body.append(warn);
  }

  // 8. Paying a dividend
  body.append(heading("Paying a dividend"));
  body.append(
    note(
      "Credits can be attached up to 28/72 of the dividend (38.89%, or 28% of the gross) and no more than the account holds. The first dividend of a tax year sets the ratio for the rest: later dividends must carry credits at the same ratio, " +
        "unless a ratio change declaration (IR407) is made before paying, or the account is debited. Resident withholding tax of 33% of the gross dividend is deducted, less the imputation credit.",
    ),
  );
  const calc = document.createElement("div");
  calc.className = "journal-card";
  const out = document.createElement("div");
  let dividendNow: Cents | undefined;
  let firstNet: Cents | undefined;
  let firstCredit: Cents | undefined;
  const show = (): void => {
    out.textContent = "";
    if (dividendNow === undefined) return;
    const bench = firstNet !== undefined ? { net: firstNet, credit: (firstCredit ?? 0) as Cents } : undefined;
    const r = dividendImputation(dividendNow, Math.max(0, sheet.ica.closing) as Cents, bench);
    out.append(
      note(
        `Dividend $${money(r.net)}: attach an imputation credit of $${money(r.credit)} (ratio ${r.ratio.toFixed(4)}), making $${money(r.gross)} gross. ` +
          `Deduct RWT of $${money(r.rwt)} and pay the shareholder $${money(r.payable)}. ` +
          (r.benchmark !== null ? `This follows the ratio of the first dividend this tax year (${r.benchmark.ratio.toFixed(4)}). ` : "") +
          (r.limitedByAccount
            ? `The account holds $${money(r.available)}, less than the credit that would be attached: the dividend is not fully imputed, and the shareholder is taxed on the rest at their own rate.`
            : r.credit === r.maximum
              ? "That is the full credit the law allows, and the account covers it."
              : "The account covers it."),
      ),
    );
  };
  const label = document.createElement("label");
  label.className = "year-end-field";
  label.append("Dividend to be paid, in cash $ ", dollarsBox(undefined, (v) => { dividendNow = v; show(); }));
  const first = document.createElement("label");
  first.className = "year-end-field";
  first.append("First dividend this tax year, in cash $ ", dollarsBox(undefined, (v) => { firstNet = v; show(); }), " with credit $ ", dollarsBox(undefined, (v) => { firstCredit = v; show(); }));
  first.title = "If one was already paid this tax year, its ratio is the benchmark for this one.";
  calc.append(label, first, out);
  body.append(calc);

  const btnRow = document.createElement("div");
  btnRow.className = "page-actions";
  const copyIr4 = document.createElement("button");
  copyIr4.type = "button";
  copyIr4.className = "primary";
  copyIr4.textContent = "Copy for myIR";
  copyIr4.addEventListener("click", () => {
    const IR4_CALC_BOXES = new Set(["17A", "19D", "23", "25", "27", "29", "30B", "30J", "30L"]);
    const rows: MyirCopyRow[] = [
      ...ir4Rows(sheet).map((r) => ({
        section: "IR4 Income & Tax",
        box: `Box ${r.box}`,
        label: r.label,
        amount: r.amount,
        calculated: IR4_CALC_BOXES.has(r.box),
      })),
      ...icaRows(sheet).map((r) => ({
        section: "Imputation Credit Account",
        box: `Box ${r.box}`,
        label: r.label,
        amount: r.amount,
        calculated: false,
      })),
    ];
    openMyirCopyView({
      title: `IR4 — FY${year}`,
      subtitle: `${entity.name} · Year ending ${taxYearEndSaid(year)}`,
      whereInMyir: "In myIR: Income Tax -> File IR4 return",
      wholeDollars: false,
      hideZeroByDefault: true,
      rows,
    });
  });

  const save = document.createElement("button");
  save.type = "button";
  save.textContent = "Download the worksheet (CSV)";
  save.addEventListener("click", () => {
    const lines: string[][] = [["Page", "Box", "What", "Amount"]];
    for (const r of ir4Rows(sheet)) lines.push(["IR4", r.box, r.label, (r.amount / 100).toFixed(2)]);
    for (const r of icaRows(sheet)) lines.push(["IR4 imputation", r.box, r.label, (r.amount / 100).toFixed(2)]);
    const text = lines.map((row) => row.map((cell) => spreadsheetCell(cell)).join(",")).join("\r\n");
    download(text, `ir4-worksheet-${year}.csv`, "text/csv");
  });
  btnRow.append(copyIr4, save);
  body.append(btnRow);

  renderAnnualAccounts(body, entity, year, inputs, sheet, patch);

  body.append(
    note(
      "The box numbers are those of the IR4 for the year to 31 March 2026; Inland Revenue renumbers them from year to year, so check each against that year's form. " +
        "Not worked out here: group loss offsets and part-year grouping (enter the figures), the foreign investor tax credit, foreign investment fund and controlled foreign company income, AIM, and the business continuity test. " +
        "Where a choice is the company's to make -- what is income, the tax adjustments, losses -- have an accountant look at it before filing.",
    ),
  );
}

type AssociateField = keyof AssociateDealings;
const ASSOCIATE_FIELDS: readonly (readonly [AssociateField, string])[] = [
  ["interest", "Interest paid to them"],
  ["advances", "Loans and advances to them"],
  ["services", "Wages, salaries, fees, services"],
  ["rent", "Rent and leases"],
  ["intangibles", "Intangibles, royalties"],
];

/**
 * The company's annual accounts to Inland Revenue's minimum (the Tax
 * Administration (Financial Statements) Order 2014): what only the company
 * can say -- whether it is in a group, what changed in its policies, its
 * dealings with associated persons -- and the accounts themselves, opened to
 * print.
 */
function renderAnnualAccounts(
  body: HTMLElement,
  entity: Entity,
  year: number,
  inputs: Ir4Inputs,
  sheet: ReturnType<typeof ir4Worksheet>,
  patch: (change: (draft: Ir4Inputs) => void, what: string) => void,
): void {
  body.append(heading("Annual accounts"));
  body.append(
    note(
      "A company's accounts must meet Inland Revenue's minimum (the Tax Administration (Financial Statements) Order 2014): a balance sheet and profit and loss with last year beside them, " +
        "a statement of accounting policies, the reconciliation to taxable income, a fixed asset schedule for tax, the IR10's amounts, and dealings with associated persons. " +
        "A company with income and expenditure each $30,000 or less that is not in a group, or a non-active one, is exempt.",
    ),
  );

  body.append(
    tick("Part of a group of companies", inputs.inGroup === true, (v) =>
      patch((d) => {
        if (v) d.inGroup = true;
        else delete d.inGroup;
      }, "Accounts: part of a group"),
    ),
  );

  const changed = document.createElement("textarea");
  changed.rows = 2;
  changed.placeholder = "Changes in accounting policies since last year, and their effect. Empty for none.";
  changed.value = inputs.policiesChanged ?? "";
  changed.style.width = "100%";
  changed.addEventListener("change", () =>
    patch((d) => {
      const t = changed.value.trim();
      if (t === "") delete d.policiesChanged;
      else d.policiesChanged = t;
    }, "Accounts: policy changes"),
  );
  body.append(changed);

  // Associated persons: the shareholders already named, anyone entered before,
  // and a row to add another (a family trust, say).
  body.append(
    note(
      "Dealings with associated persons that are not companies (shareholders, relatives, trusts) or are overseas companies. A shareholder's remuneration and loans from question 40 are used where nothing else is entered.",
    ),
  );
  const names = [...new Set([...(entity.shareholders ?? []).map((h) => h.name), ...Object.keys(inputs.associates ?? {})])];
  const t = document.createElement("table");
  t.className = "report-table";
  t.innerHTML = `<thead><tr><th>Associated person</th>${ASSOCIATE_FIELDS.map(([, label]) => `<th>${label}</th>`).join("")}</tr></thead>`;
  const tb = document.createElement("tbody");
  const setField = (name: string, field: AssociateField, v: Cents | undefined): void =>
    patch((d) => {
      const all = { ...(d.associates ?? {}) };
      const mine: AssociateDealings = { ...(all[name] ?? {}) };
      if (v === undefined) delete mine[field];
      else mine[field] = v;
      if (Object.keys(mine).length === 0) delete all[name];
      else all[name] = mine;
      if (Object.keys(all).length === 0) delete d.associates;
      else d.associates = all;
    }, `Accounts: ${name}`);
  for (const name of names) {
    const tr = document.createElement("tr");
    tr.append(nameCell(name));
    const mine = inputs.associates?.[name] ?? {};
    const q40 = inputs.shareholders?.[name];
    for (const [field] of ASSOCIATE_FIELDS) {
      const td = document.createElement("td");
      const box = dollarsBox(mine[field], (v) => setField(name, field, v));
      const fallback = field === "services" ? q40?.remuneration : field === "advances" ? q40?.loans : undefined;
      if (mine[field] === undefined && fallback !== undefined) box.placeholder = (fallback / 100).toFixed(2);
      td.append(box);
      tr.append(td);
    }
    tb.append(tr);
  }
  const addRow = document.createElement("tr");
  const who = document.createElement("input");
  who.type = "text";
  who.placeholder = "Add a person or trust";
  who.addEventListener("change", () => {
    const name = who.value.trim();
    if (name === "" || names.includes(name)) return;
    patch((d) => {
      d.associates = { ...(d.associates ?? {}), [name]: { services: 0 } };
    }, `Accounts: ${name} added`);
  });
  const whoCell = document.createElement("td");
  whoCell.append(who);
  addRow.append(whoCell);
  tb.append(addRow);
  t.append(tb);
  body.append(wrapTable(t));

  const exemption = accountsExemption({
    income: sheet.reconciliation.income,
    expenditure: sheet.reconciliation.expenditure,
    inGroup: inputs.inGroup === true,
  });
  body.append(note(exemption.why));

  const open = document.createElement("button");
  open.type = "button";
  open.className = "primary";
  open.textContent = "Open the annual accounts";
  open.addEventListener("click", () => {
    const figures = companyAccountsFigures(entity, year);
    openCompanyAccounts({
      companyName: entity.name,
      irdNumber: entity.gstNumber,
      nzbn: entity.nzbn,
      yearEndSaid: taxYearEndSaid(year),
      priorYearEndSaid: taxYearEndSaid(year - 1),
      yearLabel: `FY${year}`,
      priorYearLabel: `FY${year - 1}`,
      preparedOn: localToday(),
      exemption,
      policies: accountingPolicies({
        companyName: entity.name,
        gstRegistered: entity.gstRegistered !== false,
        hasAssets: figures.depreciation.rows.length > 0,
        investmentBoost: figures.depreciation.rows.some((r) => (r.asset.investmentBoost ?? 0) > 0),
        changed: inputs.policiesChanged,
      }),
      currentPl: figures.currentPl,
      priorPl: figures.priorPl,
      currentBs: figures.currentBs,
      priorBs: figures.priorBs,
      reconciliation: sheet.reconciliation,
      lossCarriedForward: sheet.lossCarriedForward,
      depreciation: figures.depreciation,
      shareholders: figures.shareholders,
      associates: associateRows(inputs),
      ir10: figures.ir10,
      money,
    });
  });
  const row = document.createElement("div");
  row.className = "page-actions";
  row.append(open);
  body.append(row);
}
