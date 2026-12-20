import { booksCurrency, booksMoney } from "../country.js";
import { employeeDetailsFields, employeeDetailsFile } from "./payroll-employee-details.js";
import { moduleOn } from "../modules.js";
import { redraw } from "../app.js";
import { childSupportFromNotices, employerDeductionsByMonth, nextPayPeriod, localToday, isCostType, isLiabilityType, payrollTaxYear } from "@nzosa/core";
import { itemsEditor } from "./payroll-items.js";
import type { DeductionNotice, LeaveTaken, PayDeduction, PayItem } from "@nzosa/core";
import { noticesEditor } from "./payroll-notices.js";
import { renderLeave } from "./payroll-leave.js";
import { renderPortalAccessSection } from "./payroll-portal-ui.js";
import { emailPayslip, employerName, openPayslips, payslipsFor } from "./payslips-ui.js";
import { openPaymentFile } from "./payment-file-ui.js";
import { payrollAccounts, reclassify, record, yearsChangedBy, yearsSaid } from "../books.js";
import { isPersistedGl } from "../posted-gl.js";
import { taxYearOf } from "../tax-year.js";
import { $, state } from "../state.js";
import { savePart, partChanged } from "../store.js";
import { askOnPage, download, escapeHtml, keepingFocus, note, noteBriefly, tellOnPage } from "../ui.js";
import { nzAccountDoubt } from "../nz-account.js";
import {
  accountEntityKey,
  buildPayRun,
  cleanIrdNumber,
  emptyEntityModel,
  formatIrdNumber,
  generatePaydayFilingCsv,
  paydayFilingDue,
  isValidIrdNumber,
  kiwiSaverBelowDefault,
  kiwiSaverDefaultRate,
  leaveBalance,
  ordinaryWeeklyPayOf,
  parseAmount,
  paydayFilingProblems,
  terminationLeavePayout,
} from "@nzosa/core";
import type {
  Account,
  Cents,
  Employee,
  ExtraPayKind,
  IsoDate,
  PayFrequency,
  PayLine,
  PayLineInput,
  TaxCode,
} from "@nzosa/core";
import type { PayrollData } from "../store.js";

/** Why a KiwiSaver deduction can be a cent under Xero's. */
const KIWISAVER_ROUNDING =
  "Inland Revenue's Payroll Calculations and Business Rules Specification truncates KiwiSaver " +
  "deductions to the cent, and this payroll follows it. Xero rounds, so its deduction can be a cent higher.";

/**
 * Payroll and payday filing.
 *
 * The figures are worked out in core, to Inland Revenue's payroll calculation
 * specification for the year of the payday, and tested against IR's own
 * casebook. This page takes the employees and the hours, keeps each pay run as
 * it was paid, makes the Employment Information file for myIR, and says where
 * the pay run posts in the books -- which it does by itself once the accounts
 * are chosen, the way depreciation does.
 */

type PayrollTab = "runs" | "employees" | "leave";

let activeTab: PayrollTab = "runs";
let editingEmployeeId: string | null = null; // null = closed, "" = new, id = editing
let creatingPayRun = false;
let expandedPayRunId: string | null = null;

// Pay run form state
let payRunDraft = {
  frequency: "weekly" as PayFrequency,
  periodStart: "",
  periodEnd: "",
  payDate: "",
  inputs: new Map<string, Omit<PayLineInput, "employeeId">>(),
};

/**
 * Annual leave paid out on leaving, by employee, from "Add termination leave
 * payout" in the draft. Saving the pay run records it as cashed up, so the
 * balance it paid is not owed (or paid) a second time.
 */
const paidOutOnLeaving = new Map<string, number>();
const LEAVING_NOTE = "Paid out on leaving, pay run";

const TAX_CODE_OPTIONS: Array<{ code: TaxCode; label: string }> = [
  { code: "M", label: "M - Primary employment (no student loan)" },
  { code: "M SL", label: "M SL - Primary employment with student loan" },
  { code: "ME", label: "ME - Primary with Independent Earner Tax Credit (IETC)" },
  { code: "ME SL", label: "ME SL - Primary with IETC & student loan" },
  { code: "SB", label: "SB - Secondary income under $15,600 (10.5%)" },
  { code: "SB SL", label: "SB SL - Secondary under $15,600 with student loan" },
  { code: "S", label: "S - Secondary income $15,601 - $53,500 (17.5%)" },
  { code: "S SL", label: "S SL - Secondary $15,601 - $53,500 with student loan" },
  { code: "SH", label: "SH - Secondary income $53,501 - $78,100 (30%)" },
  { code: "SH SL", label: "SH SL - Secondary $53,501 - $78,100 with student loan" },
  { code: "ST", label: "ST - Secondary income $78,101 - $180,000 (33%)" },
  { code: "ST SL", label: "ST SL - Secondary $78,101 - $180,000 with student loan" },
  { code: "SA", label: "SA - Secondary income over $180,000 (39%)" },
  { code: "SA SL", label: "SA SL - Secondary over $180,000 with student loan" },
  { code: "CAE", label: "CAE - Casual agricultural employee (17.5%)" },
  { code: "EDW", label: "EDW - Election day worker (17.5%)" },
  { code: "NSW", label: "NSW - Non-resident seasonal worker (10.5%)" },
  { code: "ND", label: "ND - No notification: no IR330 or no IRD number (45%)" },
  { code: "STC", label: "STC - Tailored tax code, rate from IR's certificate" },
  { code: "WT", label: "WT - Schedular payments to a contractor, elected rate" },
];

/** The payroll as last saved, so a change can be recorded against it. */
let committed: string | null = null;

function getPayroll(): PayrollData {
  if (!state.ledger.payroll) {
    state.ledger.payroll = { employerIrd: "", employees: [], payRuns: [] };
  }
  return state.ledger.payroll;
}

/**
 * Save the payroll. `stay` leaves the page as it is: a field of the employer's
 * own (IRD number, size, contact) redrew the whole page as it saved, and an
 * Add employee form half filled beside it came back empty.
 */
async function commitPayroll(payroll: PayrollData, what = "Payroll changed", stay = false): Promise<void> {
  const before = committed === null ? null : (JSON.parse(committed) as PayrollData);
  // Pay runs post to the accounts chosen here each time the books are worked
  // out, so choosing another moves every pay run already posted.
  if (what === "Payroll accounts chosen" && before !== null && !isPersistedGl(state.ledger)) {
    const thisYear = taxYearOf(localToday());
    const past = yearsChangedBy({ ...state.ledger, payroll }, { ...state.ledger, payroll: before }).filter((y) => y < thisYear);
    if (
      past.length > 0 &&
      !(await askOnPage(
        `This changes the figures for ${yearsSaid(past)}, not only this year: every pay run already posted moves to the accounts chosen. Save it?`,
      ))
    ) {
      state.ledger = { ...state.ledger, payroll: before };
      redraw("payroll");
      return;
    }
  }
  // A new object each time. The page changes the payroll in place, and a save
  // to the server skips a part that is the very object it last wrote, so a
  // change made in place was noted in History but never saved.
  payroll = { ...payroll };
  // In Immutable General Ledger books the pay runs that changed are posted by
  // the save itself (syncBankAndDocumentChangesToPosted), Undo included.
  state.ledger = { ...state.ledger, payroll };
  partChanged("payroll");
  state.persistent = await savePart(state.ledger, "payroll", "posted");
  await record("payroll", what, before, payroll);
  committed = JSON.stringify(payroll);
  // A pay run posts a journal, so what the books say has changed.
  reclassify();
  if (!stay) redraw("payroll");
}

/** The accounts a pay run posts to, and what to add when the chart has none. */
const PAYROLL_ACCOUNTS: {
  key: keyof NonNullable<PayrollData["accounts"]>;
  label: string;
  required: boolean;
  find: RegExp;
  make: { code: string; name: string; type: string };
}[] = [
  { key: "wages", label: "Wages and salaries (expense)", required: true, find: /^wages|salar/i, make: { code: "477", name: "Wages and Salaries", type: "Expense" } },
  { key: "kiwiSaverExpense", label: "KiwiSaver employer contributions (expense)", required: false, find: /kiwisaver.*(employer|contribution)|superannuation/i, make: { code: "478", name: "KiwiSaver Employer Contributions", type: "Expense" } },
  { key: "wagesPayable", label: "Wages payable (liability)", required: true, find: /wages.*payable|payroll.*clearing/i, make: { code: "804", name: "Wages Payable", type: "Current Liability" } },
  { key: "payePayable", label: "PAYE payable (liability)", required: true, find: /paye/i, make: { code: "825", name: "PAYE Payable", type: "Current Liability" } },
  { key: "kiwiSaverPayable", label: "KiwiSaver payable (liability)", required: false, find: /kiwisaver.*payable/i, make: { code: "826", name: "KiwiSaver Payable", type: "Current Liability" } },
];

/**
 * Whether an account could be the one for this payroll purpose: in use, with a
 * code, of the right kind, and named for it. The suggestion on the page and the
 * account "Add" picks use the same test, so they cannot point at different
 * accounts -- 804 Wages Payable offered for the wages expense, say.
 */
function suits(spec: (typeof PAYROLL_ACCOUNTS)[number], account: Account): boolean {
  return (
    account.inactive !== true &&
    account.code.trim() !== "" &&
    spec.find.test(account.name) &&
    (spec.make.type === "Expense" ? isCostType(account.type) : isLiabilityType(account.type))
  );
}

/** Add whichever payroll accounts are not chosen, for the entity that employs. */
async function addPayrollAccounts(payroll: PayrollData, entityId: string): Promise<void> {
  const chart = [...state.chart];
  const model = state.ledger.entities ?? emptyEntityModel();
  const assigned = { ...model.accounts };
  const accounts = { ...(payroll.accounts ?? {}) };
  const added: string[] = [];
  // The employer's own code suffix, as its other accounts have (477MS, say),
  // where these books give each entity one.
  const suffix = model.entities.find((e) => e.id === entityId)?.codeSuffix ?? "";
  const matched: string[] = [];
  const taken = new Set(Object.values(accounts).filter((c) => c !== ""));
  for (const spec of PAYROLL_ACCOUNTS) {
    if ((accounts[spec.key] ?? "") !== "") continue;
    // The chart's own account for it first -- the one this page suggests --
    // of the right kind and the employer's: 477 Wages and Salaries, 825 PAYE
    // Payable. Made new beside them, they came out as 479 and 826, a second
    // wages account and a second PAYE payable.
    const own = chart.find(
      (a) =>
        suits(spec, a) &&
        !taken.has(a.code) &&
        (entityId === "" || model.accounts[accountEntityKey(a)] === undefined || model.accounts[accountEntityKey(a)] === entityId) &&
        (suffix === "" || a.code.trim().endsWith(suffix)),
    );
    if (own !== undefined) {
      accounts[spec.key] = own.code;
      taken.add(own.code);
      matched.push(`${own.code} ${own.name}`);
      continue;
    }
    const used = new Set(chart.map((a) => a.code));
    let n = Number(spec.make.code);
    while (used.has(`${n}${suffix}`)) n += 1;
    const account: Account = {
      code: `${n}${suffix}`,
      name: spec.make.name,
      type: spec.make.type,
      taxCode: "No GST",
      description: "Added for payroll",
    };
    chart.push(account);
    if (entityId !== "") assigned[accountEntityKey(account)] = entityId;
    accounts[spec.key] = account.code;
    added.push(`${account.code} ${account.name}`);
  }
  if (added.length === 0 && matched.length === 0) return;
  if (added.length > 0) {
    state.chart = chart;
    state.ledger = { ...state.ledger, chart, entities: { ...model, accounts: assigned } };
    state.persistent = await savePart(state.ledger, "chart", "entities");
    await record("chart", `Payroll accounts added: ${added.join(", ")}`, null, added);
  }
  payroll.accounts = accounts;
  await commitPayroll(payroll, "Payroll accounts chosen");
}

/** Render employer IRD configuration bar at top. */
function renderEmployerBar(container: HTMLElement): void {
  const payroll = getPayroll();
  container.textContent = "";

  const bar = document.createElement("div");
  bar.className = "payroll-employer-bar";

  const label = document.createElement("label");
  label.className = "payroll-employer-label";
  label.innerHTML = "<strong>Employer IRD Number:</strong>";

  const input = document.createElement("input");
  input.type = "text";
  input.className = "payroll-ird-input";
  input.placeholder = "e.g. 12-345-678";
  input.value = payroll.employerIrd ? formatIrdNumber(payroll.employerIrd) : "";
  input.setAttribute("aria-label", "Employer IRD number");

  const feedback = document.createElement("span");
  feedback.className = "payroll-ird-feedback";

  const validate = () => {
    const raw = input.value.trim();
    if (!raw) {
      feedback.textContent = "Required for IRD Payday Filing (EI CSV)";
      feedback.className = "payroll-ird-feedback hint";
      return;
    }
    if (isValidIrdNumber(raw)) {
      feedback.textContent = "✓ Valid IRD number";
      feedback.className = "payroll-ird-feedback valid";
    } else {
      feedback.textContent = "⚠ Invalid IRD number (modulus-11 check failed)";
      feedback.className = "payroll-ird-feedback invalid";
    }
  };

  input.addEventListener("input", validate);
  input.addEventListener("change", async () => {
    const raw = input.value.trim();
    payroll.employerIrd = cleanIrdNumber(raw);
    await commitPayroll(payroll, "Payroll changed", true);
  });

  validate();

  // How each payday is filed, which sets how soon: two working days after
  // payday for a myIR upload (the file this page makes), ten on paper.
  const filingLabel = document.createElement("label");
  filingLabel.className = "payroll-employer-label";
  filingLabel.innerHTML = "<strong>Payday filing:</strong> ";
  const filing = document.createElement("select");
  filing.title =
    "Filed electronically (a myIR upload), employment information is due 2 working days after payday. " +
    "Only an employer with less than $50,000 of PAYE and ESCT a year may file on paper, within 10. " +
    "25 December to 15 January are not working days.";
  for (const [value, text] of [
    ["electronic", "In myIR: within 2 working days"],
    ["paper", "On paper: within 10 working days"],
  ] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = text;
    option.selected = (payroll.filing ?? "electronic") === value;
    filing.append(option);
  }
  filing.addEventListener("change", async () => {
    payroll.filing = filing.value === "paper" ? "paper" : "electronic";
    await commitPayroll(payroll, "Payroll changed", true);
  });
  filingLabel.append(filing);

  // How often deductions are paid to Inland Revenue: by size.
  const payingLabel = document.createElement("label");
  payingLabel.className = "payroll-employer-label";
  payingLabel.innerHTML = "<strong>Paying IRD:</strong> ";
  const paying = document.createElement("select");
  paying.title =
    "An employer with $500,000 or more of PAYE and ESCT a year (adding together companies in a group, or partners) pays twice a month; " +
    "any other, monthly on the 20th.";
  for (const [value, text] of [
    ["small", "Monthly (under $500,000 of PAYE and ESCT a year)"],
    ["large", "Twice a month ($500,000 or more)"],
  ] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = text;
    option.selected = (payroll.employerSize ?? "small") === value;
    paying.append(option);
  }
  paying.addEventListener("change", async () => {
    payroll.employerSize = paying.value === "large" ? "large" : "small";
    await commitPayroll(payroll, "Payroll changed", true);
  });
  payingLabel.append(paying);

  bar.append(label, input, feedback, filingLabel, payingLabel);
  container.append(bar);
  renderContact(container, payroll);
  renderAccounts(container, payroll);
}

/** Who IR should contact: the payday filing file will not go without it. */
function renderContact(container: HTMLElement, payroll: PayrollData): void {
  const row = document.createElement("div");
  row.className = "payroll-employer-bar";
  const box = (label: string, key: "name" | "phone" | "email", max: number): HTMLLabelElement => {
    const wrap = document.createElement("label");
    wrap.className = "payroll-employer-label";
    const input = document.createElement("input");
    input.type = key === "email" ? "email" : "text";
    input.value = payroll.contact?.[key] ?? "";
    input.maxLength = max;
    input.addEventListener("change", () => {
      const contact = payroll.contact ?? { name: "", phone: "", email: "" };
      payroll.contact = { ...contact, [key]: input.value.trim() };
      void commitPayroll(payroll, "Payroll contact changed", true);
    });
    wrap.append(`${label} `, input);
    return wrap;
  };
  row.append(box("Payroll contact", "name", 20), box("Phone", "phone", 12), box("Email", "email", 60));
  container.append(row);
}

/** Where pay runs post. Nothing posts until the three that must be there are chosen. */
/** The entity whose accounts the payroll lists offer; null until worked out. */
let payrollEntity: string | null = null;

function renderAccounts(container: HTMLElement, payroll: PayrollData): void {
  const details = document.createElement("details");
  details.className = "fold-section payroll-accounts";
  const ready = payrollAccounts() !== null;
  // Open until the accounts are chosen; then one line, so it does not push
  // each tab's own content down the page.
  details.open = !ready;
  const summary = document.createElement("summary");
  summary.textContent = ready
    ? "Pay runs post to the books. The accounts they use"
    : "Pay runs are not in the books yet: choose the accounts they post to";
  details.append(summary);

  const chosen = payroll.accounts ?? {};
  // The employing entity first, and each list then only its accounts of the
  // right kind: every account in every entity was offered -- sales, debtors,
  // a rental's tenant bonds -- for the wages expense.
  const model = state.ledger.entities ?? emptyEntityModel();
  const employers = model.entities.filter((e) => e.kind !== "personal");
  const ownerOf = (code: string): string | undefined => {
    const account = state.chart.find((a) => a.code === code);
    return account === undefined ? undefined : model.accounts[accountEntityKey(account)];
  };
  if (payrollEntity === null || !employers.some((e) => e.id === payrollEntity)) {
    const fromChosen = Object.values(chosen).map((c) => (c === undefined || c === "" ? undefined : ownerOf(c))).find((id) => id !== undefined);
    payrollEntity = fromChosen ?? employers[0]?.id ?? "";
  }
  const entity = document.createElement("select");
  entity.id = "payroll-entity";
  for (const e of employers) {
    const option = document.createElement("option");
    option.value = e.id;
    option.textContent = e.name;
    option.selected = e.id === payrollEntity;
    entity.append(option);
  }
  entity.addEventListener("change", () => {
    payrollEntity = entity.value;
    const host = details.parentElement;
    if (host !== null) {
      const next = document.createElement("div");
      renderAccounts(next, payroll);
      const fresh = next.firstElementChild;
      if (fresh instanceof HTMLDetailsElement) {
        fresh.open = true;
        details.replaceWith(fresh);
        fresh.querySelector<HTMLSelectElement>("#payroll-entity")?.focus();
      }
    }
  });
  if (employers.length > 1) {
    const field = document.createElement("div");
    field.className = "payroll-form-field";
    const label = document.createElement("label");
    label.htmlFor = entity.id;
    label.textContent = "Employing entity";
    field.append(label, entity);
    details.append(field);
  }
  const grid = document.createElement("div");
  grid.className = "payroll-form-grid";
  for (const spec of PAYROLL_ACCOUNTS) {
    const field = document.createElement("div");
    field.className = "payroll-form-field";
    const label = document.createElement("label");
    label.textContent = spec.required ? `${spec.label} *` : spec.label;
    const pick = document.createElement("select");
    // The label beside it is not tied to it: named, or read as "combo box".
    pick.setAttribute("aria-label", spec.label);
    const none = document.createElement("option");
    none.value = "";
    none.textContent = spec.required
      ? "Choose..."
      : spec.key === "kiwiSaverExpense"
        ? "None: use the wages account"
        : "None: use PAYE payable";
    pick.append(none);
    const rightKind = (a: Account): boolean => (spec.make.type === "Expense" ? isCostType(a.type) : isLiabilityType(a.type));
    const inEntity = (a: Account): boolean => {
      const owner = model.accounts[accountEntityKey(a)];
      return payrollEntity === "" || owner === undefined || owner === payrollEntity;
    };
    for (const account of state.chart.filter(
      (a) => a.code !== "" && (a.code === (chosen[spec.key] ?? "") || (a.inactive !== true && rightKind(a) && inEntity(a))),
    )) {
      const option = document.createElement("option");
      option.value = account.code;
      option.textContent = `${account.code} ${account.name}`;
      option.selected = account.code === (chosen[spec.key] ?? "");
      pick.append(option);
    }
    // A likely account, offered rather than chosen.
    if ((chosen[spec.key] ?? "") === "") {
      const guess = state.chart.find((a) => suits(spec, a) && inEntity(a));
      if (guess !== undefined) label.textContent += ` (perhaps ${guess.code} ${guess.name})`;
    }
    pick.addEventListener("change", () => {
      payroll.accounts = { ...(payroll.accounts ?? {}), [spec.key]: pick.value };
      void commitPayroll(payroll, "Payroll accounts chosen");
    });
    field.append(label, pick);
    grid.append(field);
  }
  details.append(grid);

  const missing = PAYROLL_ACCOUNTS.filter((spec) => (chosen[spec.key] ?? "") === "");
  if (missing.length > 0) {
    const row = document.createElement("div");
    row.className = "payroll-form-actions";
    const add = document.createElement("button");
    add.type = "button";
    // The chart's own account is used where it has one; only the rest are added.
    add.textContent = `Use or add the ${missing.length} not chosen`;
    add.addEventListener("click", () => {
      add.disabled = true;
      void addPayrollAccounts(payroll, entity.value);
    });
    row.append(add);
    details.append(row);
  }

  details.append(
    note(
      "Each pay run posts on its payday: gross pay and employer KiwiSaver as expenses, net pay " +
        "to wages payable, and deductions to the payables. Code the bank payment of net pay to " +
        "wages payable, and the Inland Revenue payment to PAYE payable (and KiwiSaver payable); " +
        "coding either to wages would count the wages twice.",
    ),
  );
  container.append(details);
}

/** Render employee add/edit form. */
function renderEmployeeEditor(container: HTMLElement): void {
  container.textContent = "";
  if (editingEmployeeId === null) return;

  const payroll = getPayroll();
  const existing =
    editingEmployeeId === ""
      ? undefined
      : payroll.employees.find((e) => e.id === editingEmployeeId);

  const card = document.createElement("div");
  card.className = "payroll-card payroll-editor-card";

  const title = document.createElement("h3");
  title.textContent = existing ? `Edit Employee: ${existing.name}` : "Add New Employee";
  card.append(title);

  const grid = document.createElement("div");
  grid.className = "payroll-form-grid";

  // Helper field
  const createField = (
    labelText: string,
    element: HTMLElement,
    hintText?: string,
    colSpan = 1,
  ): HTMLElement => {
    const field = document.createElement("div");
    field.className = `payroll-form-field${colSpan > 1 ? ` span-${colSpan}` : ""}`;
    const lbl = document.createElement("label");
    lbl.textContent = labelText;
    const control = element.matches("input, select, textarea")
      ? element
      : element.querySelector<HTMLElement>("input, select, textarea");
    if (control !== null) {
      if (control.id === "") control.id = `payroll-field-${++payrollFieldIds}`;
      lbl.htmlFor = control.id;
    }
    field.append(lbl, element);
    if (hintText) {
      const hint = document.createElement("small");
      hint.className = "field-hint";
      hint.textContent = hintText;
      field.append(hint);
    }
    return field;
  };

  // Name
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.placeholder = "Full Legal Name";
  nameInput.value = existing?.name ?? "";
  grid.append(createField("Employee Name *", nameInput, "As registered with Inland Revenue", 2));

  // IRD Number
  const irdInput = document.createElement("input");
  irdInput.type = "text";
  irdInput.placeholder = "e.g. 12-345-678";
  irdInput.value = existing?.irdNumber ? formatIrdNumber(existing.irdNumber) : "";
  const irdFeedback = document.createElement("div");
  irdFeedback.className = "payroll-ird-feedback";

  const checkIrd = () => {
    const val = irdInput.value.trim();
    if (!val) {
      irdFeedback.textContent = "None given yet: taxed at the no-notification rate (45%)";
      irdFeedback.className = "payroll-ird-feedback hint";
    } else if (isValidIrdNumber(val)) {
      irdFeedback.textContent = "✓ Valid NZ IRD number";
      irdFeedback.className = "payroll-ird-feedback valid";
    } else {
      irdFeedback.textContent = "⚠ Invalid IRD number";
      irdFeedback.className = "payroll-ird-feedback invalid";
    }
  };
  irdInput.addEventListener("input", checkIrd);
  checkIrd();

  const irdWrap = document.createElement("div");
  irdWrap.append(irdInput, irdFeedback);
  grid.append(createField("IRD Number", irdWrap, "Checked against IR's check digit"));

  // Tax Code
  const taxCodeSelect = document.createElement("select");
  for (const opt of TAX_CODE_OPTIONS) {
    const o = document.createElement("option");
    o.value = opt.code;
    o.textContent = opt.label;
    o.selected = existing?.taxCode === opt.code;
    taxCodeSelect.append(o);
  }
  grid.append(createField("Tax Code (IR330) *", taxCodeSelect, "From employee's IR330 declaration", 2));

  // The rate a WT payee elected on their IR330C, or the one on an STC certificate.
  const rateOfTax = document.createElement("input");
  rateOfTax.type = "number";
  rateOfTax.step = "0.5";
  rateOfTax.min = "0";
  rateOfTax.max = "100";
  rateOfTax.value = existing?.taxRate !== undefined ? String(Math.round(existing.taxRate * 1000) / 10) : "";
  const rateOfTaxField = createField(
    "Tax rate %",
    rateOfTax,
    "WT: the rate on their IR330C (45% if none). STC: the rate on IR's certificate, which already includes the ACC earners' levy.",
  );
  const syncRate = () => {
    rateOfTaxField.style.display = taxCodeSelect.value === "WT" || taxCodeSelect.value === "STC" ? "" : "none";
  };
  taxCodeSelect.addEventListener("change", syncRate);
  syncRate();
  grid.append(rateOfTaxField);

  // Student loan certificates and choices, and a higher rate for extra pays.
  const percentBox = (value: number | undefined): HTMLInputElement => {
    const box = document.createElement("input");
    box.type = "number";
    box.step = "0.5";
    box.min = "0";
    box.max = "100";
    box.value = value !== undefined ? String(Math.round(value * 1000) / 10) : "";
    return box;
  };
  const sdr = percentBox(existing?.studentLoanRate);
  const slcir = percentBox(existing?.slcirRate);
  const slcirTotal = document.createElement("input");
  slcirTotal.type = "text";
  slcirTotal.placeholder = "0.00";
  slcirTotal.value = existing?.slcirTotal ? (existing.slcirTotal / 100).toFixed(2) : "";
  const slcirFrom = document.createElement("input");
  slcirFrom.type = "date";
  slcirFrom.value = existing?.slcirFrom ?? "";
  const slbor = document.createElement("input");
  slbor.type = "text";
  slbor.placeholder = "0.00";
  slbor.value = existing?.slborAmount ? (existing.slborAmount / 100).toFixed(2) : "";
  const electedRate = document.createElement("select");
  for (const [value, caption] of [
    ["", "The rate its pay falls in"],
    ["0.175", "17.5%"],
    ["0.3", "30%"],
    ["0.33", "33%"],
    ["0.39", "39%"],
  ] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = caption;
    option.selected = String(existing?.extraPayRate ?? "") === value;
    electedRate.append(option);
  }
  grid.append(
    createField("Student loan special rate %", sdr, "From an SDR certificate; empty for the standard 12%, 0 for an exemption"),
    createField("Commissioner deductions %", slcir, "If IR has asked for extra (SLCIR), at most 5%"),
    createField("Commissioner deductions in all", slcirTotal, "The total on IR's notice; they stop once it is taken"),
    createField("Commissioner deductions from", slcirFrom, "The notice's start date"),
    createField("Voluntary extra student loan", slbor, "An amount each pay (SLBOR)"),
    createField("Extra pays taxed at", electedRate, "An employee can choose a higher rate for bonuses"),
  );

  // Pay Frequency
  const freqSelect = document.createElement("select");
  for (const f of ["weekly", "fortnightly", "four-weekly", "monthly"] as const) {
    const o = document.createElement("option");
    o.value = f;
    o.textContent = f.charAt(0).toUpperCase() + f.slice(1);
    o.selected = (existing?.payFrequency ?? "fortnightly") === f;
    freqSelect.append(o);
  }
  grid.append(createField("Pay Frequency *", freqSelect));

  // Remuneration Type (Hourly vs Salary)
  const isSalary = existing?.annualSalary !== undefined && existing.annualSalary > 0;
  const payTypeSelect = document.createElement("select");
  const optHourly = document.createElement("option");
  optHourly.value = "hourly";
  optHourly.textContent = "Hourly Wage";
  optHourly.selected = !isSalary;
  const optSalary = document.createElement("option");
  optSalary.value = "salary";
  optSalary.textContent = "Annual Salary";
  optSalary.selected = isSalary;
  payTypeSelect.append(optHourly, optSalary);

  // Hourly Rate & Hours
  const rateInput = document.createElement("input");
  rateInput.type = "text";
  rateInput.placeholder = "e.g. 35.00";
  rateInput.value = existing?.hourlyRate ? (existing.hourlyRate / 100).toFixed(2) : "30.00";

  const hoursInput = document.createElement("input");
  hoursInput.type = "number";
  hoursInput.step = "0.5";
  hoursInput.placeholder = "e.g. 40";
  // A full-time week of 40 hours, in the pay period chosen: 40 for a new
  // fortnightly employee paid half of a full-timer's fortnight.
  const hoursFor = (frequency: string): number =>
    frequency === "weekly" ? 40 : frequency === "fortnightly" ? 80 : frequency === "four-weekly" ? 160 : 173.33;
  hoursInput.value = String(existing?.standardHours ?? hoursFor(freqSelect.value));
  let hoursTouched = existing?.standardHours !== undefined;
  hoursInput.addEventListener("input", () => {
    hoursTouched = true;
  });
  freqSelect.addEventListener("change", () => {
    if (!hoursTouched) hoursInput.value = String(hoursFor(freqSelect.value));
  });

  // Annual Salary
  const salaryInput = document.createElement("input");
  salaryInput.type = "text";
  salaryInput.placeholder = "e.g. 75000.00";
  salaryInput.value = existing?.annualSalary ? (existing.annualSalary / 100).toFixed(2) : "65000.00";

  const rateFieldWrap = createField("Hourly Rate ($/hr)", rateInput);
  const hoursFieldWrap = createField("Standard Hours per Period", hoursInput);
  const salaryFieldWrap = createField("Annual Salary ($)", salaryInput);

  const syncPayType = () => {
    const type = payTypeSelect.value;
    if (type === "hourly") {
      rateFieldWrap.style.display = "";
      hoursFieldWrap.style.display = "";
      salaryFieldWrap.style.display = "none";
    } else {
      rateFieldWrap.style.display = "none";
      hoursFieldWrap.style.display = "none";
      salaryFieldWrap.style.display = "";
    }
  };
  payTypeSelect.addEventListener("change", syncPayType);
  syncPayType();

  grid.append(createField("Pay Structure", payTypeSelect), rateFieldWrap, hoursFieldWrap, salaryFieldWrap);

  // KiwiSaver Employee Rate
  // 3.5% is the default from 1 April 2026; 3% only with IR's approval of a
  // temporary rate reduction.
  const defaultRate = kiwiSaverDefaultRate(localToday());
  const ksSelect = document.createElement("select");
  const ksRates = [
    { rate: 0, label: "0% (not a member, or on a savings suspension)" },
    { rate: 0.03, label: "3% (only with an approved rate reduction)" },
    { rate: 0.035, label: "3.5% (the default from 1 April 2026)" },
    { rate: 0.04, label: "4%" },
    { rate: 0.06, label: "6%" },
    { rate: 0.08, label: "8%" },
    { rate: 0.1, label: "10%" },
  ];
  for (const k of ksRates) {
    const o = document.createElement("option");
    o.value = String(k.rate);
    o.textContent = k.label;
    o.selected = (existing?.kiwiSaverRate ?? defaultRate) === k.rate;
    ksSelect.append(o);
  }
  grid.append(createField("KiwiSaver Employee Deduction", ksSelect));

  // KiwiSaver Employer Rate
  const ksEmployerSelect = document.createElement("select");
  const ksEmployerRates = [
    { rate: 0.035, label: "3.5% (the compulsory rate from 1 April 2026)" },
    { rate: 0.03, label: "3% (the employee has an approved rate reduction)" },
    { rate: 0, label: "0% (not a member)" },
    { rate: 0.04, label: "4%" },
    { rate: 0.06, label: "6%" },
  ];
  for (const k of ksEmployerRates) {
    const o = document.createElement("option");
    o.value = String(k.rate);
    o.textContent = k.label;
    o.selected = (existing?.kiwiSaverEmployerRate ?? defaultRate) === k.rate;
    ksEmployerSelect.append(o);
  }
  grid.append(createField("KiwiSaver Employer Contribution", ksEmployerSelect));

  // Auto-sync employer KS when employee KS changes
  ksSelect.addEventListener("change", () => {
    const rate = Number(ksSelect.value);
    if (rate === 0) ksEmployerSelect.value = "0";
    else if (rate === 0.03) ksEmployerSelect.value = "0.03";
    else if (Number(ksEmployerSelect.value) <= 0.035) ksEmployerSelect.value = String(defaultRate);
  });

  // ESCT Rate
  const esctSelect = document.createElement("select");
  // The bands from 1 April 2025, on last year's pay plus the employer's gross
  // contributions (or an estimate of this year's for somebody new).
  const esctTiers = [
    { rate: 0, label: "Work it out (the amount below, else last year's pay, else an estimate)" },
    { rate: 0.105, label: "10.5% (up to $18,720)" },
    { rate: 0.175, label: "17.5% ($18,721 to $64,200)" },
    { rate: 0.3, label: "30% ($64,201 to $93,720)" },
    { rate: 0.33, label: "33% ($93,721 to $216,000)" },
    { rate: 0.39, label: "39% (over $216,000)" },
  ];
  for (const t of esctTiers) {
    const o = document.createElement("option");
    o.value = String(t.rate);
    o.textContent = t.label;
    o.selected = (existing?.esctRate ?? 0) === t.rate;
    esctSelect.append(o);
  }
  grid.append(
    createField(
      "ESCT Rate",
      esctSelect,
      "Set each April from last year's pay plus the employer's KiwiSaver contributions",
    ),
  );
  // The threshold amount, for when these books do not hold last year's pay:
  // somebody who came over from another payroll, or an estimate for somebody new.
  const esctThreshold = document.createElement("input");
  esctThreshold.type = "text";
  esctThreshold.inputMode = "decimal";
  esctThreshold.placeholder = "e.g. 62,000.00";
  // The amount is a year's: one typed for an earlier year no longer counts.
  const thresholdYear = payrollTaxYear(localToday());
  const thresholdHeld =
    existing?.esctThreshold !== undefined && existing.esctThresholdYear === thresholdYear ? existing.esctThreshold : undefined;
  esctThreshold.value = thresholdHeld !== undefined ? (thresholdHeld / 100).toFixed(2) : "";
  grid.append(
    createField(
      "ESCT threshold amount",
      esctThreshold,
      `For the tax year to 31 March ${thresholdYear}. Last tax year's pay plus the employer's gross KiwiSaver contributions, for somebody employed all of last year whose pay these books do not hold; or this year's estimate for somebody new. ` +
        "Leave empty to use last year's pay here, or else an estimate from their first pay this year: what they will earn from their start date (or 1 April) to 31 March. The rate then stays for the year.",
    ),
  );

  // Employer contributions are compulsory from 16 (18 before 1 April 2026) to 64.
  const voluntary = document.createElement("input");
  voluntary.type = "checkbox";
  voluntary.checked = existing?.kiwiSaverEmployerVoluntary === true;
  grid.append(
    createField(
      "Keep contributing outside 16–64",
      voluntary,
      "The employer's KiwiSaver contribution is compulsory for members aged 16 to 64 (18 to 64 before 1 April 2026). With a date of birth recorded, none is paid outside those ages unless this is ticked: it is then voluntary.",
    ),
  );

  // Section RD 68: the employer's contribution paid as salary instead.
  const asSalary = document.createElement("select");
  for (const [value, caption] of [
    ["", "Employer's cost, taxed by ESCT (usual)"],
    ["gross", "Paid as salary under PAYE: full contribution to the fund"],
    ["net", "Paid as salary under PAYE: tax on it taken out of it"],
  ] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = caption;
    option.selected = (existing?.employerKiwiSaverAsSalary ?? "") === value;
    asSalary.append(option);
  }
  grid.append(
    createField(
      "Employer KiwiSaver",
      asSalary,
      "Only where the employment agreement pays the contribution as part of salary. It is then " +
        "added to pay and taxed by PAYE, with no ESCT, and sent to the fund out of pay.",
      2,
    ),
  );

  // Bank Account
  const bankInput = document.createElement("input");
  bankInput.type = "text";
  bankInput.placeholder = "XX-XXXX-XXXXXXX-XX";
  bankInput.value = existing?.bankAccount ?? "";
  grid.append(createField("Bank Account Number", bankInput, "For direct credit payments"));

  // Start Date
  const startInput = document.createElement("input");
  startInput.type = "date";
  startInput.value = existing?.startDate ?? "";
  grid.append(createField("Start Date", startInput, "Optional"));

  // Finish Date
  const finishInput = document.createElement("input");
  finishInput.type = "date";
  finishInput.value = existing?.finishDate ?? "";
  grid.append(createField("Finish Date", finishInput, "Leave blank if currently employed"));

  card.append(grid);

  // What IR's Employee Details file needs for a new or leaving employee.
  const detailsUi = employeeDetailsFields(existing);
  card.append(detailsUi.box);

  // The pay template: allowances, reimbursements and deductions every pay
  // carries unless a pay run changes them.
  let templateAllowances = (existing?.allowances ?? []) as PayItem[];
  let templateReimbursements = (existing?.reimbursements ?? []) as PayItem[];
  let templateDeductions = (existing?.deductions ?? []) as PayDeduction[];
  const template = document.createElement("div");
  template.className = "payroll-template";
  const templateTitle = document.createElement("h4");
  templateTitle.textContent = "Pay template";
  template.append(
    templateTitle,
    itemsEditor("allowance", templateAllowances, (items) => {
      templateAllowances = items as PayItem[];
    }),
    itemsEditor("reimbursement", templateReimbursements, (items) => {
      templateReimbursements = items as PayItem[];
    }),
    itemsEditor("deduction", templateDeductions, (items) => {
      templateDeductions = items as PayDeduction[];
    }),
  );
  card.append(template);
  let notices = (existing?.notices ?? []) as DeductionNotice[];
  card.append(
    noticesEditor(notices, (list) => {
      notices = list;
    }),
  );

  // Error message container
  const errorMsg = document.createElement("p");
  errorMsg.className = "payroll-form-error";
  errorMsg.setAttribute("role", "alert");
  errorMsg.hidden = true;
  card.append(errorMsg);

  // Action buttons
  const actions = document.createElement("div");
  actions.className = "payroll-form-actions";

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "primary";
  saveBtn.textContent = existing ? "Save Changes" : "Create Employee";

  saveBtn.addEventListener("click", async () => {
    const name = nameInput.value.trim();
    const ird = cleanIrdNumber(irdInput.value.trim());

    if (!name) {
      errorMsg.textContent = "Enter the employee's full name.";
      errorMsg.hidden = false;
      return;
    }
    if (ird !== "" && !isValidIrdNumber(ird)) {
      errorMsg.textContent = "Fix the IRD number to save: it does not pass IR's check digit. Leave it empty if they have not given one.";
      errorMsg.hidden = false;
      irdInput.focus();
      return;
    }
    const taxRate =
      taxCodeSelect.value === "WT" || taxCodeSelect.value === "STC"
        ? rateOfTax.value.trim() === ""
          ? undefined
          : Number(rateOfTax.value) / 100
        : undefined;
    if (taxCodeSelect.value === "STC" && (taxRate === undefined || !Number.isFinite(taxRate))) {
      errorMsg.textContent = "A tailored tax code needs the rate from IR's certificate.";
      errorMsg.hidden = false;
      return;
    }

    const payType = payTypeSelect.value;
    const hourlyRate = payType === "hourly" ? (parseAmount(rateInput.value.trim(), booksCurrency()) ?? undefined) : undefined;
    const annualSalary = payType === "salary" ? (parseAmount(salaryInput.value.trim(), booksCurrency()) ?? undefined) : undefined;
    const standardHours = payType === "hourly" ? Number(hoursInput.value) || 40 : undefined;

    // Wages paid into a mistyped account go to nobody's, or somebody else's.
    const doubt = nzAccountDoubt(bankInput.value);
    if (doubt !== null && !(await askOnPage(`${doubt}\n\nSave it as it is?`, "Save it"))) return;

    const empId = existing?.id ?? `emp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const emp: Employee = {
      id: empId,
      name,
      irdNumber: ird,
      taxCode: taxCodeSelect.value as TaxCode,
      payFrequency: freqSelect.value as PayFrequency,
      hourlyRate,
      annualSalary,
      standardHours,
      kiwiSaverRate: Number(ksSelect.value),
      kiwiSaverEmployerRate: Number(ksEmployerSelect.value),
      esctRate: Number(esctSelect.value),
      ...(esctThreshold.value.trim() !== "" && (parseAmount(esctThreshold.value.trim(), booksCurrency()) ?? 0) > 0
        ? { esctThreshold: parseAmount(esctThreshold.value.trim(), booksCurrency()) ?? 0, esctThresholdYear: thresholdYear }
        : {}),
      ...(voluntary.checked ? { kiwiSaverEmployerVoluntary: true } : {}),
      ...(taxRate !== undefined ? { taxRate } : {}),
      ...(sdr.value.trim() !== "" ? { studentLoanRate: Number(sdr.value) / 100 } : {}),
      ...(slcir.value.trim() !== "" && Number(slcir.value) > 0 ? { slcirRate: Math.min(5, Number(slcir.value)) / 100 } : {}),
      ...(slcirTotal.value.trim() !== "" && (parseAmount(slcirTotal.value.trim(), booksCurrency()) ?? 0) > 0
        ? { slcirTotal: parseAmount(slcirTotal.value.trim(), booksCurrency()) ?? 0 }
        : {}),
      ...(/^\d{4}-\d{2}-\d{2}$/.test(slcirFrom.value) ? { slcirFrom: slcirFrom.value } : {}),
      ...(slbor.value.trim() !== "" ? { slborAmount: parseAmount(slbor.value.trim(), booksCurrency()) ?? 0 } : {}),
      ...(electedRate.value !== "" ? { extraPayRate: Number(electedRate.value) } : {}),
      ...(asSalary.value !== "" ? { employerKiwiSaverAsSalary: asSalary.value as "gross" | "net" } : {}),
      bankAccount: bankInput.value.trim(),
      startDate: (startInput.value || undefined) as IsoDate | undefined,
      finishDate: (finishInput.value || undefined) as IsoDate | undefined,
      ...(templateAllowances.length > 0 ? { allowances: templateAllowances } : {}),
      ...(templateReimbursements.length > 0 ? { reimbursements: templateReimbursements } : {}),
      ...(templateDeductions.length > 0 ? { deductions: templateDeductions } : {}),
      ...(notices.length > 0 ? { notices } : {}),
      ...(detailsUi.read() !== undefined ? { details: detailsUi.read() } : {}),
    };

    const updated = existing
      ? payroll.employees.map((e) => (e.id === empId ? emp : e))
      : [...payroll.employees, emp];

    payroll.employees = updated;
    editingEmployeeId = null;
    await commitPayroll(payroll, existing ? `${name}: employee details changed` : `${name}: employee added`);
  });

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", () => {
    editingEmployeeId = null;
    renderEmployeeEditor(container);
  });

  actions.append(saveBtn, cancelBtn);
  card.append(actions);

  container.append(card);
}

/** Render employee list table. */
function renderEmployeesTable(container: HTMLElement): void {
  const payroll = getPayroll();
  container.textContent = "";

  if (payroll.employees.length === 0) {
    const empty = document.createElement("div");
    empty.className = "payroll-empty";
    empty.innerHTML = `
      <p>No employees set up yet.</p>
      <p>Add your employees with their IRD number, tax code, and KiwiSaver details to run payroll.</p>
    `;
    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "primary";
    addBtn.textContent = "+ Add Employee";
    addBtn.addEventListener("click", () => {
      editingEmployeeId = "";
      renderEmployeeEditor($("payroll-editor"));
    });
    empty.append(addBtn);
    container.append(empty);
    renderPortalAccessSection(container, payroll);
    return;
  }

  const tableWrap = document.createElement("div");
  tableWrap.className = "table-scroll";

  const table = document.createElement("table");
  table.className = "payroll-table";

  table.innerHTML = `
    <thead>
      <tr>
        <th>Employee Name</th>
        <th>IRD Number</th>
        <th>Tax Code</th>
        <th>Pay Frequency</th>
        <th>Remuneration</th>
        <th>KiwiSaver</th>
        <th>Bank Account</th>
        <th>Status</th>
        <th style="text-align: right;">Actions</th>
      </tr>
    </thead>
  `;

  const tbody = document.createElement("tbody");
  for (const emp of payroll.employees) {
    const tr = document.createElement("tr");

    const rateText = emp.annualSalary
      ? `${booksMoney(emp.annualSalary)}/yr`
      : emp.hourlyRate
        ? `${booksMoney(emp.hourlyRate)}/hr (${emp.standardHours ?? 40}h)`
        : "--";

    const percent = (rate: number): string => `${Math.round(rate * 1000) / 10}%`;
    const ksText = emp.kiwiSaverRate > 0
      ? `${percent(emp.kiwiSaverRate)} (employer ${percent(emp.kiwiSaverEmployerRate)})`
      : "Not a member";

    const isFinished = emp.finishDate && emp.finishDate <= localToday();
    const statusBadge = isFinished
      ? '<span class="payroll-badge finished">Finished</span>'
      : '<span class="payroll-badge active">Active</span>';

    tr.innerHTML = `
      <td><strong>${escapeHtml(emp.name)}</strong></td>
      <td><code>${emp.irdNumber ? escapeHtml(formatIrdNumber(emp.irdNumber)) : "none (ND)"}</code></td>
      <td><span class="payroll-tax-badge">${escapeHtml(emp.taxCode)}</span></td>
      <td style="text-transform: capitalize;">${escapeHtml(emp.payFrequency)}</td>
      <td>${rateText}</td>
      <td>${ksText}</td>
      <td><code>${escapeHtml(emp.bankAccount || "--")}</code></td>
      <td>${statusBadge}</td>
      <td style="text-align: right; white-space: nowrap;">
        <button type="button" class="small edit-emp" title="Edit employee">Edit</button>
        <button type="button" class="small remove del-emp" title="Delete employee">Delete</button>
      </td>
    `;

    tr.querySelector(".edit-emp")?.addEventListener("click", () => {
      editingEmployeeId = emp.id;
      renderEmployeeEditor($("payroll-editor"));
      $("payroll-editor").scrollIntoView({ behavior: "smooth" });
    });

    tr.querySelector(".del-emp")?.addEventListener("click", async () => {
      if (await askOnPage(`Remove employee "${emp.name}"?`)) {
        payroll.employees = payroll.employees.filter((e) => e.id !== emp.id);
        await commitPayroll(payroll, `${emp.name}: employee removed`);
      }
    });

    tbody.append(tr);
  }

  table.append(tbody);
  tableWrap.append(table);
  container.append(tableWrap);
  renderPortalAccessSection(container, payroll);
}

/** Rows open for extras, by employee. */
const extrasOpen = new Set<string>();

/**
 * The less common parts of one employee's pay: an extra pay, payroll giving,
 * a share scheme benefit, corrections to an earlier pay -- and what the
 * figures say about them.
 */
function extrasRow(employeeId: string, line: PayLine, refresh: () => void): HTMLTableRowElement {
  const tr = document.createElement("tr");
  tr.className = "payroll-extras-row";
  const td = document.createElement("td");
  td.colSpan = 9;
  tr.append(td);
  const held = payRunDraft.inputs.get(employeeId) ?? {};
  const set = (patch: Partial<Omit<PayLineInput, "employeeId">>): void => {
    payRunDraft.inputs.set(employeeId, { ...(payRunDraft.inputs.get(employeeId) ?? {}), ...patch });
    refresh();
  };

  const said: string[] = [];
  if (line.extraPay) {
    said.push(`Extra pay ${booksMoney(line.extraPay)} included in gross${line.lumpSumLowRate ? ", taxed at the lowest rate (flagged on the EI)" : ""}.`);
  }
  if (line.childSupportCode === "P") said.push("Child support cut to protect 60% of net pay (code P on the EI).");
  if (line.donationCredit) said.push(`Payroll giving credit ${booksMoney(line.donationCredit)} comes off what IR is paid.`);
  if (line.slcir || line.slbor) said.push(`Extra student loan: ${booksMoney((line.slcir ?? 0) + (line.slbor ?? 0))}.`);
  for (const a of line.allowances ?? []) said.push(`${a.name} ${booksMoney(a.amount)} in gross.`);
  for (const r of line.reimbursements ?? []) said.push(`${r.name} ${booksMoney(r.amount)} reimbursed.`);
  for (const d of line.deductions ?? []) said.push(`${d.name} ${booksMoney(d.amount)} deducted.`);

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "small";
  const open = extrasOpen.has(employeeId);
  toggle.textContent = open ? "Hide extras" : "Extras: allowances, reimbursements, deductions, bonus, corrections\u2026";
  toggle.addEventListener("click", () => {
    if (open) extrasOpen.delete(employeeId);
    else extrasOpen.add(employeeId);
    refresh();
  });
  td.append(toggle);
  if (said.length > 0) {
    const small = document.createElement("small");
    small.textContent = ` ${said.join(" ")}`;
    td.append(small);
  }
  if (!open) return tr;

  const money = (label: string, value: Cents | undefined, onSet: (c: Cents | undefined) => void): HTMLLabelElement => {
    const wrap = document.createElement("label");
    wrap.className = "year-end-field";
    const box = document.createElement("input");
    box.type = "text";
    box.className = "payroll-tiny-input";
    box.placeholder = "0.00";
    box.value = value ? (value / 100).toFixed(2) : "";
    box.addEventListener("change", () => onSet(parseAmount(box.value.trim(), booksCurrency()) ?? undefined));
    wrap.append(`${label} `, box);
    return wrap;
  };
  const kind = document.createElement("select");
  for (const [value, caption] of [
    ["bonus", "Bonus or other lump sum"],
    ["termination", "Paid on leaving (e.g. final holiday pay)"],
    ["redundancy", "Redundancy or retiring payment"],
  ] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = caption;
    option.selected = (held.extraPayKind ?? "bonus") === value;
    kind.append(option);
  }
  kind.addEventListener("change", () => set({ extraPayKind: kind.value as ExtraPayKind }));
  const kindWrap = document.createElement("label");
  kindWrap.className = "year-end-field";
  kindWrap.append("Kind ", kind);

  // This pay's items, starting from the employee's template.
  const employee = getPayroll().employees.find((e) => e.id === employeeId);
  const items = document.createElement("div");
  items.append(
    itemsEditor("allowance", held.allowances ?? employee?.allowances ?? [], (list) => set({ allowances: list as PayItem[] })),
    itemsEditor("reimbursement", held.reimbursements ?? employee?.reimbursements ?? [], (list) => set({ reimbursements: list as PayItem[] })),
    itemsEditor("deduction", held.deductions ?? employee?.deductions ?? [], (list) => set({ deductions: list as PayDeduction[] })),
  );
  const count = (label: string, value: number | undefined, title: string, onSet: (n: number | undefined) => void): HTMLLabelElement => {
    const wrap = document.createElement("label");
    wrap.className = "year-end-field";
    const box = document.createElement("input");
    box.type = "number";
    box.step = "0.5";
    box.min = "0";
    box.className = "payroll-tiny-input";
    box.title = title;
    box.value = value === undefined ? "" : String(value);
    box.addEventListener("change", () => onSet(box.value.trim() === "" ? undefined : Number(box.value)));
    wrap.append(`${label} `, box);
    return wrap;
  };
  items.append(
    count("Days paid", held.daysPaid, "Days paid in the period, for average daily pay", (n) => set({ daysPaid: n })),
    count("Complete weeks of unpaid leave", held.unpaidWeeks, "Whole weeks of unpaid leave in the period", (n) => set({ unpaidWeeks: n })),
  );
  td.append(items);

  const termBtn = document.createElement("button");
  termBtn.type = "button";
  termBtn.className = "small";
  termBtn.textContent = "Add termination leave payout";
  termBtn.title = "Calculate entitled annual leave + 8% accrued holiday pay and fill Extra pay as a termination payment";
  termBtn.addEventListener("click", () => {
    if (employee === undefined || !employee.startDate) {
      void tellOnPage("Set the employee's start date first so their leave balance can be calculated.");
      return;
    }
    const payroll = getPayroll();
    const pays: { date: IsoDate; gross: Cents }[] = [];
    for (const run of payroll.payRuns) {
      for (const l of run.lines) {
        if (l.employeeId === employee.id && l.withholding !== true) pays.push({ date: run.payDate, gross: l.gross });
      }
    }
    const settings = (payroll.leaveSettings ?? []).find((s) => s.employeeId === employee.id);
    const taken = payroll.leave ?? [];
    const bal = leaveBalance({
      employeeId: employee.id,
      startDate: employee.startDate as IsoDate,
      asAt: (payRunDraft.payDate || localToday()) as IsoDate,
      ...(settings !== undefined ? { settings } : {}),
      pays,
      taken,
      ordinaryWeeklyPay: ordinaryWeeklyPayOf(employee),
    });
    // One extra pay a line: a bonus already there is not written over.
    if ((held.extraPay ?? 0) !== 0 && (held.extraPayKind ?? "bonus") !== "termination") {
      void tellOnPage("This pay already has an extra pay that is not a termination payment. Pay it in its own pay run, or clear it first.");
      return;
    }
    // The final period's own pay counts towards the 8% (it is not in a saved
    // pay run yet), but not a termination payout already filled in here.
    const finalPeriodGross = (line.gross - (line.extraPay ?? 0)) as Cents;
    const payout = terminationLeavePayout(bal, { finalPeriodGross });
    if (payout === null) {
      void tellOnPage("No unpaid annual leave or 8% holiday pay is owing for this employee (or they are pay-as-you-go).");
      return;
    }
    const daysPerWeek = settings?.daysPerWeek && settings.daysPerWeek > 0 ? settings.daysPerWeek : 5;
    paidOutOnLeaving.set(employee.id, Math.max(0, bal.annualWeeks) * daysPerWeek);
    set({ extraPay: payout.gross, extraPayKind: payout.extraPayKind });
    noteBriefly(`${payout.description}: ${booksMoney(payout.gross)}`);
  });

  const box = document.createElement("div");
  box.append(
    money("Extra pay", held.extraPay, (c) => set({ extraPay: c })),
    kindWrap,
    termBtn,
    money("Payroll giving donation", held.payrollDonation, (c) => set({ payrollDonation: c })),
    money("Share scheme benefit", held.ess, (c) => set({ ess: c })),
    money("Earlier pay: gross correction", held.priorGross, (c) => set({ priorGross: c })),
    money("PAYE correction", held.priorPaye, (c) => set({ priorPaye: c })),
    note(
      "Extra pays are taxed on annualised pay: the last four weeks × 13 for a bonus, the last " +
        "two pay periods for one paid on leaving. Redundancy has no ACC levy or KiwiSaver. Share " +
        "scheme benefits are reported only, with no PAYE withheld.",
    ),
  );
  td.append(box);
  return tr;
}

/** Render Pay Run Creation Form with Live Calculations. */
function renderPayRunCreator(container: HTMLElement): void {
  container.textContent = "";
  if (!creatingPayRun) return;

  const payroll = getPayroll();
  if (payroll.employees.length === 0) {
    void tellOnPage("Add at least one employee before running payroll.");
    creatingPayRun = false;
    return;
  }

  const card = document.createElement("div");
  card.className = "payroll-card payroll-run-creator";

  const head = document.createElement("div");
  head.className = "payroll-creator-head";
  head.innerHTML = "<h3>New Pay Run &amp; Payday Filing</h3>";
  card.append(head);
  // Said when the pay run opens, not only at Save after it is all worked out.
  if (!isValidIrdNumber(payroll.employerIrd ?? "")) {
    const warn = document.createElement("p");
    warn.className = "payroll-form-error";
    warn.setAttribute("role", "alert");
    warn.textContent = "The employer IRD number at the top of the page is still to enter: the pay run cannot be saved without it.";
    card.append(warn);
  }

  // Default dates: the period after the last pay run, paid as it was --
  // the next pay period, as a payroll's pay frequencies give it.
  const last = [...payroll.payRuns].sort((a, b) => b.periodEnd.localeCompare(a.periodEnd))[0];
  const frequencies = payroll.employees.map((e) => e.payFrequency);
  const usual =
    (["weekly", "fortnightly", "four-weekly", "monthly"] as const)
      .map((f) => [f, frequencies.filter((x) => x === f).length] as const)
      .sort((a, b) => b[1] - a[1])[0]?.[0] ?? "weekly";
  if (last !== undefined && !payRunDraft.payDate) {
    const next = nextPayPeriod(last, usual);
    payRunDraft.periodStart = next.periodStart;
    payRunDraft.periodEnd = next.periodEnd;
    payRunDraft.payDate = next.payDate;
  }
  const today = localToday() as IsoDate;
  if (!payRunDraft.payDate) payRunDraft.payDate = today;
  if (!payRunDraft.periodEnd) payRunDraft.periodEnd = today;
  if (!payRunDraft.periodStart) {
    // The first pay run: one pay period of the usual frequency, ending today.
    // Worked as the period after one that ended the period before, so a
    // weekly payroll starts six days back and a monthly one a month back.
    const days = { weekly: 7, fortnightly: 14, "four-weekly": 28, monthly: 0 }[usual];
    const back = (n: number): IsoDate =>
      new Date(Date.parse(`${today}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10) as IsoDate;
    if (usual === "monthly") {
      const [y, m, d] = today.split("-").map(Number) as [number, number, number];
      const prior = new Date(Date.UTC(y, m - 2, Math.min(d, new Date(Date.UTC(y, m - 1, 0)).getUTCDate())));
      payRunDraft.periodStart = new Date(prior.getTime() + 86_400_000).toISOString().slice(0, 10);
    } else {
      payRunDraft.periodStart = back(days - 1);
    }
  }

  // Header controls
  const controls = document.createElement("div");
  controls.className = "payroll-run-controls";

  const startWrap = document.createElement("label");
  startWrap.innerHTML = "<span>Period Start:</span>";
  const startInput = document.createElement("input");
  startInput.type = "date";
  startInput.value = payRunDraft.periodStart;
  startInput.addEventListener("change", () => {
    payRunDraft.periodStart = startInput.value;
    recalculateAndRenderRows();
  });
  startWrap.append(startInput);

  const endWrap = document.createElement("label");
  endWrap.innerHTML = "<span>Period End:</span>";
  const endInput = document.createElement("input");
  endInput.type = "date";
  endInput.value = payRunDraft.periodEnd;
  endInput.addEventListener("change", () => {
    payRunDraft.periodEnd = endInput.value;
    recalculateAndRenderRows();
  });
  endWrap.append(endInput);

  const payDateWrap = document.createElement("label");
  payDateWrap.innerHTML = "<span>Pay Date:</span>";
  const payDateInput = document.createElement("input");
  payDateInput.type = "date";
  payDateInput.value = payRunDraft.payDate;
  payDateInput.addEventListener("change", () => {
    payRunDraft.payDate = payDateInput.value;
    recalculateAndRenderRows();
  });
  payDateWrap.append(payDateInput);

  controls.append(startWrap, endWrap, payDateWrap);
  card.append(controls);

  // Table of employees and calculated lines
  const tableWrap = document.createElement("div");
  tableWrap.className = "table-scroll";

  const table = document.createElement("table");
  table.className = "payroll-table payroll-run-table";
  table.innerHTML = `
    <thead>
      <tr>
        <th>Employee</th>
        <th>Tax Code</th>
        <th>Hours / Gross</th>
        <th>Child Support</th>
        <th style="text-align: right;">Gross Pay</th>
        <th style="text-align: right;">PAYE</th>
        <th style="text-align: right;">KiwiSaver (EE)</th>
        <th style="text-align: right;">Student Loan</th>
        <th style="text-align: right;">Net Pay</th>
      </tr>
    </thead>
  `;

  const tbody = document.createElement("tbody");
  const totalsRow = document.createElement("tr");
  totalsRow.className = "payroll-totals-row";

  const activeEmployees = payroll.employees.filter((e) => {
    if (!e.finishDate) return true;
    return e.finishDate >= payRunDraft.periodStart;
  });

  const recalculateAndRenderRows = (): void => keepingFocus(renderRows);
  const renderRows = (): void => {
    tbody.textContent = "";

    const inputs: PayLineInput[] = [];
    for (const emp of activeEmployees) {
      inputs.push({ ...(payRunDraft.inputs.get(emp.id) ?? {}), employeeId: emp.id });
    }

    const previewRun = buildPayRun({
      employerIrd: payroll.employerIrd ?? "",
      periodStart: payRunDraft.periodStart as IsoDate,
      periodEnd: payRunDraft.periodEnd as IsoDate,
      payDate: payRunDraft.payDate as IsoDate,
      employees: activeEmployees,
      inputs,
      history: payroll.payRuns,
    });

    for (let i = 0; i < activeEmployees.length; i++) {
      const emp = activeEmployees[i]!;
      // By employee, not by position: withholding income adds a line of its
      // own, which would put everyone after it against the wrong figures.
      const line = previewRun.lines.find((l) => l.employeeId === emp.id && l.withholding !== true);
      if (line === undefined) continue;
      const tr = document.createElement("tr");

      // Employee Info
      const nameTd = document.createElement("td");
      nameTd.innerHTML = `<strong>${escapeHtml(emp.name)}</strong><br><small class="text-muted">${escapeHtml(formatIrdNumber(emp.irdNumber))}</small>`;

      // Tax Code
      const codeTd = document.createElement("td");
      codeTd.innerHTML = `<span class="payroll-tax-badge">${escapeHtml(emp.taxCode)}</span>`;

      // Hours or Gross input
      const hoursTd = document.createElement("td");
      if (emp.annualSalary) {
        hoursTd.innerHTML = `<small>Salary: ${booksMoney(emp.annualSalary)}/yr</small>`;
      } else {
        const hInput = document.createElement("input");
        hInput.type = "number";
        hInput.step = "0.5";
        hInput.className = "payroll-tiny-input";
        const currentHours = payRunDraft.inputs.get(emp.id)?.hoursWorked ?? emp.standardHours ?? 40;
        hInput.value = String(currentHours);
        // On leaving the field, not on each key: drawn again mid-number, the
        // box lost its focus and the rest of what was typed.
        hInput.addEventListener("change", () => {
          const val = Number(hInput.value) || 0;
          const current = payRunDraft.inputs.get(emp.id) ?? {};
          payRunDraft.inputs.set(emp.id, { ...current, hoursWorked: val });
          recalculateAndRenderRows();
        });
        hoursTd.append(hInput, document.createTextNode(" hrs"));
      }

      // Child support input
      const csTd = document.createElement("td");
      const csInput = document.createElement("input");
      csInput.type = "text";
      csInput.className = "payroll-tiny-input";
      csInput.placeholder = "0.00";
      const currentCs = payRunDraft.inputs.get(emp.id)?.childSupport;
      csInput.value = currentCs ? (currentCs / 100).toFixed(2) : "";
      // Left empty, the employee's child support notice is what is taken.
      const noticed = childSupportFromNotices(emp, payRunDraft.payDate || localToday());
      if (noticed > 0) {
        csInput.placeholder = (noticed / 100).toFixed(2);
        csInput.title = "From the employee's child support notice. Type an amount to take something else this pay.";
      }
      csInput.addEventListener("change", () => {
        const cents = parseAmount(csInput.value.trim(), booksCurrency()) ?? undefined;
        const current = payRunDraft.inputs.get(emp.id) ?? {};
        payRunDraft.inputs.set(emp.id, { ...current, childSupport: cents });
        recalculateAndRenderRows();
      });
      csTd.append(csInput);

      // Calculations
      const grossTd = document.createElement("td");
      grossTd.style.textAlign = "right";
      grossTd.textContent = booksMoney(line.gross);

      const payeTd = document.createElement("td");
      payeTd.style.textAlign = "right";
      payeTd.textContent = booksMoney(line.paye);

      const ksTd = document.createElement("td");
      ksTd.style.textAlign = "right";
      ksTd.textContent = booksMoney(line.kiwiSaverEmployee);
      // IR truncates; Xero rounds. Said only where these books came from Xero.
      if (moduleOn("xero") && line.kiwiSaverRounded !== undefined) {
        const xero = document.createElement("div");
        xero.className = "field-hint";
        xero.textContent = `Xero: ${booksMoney(line.kiwiSaverRounded)}`;
        xero.title = KIWISAVER_ROUNDING;
        ksTd.append(xero);
      }

      const slTd = document.createElement("td");
      slTd.style.textAlign = "right";
      slTd.textContent = booksMoney(line.studentLoan);

      const netTd = document.createElement("td");
      netTd.style.textAlign = "right";
      netTd.innerHTML = `<strong>${booksMoney(line.netPay)}</strong>`;

      tr.append(nameTd, codeTd, hoursTd, csTd, grossTd, payeTd, ksTd, slTd, netTd);
      tbody.append(tr);
      tbody.append(extrasRow(emp.id, line, recalculateAndRenderRows));
      for (const wt of previewRun.lines.filter((l) => l.employeeId === emp.id && l.withholding === true)) {
        const row = document.createElement("tr");
        row.className = "payroll-extras-row";
        const cell = document.createElement("td");
        cell.colSpan = 9;
        const what = (wt.allowances ?? []).map((a) => a.name).join(", ") || "Withholding income";
        cell.textContent =
          `${what}: ${booksMoney(wt.gross)} withholding income, tax ${booksMoney(wt.paye)} (WT), ` +
          `net ${booksMoney(wt.netPay)} -- a line of its own on the payday filing.`;
        row.append(cell);
        tbody.append(row);
      }
    }

    // Totals row
    totalsRow.innerHTML = `
      <td colspan="4"><strong>Totals (${activeEmployees.length} employee${activeEmployees.length === 1 ? "" : "s"})</strong></td>
      <td style="text-align: right;"><strong>${booksMoney(previewRun.totalGross)}</strong></td>
      <td style="text-align: right;"><strong>${booksMoney(previewRun.totalPaye)}</strong></td>
      <td style="text-align: right;"><strong>${booksMoney(previewRun.totalKiwiSaverEmployee)}</strong></td>
      <td style="text-align: right;"><strong>${booksMoney(previewRun.totalStudentLoan)}</strong></td>
      <td style="text-align: right;"><strong>${booksMoney(previewRun.totalNetPay)}</strong></td>
    `;
    tbody.append(totalsRow);
    // What the employer pays on top, which posts to the books too: the
    // employer's KiwiSaver, of which ESCT goes to Inland Revenue.
    const employerKs = previewRun.totalKiwiSaverEmployer;
    const esct = previewRun.lines.reduce((sum, l) => sum + l.esct, 0);
    const costRow = document.createElement("tr");
    costRow.className = "payroll-extras-row";
    const costCell = document.createElement("td");
    costCell.colSpan = 9;
    costCell.textContent =
      `Employer KiwiSaver ${booksMoney(employerKs)} (ESCT ${booksMoney(esct)} of it, to Inland Revenue). ` +
      `Total cost of this pay run: ${booksMoney(previewRun.totalGross + employerKs)}.`;
    costRow.append(costCell);
    tbody.append(costRow);
    // Rates saved before 1 April 2026 stay at 3%: said here, before the run
    // is saved, since 3% is right only with an approved rate reduction.
    const low = payRunDraft.payDate ? activeEmployees.filter((e) => kiwiSaverBelowDefault(e, payRunDraft.payDate as IsoDate)) : [];
    if (low.length > 0) {
      const warnRow = document.createElement("tr");
      warnRow.className = "payroll-extras-row";
      const warnCell = document.createElement("td");
      warnCell.colSpan = 9;
      warnCell.className = "match-off";
      warnCell.textContent = kiwiSaverLowSaid(low, payRunDraft.payDate as IsoDate);
      warnRow.append(warnCell);
      tbody.append(warnRow);
    }
  };

  recalculateAndRenderRows();

  table.append(tbody);
  tableWrap.append(table);
  card.append(tableWrap);

  // Bottom action buttons
  const actions = document.createElement("div");
  actions.className = "payroll-form-actions";

  const confirmBtn = document.createElement("button");
  confirmBtn.type = "button";
  confirmBtn.className = "primary";
  confirmBtn.textContent = "Confirm & Save Pay Run";

  confirmBtn.addEventListener("click", async () => {
    if (!payroll.employerIrd || !isValidIrdNumber(payroll.employerIrd)) {
      await tellOnPage("Enter a valid employer IRD number at the top of the page before saving the pay run.");
      return;
    }
    if (!payRunDraft.periodStart || !payRunDraft.periodEnd || !payRunDraft.payDate) {
      await tellOnPage("Enter the period start, period end and pay date.");
      return;
    }

    // KiwiSaver at 3% after the default went to 3.5%: asked, and the rates
    // changed for this and later pay runs if the employer says so. Pay runs
    // already saved keep the rates they were worked out with.
    const low = activeEmployees.filter((e) => kiwiSaverBelowDefault(e, payRunDraft.payDate as IsoDate));
    if (low.length > 0) {
      const rate = kiwiSaverDefaultRate(payRunDraft.payDate as IsoDate);
      const change = await askOnPage(
        `${kiwiSaverLowSaid(low, payRunDraft.payDate as IsoDate)}\n\n` +
          `Change ${low.length === 1 ? "this employee" : "these employees"} to ${percentOf(rate)} for this pay run and later ones? ` +
          "Keep the rates as they are only if Inland Revenue has approved a rate reduction.",
        `Change to ${percentOf(rate)}`,
        "Keep as they are",
      );
      if (change) {
        for (const emp of low) {
          if (emp.kiwiSaverRate > 0 && emp.kiwiSaverRate < rate) emp.kiwiSaverRate = rate;
          if (emp.kiwiSaverEmployerRate > 0 && emp.kiwiSaverEmployerRate < rate) emp.kiwiSaverEmployerRate = rate;
        }
        await commitPayroll(payroll, `KiwiSaver raised to ${percentOf(rate)}: ${low.map((e) => e.name).join(", ")}`);
        await tellOnPage(`KiwiSaver changed to ${percentOf(rate)}. Check the new figures, then save the pay run.`);
        return;
      }
    }

    const inputs: PayLineInput[] = [];
    for (const emp of activeEmployees) {
      inputs.push({ ...(payRunDraft.inputs.get(emp.id) ?? {}), employeeId: emp.id });
    }

    const payRun = buildPayRun({
      employerIrd: payroll.employerIrd,
      periodStart: payRunDraft.periodStart as IsoDate,
      periodEnd: payRunDraft.periodEnd as IsoDate,
      payDate: payRunDraft.payDate as IsoDate,
      employees: activeEmployees,
      inputs,
      history: payroll.payRuns,
    });

    // A new list, never the old one changed in place: the save posts the pay
    // runs that differ from the last save's, and the last save holds this
    // same list, so a run added to it in place was never posted (P5, P7).
    payroll.payRuns = [payRun, ...payroll.payRuns];
    // Annual leave paid out on leaving comes off the balance, tied to this run
    // so that deleting the run gives it back.
    const cashedUp: LeaveTaken[] = [];
    for (const input of inputs) {
      const days = paidOutOnLeaving.get(input.employeeId);
      if (days === undefined || days <= 0 || input.extraPayKind !== "termination" || (input.extraPay ?? 0) === 0) continue;
      cashedUp.push({
        employeeId: input.employeeId,
        kind: "annual-cashup",
        from: payRun.payDate,
        days: Math.round(days * 100) / 100,
        note: `${LEAVING_NOTE} ${payRun.id}`,
      });
    }
    if (cashedUp.length > 0) payroll.leave = [...(payroll.leave ?? []), ...cashedUp];
    paidOutOnLeaving.clear();
    creatingPayRun = false;
    payRunDraft.periodStart = "";
    payRunDraft.periodEnd = "";
    payRunDraft.payDate = "";
    payRunDraft.inputs.clear();
    confirmBtn.disabled = true;
    try {
      await commitPayroll(payroll, `Pay run for ${payRun.payDate}`);
    } finally {
      confirmBtn.disabled = false;
    }
  });

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", () => {
    creatingPayRun = false;
    payRunDraft.periodStart = "";
    payRunDraft.periodEnd = "";
    payRunDraft.payDate = "";
    payRunDraft.inputs.clear();
    paidOutOnLeaving.clear();
    renderPayRunCreator(container);
  });

  actions.append(confirmBtn, cancelBtn);
  card.append(actions);

  container.append(card);
}

const percentOf = (rate: number): string => `${Math.round(rate * 1000) / 10}%`;

/** Employees whose KiwiSaver is under the payday's default, in words. */
function kiwiSaverLowSaid(low: readonly Employee[], payDate: IsoDate): string {
  const rate = kiwiSaverDefaultRate(payDate);
  const who = low
    .map((e) => `${e.name} (${percentOf(e.kiwiSaverRate)}, employer ${percentOf(e.kiwiSaverEmployerRate)})`)
    .join(", ");
  return (
    `KiwiSaver under ${percentOf(rate)}: ${who}. From 1 April 2026 the employee's default and the employer's ` +
    `compulsory contribution are ${percentOf(rate)}; 3% is right only while Inland Revenue has approved a rate reduction.`
  );
}

/** Render Pay Runs History and Management. */
function renderPayRunsList(container: HTMLElement): void {
  const payroll = getPayroll();
  container.textContent = "";

  if (payroll.payRuns.length === 0) {
    const empty = document.createElement("div");
    empty.className = "payroll-empty";
    empty.innerHTML = `
      <p>No pay runs completed yet.</p>
      <p>Click "New pay run" above to compute wages, PAYE, KiwiSaver, and generate Payday Filing exports.</p>
    `;
    container.append(empty);
    return;
  }

  const list = document.createElement("div");
  list.className = "payroll-runs-list";

  for (const run of payroll.payRuns) {
    const card = document.createElement("div");
    card.className = "payroll-run-card";

    // Header info
    const head = document.createElement("div");
    head.className = "payroll-run-card-head";

    const inBooks = payrollAccounts() !== null;
    const postedBadge = inBooks
      ? '<span class="payroll-badge posted" title="Posted on the payday">In the books</span>'
      : '<span class="payroll-badge unposted" title="Choose the payroll accounts above">Not in the books</span>';

    head.innerHTML = `
      <div class="payroll-run-title-group">
        <h4>Pay Date: <strong>${escapeHtml(run.payDate)}</strong></h4>
        <span class="payroll-period-text">Period: ${escapeHtml(run.periodStart)} &rarr; ${escapeHtml(run.periodEnd)}</span>
        ${postedBadge}
      </div>
      <div class="payroll-run-totals-summary">
        <span class="summary-pill">Gross: <strong>${booksMoney(run.totalGross)}</strong></span>
        <span class="summary-pill">PAYE: <strong>${booksMoney(run.totalPaye)}</strong></span>
        <span class="summary-pill">KiwiSaver: <strong>${booksMoney(run.totalKiwiSaverEmployee + (run.totalKiwiSaverEmployerNet ?? run.totalKiwiSaverEmployer - run.totalEsct))}</strong></span>
        <span class="summary-pill accent">Net Pay: <strong>${booksMoney(run.totalNetPay)}</strong></span>
      </div>
    `;
    card.append(head);

    // Action buttons bar
    const actionsBar = document.createElement("div");
    actionsBar.className = "payroll-run-actions";

    // 1. Download Payday Filing CSV (myIR)
    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.className = "primary";
    dlBtn.innerHTML = `
      <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true" fill="currentColor">
        <path d="M10 2v10m0 0 3.5-3.5M10 12 6.5 8.5M4 14v2a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1v-2"/>
      </svg>
      <span>Download Payday Filing (myIR CSV)</span>
    `;
    const fileBy = paydayFilingDue(run.payDate, payroll.filing ?? "electronic");
    dlBtn.title = `Export Inland Revenue Employment Information (EI) CSV. File it by ${fileBy}.`;
    const due = document.createElement("span");
    due.className = "payroll-file-by";
    due.textContent = `File by ${fileBy}`;
    dlBtn.addEventListener("click", async () => {
      const contact = payroll.contact ?? { name: "", phone: "", email: "" };
      const problems = paydayFilingProblems(run, contact);
      if (problems.length > 0) {
        await tellOnPage(`The file cannot be made yet: ${problems.join("; ")}.`);
        return;
      }
      const csv = generatePaydayFilingCsv(run, contact);
      const filename = `EI_${run.payDate.replace(/-/g, "")}.csv`;
      download(csv, filename, "text/csv;charset=utf-8");
    });

    // 3. View / Hide Breakdown
    const viewBtn = document.createElement("button");
    viewBtn.type = "button";
    const isExpanded = expandedPayRunId === run.id;
    viewBtn.textContent = isExpanded ? "Hide Details" : `View Details (${run.lines.length})`;
    viewBtn.addEventListener("click", () => {
      expandedPayRunId = expandedPayRunId === run.id ? null : run.id;
      renderPayRunsList(container);
    });

    // 4. Delete Pay Run
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "danger";
    delBtn.textContent = "Delete";
    delBtn.title = "Delete this pay run";
    delBtn.addEventListener("click", async () => {
      if (await askOnPage(`Delete the pay run for ${run.payDate}?`)) {
        // Its journal goes with it: journals are derived from the pay runs kept.
        payroll.payRuns = payroll.payRuns.filter((r) => r.id !== run.id);
        // And the annual leave it paid out on leaving is owed again.
        if ((payroll.leave ?? []).some((t) => t.note === `${LEAVING_NOTE} ${run.id}`)) {
          payroll.leave = (payroll.leave ?? []).filter((t) => t.note !== `${LEAVING_NOTE} ${run.id}`);
        }
        await commitPayroll(payroll, `Pay run for ${run.payDate} removed`);
      }
    });

    // 2. Payslips for everybody on the run, one to a page.
    const slipsBtn = document.createElement("button");
    slipsBtn.type = "button";
    slipsBtn.textContent = "Payslips";
    slipsBtn.title = "Every payslip for this pay run, ready to print or save as a PDF";
    slipsBtn.addEventListener("click", () => {
      openPayslips(payslipsFor(run, payroll), `payslips-${run.payDate}.html`);
    });

    // 3. A file for the bank: everyone's net pay, into their own accounts.
    const bankBtn = document.createElement("button");
    bankBtn.type = "button";
    bankBtn.textContent = "Bank file";
    bankBtn.title = "Everyone's net pay as a file to upload to your bank";
    bankBtn.addEventListener("click", () => {
      const net = new Map<string, number>();
      for (const l of run.lines) net.set(l.employeeId, (net.get(l.employeeId) ?? 0) + l.netPay);
      openPaymentFile({
        title: `Pay run of ${run.payDate}: a file for the bank`,
        country: "nz",
        payroll: true,
        date: run.payDate,
        payer: employerName(payroll),
        fileName: "wages",
        description: "PAYROLL",
        whereToAdd: "on the Employees tab, under their details",
        payments: [...net].map(([id, amount]) => {
          const employee = payroll.employees.find((e) => e.id === id);
          return {
            payment: {
              name: employee?.name ?? run.lines.find((l) => l.employeeId === id)?.employeeName ?? id,
              account: employee?.bankAccount ?? "",
              amount,
              particulars: "Wages",
              reference: run.periodEnd,
            },
          };
        }),
      });
    });

    actionsBar.append(dlBtn, due, slipsBtn, bankBtn, viewBtn, delBtn);
    card.append(actionsBar);
    for (const said of run.notes ?? []) card.append(note(said));

    // Breakdown table if expanded
    if (isExpanded) {
      const detailsWrap = document.createElement("div");
      detailsWrap.className = "payroll-run-breakdown table-scroll";

      const table = document.createElement("table");
      table.className = "payroll-table payroll-breakdown-table";
      table.innerHTML = `
        <thead>
          <tr>
            <th>Employee</th>
            <th>IRD</th>
            <th>Tax Code</th>
            <th style="text-align: right;">Gross</th>
            <th style="text-align: right;">PAYE</th>
            <th style="text-align: right;">Student Loan</th>
            <th style="text-align: right;">KiwiSaver (EE)</th>
            <th style="text-align: right;">KiwiSaver (employer)</th>
            <th style="text-align: right;">ESCT</th>
            <th style="text-align: right;">Child Support</th>
            <th style="text-align: right;">Net Pay</th>
            <th>Payslip</th>
          </tr>
        </thead>
      `;

      const tbody = document.createElement("tbody");
      for (const line of run.lines) {
        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td><strong>${escapeHtml(line.employeeName)}</strong></td>
          <td><code>${escapeHtml(formatIrdNumber(line.irdNumber))}</code></td>
          <td><span class="payroll-tax-badge">${escapeHtml(line.taxCode)}</span></td>
          <td style="text-align: right;">${booksMoney(line.gross)}</td>
          <td style="text-align: right;">${booksMoney(line.paye)}</td>
          <td style="text-align: right;">${booksMoney(line.studentLoan)}</td>
          <td style="text-align: right;">${booksMoney(line.kiwiSaverEmployee)}${moduleOn("xero") && line.kiwiSaverRounded !== undefined ? `<div class="field-hint" title="${KIWISAVER_ROUNDING}">Xero: ${booksMoney(line.kiwiSaverRounded)}</div>` : ""}</td>
          <td style="text-align: right;">${booksMoney(line.employerKiwiSaverAsSalary ? (line.kiwiSaverEmployerNet ?? 0) : line.kiwiSaverEmployer)}${line.employerKiwiSaverAsSalary ? " (as salary)" : ""}</td>
          <td style="text-align: right;">${booksMoney(line.esct)}</td>
          <td style="text-align: right;">${booksMoney(line.childSupport)}</td>
          <td style="text-align: right;"><strong>${booksMoney(line.netPay)}</strong></td>
        `;
        // One payslip a person: a schedular line beside their wages is on it.
        const slipCell = document.createElement("td");
        if (run.lines.find((l) => l.employeeId === line.employeeId) === line) {
          const print = document.createElement("button");
          print.type = "button";
          print.className = "small";
          print.textContent = "Payslip";
          print.addEventListener("click", () => {
            openPayslips(payslipsFor(run, payroll, [line.employeeId]), `payslip-${run.payDate}-${line.employeeName.replace(/[^A-Za-z0-9]+/g, "-")}.html`);
          });
          const email = document.createElement("button");
          email.type = "button";
          email.className = "small";
          email.textContent = "Email";
          const address = payroll.employees.find((e) => e.id === line.employeeId)?.details?.email ?? "";
          email.title = address === "" ? "No email address on file" : `To ${address}`;
          email.addEventListener("click", () => {
            const [slip] = payslipsFor(run, payroll, [line.employeeId]);
            if (slip !== undefined) void emailPayslip(slip, address);
          });
          slipCell.append(print, " ", email);
        }
        tr.append(slipCell);
        tbody.append(tr);
      }

      table.append(tbody);
      detailsWrap.append(table);
      card.append(detailsWrap);
    }

    list.append(card);
  }

  container.append(list);
}

/** Main Page Renderer */
/** Ids for the employee form's fields, so each label names its input. */
let payrollFieldIds = 0;

export function renderPayrollPage(): void {
  committed = JSON.stringify(getPayroll());
  const editorHost = $("payroll-editor");
  const bodyHost = $("payroll-body");
  const employerBarHost = $("payroll-employer-bar");

  // Render Employer IRD Bar
  renderEmployerBar(employerBarHost);

  // Tab button states
  const tabRunsBtn = document.getElementById("payroll-tab-runs");
  const tabEmpBtn = document.getElementById("payroll-tab-employees");
  if (tabRunsBtn && tabEmpBtn) {
    tabRunsBtn.classList.toggle("active", activeTab === "runs");
    tabEmpBtn.classList.toggle("active", activeTab === "employees");
  }
  document.getElementById("payroll-tab-leave")?.classList.toggle("active", activeTab === "leave");

  // Action button visibility
  const newRunBtn = document.getElementById("payroll-new-run");
  const addEmpBtn = document.getElementById("payroll-add-employee");
  if (newRunBtn) newRunBtn.style.display = activeTab === "runs" ? "" : "none";
  if (addEmpBtn) addEmpBtn.style.display = activeTab === "employees" ? "" : "none";

  // Body content
  if (activeTab === "leave") {
    editorHost.textContent = "";
    renderLeave(bodyHost, getPayroll(), commitPayroll);
  } else if (activeTab === "runs") {
    editorHost.textContent = "";
    if (creatingPayRun) {
      renderPayRunCreator(editorHost);
    }
    renderPayRunsList(bodyHost);
    renderEmployerDeductions(bodyHost);
  } else {
    renderEmployeeEditor(editorHost);
    renderEmployeesTable(bodyHost);
    employeeDetailsFile(bodyHost, getPayroll());
  }
}

/**
 * What each month's pay runs owe Inland Revenue: PAYE, child support,
 * student loan, KiwiSaver and ESCT, by the month of the payday, with the day
 * it is due -- the employer deductions report.
 */
function renderEmployerDeductions(container: HTMLElement): void {
  const twice = getPayroll().employerSize === "large";
  const months = employerDeductionsByMonth(getPayroll().payRuns, twice);
  if (months.length === 0) return;
  const heading = document.createElement("h3");
  heading.textContent = "Employer deductions by month";
  const table = document.createElement("table");
  table.className = "report-table";
  table.innerHTML =
    "<thead><tr><th>Month</th><th>PAYE</th><th>Child support</th><th>Student loan</th>" +
    "<th>KiwiSaver deductions</th><th>Net KiwiSaver employer contributions</th><th>ESCT</th>" +
    "<th>Total payable</th><th>Due</th></tr></thead>";
  const tbody = document.createElement("tbody");
  for (const m of [...months].reverse()) {
    const tr = document.createElement("tr");
    const cells = [
      m.half === undefined ? m.month : `${m.month} (${m.half === 1 ? "1st–15th" : "16th–end"})`,
      booksMoney(m.paye),
      booksMoney(m.childSupport),
      booksMoney(m.studentLoan),
      booksMoney(m.kiwiSaverEmployee),
      booksMoney(m.kiwiSaverEmployerNet),
      booksMoney(m.esct),
      booksMoney(m.total),
      // The day to pay by: a due date on a weekend or holiday moves on.
      m.payBy === m.due ? m.due : `${m.payBy} (due ${m.due}, a weekend or holiday)`,
    ];
    cells.forEach((text, i) => {
      const td = document.createElement("td");
      td.className = i === 0 || i === 8 ? "report-name" : "report-amount";
      td.textContent = text;
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(tbody);
  container.append(
    heading,
    table,
    note(
      twice
        ? "Twice a month, as an employer with $500,000 or more of PAYE and ESCT a year pays: paydays from the 1st to the 15th " +
            "are due on the 20th, the 16th to the end on the 5th of the next month (15 January for 16 to 31 December). " +
            "A due date on a weekend or public holiday moves to the next working day."
        : "By the month of each payday, as Inland Revenue takes them: due on the 20th of the next month for an employer " +
            "with less than $500,000 of PAYE and ESCT a year; a due date on a weekend or public holiday moves to the next working day. " +
            "A larger employer pays twice a month: set that beside the employer IRD number.",
    ),
  );
}

/** Wire DOM event listeners for buttons and tabs */
export function wirePayroll(): void {
  document.getElementById("payroll-tab-runs")?.addEventListener("click", () => {
    activeTab = "runs";
    editingEmployeeId = null;
    redraw("payroll");
  });

  document.getElementById("payroll-tab-employees")?.addEventListener("click", () => {
    activeTab = "employees";
    creatingPayRun = false;
    redraw("payroll");
  });

  document.getElementById("payroll-tab-leave")?.addEventListener("click", () => {
    activeTab = "leave";
    creatingPayRun = false;
    editingEmployeeId = null;
    redraw("payroll");
  });

  document.getElementById("payroll-new-run")?.addEventListener("click", () => {
    activeTab = "runs";
    creatingPayRun = true;
    redraw("payroll");
    $("payroll-editor").scrollIntoView({ behavior: "smooth" });
  });

  document.getElementById("payroll-add-employee")?.addEventListener("click", () => {
    activeTab = "employees";
    editingEmployeeId = "";
    redraw("payroll");
    $("payroll-editor").scrollIntoView({ behavior: "smooth" });
  });
}
