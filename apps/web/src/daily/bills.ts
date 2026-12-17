import { documentMoney, owingInBooks } from "../fx-books.js";
import { redraw, showPage } from "../app.js";
import {
  bankLabel,
  billEntities,
  billsAvailable,
  controlAccountFor,
  invoiceAssignments,
  invoiceBalanceMap,
  record,
  invoicesInPlay,
} from "../books.js";
import { $, state } from "../state.js";
import { savePart } from "../store.js";
import { numberingFor } from "../book-settings.js";
import { amountCell, askOnPage, invoiceCell, nameCell, note, noteBriefly, tellOnPage } from "../ui.js";
import { approveBill, creditNoteSection, editBill, startNewBill, voidDocument } from "./invoices.js";
import { addPayableFor } from "./standard-accounts-panel.js";
import {
  accountEntityKey,
  canonicalType,
  isCostType,
  convertPoToBill,
  daysBetween,
  documentStatus,
  emptyEntityModel,
  findContact,
  formatAmount,
  isPosted,
  localToday,
  matchPoToBill,
  nextPoNumber,
  documentKey,
  isForeign,
  nextInvoiceNumber,
  parseAmount,
} from "@nzosa/core";
import type { Cents, DocumentStatus, Entity, Invoice, InvoiceBalance, OutsidePayment, PurchaseOrder } from "@nzosa/core";
import { booksCountry, booksCurrency, booksMoney, gstPercent, noSalesTax, sayTax } from "../country.js";
import { openPaymentFile } from "./payment-file-ui.js";
import { creditOnAccountSection } from "./credit-ui.js";
import { openQuickEntry } from "./quick-entry.js";
import { openScanReceipt } from "./scan-receipt-ui.js";

/**
 * Bills: what these books owe suppliers.
 *
 * Only for the entities that keep them -- companies and commercial rentals.
 * A bill is written as a draft, approved into the books, and paid by a bank
 * line matched to it on Reconcile. The one payment recorded here is the kind
 * no bank line shows, and that is asked for carefully, because recording a
 * payment the bank also shows pays the bill twice.
 */

/** The bill whose payment is being recorded, or null. */
let paying: string | null = null;
/** Whether the New Purchase Order inline form is open. */
let addingPo = false;

const today = (): string => localToday();

const money = (cents: number): string =>
  booksMoney(cents);

function entityName(id: string | undefined): string {
  if (id === undefined) return "";
  return (state.ledger.entities ?? emptyEntityModel()).entities.find((e) => e.id === id)?.name ?? "";
}

/** The bills on show: this entity's when one is chosen. */
function billsInView(): Invoice[] {
  const chosen = state.entityFilter;
  return invoicesInPlay().filter(
    (i) => i.kind === "purchase" && (chosen === "" || i.entityId === chosen),
  );
}

const FILTERS: readonly { value: string; label: string; keep: (s: DocumentStatus) => boolean }[] = [
  // Drafts included: a bill just saved should not vanish from the page it was saved on.
  { value: "open", label: "Open", keep: (s) => ["Draft", "Awaiting payment", "Part paid", "Overdue"].includes(s) },
  { value: "topay", label: "To pay", keep: (s) => s === "Awaiting payment" || s === "Part paid" || s === "Overdue" },
  { value: "draft", label: "Drafts", keep: (s) => s === "Draft" },
  { value: "overdue", label: "Overdue", keep: (s) => s === "Overdue" },
  { value: "paid", label: "Paid", keep: (s) => s === "Paid" },
  { value: "credit", label: "Credit notes", keep: (s) => s === "Credit note" },
  { value: "voided", label: "Voided", keep: (s) => s === "Voided" },
  { value: "all", label: "All", keep: () => true },
];

export function renderBills(): void {
  const body = $("bills-body");
  body.textContent = "";

  if (!billsAvailable()) {
    body.append(
      note(
        booksCountry().id === "nz"
          ? "Bills are kept for companies and commercial rentals, where a bill sits in Accounts Payable " +
              "until it is paid. None of the entities here is one: a household, a residential rental, " +
              "or a sole trader's or partnership's business records its bills as the bank lines that " +
              "pay them, coded on Reconcile. Say an entity's kind and structure on the Entities page " +
              "if that is wrong."
          : "Bills are kept for businesses and commercial rentals, where a bill sits in Accounts Payable " +
              "until it is paid. None of the entities here is one: a household or a residential rental " +
              "records its bills as the bank lines that pay them. Say an entity's kind and structure on " +
              "the Entities page if that is wrong.",
      ),
    );
    return;
  }

  // An entity with nowhere to hold what it owes cannot approve a bill.
  for (const entity of billEntities()) {
    if (state.entityFilter !== "" && state.entityFilter !== entity.id) continue;
    if (controlAccountFor(entity.id, "purchase") !== undefined) continue;
    body.append(payableMissing(entity));
  }

  const balances = invoiceBalanceMap();
  const now = today();
  $("bill-bankfile").hidden = !(booksCountry().id === "nz" || booksCountry().id === "au");
  const bills = billsInView();
  const rows = bills
    .map((bill) => {
      const balance = balances.get(documentKey(bill));
      return balance === undefined ? null : { bill, balance, status: documentStatus(balance, now) };
    })
    .filter((r): r is { bill: Invoice; balance: InvoiceBalance; status: DocumentStatus } => r !== null);

  body.append(summary(rows, now));
  // Credit notes from suppliers, each to say which bill it reduces. They
  // could not be assigned anywhere: the list was on Invoices, of sales only.
  const purchases = new Map([...balances].filter(([, b]) => b.invoice.kind === "purchase"));
  creditNoteSection(body, purchases, money);
  creditOnAccountSection(body, purchases, "purchase");

  if (paying !== null) {
    const row = rows.find((r) => r.bill.number === paying);
    if (row === undefined) paying = null;
    else body.append(payPanel(row.bill, row.balance));
  }

  const filter = $<HTMLSelectElement>("bill-filter");
  if (filter.options.length === 0) {
    for (const one of FILTERS) {
      const option = document.createElement("option");
      option.value = one.value;
      option.textContent = one.label;
      filter.append(option);
    }
    filter.value = "open";
  }
  const keep = FILTERS.find((f) => f.value === filter.value)?.keep ?? (() => true);
  const needle = $<HTMLInputElement>("bill-search").value.trim().toLowerCase();
  const shown = rows
    .filter((r) => keep(r.status))
    .filter(
      (r) =>
        needle === "" ||
        `${r.bill.number} ${r.bill.contact} ${r.bill.reference}`.toLowerCase().includes(needle),
    )
    .sort((a, b) => (a.bill.due ?? a.bill.issued).localeCompare(b.bill.due ?? b.bill.issued));

  if (bills.length === 0) {
    body.append(
      note(
        `No bills yet. Press New bill to enter one. Approving it puts the cost${noSalesTax() ? "" : sayTax(" and its GST")} in the ` +
          "books on the bill date; matching its payment on Reconcile clears it.",
      ),
    );
  } else if (shown.length === 0) {
    // Said where the bills are, so a bill just voided or paid is not read as
    // gone: it is under another choice of Show.
    const elsewhere = FILTERS.filter((f) => f.value !== "all" && f.value !== filter.value)
      .map((f) => ({ label: f.label, count: rows.filter((r) => f.keep(r.status)).length }))
      .filter((f) => f.count > 0 && f.label !== "To pay")
      .map((f) => `${f.count} ${f.label.toLowerCase()}`);
    body.append(
      note(
        elsewhere.length === 0
          ? "Nothing here under this filter."
          : `Nothing here under this filter. Choose another under Show: ${elsewhere.join(", ")}.`,
      ),
    );
  } else {
    const several = billEntities().length > 1 && state.entityFilter === "";
    const table = document.createElement("table");
    table.className = "report-table owner-table match-table bills-table";
    const head = document.createElement("thead");
    head.innerHTML =
      "<tr><th>Bill</th>" +
      (several ? "<th>Entity</th>" : "") +
      "<th>Date</th><th>Due</th><th>Total</th><th>Owing</th><th>Status</th><th></th></tr>";
    const tbody = document.createElement("tbody");
    for (const { bill, balance, status } of shown) {
      const tr = document.createElement("tr");
      tr.append(invoiceCell(bill, bill.number));
      if (several) tr.append(nameCell(entityName(bill.entityId)));
      const issued = nameCell(bill.issued);
      issued.classList.add("report-date");
      tr.append(issued);
      const due = nameCell(bill.due ?? "");
      due.classList.add("report-date");
      if (status === "Overdue" && bill.due !== null) {
        due.classList.add("match-off");
        due.title = `${daysBetween(bill.due, now)} days overdue`;
      }
      tr.append(due);
      tr.append(amountCell(documentMoney(bill, bill.total)));
      const owing = amountCell(status === "Draft" || status === "Voided" ? "" : documentMoney(bill, balance.remaining));
      tr.append(owing);
      // Part paid and late both said: "Overdue" alone hid that some was paid.
      const statusCell = nameCell(
        status === "Overdue" && balance.remaining !== bill.total && balance.remaining > 0 ? "Part paid · overdue" : status,
      );
      statusCell.className = `report-name bill-status bill-status-${status.toLowerCase().replace(/\s+/g, "-")}`;
      tr.append(statusCell);
      tr.append(actionsCell(bill, balance, status));
      tbody.append(tr);

      // Payments no bank line shows, under the bill they paid, each removable.
      for (const [index, payment] of (bill.paidOutside ?? []).entries()) {
        tbody.append(outsideRow(bill, payment, index, several));
      }
    }
    table.append(head, tbody);
    body.append(table);
  }

  body.append(purchaseOrdersSection());
}

function summary(
  rows: readonly { bill: Invoice; balance: InvoiceBalance; status: DocumentStatus }[],
  now: string,
): HTMLElement {
  const box = document.createElement("div");
  box.className = "check-summary";
  const open = rows.filter((r) => ["Awaiting payment", "Part paid", "Overdue"].includes(r.status));
  const overdue = rows.filter((r) => r.status === "Overdue");
  const soon = open.filter((r) => r.bill.due !== null && r.bill.due >= now && daysBetween(now, r.bill.due) <= 7);
  const sum = (list: typeof rows): number => list.reduce((s, r) => s + Math.max(0, owingInBooks(r.bill, r.balance.remaining)), 0);
  for (const [value, label] of [
    [money(sum(open)), `owing on ${open.length} bill${open.length === 1 ? "" : "s"}`],
    [money(sum(overdue)), `overdue on ${overdue.length}`],
    [money(sum(soon)), "due in the next 7 days"],
    [String(rows.filter((r) => r.status === "Draft").length), "drafts, not in the books"],
  ] as const) {
    const cell = document.createElement("div");
    cell.className = "check-stat";
    const big = document.createElement("span");
    big.className = "check-value";
    big.textContent = value;
    const small = document.createElement("span");
    small.className = "check-label";
    small.textContent = label;
    cell.append(big, small);
    box.append(cell);
  }
  return box;
}

function payableMissing(entity: Entity): HTMLElement {
  const box = document.createElement("div");
  box.className = "provisional-note";
  const text = document.createElement("p");
  text.textContent =
    `${entity.name} has no Accounts Payable account, where an approved bill waits until it is paid. ` +
    "Its bills can be written as drafts, but not approved until it has one.";
  const add = document.createElement("button");
  add.type = "button";
  add.textContent = `Add Accounts Payable for ${entity.name}`;
  add.addEventListener("click", () => {
    add.disabled = true;
    void addPayableFor(entity).then(async (code) => {
      state.invoiceMessage = "";
      noteBriefly(`Added ${code} Accounts Payable for ${entity.name}.`);
      redraw("bills");
    });
  });
  box.append(text, add);
  return box;
}

function button(label: string, action: () => void, title?: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  if (title !== undefined) b.title = title;
  b.addEventListener("click", action);
  return b;
}

function actionsCell(bill: Invoice, balance: InvoiceBalance, status: DocumentStatus): HTMLTableCellElement {
  const td = document.createElement("td");
  td.className = "report-amount bill-actions";
  td.append(button("edit", () => editBill(bill.number)));
  if (status === "Draft") {
    const approve = button("approve", () => void approveBill(bill.number),
      sayTax("Post it: the cost and GST on the bill date, the amount owing in Accounts Payable."));
    approve.className = "primary";
    td.append(approve);
  }
  if (isPosted(bill) && balance.remaining > 0 && status !== "Credit note") {
    td.append(
      button("mark paid", () => {
        paying = bill.number;
        redraw("bills");
        document.getElementById("bill-pay")?.scrollIntoView({ block: "nearest" });
      }, "Record a payment that no bank line in these books shows"),
    );
  }
  if (isPosted(bill)) {
    td.append(button("void", () => void voidDocument(bill, { ask: true }), "Take it back out of the books"));
  }
  return td;
}

function outsideRow(bill: Invoice, payment: OutsidePayment, index: number, several: boolean): HTMLTableRowElement {
  const tr = document.createElement("tr");
  tr.className = "bill-payment-row";
  const cell = document.createElement("td");
  cell.colSpan = several ? 5 : 4;
  cell.className = "report-name match-sub";
  cell.textContent =
    `Paid ${payment.date} from ${payment.accountCode}, not through a bank line` +
    (payment.note ? `: ${payment.note}` : "");
  tr.append(cell, amountCell(documentMoney(bill, -Math.abs(payment.amount))), nameCell(""));
  const actions = document.createElement("td");
  actions.className = "report-amount";
  actions.append(button("remove", () => void removeOutside(bill, index)));
  tr.append(actions);
  return tr;
}

/**
 * Bank lines that look like this payment: money out, the amount owing, from
 * the bill date on, and not already settling something.
 */
function lookalikes(bill: Invoice, owing: number): { date: string; amount: number; who: string; account: string }[] {
  const assigned = invoiceAssignments();
  const firstWord = bill.contact.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return state.ledger.transactions
    .filter((t) => t.amount < 0 && !assigned.has(t.id) && t.date >= bill.issued)
    .filter((t) => {
      const same = Math.abs(t.amount) === owing || Math.abs(t.amount) === bill.total;
      const named = firstWord.length >= 3 && `${t.otherParty} ${t.particulars} ${t.reference}`.toLowerCase().includes(firstWord);
      return same && (named || daysBetween(bill.issued, t.date) <= 60);
    })
    .slice(0, 4)
    .map((t) => ({
      date: t.date,
      amount: t.amount,
      who: t.otherParty || t.particulars || "(no payee)",
      account: bankLabel(t.account),
    }));
}

/**
 * The accounts a bill can be paid from other than the bank.
 *
 * Who really paid: a shareholder or director (their current account or loan),
 * an owner (funds introduced), or a card or account whose statements are not
 * loaded. Not tax, wages or suspense accounts, and not another control
 * account -- paying a bill from any of those is a mistake the list should not
 * make easy.
 */
function payFromAccounts(bill: Invoice): { value: string; label: string }[] {
  const model = state.ledger.entities ?? emptyEntityModel();
  const payable = bill.entityId === undefined ? undefined : controlAccountFor(bill.entityId, "purchase");
  const fits = /liabilit|equity|bank|credit card/i;
  const never = /gst|payable|receivable|tax|paye|wages|kiwisaver|suspense|rounding|historical|tracking|bond|provision/i;
  return state.chart
    .filter((a) => fits.test(a.type) && !never.test(`${a.type} ${a.name}`))
    .filter((a) => a.code !== payable?.code)
    .filter((a) => bill.entityId === undefined || model.accounts[accountEntityKey(a)] === bill.entityId)
    .map((a) => ({ value: a.code || a.name, label: `${a.code ? `${a.code} ` : ""}${a.name}` }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function payPanel(bill: Invoice, balance: InvoiceBalance): HTMLElement {
  const box = document.createElement("div");
  box.id = "bill-pay";
  box.className = "invoice-editor bill-pay";

  const heading = document.createElement("h3");
  heading.textContent = `Mark ${bill.number} paid (${bill.contact}, ${documentMoney(bill, balance.remaining)} owing)`;
  box.append(heading);

  // The warning comes before the form, because it decides whether the form
  // should be used at all.
  const warning = document.createElement("div");
  warning.className = "provisional-note bill-warning";
  const lines = [
    "Only for a payment that no bank line in these books shows, such as a credit card whose " +
      "statements aren't loaded, or a shareholder or owner paying from their own money.",
    "It posts debit Accounts Payable and credit the account you choose, and claims the bill's GST in " +
      "the GST period of the payment date.",
    "If the money left a bank account that is in these books, match that bank line to the bill on " +
      "Reconcile instead. Recording it here as well would pay the bill twice and claim its GST twice.",
  ].map(sayTax);
  for (const line of lines) {
    const p = document.createElement("p");
    p.textContent = line;
    warning.append(p);
  }
  const alike = lookalikes(bill, balance.remaining);
  if (alike.length > 0) {
    const p = document.createElement("p");
    p.className = "match-off";
    p.textContent =
      "These bank lines look like this payment: " +
      alike.map((a) => `${a.date} ${formatAmount(a.amount)} ${a.who} (${a.account})`).join("; ") +
      ".";
    const go = button("Match on Reconcile", () => {
      paying = null;
      showPage("reconcile");
    });
    warning.append(p, go);
  }
  box.append(warning);

  const grid = document.createElement("div");
  grid.className = "invoice-fields";
  const field = (label: string, control: HTMLElement): void => {
    const wrap = document.createElement("label");
    const name = document.createElement("span");
    name.textContent = label;
    wrap.append(name, control);
    grid.append(wrap);
  };

  const date = document.createElement("input");
  date.type = "date";
  date.value = today() < bill.issued ? bill.issued : today();
  field("Paid on", date);

  const amount = document.createElement("input");
  amount.type = "text";
  amount.className = "invoice-amount";
  amount.value = (balance.remaining / 100).toFixed(2);
  field("Amount", amount);

  const from = document.createElement("select");
  const choices = payFromAccounts(bill);
  const pick = document.createElement("option");
  pick.value = "";
  pick.textContent = choices.length === 0 ? "No account to choose: add one on Chart of accounts" : "Choose the account";
  from.append(pick);
  for (const choice of choices) {
    const option = document.createElement("option");
    option.value = choice.value;
    option.textContent = choice.label;
    from.append(option);
  }
  field("Paid from", from);

  const memo = document.createElement("input");
  memo.type = "text";
  memo.placeholder = "e.g. Paid by Rata on their own card";
  field("Note", memo);
  box.append(grid);

  const filedNote = document.createElement("p");
  filedNote.className = "match-off";
  const checkFiled = (): void => {
    const filed = state.filed.find(
      (f) => date.value <= f.periodEnd && (f.periodStart === null || date.value >= f.periodStart),
    );
    filedNote.textContent =
      filed === undefined
        ? ""
        : `The GST period to ${filed.periodEnd} is already filed. A payment dated in it changes that ` +
          "return; date it when it was really paid, and claim it in the next return if it was missed.";
  };
  date.addEventListener("change", checkFiled);
  checkFiled();
  box.append(filedNote);

  const confirmLabel = document.createElement("label");
  confirmLabel.className = "bill-confirm";
  const tick = document.createElement("input");
  tick.type = "checkbox";
  confirmLabel.append(tick, " No bank line in these books shows this payment");
  box.append(confirmLabel);

  const actions = document.createElement("div");
  actions.className = "invoice-actions";
  const save = button("Record payment", async () => {
    const cents = parseAmount(amount.value, bill.currency || booksCurrency()) ?? Number.NaN;
    if (!tick.checked) return await tellOnPage("Tick that no bank line shows this payment first.");
    if (from.value === "") return await tellOnPage("Choose the account it was paid from.");
    if (!Number.isFinite(cents) || cents <= 0) return await tellOnPage("Enter the amount paid.");
    if (cents > balance.remaining) {
      return await tellOnPage(`That is more than the ${documentMoney(bill, balance.remaining)} still owing.`);
    }
    if (date.value === "" || date.value < bill.issued) {
      return await tellOnPage("The payment date can't be before the bill date.");
    }
    void recordOutside(bill, {
      date: date.value,
      amount: cents,
      accountCode: from.value,
      ...(memo.value.trim() !== "" ? { note: memo.value.trim() } : {}),
    });
  });
  save.className = "primary";
  save.disabled = true;
  tick.addEventListener("change", () => {
    save.disabled = !tick.checked;
  });
  const cancel = button("Cancel", () => {
    paying = null;
    redraw("bills");
  });
  actions.append(save, cancel);
  box.append(actions);
  return box;
}

async function replaceBill(before: Invoice, after: Invoice, what: string): Promise<void> {
  const invoices = (state.ledger.invoices ?? []).map((i) => (i === before ? after : i));
  state.ledger = { ...state.ledger, invoices };
  state.persistent = await savePart(state.ledger, "invoices");
  await record("invoice", what, before, after, after.number);
  redraw("bills");
  redraw("invoices");
}

async function recordOutside(bill: Invoice, payment: OutsidePayment): Promise<void> {
  paying = null;
  await replaceBill(
    bill,
    { ...bill, paidOutside: [...(bill.paidOutside ?? []), payment] },
    `${bill.number} ${bill.contact}: ${formatAmount(payment.amount)} paid ${payment.date} from ` +
      `${payment.accountCode}, not through a bank line`,
  );
}

async function removeOutside(bill: Invoice, index: number): Promise<void> {
  const payment = bill.paidOutside?.[index];
  if (payment === undefined) return;
  if (!await askOnPage(`Remove the ${documentMoney(bill, payment.amount)} payment of ${bill.number} on ${payment.date}?`)) return;
  const rest = (bill.paidOutside ?? []).filter((_, i) => i !== index);
  const { paidOutside: _was, ...without } = bill;
  await replaceBill(
    bill,
    rest.length === 0 ? without : { ...without, paidOutside: rest },
    `${bill.number}: removed the ${formatAmount(payment.amount)} payment of ${payment.date}`,
  );
}

/**
 * Bills to pay, as a file for the bank: every approved bill with something
 * owing, ticked when it is due by the payday chosen. One payment a bill, so
 * each shows on the statement under its own number, to match on Reconcile.
 */
function billsBankFile(): void {
  const balances = invoiceBalanceMap();
  const now = today();
  const open = billsInView()
    .map((bill) => ({ bill, balance: balances.get(documentKey(bill)) }))
    .filter((r): r is { bill: Invoice; balance: InvoiceBalance } => r.balance !== undefined)
    .filter((r) => ["Awaiting payment", "Part paid", "Overdue"].includes(documentStatus(r.balance, now)) && r.balance.remaining > 0)
    .sort((a, b) => (a.bill.due ?? a.bill.issued).localeCompare(b.bill.due ?? b.bill.issued));
  if (open.length === 0) {
    void tellOnPage("No approved bills are waiting to be paid.");
    return;
  }
  const contacts = state.ledger.contacts ?? [];
  const payer = entityName(state.entityFilter || open[0]?.bill.entityId) || entityName(billEntities()[0]?.id);
  // A bill in another currency is listed, never ticked: the bank file pays
  // its own currency only, and leaves it out with the reason.
  const home = booksCurrency();
  const foreign = (bill: Invoice): boolean => isForeign(bill.currency, home);
  const dueBy = (date: string): boolean[] => open.map((r) => !foreign(r.bill) && (r.bill.due ?? r.bill.issued) <= date);
  const country = booksCountry().id === "au" ? "au" : "nz";
  openPaymentFile({
    title: "Bills to pay: a file for the bank",
    country,
    payroll: false,
    date: now,
    payer,
    fileName: "bills",
    description: "CREDITORS",
    whereToAdd: "on Customers & vendors, in the supplier's details",
    tickFor: dueBy,
    payments: open.map(({ bill, balance }, i) => ({
      payment: {
        name: bill.contact,
        account: findContact(contacts, bill.contact)?.bankAccount ?? "",
        amount: balance.remaining,
        // Owing in the bill's own currency, so said: the file refuses one not its own.
        currency: bill.currency || home,
        // Their statement: the number on their own invoice. Ours: our bill number.
        reference: bill.reference.trim() !== "" ? bill.reference : bill.number,
        ourParticulars: bill.contact,
        ourReference: bill.number,
      },
      detail:
        `${bill.number}${bill.reference.trim() !== "" ? ` (${bill.reference})` : ""}, due ${bill.due ?? bill.issued}` +
        (foreign(bill) ? `, in ${bill.currency.toUpperCase()}: not for this file` : ""),
      ticked: dueBy(now)[i] === true,
    })),
  });
}

/**
 * Purchase orders: non-posting commitments to suppliers that convert to Draft
 * bills and support line-by-line quantity & amount matching against billed totals.
 */
function purchaseOrdersSection(): HTMLElement {
  const section = document.createElement("section");
  section.className = "purchase-orders-section";
  section.style.marginTop = "2rem";

  const header = document.createElement("div");
  header.style.display = "flex";
  header.style.alignItems = "center";
  header.style.justifyContent = "space-between";
  header.style.gap = "1rem";
  header.style.marginBottom = "0.75rem";
  const h3 = document.createElement("h3");
  h3.textContent = "Purchase orders";
  h3.style.margin = "0";
  const addBtn = button(addingPo ? "Close PO form" : "+ New Purchase Order", () => {
    addingPo = !addingPo;
    redraw("bills");
  });
  header.append(h3, addBtn);
  section.append(header);

  const list = state.ledger.purchaseOrders ?? [];
  // With an entity chosen at the top, its own orders; one given no entity is
  // seen under All entities, as invoices are.
  const shown = state.entityFilter === "" ? list : list.filter((po) => po.entityId === state.entityFilter);

  if (addingPo) {
    const form = document.createElement("div");
    form.className = "invoice-editor";
    const grid = document.createElement("div");
    grid.className = "invoice-fields";
    const field = (label: string, control: HTMLElement): void => {
      const wrap = document.createElement("label");
      const span = document.createElement("span");
      span.textContent = label;
      wrap.append(span, control);
      grid.append(wrap);
    };

    const poNumber = nextPoNumber(list);
    const numInput = document.createElement("input");
    numInput.type = "text";
    numInput.value = poNumber;
    field("PO number", numInput);

    const supplier = document.createElement("input");
    supplier.type = "text";
    supplier.placeholder = "Supplier name";
    field("Supplier", supplier);

    const ref = document.createElement("input");
    ref.type = "text";
    ref.placeholder = "Quote or job ref";
    field("Reference", ref);

    const delivery = document.createElement("input");
    delivery.type = "date";
    delivery.value = today();
    field("Delivery date", delivery);

    const desc = document.createElement("input");
    desc.type = "text";
    desc.placeholder = "Item or service description";
    field("Description", desc);

    const acct = document.createElement("select");
    // The entity the bill will be for, as converting it decides: its own
    // accounts, and those given to no entity.
    const poEntity = state.entityFilter || billEntities()[0]?.id;
    const model = state.ledger.entities ?? emptyEntityModel();
    const ownedBy = (a: { code: string; name: string }): string | undefined => model.accounts[accountEntityKey(a)];
    const expenseAccounts = state.chart
      // What an order is for: a cost (Xero's "Overhead" and "Direct Costs"
      // included), stock, an asset bought, or a prepayment. The type is read
      // as the reports read it; a pattern on the type left out every
      // "Overhead" account and let in Unpaid Expense Claims and the
      // contra accounts (accumulated depreciation, doubtful debts).
      .filter((a) => {
        const type = canonicalType(a.type);
        if (type === "depreciation" || /currency gains|revaluation/.test(type)) return false;
        if (/accumulated depreciation|less accum|provision for/i.test(a.name)) return false;
        return isCostType(a.type) || ["inventory", "fixed asset", "non-current asset", "prepayment"].includes(type);
      })
      .filter((a) => poEntity === undefined || model.entities.length <= 1 || ownedBy(a) === undefined || ownedBy(a) === poEntity)
      .sort((a, b) => (a.code || a.name).localeCompare(b.code || b.name));
    for (const a of expenseAccounts) {
      const opt = document.createElement("option");
      opt.value = a.code || a.name;
      opt.textContent = `${a.code ? `${a.code} ` : ""}${a.name}`;
      acct.append(opt);
    }
    field("Account", acct);

    const qty = document.createElement("input");
    qty.type = "number";
    qty.min = "0.01";
    qty.step = "any";
    qty.value = "1";
    field("Quantity", qty);

    const unitPrice = document.createElement("input");
    unitPrice.type = "text";
    unitPrice.placeholder = "0.00";
    field("Unit price (excl. tax)", unitPrice);

    const gstRate = document.createElement("select");
    const taxLabel = sayTax("GST");
    const defaultRate = noSalesTax() ? 0 : gstPercent();
    const rateChoices: readonly (readonly [string, string])[] = noSalesTax()
      ? [["0", "No tax"]]
      : [[String(defaultRate), `${defaultRate}% ${taxLabel}`], ["0", `No ${taxLabel} (0%)`]];
    for (const [val, lbl] of rateChoices) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = lbl;
      gstRate.append(opt);
    }
    field(noSalesTax() ? "Tax" : taxLabel, gstRate);

    form.append(grid);

    const actions = document.createElement("div");
    actions.className = "invoice-actions";
    const savePo = button("Save Draft PO", async () => {
      if (savePo.disabled) return;
      const sup = supplier.value.trim();
      const d = desc.value.trim();
      const q = Number(qty.value);
      // Read as every other amount is, in the books' own way of writing one ("12,50" too).
      const unitCents = parseAmount(unitPrice.value, booksCurrency()) ?? Number.NaN;
      if (sup === "") return await tellOnPage("Enter a supplier name.");
      if (d === "") return await tellOnPage("Enter a line description.");
      if (!Number.isFinite(q) || q <= 0) return await tellOnPage("Quantity must be greater than zero.");
      if (!Number.isFinite(unitCents) || unitCents <= 0) return await tellOnPage("Enter a valid unit price.");
      const ratePct = Number(gstRate.value);
      const net = Math.round(q * unitCents) as Cents;
      const tax = Math.round((net * ratePct) / 100) as Cents;
      const gross = (net + tax) as Cents;
      const number = numInput.value.trim() || poNumber;
      if (list.some((p) => p.number.trim().toLowerCase() === number.toLowerCase())) {
        return await tellOnPage(`There is already a purchase order ${number}. Give this one another number.`);
      }
      const po: PurchaseOrder = {
        number,
        supplier: sup,
        reference: ref.value.trim(),
        issued: today(),
        deliveryDate: delivery.value || null,
        currency: booksCurrency(),
        status: "Draft",
        lines: [
          {
            description: d,
            accountCode: acct.value,
            taxType: ratePct > 0 ? `${ratePct}% ${taxLabel} on Expenses` : `No ${taxLabel}`,
            quantity: q,
            unitPrice: unitCents as Cents,
            net,
            tax,
            gross,
          },
        ],
        total: gross,
        tax,
        ...(poEntity !== undefined && model.entities.length > 1 ? { entityId: poEntity } : {}),
      };
      savePo.disabled = true;
      const next = [...list, po];
      state.ledger = { ...state.ledger, purchaseOrders: next };
      state.persistent = await savePart(state.ledger);
      await record("purchaseOrders", `Purchase order ${po.number} for ${po.supplier}`, list, next);
      addingPo = false;
      noteBriefly(`Saved purchase order ${po.number}.`);
      redraw("bills");
    });
    savePo.className = "primary";
    actions.append(savePo, button("Cancel", () => { addingPo = false; redraw("bills"); }));
    form.append(actions);
    section.append(form);
  }

  if (shown.length === 0) {
    if (!addingPo) {
      section.append(note(list.length > 0 ? "No purchase orders for this entity. Choose All entities to see the rest." : "No purchase orders yet. Create one to track supplier orders and match them against incoming bills."));
    }
    return section;
  }

  const table = document.createElement("table");
  table.className = "report-table owner-table match-table bills-table";
  const head = document.createElement("thead");
  head.innerHTML = "<tr><th>PO #</th><th>Supplier</th><th>Issued</th><th>Delivery</th><th>Total</th><th>Status</th><th></th></tr>";
  const tbody = document.createElement("tbody");

  const updatePo = async (target: PurchaseOrder, updated: PurchaseOrder, msg: string): Promise<void> => {
    const before = state.ledger.purchaseOrders ?? [];
    const next = before.map((p) => (p === target ? updated : p));
    state.ledger = { ...state.ledger, purchaseOrders: next };
    state.persistent = await savePart(state.ledger);
    await record("purchaseOrders", msg, before, next);
    noteBriefly(msg);
    redraw("bills");
  };

  for (const po of [...shown].reverse()) {
    const tr = document.createElement("tr");
    tr.append(nameCell(po.number), nameCell(po.supplier));
    const issued = nameCell(po.issued);
    issued.classList.add("report-date");
    const deliv = nameCell(po.deliveryDate ?? "");
    deliv.classList.add("report-date");
    // A billed order whose bill was voided is open again: it said "Billed"
    // for a bill that no longer counted, and could be neither billed again
    // nor cancelled.
    const billedAs =
      po.status === "Billed" && po.billedDocument !== undefined
        ? (state.ledger.invoices ?? []).find((i) => documentKey(i) === po.billedDocument)
        : undefined;
    const billGone =
      po.status === "Billed" &&
      (billedAs === undefined || ["voided", "deleted"].includes(billedAs.status.trim().toLowerCase()));
    const open = po.status === "Approved" || po.status === "Sent" || billGone;
    tr.append(
      issued,
      deliv,
      amountCell(money(po.total)),
      nameCell(billGone ? "Approved (its bill was voided)" : po.status),
    );

    const act = document.createElement("td");
    act.className = "report-amount bill-actions";
    if (po.status === "Draft") {
      const app = button("Approve", () => void updatePo(po, { ...po, status: "Approved" }, `Approved ${po.number}.`));
      app.className = "primary";
      act.append(app);
    }
    // An order can be called off until it is billed: approved or sent ones
    // too, which had no way out but a bill.
    if (po.status === "Draft" || open) {
      act.append(
        button("Cancel", async () => {
          if (
            po.status !== "Draft" &&
            !(await askOnPage(`Cancel ${po.number} to ${po.supplier}? It stays in the list as cancelled.`, "Cancel the order", "Keep it"))
          ) {
            return;
          }
          await updatePo(po, { ...po, status: "Cancelled" }, `Cancelled ${po.number}.`);
        }),
      );
    }
    if (open) {
      const conv = button("Convert to Bill", async () => {
        // Once: a second click while the first is saving made a second bill.
        if (conv.disabled) return;
        conv.disabled = true;
        // The next free number in the bills' own series, as the books number
        // them. Counting the bills gave BILL-0003 when a BILL-0003 was there.
        const billNumber = nextInvoiceNumber("purchase", state.ledger.invoices ?? [], numberingFor("purchase"));
        // The order's own entity, whichever is chosen on screen now.
        const entityId = po.entityId ?? (state.entityFilter || billEntities()[0]?.id);
        const rawBill = convertPoToBill(po, { billNumber, issued: today() });
        const bill: Invoice = entityId !== undefined ? { ...rawBill, entityId } : rawBill;
        const billedDoc = documentKey(bill);
        const ordersBefore = state.ledger.purchaseOrders ?? [];
        const ordersAfter = ordersBefore.map((p) => (p === po ? { ...p, status: "Billed" as const, billedDocument: billedDoc } : p));
        state.ledger = {
          ...state.ledger,
          invoices: [...(state.ledger.invoices ?? []), bill],
          purchaseOrders: ordersAfter,
        };
        state.persistent = await savePart(state.ledger, "invoices");
        await record("invoice", `${bill.number} — ${bill.contact}: draft bill from ${po.number}`, null, bill, bill.number);
        await record("purchaseOrders", `${po.number} billed as ${bill.number}`, ordersBefore, ordersAfter);
        noteBriefly(`Created Draft bill ${bill.number} from ${po.number}.`);
        redraw("bills");
      });
      conv.className = "primary";
      act.append(conv);
    }
    if (po.billedDocument !== undefined) {
      act.append(
        button("Check vs Bill", () => {
          const bill = (state.ledger.invoices ?? []).find((i) => documentKey(i) === po.billedDocument);
          if (bill === undefined) {
            void tellOnPage(`Linked bill (${po.billedDocument}) was not found.`);
            return;
          }
          const result = matchPoToBill(po, bill);
          if (result.matched) {
            void tellOnPage(`${po.number} matches bill ${bill.number} exactly (${money(result.orderedTotal)}).`);
          } else {
            const detail = result.lineVariances
              .map(
                (v) =>
                  `Line ${v.lineIndex + 1} (${v.description}): ordered qty ${v.orderedQty} (${money(v.orderedGross)}), ` +
                  `billed qty ${v.billedQty} (${money(v.billedGross)}), variance ${money(v.variance)}`,
              )
              .join("\n");
            void tellOnPage(
              `${po.number} vs ${bill.number} variance: ${money(result.totalVariance)}` +
                (detail !== "" ? `\n${detail}` : ""),
            );
          }
        }),
      );
    }
    tr.append(act);
    tbody.append(tr);
  }
  table.append(head, tbody);
  section.append(table);
  return section;
}

export function wireBills(): void {
  $("bill-new").addEventListener("click", () => startNewBill());
  $("bill-quick").addEventListener("click", () => openQuickEntry("purchase"));
  $("bill-scan").addEventListener("click", () => openScanReceipt());
  $("bill-bankfile").addEventListener("click", () => billsBankFile());
  $<HTMLInputElement>("bill-search").addEventListener("input", () => redraw("bills"));
  $<HTMLSelectElement>("bill-filter").addEventListener("change", () => redraw("bills"));
}
