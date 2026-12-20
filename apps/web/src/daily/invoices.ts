import { accountingDocument, documentMoney, owingInBooks } from "../fx-books.js";
import { bookSettings, invoiceDueDays, numberingFor } from "../book-settings.js";
import { moduleOn } from "../modules.js";
import { creditOnAccountSection, usedInPart } from "./credit-ui.js";
import { attachmentsControl } from "./attachments-ui.js";
import { openQuickEntry } from "./quick-entry.js";
import { openWordingEditor } from "./contacts-page.js";
import { cardPaymentSaid, checkCardPayments, checkCardPaymentsButton, closePayLink, payLinkFor, stripeConnected } from "./stripe-ui.js";
import { ensureSharedInvoicesLoaded, openOnlineInvoiceDialog, sharedMetaFor, storedOnlineInvoiceUrl } from "./online-invoice-ui.js";
import { COMMON_CURRENCIES } from "./currencies-page.js";
import { giveDocument, heldJobs, jobChoices } from "./jobs-page.js";
import type { InvoiceMessage } from "../store.js";
import { redraw } from "../app.js";
import {
  addPostedAccount,
  bankLabel,
  billEntities,
  billsAvailable,
  controlAccountFor,
  entityOfLines,
  invoiceAssignments,
  isDocumentControlAccount,
  invoiceBalanceMap,
  record,
  invoicesInPlay,
  booksStartKnown,
  proposalOpen,
  proposalState,
  reclassify,
  stockAccounts,
  stockTracked, stockShortRefusal, inChosenEntity, chosenEntityName } from "../books.js";
import { combobox } from "../combobox.js";
import { renderRecurring } from "./recurring.js";
import type { Combobox } from "../combobox.js";
import { knownCodes } from "../reconcile.js";
import { $, state } from "../state.js";
import { backendKind, booksReadOnly, openCloudBookId, save as saveLedger, savePart } from "../store.js";
import { callFunction } from "../cloud.js";
import { amountCell, askOnPage, askTextOnPage, download, invoiceCell, nameCell, note, noteBriefly, tellOnPage, wideTable } from "../ui.js";
import { isPersistedGl, syncSourceToPosted } from "../posted-gl.js";
import type { DepositHeld } from "../events.js";
import {
  accountEntityKey,
  applySalesTax,
  billWarnings,
  canonicalCodeFor,
  emptyEntityModel,
  lockedThrough,
  formatAmount,
  gstContent,
  invoiceDocument,
  invoiceEmail,
  cleanDocumentLink,
  emailForContact,
  contactIdFor,
  contactKey,
  documentContactName,
  findContact,
  findItem,
  isTrackedItem,
  isPosted,
  isEstimate,
  linesWithoutAccount,
  looksLikeCreditTypedAsSale,
  negatedDocument,
  matchInvoices,
  nextInvoiceNumber,
  splitAccountLabel,
  splitInvoiceNumber,
  splitPartId,
  NOT_TAXABLE,
  TAXABLE,
  attachmentsOf,
  documentOwner,
  moveAttachments,
  addDays,
  daysBetween,
  fillWording,
  dateLooksWrong,
  isForeign,
  localToday,
  parseAmount,
  documentKey,
  documentNumberOf,
  resolveAllocation,
  DocumentIndex,
  isCreditNote,
  storedFor,
  assignedFor,
  documentSource,
  historicalAccountIn,
  isLiabilityType,
  canonicalType,
  depositPayment,
  depositTax,
  depositUses,
  prepaymentRemaining,
} from "@nzosa/core";
import type {
  Cents,
  CustomerPrepayment,
  SplitPart,
  DocumentKey,
  Entity,
  GstSide,
  GstTreatment,
  OutsidePayment,
  SalesTaxRate,
  Account,
  Invoice,
  InvoiceBalance,
  InvoiceKind,
  InvoiceLine,
  InvoiceSupplier,
  Item,
  Transaction,
} from "@nzosa/core";
import { loadInvoices } from "../migrate/file-intake.js";
import { booksCountry, booksCurrency, booksLocale, booksMoney, documentOptions, noSalesTax, gstPercent, sayTax, taxTypeLabel } from "../country.js";

/**
 * Writing an invoice by hand.
 *
 * Not everything is billed through an accounting system, and an invoice that
 * exists only on paper still has to be matched to the money and still belongs
 * in an accrual result. Without this the app could read invoices and never
 * record one, which meant a whole class of income had nowhere to live.
 *
 * `null` means the form is closed; a number means that invoice is being edited;
 * the empty string means a new one is being written.
 */
/** The document open in the editor, by key (a sale and a bill can share a number); "" for a new one. */
let editingInvoice: DocumentKey | "" | null = null;

/**
 * What the editor held when a save was refused (a lock, or read-only books),
 * for the redraw that follows: rebuilt from the stored document, a new bill
 * came back blank and everything typed was lost. Used once, for the same
 * document only.
 */
let refusedDraft: { key: DocumentKey | ""; built: Invoice } | null = null;

/**
 * Which page the editor is open on.
 *
 * One editor for both, because a bill and an invoice are the same document
 * pointed the other way; but a bill is written on the Bills page, where it
 * opens already a bill, belonging to an entity, as a draft until approved.
 */
let editorOn: "invoices" | "bills" = "invoices";
/** The document a new one is being copied from, or null for a blank one. */
let copyingFrom: Invoice | null = null;
/** The invoice a new credit note is being raised against, from its row's "credit". */
let creditingFrom: Invoice | null = null;

/** The next credit note number: CN- and one more than the highest used. */
function nextCreditNumber(): string {
  let high = 0;
  for (const one of state.ledger.invoices ?? []) {
    const m = /^CN-?(\d+)$/i.exec(one.number.trim());
    if (m !== null) high = Math.max(high, Number(m[1]));
  }
  return `CN-${high + 1}`;
}
/** A new document is a sales receipt: paid at the counter as it is made. */
let newReceipt = false;

/** Who a sale paid at the counter is to, when no name is given. */
/**
 * Who a document is for, compared without case or spacing: its contact's
 * name as it is now where it is linked by id, so a renamed contact's
 * documents still count as theirs.
 */
const whoKey = (document: { contact: string; contactId?: string }): string =>
  contactKey(documentContactName(state.ledger.contacts ?? [], document));

const WALK_IN = "Walk-in customer";
/** Where the account last chosen for receipts is remembered, on this device. */
const RECEIPT_ACCOUNT_KEY = "nzosa.receiptAccount";

/**
 * The accounts takings can sit in until they are banked: cash on hand, a
 * till, undeposited funds. Not a bank account with a feed or a register --
 * the money would arrive there as a line of its own and be counted twice --
 * and not a control, tax or prepaid account.
 */
type EmailPreviewChoice = "send" | "mailto" | "cancel";

interface EmailPreviewResult {
  choice: EmailPreviewChoice;
  subject: string;
  body: string;
}

/** Show a preview of the invoice email (with inline & template editing) before sending. */
function previewInvoiceEmail(opts: {
  fromLabel: string;
  replyTo: string;
  to: string;
  subject: string;
  body: string;
  filename: string;
  attachmentHtml: string;
  canSendDirect: boolean;
  rebuildFromTemplate: () => { subject: string; body: string };
}): Promise<EmailPreviewResult> {
  return new Promise((resolve) => {
    let currentSubject = opts.subject;
    let currentBody = opts.body;
    let editing = false;

    const dialog = document.createElement("dialog");
    dialog.className = "email-preview-dialog";

    const head = document.createElement("div");
    head.className = "email-preview-head";
    const title = document.createElement("h3");
    title.textContent = "Email preview";
    const headRight = document.createElement("div");
    headRight.className = "email-preview-head-actions";
    const editToggle = document.createElement("button");
    editToggle.type = "button";
    editToggle.className = "ghost";
    editToggle.textContent = "Edit text";
    const templateBtn = document.createElement("button");
    templateBtn.type = "button";
    templateBtn.className = "ghost";
    templateBtn.textContent = "Edit template";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "email-preview-close";
    closeBtn.setAttribute("aria-label", "Close preview");
    closeBtn.textContent = "\u00d7";
    headRight.append(editToggle, templateBtn, closeBtn);
    head.append(title, headRight);

    const meta = document.createElement("dl");
    meta.className = "email-preview-meta";
    const subjectDd = document.createElement("dd");
    const addMeta = (label: string, value: string, ddEl?: HTMLElement): void => {
      if (value === "" && ddEl === undefined) return;
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = ddEl ?? document.createElement("dd");
      dd.textContent = value;
      meta.append(dt, dd);
    };
    addMeta("From", opts.fromLabel);
    if (opts.replyTo !== "") addMeta("Reply-To", opts.replyTo);
    addMeta("To", opts.to !== "" ? opts.to : "(choose recipient in your mail program)");
    addMeta("Subject", currentSubject, subjectDd);

    const card = document.createElement("div");
    card.className = "email-preview-card";
    const logoSrc = opts.attachmentHtml.match(
      /<img\s+class="logo"\s+src="(data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+)"/i,
    )?.[1];

    const renderPreviewCard = (): void => {
      subjectDd.textContent = currentSubject;
      card.textContent = "";
      if (logoSrc !== undefined && opts.canSendDirect) {
        const logoWrap = document.createElement("div");
        logoWrap.className = "email-preview-logo";
        const img = document.createElement("img");
        img.src = logoSrc;
        img.alt = "Business logo";
        logoWrap.append(img);
        card.append(logoWrap);
      }
      const paragraphs = currentBody.split(/\r?\n\r?\n+/);
      for (const para of paragraphs) {
        const p = document.createElement("p");
        const lines = para.split(/\r?\n/);
        lines.forEach((line, idx) => {
          if (idx > 0) p.append(document.createElement("br"));
          p.append(document.createTextNode(line));
        });
        card.append(p);
      }
    };

    const editorWrap = document.createElement("div");
    editorWrap.className = "email-preview-editor";
    editorWrap.hidden = true;
    const subjLabel = document.createElement("label");
    subjLabel.textContent = "Subject";
    const subjInput = document.createElement("input");
    subjInput.type = "text";
    subjInput.value = currentSubject;
    subjLabel.append(subjInput);
    const bodyLabel = document.createElement("label");
    bodyLabel.textContent = "Message";
    const bodyInput = document.createElement("textarea");
    bodyInput.rows = 8;
    bodyInput.value = currentBody;
    bodyLabel.append(bodyInput);
    editorWrap.append(subjLabel, bodyLabel);

    subjInput.addEventListener("input", () => {
      currentSubject = subjInput.value;
      subjectDd.textContent = currentSubject;
    });
    bodyInput.addEventListener("input", () => {
      currentBody = bodyInput.value;
    });

    editToggle.addEventListener("click", () => {
      editing = !editing;
      editorWrap.hidden = !editing;
      card.hidden = editing;
      editToggle.textContent = editing ? "Preview" : "Edit text";
      if (!editing) renderPreviewCard();
      else bodyInput.focus();
    });

    templateBtn.addEventListener("click", () => {
      openWordingEditor(() => {
        const updated = opts.rebuildFromTemplate();
        currentSubject = updated.subject;
        currentBody = updated.body;
        subjInput.value = currentSubject;
        bodyInput.value = currentBody;
        renderPreviewCard();
      });
    });

    renderPreviewCard();

    const attachmentRow = document.createElement("div");
    attachmentRow.className = "email-preview-attachment";
    const fileLabel = document.createElement("span");
    fileLabel.textContent = opts.canSendDirect
      ? `Attachment: ${opts.filename}`
      : `File to attach (downloaded): ${opts.filename}`;
    const viewFile = document.createElement("button");
    viewFile.type = "button";
    viewFile.className = "ghost";
    viewFile.textContent = "Preview invoice";
    viewFile.addEventListener("click", () => {
      const blob = new Blob([opts.attachmentHtml], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      window.open(url, "_blank", "noopener");
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    });
    attachmentRow.append(fileLabel, viewFile);

    const actions = document.createElement("div");
    actions.className = "email-preview-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.textContent = "Cancel";
    actions.append(cancelBtn);

    let answered = false;
    const finish = (choice: EmailPreviewChoice): void => {
      if (answered) return;
      answered = true;
      dialog.close();
      dialog.remove();
      resolve({ choice, subject: currentSubject.trim() || opts.subject, body: currentBody });
    };

    if (opts.canSendDirect && opts.to !== "") {
      const mailtoBtn = document.createElement("button");
      mailtoBtn.type = "button";
      mailtoBtn.textContent = "Use my mail program";
      mailtoBtn.addEventListener("click", () => finish("mailto"));
      const sendBtn = document.createElement("button");
      sendBtn.type = "button";
      sendBtn.className = "primary";
      sendBtn.textContent = "Send email";
      sendBtn.addEventListener("click", () => finish("send"));
      actions.append(mailtoBtn, sendBtn);
    } else {
      const mailtoBtn = document.createElement("button");
      mailtoBtn.type = "button";
      mailtoBtn.className = "primary";
      mailtoBtn.textContent = "Open in mail program";
      mailtoBtn.addEventListener("click", () => finish("mailto"));
      actions.append(mailtoBtn);
    }

    closeBtn.addEventListener("click", () => finish("cancel"));
    cancelBtn.addEventListener("click", () => finish("cancel"));
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish("cancel");
    });
    // No closing on a click outside the box: the message can be edited here,
    // and a stray click beside it threw the edits away.

    dialog.append(head, meta, card, editorWrap, attachmentRow, actions);
    document.body.append(dialog);
    dialog.showModal();
  });
}

/**
 * A key naming one email send, for the server to recognise a repeat: a digest
 * of what is sent and to whom, and the quarter-hour it was asked for in.
 */
async function sameSendKey(parts: readonly string[]): Promise<string> {
  const quarter = Math.floor(Date.now() / (15 * 60 * 1000));
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  try {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex}:${quarter}`;
  } catch {
    // No digest to hand (an insecure page): each send its own, as before.
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
}

function receiptAccounts(): { value: string; label: string }[] {
  // By the one list of types: a bank or a current asset. Matched on the word
  // "bank", Xero's 497 Bank Revaluations -- an expense -- was offered here.
  const fits = (type: string): boolean => canonicalType(type) === "bank" || canonicalType(type) === "current asset";
  const never = /gst|vat|payable|receivable|tax|provision|prepay|inventory|stock|suspense|rounding|historical|tracking|bond|loan|depreciation|held by|manager|agent/i;
  return state.chart
    .filter((a) => fits(a.type) && !never.test(`${a.type} ${a.name}`))
    .filter((a) => (a.ledgerAccount ?? "").trim() === "")
    .map((a) => ({ value: a.code.trim() === "" ? a.name : `${a.name} - ${a.code.trim()}`, label: `${a.code ? `${a.code} ` : ""}${a.name}` }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * A Cash on hand account, added to the chart for takings to sit in: the
 * sale's entity's, with its code ending (090KC), so its lines are posted
 * with that entity frozen on them (P9). Made with a plain code and no owner,
 * its line was posted with no entity at all (F33).
 */
async function addCashOnHand(entityId: string | undefined): Promise<string> {
  const model = state.ledger.entities ?? emptyEntityModel();
  const owner =
    model.entities.find((e) => e.id === entityId) ?? (model.entities.length === 1 ? model.entities[0] : undefined);
  if (owner === undefined && model.entities.length > 1) {
    await tellOnPage("Choose whose sale this is at the top of the page first, so the cash account is that entity's.");
    return "";
  }
  const ending = owner?.codeSuffix ?? "";
  const taken = new Set(state.chart.map((a) => a.code.trim().toUpperCase()));
  let code = "";
  for (let n = 90; n < 100 && code === ""; n += 1) {
    const candidate = `${String(n).padStart(3, "0")}${ending}`;
    if (!taken.has(candidate.toUpperCase())) code = candidate;
  }
  const account: Account = {
    code,
    name: "Cash on hand",
    type: "Current Asset",
    taxCode: "No GST",
    description: "Takings until they are banked.",
    gstTreatment: "out-of-scope",
  };
  const chart = [...state.chart, account];
  state.chart = chart;
  if (owner !== undefined && model.entities.length > 0) {
    const entities = { ...model, accounts: { ...model.accounts, [accountEntityKey(account)]: owner.id } };
    state.ledger = { ...state.ledger, chart, entities };
    state.persistent = await savePart(state.ledger, "chart", "entities");
  } else {
    state.ledger = { ...state.ledger, chart };
    state.persistent = await savePart(state.ledger, "chart");
  }
  await record("chart", `${code} Cash on hand added, for sales receipts`, null, account, `${code}|Cash on hand`);
  return code === "" ? account.name : `${account.name} - ${code}`;
}

/**
 * The GST treatments an invoice line can carry, named as Xero New Zealand
 * names them (the page shows each country's own words, `taxTypeLabel`).
 * Whether a line carries GST is all they say; the rate is the books' own.
 */
const INVOICE_TAX_TYPES = [
  { value: "15% GST on Income", label: "15% GST on Income", taxable: true },
  { value: "Zero Rated", label: "Zero rated", taxable: false },
  { value: "GST Exempt", label: "Exempt", taxable: false },
  { value: "No GST", label: "No GST", taxable: false },
] as const;

/** And a bill's, which Xero names for the side of the return they claim on. */
const BILL_TAX_TYPES = [
  { value: "15% GST on Expenses", label: "15% GST on Expenses", taxable: true },
  { value: "Zero Rated Expenses", label: "Zero rated", taxable: false },
  { value: "GST Exempt", label: "Exempt", taxable: false },
  { value: "No GST", label: "No GST", taxable: false },
] as const;

/** The treatments offered for a document of this kind, keeping one it already has. */
function taxTypesFor(kind: InvoiceKind): readonly { value: string; label: string; taxable: boolean }[] {
  return kind === "purchase" ? BILL_TAX_TYPES : INVOICE_TAX_TYPES;
}

/** Whether a treatment carries GST, whichever list or country it came from. */
function isTaxable(taxType: string): boolean {
  // Xero New Zealand writes the rate ("15% GST on Income"); Xero Australia
  // does not ("GST on Income", "GST on Capital"). Both charge the books' rate.
  return /15%|10%/.test(taxType) || /^\s*gst on (income|expenses|capital)\b/i.test(taxType);
}

/**
 * Invoices: what has been billed, and what has been paid against it.
 *
 * A bank line says money arrived; an invoice says what it was for and when it
 * was earned. The two are different facts, and a set of books on the payments
 * basis still needs both -- the invoice to know what is owed, the payment to
 * know when it is taxable.
 *
 * Which is why an invoice here is never quietly settled by an amount that
 * happens to agree. Matching is proposed and accepted, and the acceptance is
 * recorded, so a debtors figure can be defended by pointing at the decision
 * rather than at a coincidence of numbers.
 */

function suggestInvoiceNumber(kind: InvoiceKind): string {
  return nextInvoiceNumber(kind, state.ledger.invoices ?? [], numberingFor(kind));
}

/** The due date a new document gets from Settings, or none. */
function dueAfter(day: string, days: number | undefined): string | null {
  if (days === undefined) return null;
  const at = new Date(`${day}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

function blankInvoice(): Invoice {
  const today = localToday();
  if (editorOn === "bills") {
    // The entity chosen at the top, when it keeps bills; the only one that
    // does, when there is one.
    const keepers = billEntities();
    const entity = keepers.find((e) => e.id === state.entityFilter) ?? (keepers.length === 1 ? keepers[0] : undefined);
    const registered = entity?.gstRegistered !== false;
    return {
      number: suggestInvoiceNumber("purchase"),
      kind: "purchase",
      contact: "",
      reference: "",
      issued: today,
      due: dueAfter(today, bookSettings().billDueDays),
      total: 0,
      tax: 0,
      paid: 0,
      outstanding: 0,
      currency: booksCurrency(),
      status: "Draft",
      lines: [{
        description: "", accountCode: "", taxType: registered && !noSalesTax() ? "15% GST on Expenses" : "No GST",
        net: 0, tax: 0, gross: 0,
      }],
      ...(entity !== undefined ? { entityId: entity.id } : {}),
    };
  }
  return {
    number: suggestInvoiceNumber("sales"),
    kind: "sales",
    contact: "",
    reference: "",
    issued: today,
    due: dueAfter(today, invoiceDueDays()),
    total: 0,
    tax: 0,
    paid: 0,
    outstanding: 0,
    currency: booksCurrency(),
    status: "Awaiting Payment",
    lines: [{ description: "", accountCode: "", taxType: noSalesTax() ? "No GST" : "15% GST on Income", net: 0, tax: 0, gross: 0 }],
  };
}

/**
 * A new document with another's customer or supplier, lines and terms: a new
 * number, dated today, nothing paid, and due as many days after today as the
 * original was after its own date.
 */
function copyOf(from: Invoice): Invoice {
  const blank = blankInvoice();
  const days = from.due === null ? null : daysBetween(from.issued, from.due);
  const due = days === null ? null : addDays(blank.issued, days);
  const { paidOutside: _paid, documentLink: _link, broughtForward: _bf, ...rest } = from;
  return {
    ...rest,
    number: blank.number,
    // Theirs belonged to the one copied: a supplier's invoice number, a customer's order.
    reference: "",
    issued: blank.issued,
    due,
    status: blank.status,
    paid: 0,
    outstanding: 0,
    lines: from.lines.map((l) => ({ ...l })),
  };
}

/** Saved invoice messages, whole, as one change on History. */
async function keepInvoiceMessages(next: InvoiceMessage[], what: string): Promise<void> {
  const before = state.ledger.invoiceMessages ?? [];
  state.ledger = { ...state.ledger, invoiceMessages: next };
  state.persistent = await saveLedger(state.ledger);
  await record("invoiceMessages", what, before, next);
}

/** What an estimate is called where the books are kept: a quote in New Zealand. */
function quoteWord(): "Quote" | "Estimate" {
  return booksCountry().id === "nz" ? "Quote" : "Estimate";
}

/**
 * Cents from what someone typed, read the way bank files are: "1,234.50",
 * "12,50" and "$12.50" all mean what they say, in the books' own currency
 * places. Nothing typed is 0; something that is not an amount is 0 too, but
 * saving stops first and says which (`unreadableAmounts`).
 */
function parseMoney(text: string): number {
  if (text.trim() === "") return 0;
  return parseAmount(text, booksCurrency()) ?? 0;
}

/** Amounts typed in the editor that are not amounts at all, to stop a save that would make them 0. */
function unreadableAmounts(): string[] {
  return [...document.querySelectorAll<HTMLInputElement>(".invoice-line .line-gross, .invoice-paid")]
    .map((input) => input.value.trim())
    .filter((text) => text !== "" && parseAmount(text, booksCurrency()) === null);
}

export function renderInvoiceEditor(): void {
  // Both pages have a place for the editor; only the one it is open on shows it.
  const invoiceHost = document.getElementById("invoice-editor");
  const billHost = document.getElementById("bill-editor");
  if (invoiceHost) invoiceHost.textContent = "";
  if (billHost) billHost.textContent = "";
  const host = editorOn === "bills" ? billHost : invoiceHost;
  if (host === null || editingInvoice === null) return;
  const asBill = editorOn === "bills";

  const existing =
    editingInvoice === ""
      ? undefined
      : (state.ledger.invoices ?? []).find((i) => documentKey(i) === editingInvoice);
  // A working copy: nothing reaches the ledger until Save, so closing the form
  // leaves the invoice exactly as it was.
  const kept = refusedDraft !== null && refusedDraft.key === editingInvoice ? refusedDraft.built : null;
  refusedDraft = null;
  const draft: Invoice = kept !== null
    ? { ...kept, lines: kept.lines.map((l) => ({ ...l })) }
    : existing
      ? { ...existing, lines: existing.lines.map((l) => ({ ...l })) }
      : creditingFrom !== null
        ? // Its lines as positive amounts, typed as a credit: saving turns them round.
          { ...copyOf(creditingFrom), number: nextCreditNumber(), reference: creditingFrom.number, due: null }
        : copyingFrom !== null
          ? copyOf(copyingFrom)
          : blankInvoice();
  const copiedFrom = existing === undefined ? copyingFrom : null;
  copyingFrom = null;
  const creditFor = existing === undefined ? creditingFrom : null;
  creditingFrom = null;
  // A sale paid as it is made: no due date, nothing owing, the money in a
  // cash or till account until it is banked.
  const asReceipt = !asBill && (existing !== undefined ? existing.receipt === true : newReceipt || copiedFrom?.receipt === true);
  if (asReceipt && existing === undefined && draft.contact.trim() === "") draft.contact = WALK_IN;

  const box = document.createElement("div");
  box.className = "invoice-editor";

  const heading = document.createElement("h3");
  heading.textContent = existing
    ? `Edit ${existing.number}${asReceipt ? ", a sales receipt" : ""}`
    : creditFor !== null
      ? `New credit note for ${creditFor.number}`
      : `${asBill ? "New bill" : asReceipt ? "New sales receipt" : "New invoice"}${copiedFrom !== null ? `, copied from ${copiedFrom.number}` : ""}`;
  box.append(heading);

  const grid = document.createElement("div");
  grid.className = "invoice-fields";

  const field = (
    label: string,
    control: HTMLElement,
    hint?: string,
  ): HTMLLabelElement => {
    const wrap = document.createElement("label");
    const name = document.createElement("span");
    name.textContent = label;
    wrap.append(name, control);
    if (hint !== undefined) {
      const small = document.createElement("small");
      small.textContent = hint;
      wrap.append(small);
    }
    grid.append(wrap);
    return wrap;
  };

  const text = (value: string, placeholder = ""): HTMLInputElement => {
    const input = document.createElement("input");
    input.type = "text";
    input.value = value;
    input.placeholder = placeholder;
    return input;
  };

  const number = text(draft.number);
  field(asBill ? "Bill number" : "Invoice number", number, asBill ? "Ours, for finding it again." : undefined);

  const kind = document.createElement("select");
  for (const [value, label] of [
    ["sales", "Sales invoice (money in)"],
    // Said as what it is: amounts typed positive, saved as a credit. A credit
    // note was otherwise whatever had a negative total, and typing the credit
    // as positive amounts posted a second sale.
    ["credit", "Credit note (money back to a customer)"],
    ["purchase", "Bill (money out)"],
  ] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    option.selected =
      value === "credit"
        ? draft.kind === "sales" && (creditFor !== null || draft.total < 0)
        : value === "sales"
          ? draft.kind === "sales" && creditFor === null && draft.total >= 0
          : draft.kind === value;
    kind.append(option);
  }
  // A bill written on the Bills page is a bill; the choice is only offered
  // where either could be meant.
  const typeField = field("Type", kind);
  typeField.hidden = asBill || asReceipt;

  // Changing what the document is changes what it is called, but only while the
  // number is still the one offered: a number typed by hand is a decision, and
  // an invoice already raised keeps the number it was issued under.
  let offered = number.value;
  kind.addEventListener("change", () => {
    if (existing !== undefined || number.value !== offered) return;
    offered = kind.value === "credit" ? nextCreditNumber() : suggestInvoiceNumber(kind.value as InvoiceKind);
    number.value = offered;
  });

  const contact = text(draft.contact, asBill ? "Who sent the bill" : "Who it is to, or from");
  contact.autocomplete = "off";
  field(asBill ? "Supplier" : "Contact", contact);
  // Offer customers or vendors on record, plus names already used on past
  // invoices/bills (deduplicated case-insensitively), with distinct datalist IDs
  // per page so a hidden editor never shadows the active one.
  const seenNames = new Map<string, string>();
  for (const one of state.ledger.contacts ?? []) {
    if (one.active === false) continue;
    if (one.kind !== "both" && one.kind !== (asBill ? "vendor" : "customer")) continue;
    const trimmed = one.name.trim();
    if (trimmed !== "" && !seenNames.has(trimmed.toLowerCase())) seenNames.set(trimmed.toLowerCase(), trimmed);
  }
  for (const inv of state.ledger.invoices ?? []) {
    if ((inv.kind === "purchase") !== asBill) continue;
    const trimmed = documentContactName(state.ledger.contacts ?? [], inv).trim();
    if (trimmed !== "" && !seenNames.has(trimmed.toLowerCase())) seenNames.set(trimmed.toLowerCase(), trimmed);
  }
  const contactNames = [...seenNames.values()].sort((a, b) => a.localeCompare(b));
  if (contactNames.length > 0) {
    const list = document.createElement("datalist");
    list.id = asBill ? "bill-contacts" : "invoice-contacts";
    for (const name of contactNames) {
      const option = document.createElement("option");
      option.value = name;
      list.append(option);
    }
    contact.setAttribute("list", list.id);
    contact.after(list);
  }

  // Where the "email" button sends it. Sales only: a bill's sender is not
  // somebody these books write to.
  const email = text(draft.email ?? "", "customer@example.com");
  email.type = "email";
  if (!asBill) field("Email", email, "Optional. Used to address the message when you email the invoice.");
  // A customer already written to keeps the address used last time. Only an
  // empty box is filled: one typed by hand is a decision.
  const fillFromContact = (): void => {
    // A vendor's usual account, on a first line that has none yet.
    if (asBill) {
      const usual = findContact(state.ledger.contacts ?? [], contact.value)?.defaultAccount;
      const first = lineHost.querySelector<HTMLElement>(".invoice-line");
      const picker = first === null ? undefined : lineAccounts.get(first);
      if (usual !== undefined && picker !== undefined && picker.value === "") picker.choose(accountLabelFor(usual));
    }
    if (asBill || email.value.trim() !== "") return;
    const remembered =
      emailForContact(state.ledger.invoices ?? [], contact.value) ??
      findContact(state.ledger.contacts ?? [], contact.value)?.email ??
      null;
    if (remembered !== null) email.value = remembered;
  };
  contact.addEventListener("change", fillFromContact);
  contact.addEventListener("input", () => {
    if (seenNames.has(contact.value.trim().toLowerCase())) fillFromContact();
  });

  // Only the link is kept: the file stays in the owner's own Drive or Dropbox.
  const documentLink = text(draft.documentLink ?? "", "https://drive.google.com/…");
  documentLink.type = "url";
  field(
    "Document link",
    documentLink,
    "Optional. A share link to the PDF or receipt in your own Google Drive or Dropbox" +
      (existing ? ", or attach the file below." : ". Once saved, the file itself can be attached."),
  );

  const reference = text(draft.reference, asBill ? "e.g. INV-2041" : "");
  field(
    asBill ? "Supplier's invoice number" : "Reference",
    reference,
    asBill ? "As it appears on the bill, so it can be found on their statement." : undefined,
  );

  // Whose debt this is. Only the entities that keep bills are offered, and a
  // bill already belonging to another keeps it rather than losing it here.
  const entity = document.createElement("select");
  const keepers = billEntities();
  const allEntities = (state.ledger.entities ?? emptyEntityModel()).entities;
  const entityChoices = [
    ...keepers,
    ...allEntities.filter((e) => e.id === draft.entityId && !keepers.includes(e)),
  ];
  if (draft.entityId === undefined || !entityChoices.some((e) => e.id === draft.entityId)) {
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "Choose the entity";
    entity.append(none);
  }
  for (const one of entityChoices) {
    const option = document.createElement("option");
    option.value = one.id;
    option.textContent = one.name;
    option.selected = one.id === draft.entityId;
    entity.append(option);
  }
  const entityField = field("Entity", entity, "Whose bill it is: its costs, its GST and its payables.");

  // The job it is for, where jobs are kept: the customer's own listed first.
  const jobPick = document.createElement("select");
  const wasJob = existing === undefined ? "" : (assignedFor(heldJobs().assigned, documentSource(existing)) ?? "");
  const fillJobs = (): void => {
    const chosen = jobPick.value === "" && jobPick.options.length === 0 ? wasJob : jobPick.value;
    jobPick.textContent = "";
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "No job";
    jobPick.append(none);
    const offered = jobChoices(contact.value);
    const current = heldJobs().jobs.find((j) => j.id === chosen);
    if (current !== undefined && !offered.includes(current)) offered.unshift(current);
    for (const job of offered) {
      const option = document.createElement("option");
      option.value = job.id;
      option.textContent = job.customer.trim() === "" ? job.name : `${job.name} (${job.customer})`;
      jobPick.append(option);
    }
    jobPick.value = offered.some((j) => j.id === chosen) ? chosen : "";
  };
  if (moduleOn("jobs") && heldJobs().jobs.length > 0) {
    fillJobs();
    contact.addEventListener("change", fillJobs);
    field("Job", jobPick, asBill ? "The job this cost belongs to, if any." : "The job this is for, if any.");
  }
  entityField.hidden = !asBill || (entityChoices.length <= 1 && draft.entityId !== undefined);

  // The currency it is written in, where the books keep others: its amounts
  // are in it, and the books count it at its date's rate.
  const currency = document.createElement("select");
  const currencies = [...new Set([booksCurrency(), draft.currency, ...Object.keys(state.ledger.fxRates ?? {}), ...COMMON_CURRENCIES])].filter((c) => c !== "");
  for (const c of currencies) {
    const option = document.createElement("option");
    option.value = c;
    option.textContent = c;
    option.selected = c === (draft.currency || booksCurrency());
    currency.append(option);
  }
  if (moduleOn("currencies") || isForeign(draft.currency, booksCurrency())) {
    field("Currency", currency, "The amounts below are in it. Its rate is set on Currencies.");
  }

  const issued = document.createElement("input");
  issued.type = "date";
  issued.value = draft.issued;
  const issuedField = field(
    asBill ? "Bill date" : asReceipt ? "Sold on" : "Issued",
    issued,
    asBill ? sayTax("The date on the bill: when the cost and its GST fall.") : asReceipt ? "And paid for, the same day." : undefined,
  );
  // A document dated before the books start is not posted: what was owing then
  // belongs in the opening balances. Said as the date is chosen, not found later
  // as an invoice that shows as owing and is in no report.
  const beforeStart = document.createElement("small");
  beforeStart.className = "invoice-before-start";
  issuedField.append(beforeStart);
  const sayBeforeStart = (): void => {
    const start = booksStartKnown();
    const early = start !== undefined && issued.value !== "" && issued.value < start;
    beforeStart.hidden = !early;
    if (!early) return;
    const day = new Date(`${start}T00:00:00`).toLocaleDateString(booksLocale(), { day: "numeric", month: "long", year: "numeric" });
    // With the opening aged list loaded, an early document is shown only where
    // that list has it as owing: one entered since is kept in the file, not shown.
    const agedList = (state.ledger.openingDocuments ?? []).some((list) => list.kind === (asBill ? "purchase" : "sales"));
    const aged = asBill ? "aged payables" : "aged receivables";
    const control = asBill ? "accounts payable" : "accounts receivable";
    // Without an aged list, one entered here is brought in as Xero does: what
    // was still owing on it opens in the receivable or payable on the start day.
    const broughtIn =
      !agedList && historicalAccountIn(state.chart) !== null && (existing === undefined || existing.enteredHere === true);
    beforeStart.textContent = broughtIn
      ? `Before these books start, on ${day}. Its ${asBill ? "cost" : "sale"} was last year's and is not posted again; ` +
        `what was still owing on it on that day opens in ${control}, as in Xero. Opening balances compares the ` +
        `documents with any opening figure for ${control}.`
      : `Before these books start, on ${day}. It is not posted: what was ${asBill ? "owed to suppliers" : "owed to you"} on that day ` +
        `goes in the opening balances, under ${control}. ` +
        (agedList
          ? `These books have the opening ${aged}, so it is kept but not shown here unless that list has it as still owing.`
          : "Until it is there, it shows as owing here but is in no report.");
  };
  issued.addEventListener("input", sayBeforeStart);
  issued.addEventListener("change", sayBeforeStart);
  sayBeforeStart();

  const due = document.createElement("input");
  due.type = "date";
  due.value = draft.due ?? "";
  field("Due", due, "Optional.").hidden = asReceipt;
  // The default due date is so many days after the date: keyed in late, an
  // invoice dated last month kept a due date counted from today, and aged late.
  // It follows the date only while it is still the default it was given; one
  // typed in is left alone.
  const termDays = asBill ? bookSettings().billDueDays : invoiceDueDays();
  let dueFollows = existing === undefined && draft.due !== null && draft.due === dueAfter(draft.issued, termDays);
  due.addEventListener("input", () => {
    dueFollows = false;
  });
  issued.addEventListener("change", () => {
    if (!dueFollows || issued.value === "") return;
    due.value = dueAfter(issued.value, termDays) ?? due.value;
  });

  // Where the takings sit until they are banked. When they are, that bank
  // line is coded to the same account, which empties it again.
  const into = document.createElement("select");
  const fillInto = (chosen: string): void => {
    into.textContent = "";
    const choices = receiptAccounts();
    if (choices.length === 0) {
      const none = document.createElement("option");
      none.value = "";
      none.textContent = "Choose the account";
      into.append(none);
    }
    for (const choice of choices) {
      const option = document.createElement("option");
      option.value = choice.value;
      option.textContent = choice.label;
      into.append(option);
    }
    if (!state.chart.some((a) => a.name.trim().toLowerCase() === "cash on hand")) {
      const add = document.createElement("option");
      add.value = "new";
      add.textContent = "Add a Cash on hand account…";
      into.append(add);
    }
    const known = (value: string): boolean => choices.some((c) => c.value === value);
    let remembered = "";
    try {
      remembered = localStorage.getItem(RECEIPT_ACCOUNT_KEY) ?? "";
    } catch {
      remembered = "";
    }
    into.value = known(chosen) ? chosen : known(remembered) ? remembered : (choices[0]?.value ?? "");
  };
  const wasInto = draft.paidOutside?.find((p) => p.writeOff !== true && p.deposit === undefined)?.accountCode ?? "";
  if (asReceipt) {
    fillInto(wasInto);
    if (wasInto !== "" && into.value !== wasInto) {
      // An account no longer offered keeps its place on the receipt it paid.
      const option = document.createElement("option");
      option.value = wasInto;
      option.textContent = wasInto;
      into.prepend(option);
      into.value = wasInto;
    }
    into.addEventListener("change", () => {
      if (into.value !== "new") return;
      void addCashOnHand(draft.entityId ?? (state.entityFilter !== "" ? state.entityFilter : undefined)).then((made) => fillInto(made));
    });
    field(
      "Paid into",
      into,
      "Cash, a till or undeposited funds: where the money is until it is banked. Code that deposit to the same account.",
    );
  }

  // A bill's status is one of three decisions, not free text: the rest --
  // part paid, paid, overdue -- are worked out from the money.
  const statusChoice = document.createElement("select");
  for (const [value, label] of [
    ["Draft", "Draft: not in the books yet"],
    // An order placed with a supplier: not owed until the bill comes.
    ...(booksCountry().id === "nz" ? [] : ([["Purchase order", "Purchase order: ordered, not owed yet"]] as const)),
    ["Awaiting Payment", "Approved: in the books"],
    ["Voided", "Voided: taken back out"],
  ] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    statusChoice.append(option);
  }
  const said = draft.status.trim().toLowerCase();
  statusChoice.value =
    said === "purchase order"
      ? "Purchase order"
      : said === "draft" || said === "submitted" || said === "awaiting approval"
      ? "Draft"
      : said === "voided" || said === "deleted"
        ? "Voided"
        : "Awaiting Payment";
  const statusText = text(draft.status);
  // The usual statuses offered as it is typed, so a typo is not saved as a
  // status nothing recognises; anything else can still be typed.
  const statusList = document.createElement("datalist");
  statusList.id = "invoice-status-choices";
  for (const value of ["Awaiting Payment", "Draft", "Voided"]) {
    const option = document.createElement("option");
    option.value = value;
    statusList.append(option);
  }
  statusText.setAttribute("list", statusList.id);
  box.append(statusList);
  const status = asBill ? statusChoice : statusText;
  field("Status", status).hidden = asReceipt;

  const paid = text(draft.paid === 0 ? "" : (draft.paid / 100).toFixed(2));
  paid.placeholder = "0.00";
  paid.classList.add("invoice-paid");
  const paidField = field("Already paid", paid, `What the file this came from has as paid on it.`);
  // A document's payments are bank lines matched on Reconcile, or (for a bill)
  // a payment recorded on the Bills page with its date and account. A bare
  // figure here would have neither: typed on an invoice made here, the
  // Invoices page showed it part paid while nothing was posted. Only a
  // document brought in with a paid figure keeps the box.
  paidField.hidden = draft.paid === 0 || asReceipt;

  // United States sales tax: one rate for the invoice, the place the sale is
  // made, added on top of the taxable lines and owed in the rate's account.
  const usTax = !asBill && booksCountry().id === "us";
  const rates = (): SalesTaxRate[] => state.ledger.salesTaxRates ?? [];
  const taxRate = document.createElement("select");
  const fillRates = (chosen: string): void => {
    taxRate.textContent = "";
    const add = (value: string, label: string): void => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      taxRate.append(option);
    };
    add("", "No sales tax");
    for (const rate of rates()) {
      if (rate.active === false && rate.id !== chosen) continue;
      add(rate.id, `${rate.name} ${rate.percent}%`);
    }
    add("new", "Add a rate…");
    taxRate.value = rates().some((r) => r.id === chosen) ? chosen : "";
  };
  const exemptOf = (name: string): boolean => findContact(state.ledger.contacts ?? [], name)?.taxExempt === true;
  // A new invoice takes the rate the last one was charged at, unless its
  // customer is exempt.
  const lastRate =
    [...(state.ledger.invoices ?? [])].reverse().find((i) => i.kind === "sales" && i.salesTaxRateId !== undefined)
      ?.salesTaxRateId ?? "";
  fillRates(existing !== undefined ? (draft.salesTaxRateId ?? "") : exemptOf(draft.contact) ? "" : lastRate);
  const rateField = field("Sales tax", taxRate, "The rate where the sale is made: state, county and city together.");
  const exemptNote = document.createElement("small");
  exemptNote.textContent = "This customer is tax exempt.";
  rateField.append(exemptNote);

  // A rate added from here: its name, its percentage, and the account it is owed in.
  const owedIn = state.chart.filter((a) => isLiabilityType(a.type));
  const newRate = document.createElement("div");
  newRate.className = "invoice-new-rate";
  const rateName = text("", "e.g. Seattle, WA");
  rateName.setAttribute("aria-label", "Rate name");
  const ratePercent = text("", "10.35");
  ratePercent.inputMode = "decimal";
  ratePercent.setAttribute("aria-label", "Rate percent");
  const rateAccount = document.createElement("select");
  rateAccount.setAttribute("aria-label", "Owed in account");
  for (const account of owedIn) {
    const option = document.createElement("option");
    option.value = account.code;
    option.textContent = account.code === "" ? account.name : `${account.code} ${account.name}`;
    rateAccount.append(option);
  }
  const salesTaxAccount = owedIn.find((a) => /sales tax/i.test(a.name));
  if (salesTaxAccount !== undefined) rateAccount.value = salesTaxAccount.code;
  else {
    // Books brought from elsewhere may have nowhere to owe it: one is made.
    const make = document.createElement("option");
    make.value = "new";
    make.textContent = "Sales tax payable (a new account)";
    rateAccount.prepend(make);
    rateAccount.value = "new";
  }
  const keepRate = document.createElement("button");
  keepRate.type = "button";
  keepRate.className = "small";
  keepRate.textContent = "Add rate";
  const rateProblem = document.createElement("small");
  keepRate.addEventListener("click", () => {
    const percent = Number(ratePercent.value.replace("%", "").trim());
    const name = rateName.value.trim();
    if (name === "" || !Number.isFinite(percent) || percent <= 0 || percent >= 100 || rateAccount.value === "") {
      rateProblem.textContent = "Give the rate a name, a percentage between 0 and 100, and the account it is owed in.";
      return;
    }
    let accountCode = rateAccount.value;
    if (accountCode === "new") {
      let n = 2200;
      while (state.chart.some((a) => a.code.trim() === String(n))) n += 10;
      accountCode = String(n);
      const made = { code: accountCode, name: "Sales tax payable", type: "Current Liability", taxCode: "Tax Exempt", description: "" } as Account;
      state.chart = [...state.chart, made];
      const model = state.ledger.entities;
      const owner = model?.entities.find((e) => e.kind !== "personal" && e.kind !== "residential")?.id ?? model?.entities[0]?.id;
      state.ledger = {
        ...state.ledger,
        chart: state.chart,
        ...(model !== undefined && owner !== undefined
          ? { entities: { ...model, accounts: { ...model.accounts, [accountCode]: owner } } }
          : {}),
      };
      const option = rateAccount.querySelector<HTMLOptionElement>('option[value="new"]');
      if (option !== null) {
        option.value = accountCode;
        option.textContent = `${accountCode} Sales tax payable`;
      }
    }
    const rate: SalesTaxRate = { id: `rate-${Date.now().toString(36)}`, name, percent, accountCode };
    state.ledger = { ...state.ledger, salesTaxRates: [...rates(), rate] };
    void saveLedger(state.ledger).then((saved) => {
      state.persistent = saved;
    });
    rateName.value = "";
    ratePercent.value = "";
    rateProblem.textContent = "";
    fillRates(rate.id);
    showTax();
  });
  newRate.append(rateName, ratePercent, rateAccount, keepRate, rateProblem);
  const newRateField = field(
    "New sales tax rate",
    newRate,
    "Owed in a liability account of its own for each authority you file with.",
  );

  const salesTaxOn = (): boolean => usTax && (kind.value === "sales" || kind.value === "credit");
  const chosenRate = (): SalesTaxRate | null =>
    salesTaxOn() ? (rates().find((r) => r.id === taxRate.value) ?? null) : null;
  function showTax(): void {
    rateField.hidden = !salesTaxOn();
    newRateField.hidden = !salesTaxOn() || taxRate.value !== "new";
    exemptNote.hidden = !exemptOf(contact.value);
    for (const select of lineHost.querySelectorAll<HTMLSelectElement>(".line-tax")) {
      if (usTax) select.hidden = chosenRate() === null;
    }
    refreshTotals();
  }
  taxRate.addEventListener("change", showTax);
  kind.addEventListener("change", showTax);
  if (usTax) {
    contact.addEventListener("change", () => {
      if (exemptOf(contact.value)) fillRates("");
      else if (existing === undefined && taxRate.value === "") fillRates(lastRate);
      showTax();
    });
  }

  box.append(grid);

  // --- lines ---------------------------------------------------------------
  const linesHead = document.createElement("h4");
  // Said where the amounts are typed: they include GST.
  linesHead.textContent = !usTax && !noSalesTax() ? "Lines (amounts include GST)" : "Lines";
  box.append(linesHead);

  const lineHost = document.createElement("div");
  lineHost.className = "invoice-lines";
  box.append(lineHost);

  const totals = document.createElement("p");
  totals.className = "invoice-totals";

  // Accounts Receivable and Payable are where the document itself posts: a
  // line coded to one would leave the aged reports apart from the ledger, so
  // they are not offered for lines (as Xero leaves them off).
  const controls = new Set(state.chart.filter(isDocumentControlAccount).map((a) => accountLabelFor(a.code)));
  const accounts = knownCodes(state.rules, state.ledger.overrides ?? {}, state.chart).filter((label) => !controls.has(label));
  const lineAccounts = new Map<HTMLElement, Combobox>();

  // Active products & services, and which of them are tracked in stock.
  const activeItems: Item[] = (state.ledger.items ?? []).filter((i) => i.active !== false);
  const stockedItems: Item[] = activeItems.filter((i) => isTrackedItem(i));
  const stockWarn = document.createElement("p");
  stockWarn.className = "variance-note warn";
  stockWarn.hidden = true;

  function readLines(): InvoiceLine[] {
    return [...lineHost.querySelectorAll<HTMLElement>(".invoice-line")].map((row) => {
      const description = row.querySelector<HTMLInputElement>(".line-description")?.value ?? "";
      const account = lineAccounts.get(row)?.value ?? "";
      const taxType = row.querySelector<HTMLSelectElement>(".line-tax")?.value ?? "No GST";
      const gross = parseMoney(row.querySelector<HTMLInputElement>(".line-gross")?.value ?? "");
      // Store the bare chart code, the way an imported invoice holds it. The
      // picker shows "NB Sales - 200"; keeping that label here would leave two
      // spellings of the same account in one field.
      const code = splitAccountLabel(account).code || account.trim();
      // The gross is what the customer pays, so the tax is taken out of it
      // rather than added on -- the same 3/23 the returns use.
      const tax = isTaxable(taxType) && !usTax ? gstContent(gross) : 0;
      // A stocked product's line says which, and how many.
      const item = row.dataset["item"];
      const quantity = Number(row.querySelector<HTMLInputElement>(".line-qty")?.value ?? "");
      const className = row.querySelector<HTMLSelectElement>(".line-class")?.value.trim() ?? "";
      const jobId = row.querySelector<HTMLSelectElement>(".line-job")?.value.trim() ?? "";
      return {
        description, accountCode: code, taxType, net: gross - tax, tax, gross,
        ...(item !== undefined ? { itemCode: item, quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1 } : {}),
        ...(className !== "" ? { className } : {}),
        ...(jobId !== "" ? { jobId } : {}),
      };
    });
  }

  /** The lines with their sales tax on, where the invoice is charged it. */
  function taxedLines(): InvoiceLine[] {
    const lines = readLines();
    if (!usTax) return lines;
    // A bill, or an invoice turned into one, has no sales tax of its own to add.
    if (!salesTaxOn()) return lines.map((l) => ({ ...l, taxType: "No GST" }));
    return applySalesTax(lines, chosenRate());
  }

  function refreshTotals(): void {
    const lines = taxedLines();
    const total = lines.reduce((sum, l) => sum + l.gross, 0);
    const tax = lines.reduce((sum, l) => sum + l.tax, 0);
    const rate = usTax ? chosenRate() : null;
    // With thousands separators, as the lists show the same figures.
    totals.textContent =
      rate !== null
        ? `Subtotal ${booksMoney(total - tax)} · Sales tax ${booksMoney(tax)} (${rate.name} ${rate.percent}%) · ` +
          `Total ${booksMoney(total)}`
        : noSalesTax()
          ? `Total ${booksMoney(total)}`
          : sayTax(`Total ${booksMoney(total)} · GST ${booksMoney(tax)} · excluding GST ${booksMoney(total - tax)}`);
    // In books with several entities, whose invoice it is, as the accounts
    // chosen say: the bill editor asks, and the invoice's follows its accounts.
    if (!asBill && (state.ledger.entities?.entities.length ?? 0) > 1) {
      const whose = lines.some((l) => l.accountCode.trim() !== "")
        ? supplierFor({ ...draft, lines })?.name
        : undefined;
      totals.textContent += whose === undefined ? " · Entity: chosen by the accounts on the lines" : ` · For ${whose}`;
    }

    // Non-blocking warning when a sales invoice sells more tracked stock than is currently on hand.
    if (!asBill && !isCreditNote(draft) && stockedItems.length > 0) {
      const tracked = stockTracked();
      const warnings: string[] = [];
      if (tracked !== null) {
        const qtyByItem = new Map<string, number>();
        for (const l of lines) {
          if (!l.itemCode) continue;
          const item = stockedItems.find((i) => i.id === l.itemCode || i.name === l.itemCode || i.code === l.itemCode);
          if (!item) continue;
          qtyByItem.set(item.id, (qtyByItem.get(item.id) ?? 0) + (l.quantity ?? 1));
        }
        for (const [id, wanted] of qtyByItem) {
          const item = stockedItems.find((i) => i.id === id);
          const avail = tracked.onHand.get(id)?.quantity ?? 0;
          if (item && wanted > avail) {
            warnings.push(`${item.name}: selling ${wanted}, only ${Math.round(avail * 100) / 100} on hand`);
          }
        }
      }
      if (warnings.length > 0) {
        stockWarn.textContent =
          `Not enough on hand: ${warnings.join("; ")}. A draft can be saved; approving it is refused ` +
          "until the stock is in (a bill, or opening stock on Products and services).";
        stockWarn.hidden = false;
      } else {
        stockWarn.hidden = true;
      }
    } else {
      stockWarn.hidden = true;
    }
  }

  function addLine(line: InvoiceLine): void {
    const row = document.createElement("div");
    row.className = "invoice-line";

    const description = text(line.description, "What it is for");
    description.className = "line-description";
    // The products and services on record, offered as the line is written.
    if (activeItems.length > 0) {
      const list = document.createElement("datalist");
      list.id = "invoice-items";
      for (const one of activeItems) {
        const option = document.createElement("option");
        option.value = one.name;
        if (one.code) option.label = `${one.code} — ${one.name}`;
        list.append(option);
      }
      description.setAttribute("list", list.id);
      row.append(list);
    }

    const account = combobox(
      accounts,
      line.accountCode === "" ? null : accountLabelFor(line.accountCode),
      "Account",
    );
    account.element.querySelector("input")?.classList.add("line-account");
    lineAccounts.set(row, account);

    const tax = document.createElement("select");
    tax.className = "line-tax";
    const choices = usTax
      ? [
          { value: TAXABLE, label: "Taxable", rate: 0 },
          { value: NOT_TAXABLE, label: "Not taxable", rate: 0 },
        ]
      : taxTypesFor(asBill ? "purchase" : draft.kind);
    // A treatment the document already carries stays offered, so opening an
    // imported bill does not quietly change its GST.
    const treatments = usTax || choices.some((o) => o.value === line.taxType) || line.taxType === ""
      ? choices
      : [{ value: line.taxType, label: line.taxType, taxable: isTaxable(line.taxType) }, ...choices];
    // The names are Xero New Zealand's; the rate shown is the books' country's.
    for (const option of treatments) {
      const item = document.createElement("option");
      item.value = option.value;
      item.textContent = usTax ? option.label : taxTypeLabel(option.label);
      item.selected = usTax
        ? option.value === (line.taxType === NOT_TAXABLE ? NOT_TAXABLE : TAXABLE)
        : option.value === line.taxType;
      tax.append(item);
    }

    // A new line's amount starts empty, with the placeholder showing: "0.00"
    // as text put the caret before it in a right-aligned box, so 575 typed
    // became 5750.00. Nothing typed is 0 (`parseMoney`).
    const gross = text(line.gross === 0 ? "" : (line.gross / 100).toFixed(2));
    gross.className = "line-gross invoice-amount";
    gross.placeholder = "0.00";

    const drop = document.createElement("button");
    drop.type = "button";
    drop.className = "line-drop";
    drop.textContent = "×";
    drop.title = "Remove this line";
    drop.addEventListener("click", () => {
      lineAccounts.delete(row);
      row.remove();
      refreshTotals();
    });

    // How many, for a product kept in stock: shown only on such a line.
    const qty = document.createElement("input");
    qty.type = "text";
    qty.inputMode = "decimal";
    qty.className = "line-qty invoice-amount";
    qty.title = "How many";
    qty.placeholder = "Qty";
    qty.hidden = true;
    const stockedLine = (item: Item | undefined, quantity: number): void => {
      if (item === undefined) {
        delete row.dataset["item"];
        qty.hidden = true;
        return;
      }
      row.dataset["item"] = item.id;
      qty.hidden = false;
      qty.value = String(quantity);
    };
    const already = activeItems.find(
      (i) => i.id === line.itemCode || i.name === line.itemCode || (i.code !== undefined && i.code === line.itemCode),
    );
    if (already !== undefined) stockedLine(already, line.quantity ?? 1);
    // The unit a quantity is multiplied by: the price on an invoice, which is
    // what the customer pays; on a bill the cost, which is before GST, with the
    // line's GST added on.
    const unitOf = (item: Item): number | undefined =>
      asBill
        ? item.unitCost === undefined
          ? undefined
          : Math.round(item.unitCost * (1 + (isTaxable(tax.value) ? gstPercent() : 0) / 100))
        : item.price;
    qty.addEventListener("input", () => {
      const item = activeItems.find((i) => i.id === row.dataset["item"]);
      const unit = item === undefined ? undefined : unitOf(item);
      const n = Number(qty.value.replace(",", "."));
      if (unit !== undefined && Number.isFinite(n) && n > 0) gross.value = ((Math.round(unit * n)) / 100).toFixed(2);
      refreshTotals();
    });

    // Where there is no sales tax there is no treatment to choose; in the
    // United States, only once the invoice has a rate.
    tax.hidden = usTax ? chosenRate() === null : noSalesTax();
    const extras: HTMLElement[] = [];
    const classes = state.ledger.classes?.names ?? [];
    if (classes.length > 0 || (line.className !== undefined && line.className !== "")) {
      const cls = document.createElement("select");
      cls.className = "line-class";
      cls.title = "Class (optional)";
      const blank = document.createElement("option");
      blank.value = "";
      blank.textContent = "Class";
      cls.append(blank);
      const seen = new Set<string>();
      for (const name of classes) {
        const opt = document.createElement("option");
        opt.value = name;
        opt.textContent = name;
        opt.selected = line.className === name;
        cls.append(opt);
        seen.add(name);
      }
      if (line.className && !seen.has(line.className)) {
        const opt = document.createElement("option");
        opt.value = line.className;
        opt.textContent = line.className;
        opt.selected = true;
        cls.append(opt);
      }
      extras.push(cls);
    }
    const jobs = heldJobs().jobs;
    if (jobs.length > 0 || (line.jobId !== undefined && line.jobId !== "")) {
      const jobSel = document.createElement("select");
      jobSel.className = "line-job";
      jobSel.title = "Job / project (optional)";
      const blank = document.createElement("option");
      blank.value = "";
      blank.textContent = "Job";
      jobSel.append(blank);
      for (const j of jobs) {
        const opt = document.createElement("option");
        opt.value = j.id;
        opt.textContent = j.name;
        opt.selected = line.jobId === j.id;
        jobSel.append(opt);
      }
      // A job no longer on the list is kept, as a class is, so saving the
      // line does not quietly take it off.
      if (line.jobId !== undefined && line.jobId !== "" && !jobs.some((j) => j.id === line.jobId)) {
        const opt = document.createElement("option");
        opt.value = line.jobId;
        opt.textContent = line.jobId;
        opt.selected = true;
        jobSel.append(opt);
      }
      extras.push(jobSel);
    }
    // Each control named for its line, so a screen reader hears "Line 2
    // amount" and not "edit text"; and the amount says it includes GST, since
    // 100 typed here is 100 with the GST inside it, not 100 plus GST.
    const nth = lineHost.children.length + 1;
    description.setAttribute("aria-label", `Line ${nth} description`);
    qty.setAttribute("aria-label", `Line ${nth} quantity`);
    account.element.querySelector("input")?.setAttribute("aria-label", `Line ${nth} account`);
    tax.setAttribute("aria-label", `Line ${nth} ${usTax ? "sales tax" : "GST"}`);
    const inclusive = !usTax && !noSalesTax();
    gross.setAttribute("aria-label", `Line ${nth} amount${inclusive ? ", including GST" : ""}`);
    if (inclusive) {
      gross.placeholder = "incl. GST";
      gross.title = "The amount including GST";
    }
    drop.setAttribute("aria-label", `Remove line ${nth}`);
    row.append(description, qty, account.element, tax, gross, ...extras, drop);
    lineHost.append(row);
    // A name or SKU that is an item's fills in what is still empty: its account,
    // its price/cost, quantity, and the words the line should say.
    description.addEventListener("change", () => {
      const found = findItem(state.ledger.items ?? [], description.value);
      if (found === undefined) {
        if (row.dataset["item"] !== undefined) stockedLine(undefined, 1);
        return;
      }
      stockedLine(found, Number(qty.value.replace(",", ".")) || 1);
      const tracked = isTrackedItem(found);
      // Tracked products bought go into Inventory; untracked items use their purchase account.
      const into = asBill
        ? tracked
          ? (found.inventoryAccountCode ?? stockAccounts().inventory?.code)
          : found.purchaseAccountCode
        : found.accountCode;
      if (asBill && found.unitCost !== undefined && parseMoney(gross.value) === 0) {
        gross.value = ((unitOf(found) ?? 0) / 100).toFixed(2);
        gross.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (into !== undefined && account.value === "") account.choose(accountLabelFor(into));
      if (!asBill && found.price !== undefined && parseMoney(gross.value) === 0) {
        gross.value = (found.price / 100).toFixed(2);
        gross.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (found.description !== undefined) description.value = found.description;
      if (usTax) tax.value = found.taxable === false ? NOT_TAXABLE : TAXABLE;
      refreshTotals();
    });
    for (const control of [description, tax, gross]) {
      control.addEventListener("input", refreshTotals);
      control.addEventListener("change", refreshTotals);
    }
  }

  for (const line of draft.lines) addLine(line);
  showTax();

  const addRow = document.createElement("button");
  addRow.type = "button";
  addRow.textContent = "Add line";
  addRow.addEventListener("click", () => {
    const first = readLines()[0]?.taxType;
    addLine({
      description: "", accountCode: "",
      taxType: usTax ? TAXABLE : noSalesTax() ? "No GST" : (first ?? (asBill ? "15% GST on Expenses" : "15% GST on Income")),
      net: 0, tax: 0, gross: 0,
    });
    refreshTotals();
  });
  box.append(addRow, totals, stockWarn);

  // --- the message at the foot ---------------------------------------------
  // Terms, a thank you, bank details for this customer: kept on the invoice,
  // printed at its foot and put in its email. Saved ones to choose from, one
  // of them what a new invoice starts with.
  const message = document.createElement("textarea");
  message.rows = 2;
  message.className = "invoice-message";
  const savedMessages = (): InvoiceMessage[] => state.ledger.invoiceMessages ?? [];
  message.value = draft.message ?? (existing === undefined && copiedFrom === null ? (savedMessages().find((m) => m.isDefault)?.text ?? "") : "");
  if (!asBill) {
    const messageBox = document.createElement("div");
    messageBox.className = "invoice-message-box";
    const label = document.createElement("label");
    const word = document.createElement("span");
    word.textContent = "Message on the invoice";
    label.append(word, message);
    const saved = document.createElement("select");
    saved.setAttribute("aria-label", "Saved messages");
    const fillSaved = (): void => {
      saved.textContent = "";
      const first = document.createElement("option");
      first.value = "";
      first.textContent = savedMessages().length === 0 ? "No saved messages yet" : "Use a saved message";
      saved.append(first);
      for (const m of savedMessages()) {
        const option = document.createElement("option");
        option.value = m.id;
        option.textContent = m.name + (m.isDefault === true ? " (default)" : "");
        saved.append(option);
      }
    };
    fillSaved();
    saved.addEventListener("change", () => {
      const chosen = savedMessages().find((m) => m.id === saved.value);
      if (chosen !== undefined) message.value = chosen.text;
    });
    const keepMessage = document.createElement("button");
    keepMessage.type = "button";
    keepMessage.className = "small";
    // Not "Save": it keeps the words for later invoices, and sat where it read
    // as one of the invoice's own save buttons.
    keepMessage.textContent = "Keep this message for later";
    keepMessage.addEventListener("click", async () => {
      const text = message.value.trim();
      if (text === "") {
        await tellOnPage("Write the message first, then save it to use again.");
        return;
      }
      const suggested = (text.split(/\r?\n/)[0] ?? "").slice(0, 40);
      const name = await askTextOnPage("A name for this message, to choose it by.", suggested, "Save");
      if (name === null || name.trim() === "") return;
      await keepInvoiceMessages([...savedMessages(), { id: `msg-${Date.now().toString(36)}`, name: name.trim(), text }], `Saved the invoice message "${name.trim()}"`);
      fillSaved();
    });
    const makeDefault = document.createElement("button");
    makeDefault.type = "button";
    makeDefault.className = "small";
    makeDefault.textContent = "Start new invoices with it";
    makeDefault.title = "The saved message chosen beside it becomes what each new invoice starts with";
    makeDefault.addEventListener("click", async () => {
      const chosen = savedMessages().find((m) => m.id === saved.value);
      if (chosen === undefined) {
        await tellOnPage("Choose a saved message first; or save this one, then choose it.");
        return;
      }
      await keepInvoiceMessages(savedMessages().map((m) => ({ ...m, isDefault: m.id === chosen.id })), `New invoices start with "${chosen.name}"`);
      fillSaved();
      saved.value = chosen.id;
    });
    const tools = document.createElement("div");
    tools.className = "invoice-message-tools";
    tools.append(saved, keepMessage, makeDefault);
    messageBox.append(label, tools);
    box.append(messageBox);
  }

  // --- actions -------------------------------------------------------------
  const actions = document.createElement("div");
  actions.className = "invoice-actions";

  const build = (statusValue: string): Invoice => {
    const lines = taxedLines().filter((l) => l.gross !== 0 || l.description.trim() !== "");
    const rate = usTax ? chosenRate() : null;
    const total = lines.reduce((sum, l) => sum + l.gross, 0);
    const tax = lines.reduce((sum, l) => sum + l.tax, 0);
    const paidCents = parseMoney(paid.value);
    const { entityId: _was, email: _email, documentLink: _link, salesTaxRateId: _rate, message: _message, contactId: _id, ...rest } = draft;
    // Linked to its contact by id: kept while the name is unchanged, so a
    // renamed contact keeps it; found again by name when the name changes.
    const contactId = contactIdFor(state.ledger.contacts ?? [], contact.value.trim(), existing);
    const messageValue = asBill ? "" : message.value.trim();
    const linkValue = cleanDocumentLink(documentLink.value);
    const emailValue = asBill ? "" : email.value.trim();
    return {
      ...rest,
      number: number.value.trim(),
      kind: asBill ? "purchase" : kind.value === "credit" ? "sales" : (kind.value as InvoiceKind),
      contact: contact.value.trim(),
      reference: reference.value.trim(),
      issued: issued.value,
      due: due.value === "" ? null : due.value,
      total,
      tax,
      paid: paidCents,
      // Derived, never typed: an outstanding figure that disagreed with the
      // total less what was paid would quietly break every match proposal.
      outstanding: total - paidCents,
      currency: currency.value || draft.currency,
      status: statusValue,
      lines,
      ...(contactId !== undefined ? { contactId } : {}),
      ...(rate !== null ? { salesTaxRateId: rate.id } : {}),
      ...(emailValue !== "" ? { email: emailValue } : {}),
      ...(linkValue !== null ? { documentLink: linkValue } : {}),
      ...(messageValue !== "" ? { message: messageValue } : {}),
      // Made here, so what it owed is known from these books: one dated before
      // the start is brought into the opening receivables or payables.
      ...(existing === undefined || existing.enteredHere === true ? { enteredHere: true } : {}),
      ...(asBill && entity.value !== ""
        ? { entityId: entity.value }
        : draft.entityId !== undefined
          ? { entityId: draft.entityId }
          : {}),
    };
  };

  // A receipt is paid in full on its date, into the account chosen: one
  // payment, worked out again whenever the receipt is saved.
  const asReceiptDocument = (built: Invoice): Invoice | null => {
    const account = into.value;
    if (account === "" || account === "new") return null;
    // A deposit used on it stays, and the money paid in is the rest: dropping
    // it left the deposit unused and the sale paid twice.
    const kept = (built.paidOutside ?? []).filter((p) => p.writeOff === true || p.deposit !== undefined);
    const fromDeposits = kept.filter((p) => p.deposit !== undefined).reduce((sum, p) => sum + Math.abs(p.amount), 0);
    const rest = Math.abs(built.total) - fromDeposits;
    return {
      ...built,
      contact: built.contact === "" ? WALK_IN : built.contact,
      due: null,
      status: "Paid",
      paid: built.total,
      outstanding: 0,
      receipt: true,
      paidOutside: [
        ...kept,
        ...(rest > 0 ? [{ date: built.issued, amount: rest as Cents, accountCode: account, note: "Sales receipt" }] : []),
      ],
    };
  };

  // Saved, then given to its job: a document refused by a check gets no job.
  const saveWithJob = async (given: Invoice): Promise<void> => {
    // A credit note typed with positive amounts is turned round here, once.
    const built = !asBill && kind.value === "credit" && given.total > 0 ? negatedDocument(given) : given;
    await saveInvoice(built, existing);
    // Raised from an invoice's row: applied to that invoice straight away.
    if (creditFor !== null && (state.ledger.invoices ?? []).includes(built)) {
      await saveCreditNote(built, documentKey(creditFor));
    }
    if (jobPick.options.length === 0 || !(state.ledger.invoices ?? []).includes(built)) return;
    await giveDocument(built, jobPick.value, existing);
  };

  // Set once the user has said a due date before the issue date is meant.
  let confirmedDueBefore = false;
  const save = document.createElement("button");
  save.type = "button";
  save.className = "primary";
  // A bill's button says what pressing it does with the status chosen: a new
  // bill set to Awaiting Payment said "Save as draft" and was then posted.
  const billLabel = (): string => (statusChoice.value === "Draft" ? "Save as draft" : "Save");
  save.textContent = asBill ? billLabel() : asReceipt ? "Save receipt" : "Save invoice";
  if (asBill) {
    statusChoice.addEventListener("change", () => {
      save.textContent = billLabel();
    });
  }
  save.addEventListener("click", () => {
    if (asReceipt) {
      const receipt = asReceiptDocument(build("Paid"));
      if (receipt === null) {
        void tellOnPage("Choose the account the money was paid into.");
        return;
      }
      try {
        localStorage.setItem(RECEIPT_ACCOUNT_KEY, into.value);
      } catch {
        // Only a convenience: the next receipt asks again.
      }
      void saveWithJob(receipt);
      return;
    }
    const built = build(asBill ? statusChoice.value : statusText.value.trim());
    // Due before it was issued is almost always a slip in one of the dates:
    // it ages as overdue from the day it is saved. Asked, not refused.
    if (built.due !== null && built.issued !== "" && built.due < built.issued && !confirmedDueBefore) {
      void askOnPage(
        `${built.number || (asBill ? "This bill" : "This invoice")} is due ${built.due}, before its date of ${built.issued}. Save it as it is?`,
        "Save as it is",
        "Go back",
      ).then((yes) => {
        if (!yes) return;
        confirmedDueBefore = true;
        save.click();
      });
      return;
    }
    confirmedDueBefore = false;
    // A sale with no due date is never overdue and never ages, so it is
    // asked about once; Settings can give new invoices one.
    if (!asBill && built.due === null && built.total > 0 && kind.value !== "credit" && !looksLikeCreditTypedAsSale(built)) {
      void askOnPage(
        `${built.number || "This invoice"} has no due date, so it will never show as overdue. ` +
          "Settings can give new invoices a due date of their own. Save it without one?",
        "Save without",
        "Go back",
      ).then((yes) => {
        if (yes) void saveWithJob(built);
      });
      return;
    }
    if (!looksLikeCreditTypedAsSale(built)) {
      void saveWithJob(built);
      return;
    }
    // The status says credit but the amounts say sale: as typed it would post
    // as income. A credit note is the same document with negative amounts.
    void askOnPage(
      `The status says "${built.status}", but the amounts are positive, so this would be saved as a sale of ${formatAmount(built.total)}. Save it as a credit note for ${formatAmount(built.total)} instead?`,
      "Save as a credit note",
      "Go back",
    ).then((yes) => {
      if (yes) void saveWithJob(negatedDocument(built));
    });
  });

  // Approving is what puts a bill or an invoice in the books, so it is its own
  // button rather than a status somebody has to know to change. Sales drafts
  // come from repeating invoices, Time and late fees, each of which says to
  // approve them here.
  const approve = document.createElement("button");
  approve.type = "button";
  approve.className = "primary";
  approve.textContent = "Approve";
  approve.title = asBill
    ? "Post it: the cost and GST on the bill date, the amount owing in Accounts Payable."
    : sayTax("Post it: the sale and GST on the invoice date, the amount owing in Accounts Receivable.");
  const approvable = (): boolean =>
    asBill
      ? statusChoice.value === "Draft" || statusChoice.value === "Purchase order"
      : !asReceipt && statusText.value.trim().toLowerCase() === "draft";
  approve.hidden = !approvable();
  approve.addEventListener("click", () => {
    void saveWithJob(build("Awaiting Payment"));
  });
  statusChoice.addEventListener("change", () => {
    approve.hidden = !approvable();
  });
  statusText.addEventListener("input", () => {
    approve.hidden = !approvable();
  });

  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Cancel";
  cancel.addEventListener("click", () => {
    editingInvoice = null;
    renderInvoiceEditor();
  });

  // A quote: kept, printed and emailed like an invoice, and posting nothing
  // until it is made into one.
  const estimate = document.createElement("button");
  estimate.type = "button";
  estimate.textContent = `Save as ${quoteWord().toLowerCase()}`;
  estimate.title = `Keep it as ${quoteWord() === "Quote" ? "a quote" : "an estimate"}: it is not in the books until you make it an invoice.`;
  estimate.hidden = asBill || asReceipt;
  estimate.addEventListener("click", () => {
    const made = build("Estimate");
    // Open for the days chosen in Settings, where no date is given.
    const days = bookSettings().quoteDays;
    const built = made.due === null && days !== undefined ? { ...made, due: dueAfter(made.issued, days) } : made;
    const prefix = quoteWord() === "Quote" ? "QU" : "EST";
    // The invoice series' prefix swapped for the quote's: INV-0042 is QU-0042,
    // and KEA-0042, in books numbered KEA-, is QU-0042 too, not QU-KEA-0042.
    const own = numberingFor("sales")?.prefix;
    const stem = own !== undefined && built.number.toLowerCase().startsWith(own.toLowerCase())
      ? `${prefix}-${built.number.slice(own.length)}`
      : built.number.replace(/^INV/i, prefix);
    void saveInvoice({ ...built, number: stem === built.number && existing === undefined ? `${prefix}-${built.number}` : stem }, existing);
  });

  const voidedExisting = existing !== undefined && ["voided", "deleted"].includes(existing.status.trim().toLowerCase());
  if (voidedExisting) {
    actions.append(cancel);
  } else {
    actions.append(approve, save, ...(asBill ? [] : [estimate]), cancel);
  }

  if (existing) {
    // The same again: a monthly invoice, a supplier's regular bill.
    const duplicate = document.createElement("button");
    duplicate.type = "button";
    duplicate.textContent = "Duplicate";
    duplicate.title = `A new ${asBill ? "bill" : asReceipt ? "sales receipt" : "invoice"} with the same ${asBill ? "supplier" : "customer"} and lines, dated today`;
    duplicate.addEventListener("click", () => {
      copyingFrom = existing;
      editingInvoice = "";
      redraw("invoiceEditor");
    });
    actions.append(duplicate);
    // A draft, an estimate or an order was never in the books, and can go. One
    // that was is voided instead, as Xero does: it stays listed, marked
    // Voided, so the numbers run without a gap and what happened is still
    // there to see. A voided one stays as it is.
    const said = existing.status.trim().toLowerCase();
    if (!isPosted(existing) && said !== "voided" && said !== "deleted") {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "danger";
      remove.textContent = "Delete";
      remove.addEventListener("click", async () => {
        if (!await askOnPage(`Delete ${existing.number}? The change log can undo it.`)) return;
        void deleteInvoice(existing);
      });
      actions.append(remove);
    } else if (isPosted(existing)) {
      const voiding = document.createElement("button");
      voiding.type = "button";
      voiding.className = "danger";
      voiding.textContent = "Void";
      voiding.title = "Take it back out of the books. It stays listed, marked Voided.";
      voiding.addEventListener("click", () => {
        void voidDocument(existing, { ask: true });
      });
      actions.append(voiding);
    }
  }

  box.append(actions);
  if (existing) box.append(attachmentsControl(documentOwner(existing.kind, existing.number), existing.number));
  host.append(box);
}

/** What an invoice's sales tax row says: the rate it was charged at, by name. */
function salesTaxWords(invoice: Invoice): { salesTaxLabel?: string } {
  const rate = (state.ledger.salesTaxRates ?? []).find((r) => r.id === invoice.salesTaxRateId);
  return rate === undefined ? {} : { salesTaxLabel: `Sales tax (${rate.name} ${rate.percent}%)` };
}

/** The picker label for a chart code, so an editor shows what a coder sees. */
function accountLabelFor(code: string): string {
  const codes = knownCodes(state.rules, state.ledger.overrides ?? {}, state.chart);
  return canonicalCodeFor(code, codes) ?? code;
}

/**
 * Whether every line of a document going into the books says where it goes.
 * A line with no account would be owed but count in no income or expense, so
 * it is refused, as Xero refuses it. A draft is not in the books yet and is
 * saved without asking.
 */
async function accountsChosen(built: Invoice): Promise<boolean> {
  if (!isPosted(built)) return true;
  const missing = linesWithoutAccount(built);
  if (missing.length === 0) return true;
  const noun = built.kind === "purchase" ? "bill" : "invoice";
  const said = missing
    .map((line) => `- ${line.description.trim() || "A line"}: ${formatAmount(line.gross)}`)
    .join("\n");
  // As Xero: a line with an amount needs an account before the document is in
  // the books. A draft may wait; a line with no amount is a note.
  await tellOnPage(
    `${missing.length === 1 ? "A line" : `${missing.length} lines`} of this ${noun} ${missing.length === 1 ? "has" : "have"} no account:\n\n` +
      `${said}\n\n` +
      "Choose an account for each line with an amount before approving it, or save it as a draft to finish later.",
  );
  return false;
}

/**
 * Whether a customer's credit limit, where one is set, lets this invoice go
 * in: over it, the person is asked. A limit is a warning, not a refusal.
 */
async function creditLimitAllows(built: Invoice, existing: Invoice | undefined): Promise<boolean> {
  if (built.kind !== "sales" || !isPosted(built)) return true;
  const limit = findContact(state.ledger.contacts ?? [], built.contact)?.creditLimit;
  if (limit === undefined) return true;
  let owed = 0;
  for (const balance of invoiceBalanceMap().values()) {
    const other = balance.invoice;
    if (other === existing || other.kind !== "sales" || !isPosted(other)) continue;
    if (whoKey(other) === whoKey(built)) owed += owingInBooks(other, balance.remaining);
  }
  const after = owed + owingInBooks(built, built.total - built.paid);
  if (after <= limit) return true;
  return await askOnPage(
    `${built.contact} would owe ${booksMoney(after)}, over their credit limit of ${booksMoney(limit)}.\n\nSave it anyway?`,
  );
}

async function saveInvoice(built: Invoice, existing: Invoice | undefined): Promise<void> {
  const noun = built.kind === "purchase" ? "bill" : "invoice";
  if (built.number === "") {
    await tellOnPage(`Give the ${noun} a number.`);
    return;
  }
  // Who it is for, and something on it: asked of a quote as of an invoice. A
  // quote with neither was saved from an untouched form (F36).
  const what = isEstimate(built) ? quoteWord().toLowerCase() : noun;
  if (built.kind === "sales" && built.contact.trim() === "") {
    await tellOnPage(`Who is the ${what} for? Choose or type the customer.`);
    return;
  }
  if (!built.lines.some((l) => l.gross !== 0 || l.description.trim() !== "")) {
    await tellOnPage(`The ${what} has nothing on it. Add a line.`);
    return;
  }
  const unreadable = unreadableAmounts();
  if (unreadable.length > 0) {
    await tellOnPage(`"${unreadable[0]}" is not an amount. Correct it, and save the ${noun} again.`);
    return;
  }
  // A year typed wrong: asked when the date is new or changed, not of one imported.
  if (existing === undefined || existing.issued !== built.issued) {
    const slip = dateLooksWrong(built.issued, localToday());
    if (slip !== null && !(await askOnPage(`${slip}\n\nSave the ${noun} with this date?`))) return;
  }
  if (!(await billReady(built))) return;
  if (!(await creditLimitAllows(built, existing))) return;
  if (!(await accountsChosen(built))) return;
  const invoices = [...(state.ledger.invoices ?? [])];
  // Unique within a kind: a supplier's bill may carry the number of one of our sales.
  const clash = invoices.findIndex((i) => i.kind === built.kind && i.number === built.number);
  if (clash >= 0 && invoices[clash] !== existing) {
    await tellOnPage(`There is already an invoice numbered ${built.number}.`);
    return;
  }

  // The same number under a different prefix -- INV-0155 beside SI-0155 -- is
  // two documents that sound like one. Worth stopping to check, not worth
  // forbidding, so it asks. Within one kind: a supplier's bill numbered like
  // one of our sales is not a second document that sounds like it. And within
  // one series: credit notes are numbered on their own (CN-1, CN-2), so the
  // app's own CN-1 beside INV-0001 was warned about as soon as it was made.
  const mine = splitInvoiceNumber(built.number);
  const creditSeries = (number: string): boolean => /^CN-?\d+$/i.test(number.trim());
  if (mine !== null) {
    const twin = invoices.find(
      (i) =>
        i !== existing &&
        i.kind === built.kind &&
        creditSeries(i.number) === creditSeries(built.number) &&
        splitInvoiceNumber(i.number)?.value === mine.value,
    );
    if (
      twin !== undefined &&
      !await askOnPage(
        `${twin.number} already uses number ${mine.value}.\n\n` +
          `Save ${built.number} as well? ${suggestInvoiceNumber(built.kind)} is free.`,
      )
    ) {
      return;
    }
  }

  if (existing !== undefined && isPosted(existing) && !isPosted(built)) {
    const nextStatus = built.status.trim().toLowerCase();
    if (nextStatus !== "voided") {
      await tellOnPage(`${existing.number} is already in the books. Use Void to take it out rather than changing it back to ${built.status}.`);
      return;
    }
    const applied = appliedTo(existing);
    if (applied.length > 0) {
      await tellOnPage(
        `${existing.number} cannot be voided while ${applied.length === 1 ? "this is" : "these are"} applied to it:\n\n` +
          applied.map((line) => `• ${line}`).join("\n") +
          "\n\nTake those off first, then void it.",
      );
      return;
    }
  }

  const at = existing ? invoices.indexOf(existing) : -1;
  if (at >= 0) invoices[at] = built;
  else invoices.push(built);
  // Selling stock not on hand is refused, as Xero does (F35): for a sale, an
  // edit that moves one earlier, or a bill changed so less comes in.
  const short = stockShortRefusal(invoices);
  if (short !== null) {
    await tellOnPage(short);
    return;
  }

  // Held only once validation passes, so a refused save's redraw keeps the form
  // without leaking cancelled drafts into the next new document.
  if (editingInvoice !== null) refusedDraft = { key: editingInvoice, built };
  state.ledger = { ...state.ledger, invoices };
  // A document renumbered keeps its files.
  const was = existing === undefined ? null : documentOwner(existing.kind, existing.number);
  const now = documentOwner(built.kind, built.number);
  if (was !== null && was.id !== now.id && attachmentsOf(state.ledger.attachments, was).length > 0) {
    state.ledger = { ...state.ledger, attachments: moveAttachments(state.ledger.attachments ?? [], was, now) };
    state.persistent = await saveLedger(state.ledger);
  } else {
    state.persistent = await savePart(state.ledger, "invoices");
  }
  await record(
    "invoice",
    `${existing ? "Edited" : "Created"} ${built.number} — ${built.contact} ${formatAmount(built.total)}`,
    existing ?? null,
    built,
    built.number,
  );
  refusedDraft = null;
  editingInvoice = null;
  redraw("invoiceEditor");
  redraw("invoices");
  redraw("bills");
}

/**
 * What stops a bill being saved, and what only needs a second look.
 *
 * An approved bill needs an entity and that entity's Accounts Payable, or it
 * would post into somebody else's. The rest are warnings: saying yes keeps
 * the bill as the supplier wrote it.
 */
async function billReady(bill: Invoice): Promise<boolean> {
  if (bill.kind !== "purchase" || !billsAvailable()) return true;
  const approved = !["draft", "voided"].includes(bill.status.trim().toLowerCase());
  if (approved) {
    // Every line coded to one entity's accounts says whose bill it is: taken
    // from them rather than refused (the bill is a fresh copy, built for this
    // save, so it is set on it here).
    const fromLines = bill.entityId === undefined ? entityOfLines(bill) : undefined;
    if (fromLines !== undefined && billEntities().some((e) => e.id === fromLines)) bill.entityId = fromLines;
    if (bill.entityId === undefined) {
      await tellOnPage("Choose whose bill this is before approving it.");
      return false;
    }
    if (controlAccountFor(bill.entityId, "purchase") === undefined) {
      const entity = (state.ledger.entities ?? emptyEntityModel()).entities.find((e) => e.id === bill.entityId);
      await tellOnPage(
        `${entity?.name ?? "This entity"} has no Accounts Payable account for the bill to sit in until it ` +
          "is paid. Add one from the Bills page, then approve it.",
      );
      return false;
    }
  }
  const warnings = billWarnings(bill, state.ledger.invoices ?? []);
  if (warnings.length === 0) return true;
  return await askOnPage(
    `Before saving ${bill.number}:\n\n` +
      warnings.map((w) => `- ${w.message}`).join("\n") +
      "\n\nSave it as it is?",
  );
}

/**
 * What is applied to a document that voiding it would leave dangling, in
 * words, or an empty list when nothing is.
 *
 * Bank lines matched to it, payments recorded outside a bank line, credit
 * notes against it, and -- for a credit note -- the invoice it was put
 * against. As Xero asks, those come off first: a bank line left settling an
 * invoice that is no longer in the books is money that went nowhere.
 * A sales receipt's own payment is part of the receipt, and goes with it.
 */
export function appliedTo(doc: Invoice): string[] {
  const out: string[] = [];
  const key = documentKey(doc);
  const balance = invoiceBalanceMap().get(key);
  const money = (cents: number): string => documentMoney(doc, Math.abs(cents));
  if ((balance?.assigned ?? 0) !== 0) out.push(`${money(balance!.assigned)} of bank lines matched to it, on Reconcile`);
  if (doc.receipt !== true && (balance?.paidOutside ?? 0) !== 0) out.push(`${money(balance!.paidOutside)} recorded as paid`);
  if ((balance?.credited ?? 0) !== 0) out.push(`${money(balance!.credited)} of credit notes against it`);
  if (isCreditNote(doc)) {
    if ((storedFor(state.ledger.creditNotes ?? {}, doc) ?? "") !== "") out.push("it is put against an invoice");
    const index = new DocumentIndex(state.ledger.invoices ?? []);
    const used = (state.ledger.creditAllocations ?? []).filter((a) => resolveAllocation(index, a)?.from === key);
    if (used.length > 0) out.push("it is used as credit on account");
  }
  return out;
}

/**
 * Void a document that is in the books: it stays listed, marked Voided, and
 * comes out of every balance and report. Refused while anything is applied
 * to it, saying what. True when it was voided.
 */
export async function voidDocument(doc: Invoice, options: { ask: boolean; why?: string }): Promise<boolean> {
  const what = doc.kind === "purchase" ? "bill" : doc.receipt === true ? "sales receipt" : isCreditNote(doc) ? "credit note" : "invoice";
  const applied = appliedTo(doc);
  if (applied.length > 0) {
    await tellOnPage(
      `${doc.number} cannot be voided while ${applied.length === 1 ? "this is" : "these are"} applied to it:\n\n` +
        applied.map((a) => `- ${a}`).join("\n") +
        `\n\nTake ${applied.length === 1 ? "it" : "them"} off first, then void the ${what}.`,
    );
    return false;
  }
  const after: Invoice = { ...doc, status: "Voided" };
  const before = state.ledger.invoices ?? [];
  // A bill voided takes its stock back out: refused if what it brought in is sold.
  const short = stockShortRefusal(before.map((i) => (documentKey(i) === documentKey(doc) ? after : i)));
  if (short !== null) {
    await tellOnPage(short);
    return false;
  }
  if (options.ask && !(await askOnPage(`Void ${doc.number}? It comes out of the books and stays listed, marked Voided. The change log can undo it.`))) {
    return false;
  }
  await closePayLink(doc);
  if (after.payLink !== undefined && after.payLink.paidAt === undefined) delete after.payLink;
  state.ledger = { ...state.ledger, invoices: before.map((i) => (documentKey(i) === documentKey(doc) ? after : i)) };
  state.persistent = await savePart(state.ledger, "invoices");
  await record(
    "invoice",
    `Voided ${doc.number} — ${doc.contact} ${formatAmount(doc.total)}${options.why ? ` (${options.why})` : ""}`,
    doc,
    after,
    doc.number,
  );
  editingInvoice = null;
  redraw("invoiceEditor");
  redraw("invoices");
  redraw("bills");
  return true;
}

async function deleteInvoice(invoice: Invoice): Promise<void> {
  // By key: deleting a bill took the sale of the same number with it.
  const invoices = (state.ledger.invoices ?? []).filter((i) => documentKey(i) !== documentKey(invoice));
  const short = stockShortRefusal(invoices);
  if (short !== null) {
    await tellOnPage(short);
    return;
  }
  state.ledger = { ...state.ledger, invoices };
  state.persistent = await savePart(state.ledger, "invoices");
  await record(
    "invoice",
    `Deleted ${invoice.number} — ${invoice.contact} ${formatAmount(invoice.total)}`,
    invoice,
    null,
    invoice.number,
  );
  editingInvoice = null;
  redraw("invoiceEditor");
  redraw("invoices");
  redraw("bills");
}

/**
 * Which entity is sending this invoice.
 *
 * The accounts its lines are coded to say so: a sale coded to an account
 * belonging to the rental is the rental invoicing, whatever else is in the
 * ledger. With one entity there is nothing to work out, and with none the
 * books have no name to put at the top -- which is what the button says.
 */
/** Whether the entity an invoice is from is registered for GST. */
function supplierRegisteredForGst(invoice: Invoice): boolean {
  const model = state.ledger.entities ?? emptyEntityModel();
  const counts = new Map<string, number>();
  for (const line of invoice.lines) {
    const account = state.chart.find((a) => a.code.trim() === line.accountCode.trim());
    const id = account === undefined ? undefined : model.accounts[accountEntityKey(account)];
    if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const best = [...counts].sort((a, b) => b[1] - a[1])[0];
  const entity =
    (best === undefined ? undefined : model.entities.find((e) => e.id === best[0])) ??
    (model.entities.length === 1 ? model.entities[0] : undefined);
  return entity !== undefined && entity.gstRegistered !== false;
}

export function supplierFor(invoice: Invoice): InvoiceSupplier | null {
  const model = state.ledger.entities ?? emptyEntityModel();
  if (model.entities.length === 0) return null;

  const counts = new Map<string, number>();
  for (const line of invoice.lines) {
    const account = state.chart.find((a) => a.code.trim() === line.accountCode.trim());
    const id = account === undefined ? undefined : model.accounts[accountEntityKey(account)];
    if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
  }

  const best = [...counts].sort((a, b) => b[1] - a[1])[0];
  const entity =
    (best === undefined ? undefined : model.entities.find((e) => e.id === best[0])) ??
    (model.entities.length === 1 ? model.entities[0] : undefined);
  if (entity === undefined) return null;

  return {
    name: entity.name,
    ...(entity.address === undefined ? {} : { address: entity.address }),
    ...(entity.gstNumber === undefined ? {} : { gstNumber: entity.gstNumber }),
    ...(entity.payTo === undefined ? {} : { payTo: entity.payTo }),
    ...(entity.logo === undefined ? {} : { logo: entity.logo }),
    ...(entity.legalName === undefined ? {} : { legalName: entity.legalName }),
    ...(entity.nzbn === undefined || booksCountry().id !== "nz" ? {} : { businessNumber: { label: "NZBN", value: entity.nzbn } }),
    ...(entity.phone === undefined ? {} : { phone: entity.phone }),
    ...(entity.email === undefined ? {} : { email: entity.email }),
    ...(entity.website === undefined ? {} : { website: entity.website }),
  };
}

/** Edit, and for a sales invoice the document to send. */
function editInvoiceCell(invoice: Invoice): HTMLTableCellElement {
  const td = document.createElement("td");
  td.className = "report-amount";

  const edit = document.createElement("button");
  edit.type = "button";
  edit.textContent = "edit";
  // Named for the invoice, so a screen reader does not hear "edit" fifteen times.
  edit.setAttribute("aria-label", `Edit ${invoice.number || "invoice"} for ${invoice.contact}`);
  edit.addEventListener("click", () => {
    editorOn = "invoices";
    editingInvoice = documentKey(invoice);
    redraw("invoiceEditor");
    $("invoice-editor").scrollIntoView({ block: "nearest" });
  });
  td.append(edit);

  const link = cleanDocumentLink(invoice.documentLink);
  if (link !== null) {
    const open = document.createElement("a");
    open.href = link;
    open.target = "_blank";
    open.rel = "noopener noreferrer";
    open.className = "invoice-send";
    open.textContent = "file";
    open.title = "Open the saved document in your own Drive or Dropbox.";
    td.append(open);
  }

  // Only a sales invoice: a bill somebody sent you is not yours to issue.
  if (invoice.kind === "sales") {
    const send = document.createElement("button");
    send.type = "button";
    send.className = "invoice-send";
    send.textContent = "document";
    send.setAttribute("aria-label", `Document for ${invoice.number || "invoice"} to ${invoice.contact}`);
    const supplier = supplierFor(invoice);
    if (supplier === null) {
      send.disabled = true;
      send.title =
        "These books have no entity yet, so there is no name to put at the top. " +
        "Name one on the Entities page first.";
    } else {
      send.title =
        `${isEstimate(invoice) ? (quoteWord() === "Quote" ? "A quote" : "An estimate") : "A tax invoice"} for ${invoice.contact}, as an HTML file: open it to print ` +
        "or save as PDF, or open it in Word to change the wording.";
      send.addEventListener("click", async () => {
        // A New Zealand tax invoice over $200 must carry the supplier's GST
        // number, and an Australian tax invoice the supplier's ABN at any
        // amount. Said before it is made, with where to add it.
        const noTaxId = (supplier.gstNumber ?? "").trim() === "";
        const country = booksCountry().id;
        if (!isEstimate(invoice) && noTaxId && supplierRegisteredForGst(invoice)) {
          const missing =
            country === "nz" && invoice.total > 20_000
              ? `${invoice.number || "This invoice"} is over $200, so as a tax invoice it must show your GST number, ` +
                "and none is recorded for this entity. Add it on Entities & accounts."
              : country === "au"
                ? `${invoice.number || "This invoice"} is a tax invoice, which must show your ABN, ` +
                  "and none is recorded for this entity. Add it on Entities & accounts."
                : null;
          if (missing !== null && !(await askOnPage(missing, "Make it anyway", "Cancel"))) return;
        }
        download(
          invoiceDocument(invoice, supplier, {
            ...documentOptions(),
            ...salesTaxWords(invoice),
            ...(isEstimate(invoice) ? { title: quoteWord(), dueLabel: "Valid until" } : {}),
            ...(isCreditNote(invoice) ? { title: "Credit note" } : {}),
          }),
          `${invoice.number || "invoice"}.html`,
          "text/html;charset=utf-8",
        );
      });
    }
    td.append(send);

    // A credit against this invoice, filled in from it: the customer, its
    // lines, and applied to it when saved.
    if (!isEstimate(invoice) && !isCreditNote(invoice) && isPosted(invoice)) {
      const credit = document.createElement("button");
      credit.type = "button";
      credit.className = "invoice-send";
      credit.textContent = "credit";
      credit.title = `Raise a credit note against ${invoice.number}, filled in from it`;
      credit.setAttribute("aria-label", `Credit note for ${invoice.number || "invoice"}`);
      credit.addEventListener("click", () => {
        editorOn = "invoices";
        creditingFrom = invoice;
        editingInvoice = "";
        redraw("invoiceEditor");
        $("invoice-editor").scrollIntoView({ block: "nearest" });
      });
      td.append(credit);
    }

    if (isEstimate(invoice)) {
      const make = document.createElement("button");
      make.type = "button";
      make.className = "invoice-send";
      make.textContent = "make invoice";
      make.title = `Turn this ${quoteWord().toLowerCase()} into an invoice: it takes the next invoice number and goes into the books.`;
      make.addEventListener("click", () => {
        void askOnPage(
          `Make ${invoice.number} for ${invoice.contact} an invoice?

` +
            "It takes the next invoice number and is posted to the books on its date.",
          "Make the invoice",
        ).then(async (yes) => {
          if (!yes) return;
          const number = suggestInvoiceNumber("sales");
          const made: Invoice = { ...invoice, number, status: "Awaiting Payment", outstanding: invoice.total - invoice.paid };
          const all = (state.ledger.invoices ?? []).map((i) => (i === invoice ? made : i));
          const short = stockShortRefusal(all);
          if (short !== null) {
            await tellOnPage(short);
            return;
          }
          state.ledger = { ...state.ledger, invoices: all };
          state.persistent = await savePart(state.ledger, "invoices");
          await record("invoice", `${invoice.number} made invoice ${number} — ${invoice.contact}`, invoice, made, number);
          redraw("invoices");
        });
      });
      td.append(make);
    }

    const mail = document.createElement("button");
    mail.type = "button";
    mail.className = "invoice-send";
    mail.textContent = "email";
    mail.setAttribute("aria-label", `Email ${invoice.number || "invoice"} to ${invoice.contact}`);
    if (supplier === null) {
      mail.disabled = true;
      mail.title = send.title;
    } else {
      const canSendDirect = backendKind() === "cloud" && openCloudBookId() !== "" && !booksReadOnly();
      mail.title = canSendDirect
        ? "Sends the invoice directly by email from OsaBooks (with the invoice attached), or downloads it for your own mail program."
        : "Opens a new message in your own mail program and saves the invoice " +
          "file to attach to it. Nothing is sent from here.";
      mail.addEventListener("click", () => {
        const docTitle = isEstimate(invoice)
          ? quoteWord()
          : isCreditNote(invoice)
            ? "Credit note"
            : (supplier.gstNumber ?? "").trim() !== ""
              ? invoice.receipt === true ? "Tax invoice and receipt" : "Tax invoice"
              : invoice.receipt === true ? "Receipt" : "Invoice";
        const html = invoiceDocument(invoice, supplier, {
          ...documentOptions(),
          ...salesTaxWords(invoice),
          title: docTitle,
          ...(isEstimate(invoice) ? { dueLabel: "Valid until" } : {}),
        });
        const filename = `${invoice.number || "invoice"}.html`;
        // An invoice raised before addresses were kept borrows its
        // customer's most recent one.
        const known =
          emailForContact(state.ledger.invoices ?? [], invoice.contact) ??
          findContact(state.ledger.contacts ?? [], invoice.contact)?.email ??
          null;
        const standard = invoiceEmail(
          invoice.email === undefined && known !== null ? { ...invoice, email: known } : invoice,
          supplier,
          { ...documentOptions(), title: docTitle, ...(isEstimate(invoice) ? { dueLabel: "Valid until" } : {}) },
        );
        const buildMessage = (): { to: string; subject: string; body: string } => {
          const own = state.ledger.emailWording?.invoice;
          const bal = invoiceBalanceMap().get(documentKey(invoice));
          const amountOwing = bal ? bal.remaining : (invoice.paid !== 0 ? invoice.outstanding : invoice.total);
          const base = own === undefined
            ? standard
            : {
                to: standard.to,
                ...fillWording(own, {
                  customer: invoice.contact,
                  business: supplier.name,
                  title: docTitle,
                  number: invoice.number,
                  amount: documentMoney(invoice, amountOwing),
                  due: invoice.due ?? "",
                  reference: invoice.reference,
                  payment: (supplier.payTo ?? "").trim(),
                  message: invoice.message ?? "",
                }),
              };
          const onlineUrl = storedOnlineInvoiceUrl(invoice);
          if (onlineUrl && !base.body.includes(onlineUrl)) {
            return { ...base, body: `${base.body}\n\nView online invoice: ${onlineUrl}` };
          }
          return base;
        };
        const message = buildMessage();

        const openMailClient = (subject: string, body: string): void => {
          download(html, filename, "text/html;charset=utf-8");
          const url =
            `mailto:${encodeURIComponent(message.to.trim())}?subject=${encodeURIComponent(subject)}` +
            `&body=${encodeURIComponent(body)}`;
          window.open(url, "_blank", "noopener");
        };

        void (async () => {
          const preview = await previewInvoiceEmail({
            fromLabel: canSendDirect ? `${supplier.name} via OsaBooks` : "Your mail program",
            replyTo: (supplier.email ?? "").trim(),
            to: message.to.trim(),
            subject: message.subject,
            body: message.body,
            filename,
            attachmentHtml: html,
            canSendDirect,
            rebuildFromTemplate: buildMessage,
          });
          if (preview.choice === "cancel") return;
          if (preview.choice === "mailto") {
            openMailClient(preview.subject, preview.body);
            return;
          }
          mail.disabled = true;
          // The same email -- these books, this invoice, this address, these
          // words -- asked for again within fifteen minutes is the same send:
          // a retry after an answer that never arrived is not sent twice.
          // A new key on every click, as before, never matched anything.
          const idempotencyKey = await sameSendKey([
            openCloudBookId(),
            `${invoice.kind ?? "sale"}:${invoice.number}`,
            message.to.trim().toLowerCase(),
            preview.subject,
            preview.body,
            html,
          ]);
          try {
            const res = await callFunction<{ sent?: boolean; error?: string }>("send-invoice", {
              book: openCloudBookId(),
              to: message.to.trim(),
              replyTo: (supplier.email ?? "").trim(),
              fromName: supplier.name,
              subject: preview.subject,
              text: preview.body,
              html,
              filename,
              documentKey: `${invoice.kind ?? "sale"}:${invoice.number}`,
              idempotencyKey,
            });
            if (res?.sent === true) {
              await tellOnPage(`Sent ${invoice.number || "invoice"} to ${message.to.trim()}.`);
              return;
            }
            throw new Error(res?.error ?? "Email could not be sent.");
          } catch (err) {
            const fallback = await askOnPage(
              `${err instanceof Error ? err.message : "Could not send directly."}\n\nOpen in your own mail program instead?`,
              "Open mail program",
              "Cancel",
            );
            if (fallback) openMailClient(preview.subject, preview.body);
          } finally {
            mail.disabled = false;
          }
        })();
      });
    }
    td.append(mail);

    if (
      supplier !== null &&
      backendKind() === "cloud" &&
      openCloudBookId() !== "" &&
      !booksReadOnly() &&
      (isPosted(invoice) || isEstimate(invoice))
    ) {
      const meta = sharedMetaFor(invoice);
      const online = document.createElement("button");
      online.type = "button";
      online.textContent = meta && meta.view_count > 0 ? "online · viewed" : "online link";
      online.title =
        meta && meta.view_count > 0
          ? `Viewed ${meta.view_count} time${meta.view_count === 1 ? "" : "s"} — click to copy, preview, or revoke the online invoice link`
          : "Create a shareable online invoice link with Print/PDF and viewed tracking";
      online.addEventListener("click", () => {
        const contactRecord = findContact(state.ledger.contacts ?? [], invoice.contact);
        const docTitle = isEstimate(invoice)
          ? quoteWord()
          : isCreditNote(invoice)
            ? "Credit note"
            : (supplier.gstNumber ?? "").trim() !== ""
              ? invoice.receipt === true ? "Tax invoice and receipt" : "Tax invoice"
              : invoice.receipt === true ? "Receipt" : "Invoice";
        void openOnlineInvoiceDialog(invoice, invoiceBalanceMap().get(documentKey(invoice)), supplier, {
          title: docTitle,
          dueLabel: isEstimate(invoice) ? "Valid until" : "Due date",
          payUrl: invoice.payLink?.paidAt === undefined ? invoice.payLink?.url : undefined,
          customerEmail: invoice.email ?? contactRecord?.email,
          customerAddress: contactRecord?.address,
          onChanged: () => redraw("invoices"),
        });
      });
      td.append(online);
    }
  }

  // A link to pay it by card, through the business's own Stripe account.
  if (stripeConnected() && !booksReadOnly() && invoice.kind === "sales" && isPosted(invoice) && invoice.receipt !== true) {
    const owing = invoiceBalanceMap().get(documentKey(invoice))?.remaining ?? 0;
    if (owing > 0) {
      const pay = document.createElement("button");
      pay.type = "button";
      pay.textContent = invoice.payLink !== undefined && invoice.payLink.paidAt === undefined ? "pay link" : "card link";
      pay.title = "A link the customer pays this invoice at by card, through your Stripe account. Copied, and put on the invoice and its email.";
      pay.addEventListener("click", () => {
        pay.disabled = true;
        void payLinkFor(invoice).finally(() => {
          pay.disabled = false;
        });
      });
      td.append(pay);
    }
  }

  return td;
}

/** The bank line, named the way it appears on a statement. */
function bankCell(transaction: Transaction | undefined): HTMLTableCellElement {
  const td = document.createElement("td");
  td.className = "report-name match-cell";
  if (transaction === undefined) {
    td.textContent = "line not found";
    return td;
  }
  const who = document.createElement("strong");
  who.textContent = transaction.otherParty || transaction.particulars || "(no payee)";
  td.append(who);

  const when = document.createElement("div");
  when.className = "match-sub";
  when.textContent = `${transaction.date} · ${bankLabel(transaction.account)}`;
  td.append(when);

  const extra = [transaction.particulars, transaction.reference]
    .filter((p) => p !== undefined && p !== "" && p !== transaction.otherParty)
    .join(" · ");
  if (extra !== "") {
    const line = document.createElement("div");
    line.className = "match-sub";
    line.textContent = extra;
    td.append(line);
  }
  return td;
}

export function renderInvoices(): void {
  // Card payments made since the books were opened, asked of Stripe once.
  void checkCardPayments();
  renderRecurring();
  const body = $("invoices-body");
  body.textContent = "";

  if (state.invoiceMessage !== "") body.append(note(state.invoiceMessage));

  // Where the books have a Bills page, bills live there and this page is the
  // sales side. Elsewhere -- books whose bills arrived in a Xero export --
  // they stay here, as the only place they can be seen.
  // And with an entity chosen at the top, that entity's only, as Bills and the
  // aged reports have it: by the invoice's own entity, or its lines' accounts.
  const model = state.ledger.entities ?? emptyEntityModel();
  const shows = (invoice: Invoice): boolean => (!billsAvailable() || invoice.kind === "sales") && inChosenEntity(invoice);
  // Invoices that belong to no entity at all are seen only under All entities: said, not hidden.
  if (state.entityFilter !== "") {
    // Of those in play: one settled before the books start is not shown under
    // All entities either, so is not one to send the person there for.
    const nobody = invoicesInPlay().filter(
      (i) =>
        (!billsAvailable() || i.kind === "sales") &&
        i.entityId === undefined &&
        !i.lines.some((l) => model.accounts[l.accountCode.trim()] !== undefined),
    ).length;
    if (nobody > 0) {
      body.append(
        note(
          `${nobody} ${nobody === 1 ? "invoice is" : "invoices are"} not shown: ${nobody === 1 ? "it belongs" : "they belong"} to no entity ` +
            "(neither the invoice nor its accounts are given one). Choose All entities to see them, or give the accounts an entity on Entities & accounts.",
        ),
      );
    }
  }
  if (billsAvailable() && (state.ledger.invoices ?? []).some((i) => i.kind === "purchase")) {
    body.append(note("Bills are on the Bills page."));
  }
  const cardCheck = checkCardPaymentsButton();
  if (cardCheck !== null) body.append(cardCheck);
  const invoices = invoicesInPlay().filter(shows);
  const settledBefore = (state.ledger.invoices ?? []).filter(shows).length - invoices.length;
  if (settledBefore > 0) {
    body.append(
      note(
        `${settledBefore} dated before these books start ${settledBefore === 1 ? "is" : "are"} not shown: ` +
          `the opening aged list does not have ${settledBefore === 1 ? "it" : "them"} as still owing.`,
      ),
    );
  }
  // With an entity chosen, said as that entity's, and how many the others hold.
  const otherEntities =
    state.entityFilter === ""
      ? 0
      : invoicesInPlay().filter((i) => (!billsAvailable() || i.kind === "sales") && !inChosenEntity(i)).length;
  if (invoices.length === 0 && otherEntities > 0) {
    body.append(
      note(
        `No invoices for ${chosenEntityName() || "the entity chosen"}. Choose All entities at the top to see ` +
          `the other ${otherEntities}.`,
      ),
    );
    customerPrepaymentsSection(body, new Map());
    return;
  }
  if (invoices.length === 0) {
    body.append(
      note(
        moduleOn("xero")
          ? "No invoices loaded. Export them from Xero: Sales > Invoices > Export, and bills from " +
              "Purchases > Bills > Export. Optionally " +
              "add an Account Transactions CSV for payment allocations, which show exactly which " +
              "receipts settled which invoice."
          : "No invoices yet: create one above, or load your invoices from a file.",
      ),
    );
    customerPrepaymentsSection(body, new Map());
    return;
  }

  const byKey = new Map(invoices.map((i) => [documentKey(i), i]));
  const byTransaction = new Map(state.ledger.transactions.map((t) => [t.id, t]));
  // Split parts too, so a payment that settled several invoices can be shown
  // against each of them. A part is addressed by the id `expandSplits` gives
  // it, and carries the amount that actually went to that invoice.
  for (const [id, parts] of Object.entries(state.ledger.splits ?? {})) {
    const parent = byTransaction.get(id);
    if (parent === undefined) continue;
    parts.forEach((part, index) => {
      byTransaction.set(splitPartId(id, index), {
        ...parent,
        id: splitPartId(id, index),
        amount: part.amount,
      });
    });
  }

  // Drafts are listed, and never matched: nothing is owed on one yet.
  const result = matchInvoices({
    invoices: invoices.filter((i) => isPosted(i) && i.receipt !== true),
    transactions: state.ledger.transactions,
    ...(state.ledger.allocations ? { allocations: state.ledger.allocations } : {}),
  });

  const money = (cents: number): string =>
    booksMoney(cents);

  const summary = document.createElement("div");
  summary.className = "check-summary";
  // Counted by what is owed rather than by how a match was arrived at. How a
  // receipt was found is interesting once; what is still owed is the question
  // the page exists to answer.
  ensureSharedInvoicesLoaded(() => redraw("invoices"));
  const owed = invoiceBalanceMap();
  const summaryBalances = [...owed.values()].filter((b) => isPosted(b.invoice) && shows(b.invoice));
  const count = (status: string) => summaryBalances.filter((b) => b.status === status).length;
  // In the books' currency, as the aged report and the balance sheet hold it:
  // a US dollar invoice's 1,000.00 is not 1,000.00 of these books' money.
  const inBooks = (b: { invoice: Invoice; remaining: number }): number => {
    if (!isForeign(b.invoice.currency, booksCurrency()) || b.invoice.total === 0) return b.remaining;
    return Math.round((b.remaining * accountingDocument(b.invoice).total) / b.invoice.total);
  };
  const totalOwing = summaryBalances.reduce((sum, b) => sum + Math.max(0, inBooks(b)), 0);

  for (const [value, label] of [
    [String(count("paid")), "settled in full"],
    [String(count("part paid")), "part paid"],
    [String(count("unpaid")), "nothing assigned"],
    [money(totalOwing), "still owing"],
    [String(result.proposals.filter((p) => proposalOpen(p, owed)).length), "proposed, needs a decision"],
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
    summary.append(cell);
  }
  body.append(summary);

  const needle = $<HTMLInputElement>("invoice-search").value.trim().toLowerCase();
  const hit = (text: string) => needle === "" || text.toLowerCase().includes(needle);

  // --- proposals first: they are the only rows asking for anything ---
  // Accepted ones leave: they are answered, and sit below Matched as
  // accepted differences, where the difference is still visible.
  const proposed = result.proposals.filter((p) => proposalOpen(p, owed));
  const acceptedDifferences = result.proposals.filter((p) => proposalState(p) === "accepted");
  if (proposed.length > 0) {
    const heading = document.createElement("h3");
    heading.textContent = `Proposed (${proposed.length})`;
    body.append(heading);
    body.append(
      note(
        "The amounts differ. Accepting records the match; code the difference yourself as a " +
          "write-off.",
      ),
    );

    const table = document.createElement("table");
    table.className = "report-table owner-table match-table";
    const head = document.createElement("thead");
    head.innerHTML =
      "<tr><th>Invoice</th><th>Invoice total</th><th>Outstanding</th>" +
      "<th>Bank line</th><th>Received</th><th>Difference</th><th>Why</th><th></th></tr>";
    const tbody = document.createElement("tbody");

    for (const proposal of proposed) {
      const invoice = byKey.get(proposal.document);
      const bank = byTransaction.get(proposal.transactionId);
      const searchable =
        `${proposal.invoiceNumber} ${proposal.source} ${invoice?.contact ?? ""} ` +
        `${invoice?.reference ?? ""} ${bank?.otherParty ?? ""}`;
      if (!hit(searchable)) continue;

      const tr = document.createElement("tr");
      tr.append(invoiceCell(invoice, proposal.invoiceNumber));
      tr.append(amountCell(money(invoice?.total ?? proposal.invoiceAmount)));
      tr.append(amountCell(money(proposal.invoiceAmount)));
      tr.append(bankCell(bank));
      tr.append(amountCell(money(proposal.bankAmount)));

      // The difference is the whole reason this is a proposal rather than a
      // match, so it is called out rather than merely listed.
      const diff = amountCell(money(proposal.adjustment));
      diff.classList.add(proposal.adjustment === 0 ? "match-ok" : "match-off");
      tr.append(diff);
      const why = nameCell(proposal.source);
      why.classList.add("match-why");
      tr.append(why);

      const actions = document.createElement("td");
      actions.className = "report-amount";
      const accept = document.createElement("button");
      accept.type = "button";
      accept.className = "primary";
      accept.textContent = "accept";
      accept.addEventListener("click", () => void acceptMatch(proposal.transactionId, proposal.document));
      actions.append(accept);
      tr.append(actions);
      tbody.append(tr);
    }
    table.append(head, tbody);
    body.append(wideTable(table));
  }

  // --- what is still owing ---
  //
  // Driven by the receipts assigned to each invoice rather than by the
  // matcher's own list: an invoice half settled is neither matched nor
  // unmatched, and the question being asked here is "what is still owed",
  // which only the balance can answer.
  const balances = new Map([...invoiceBalanceMap()].filter(([, b]) => shows(b.invoice)));
  creditNoteSection(body, balances, money);
  creditOnAccountSection(body, balances, "sales");
  customerPrepaymentsSection(body, balances);
  const owing = [...balances.values()]
    .filter((b) => b.remaining > 0 && isPosted(b.invoice))
    .sort((a, b) => b.remaining - a.remaining);

  // Drafts on their own, so they can be found and approved, and are plainly
  // not owing: a draft is not in the books until it is approved.
  const drafts = invoices.filter((i) => !isPosted(i) && i.status.trim().toLowerCase() === "draft");
  if (drafts.length > 0) {
    const draftHeading = document.createElement("h3");
    draftHeading.textContent = `Drafts (${drafts.length})`;
    body.append(draftHeading);
    body.append(
      note("Not in the books, not owing, and not offered for matching until approved: open one and click Approve."),
    );
    const draftTable = document.createElement("table");
    draftTable.className = "report-table owner-table match-table";
    const draftHead = document.createElement("thead");
    draftHead.innerHTML = "<tr><th>Invoice</th><th>Date</th><th>Total</th><th></th></tr>";
    const draftBody = document.createElement("tbody");
    for (const invoice of drafts) {
      if (!hit(`${invoice.number} ${invoice.contact} ${invoice.reference}`)) continue;
      const tr = document.createElement("tr");
      tr.append(invoiceCell(invoice, invoice.number), nameCell(invoice.issued), amountCell(documentMoney(invoice, invoice.total)));
      tr.append(editInvoiceCell(invoice));
      draftBody.append(tr);
    }
    draftTable.append(draftHead, draftBody);
    body.append(wideTable(draftTable));
  }

  // Voided: taken back out of the books, and kept in sight, as Xero keeps
  // them, so a number missing from the run can be found and what happened read.
  const voided = invoices.filter((i) => ["voided", "deleted"].includes(i.status.trim().toLowerCase()));
  if (voided.length > 0) {
    const voidHeading = document.createElement("h3");
    voidHeading.textContent = `Voided (${voided.length})`;
    body.append(voidHeading);
    body.append(note("Not in the books and not owing. History says who voided each, and can undo it."));
    const voidTable = document.createElement("table");
    voidTable.className = "report-table owner-table match-table";
    const voidHead = document.createElement("thead");
    voidHead.innerHTML = "<tr><th>Invoice</th><th>Date</th><th>Total</th><th></th></tr>";
    const voidBody = document.createElement("tbody");
    for (const invoice of [...voided].sort((x, y) => y.issued.localeCompare(x.issued))) {
      if (!hit(`${invoice.number} ${invoice.contact} ${invoice.reference}`)) continue;
      const tr = document.createElement("tr");
      tr.append(invoiceCell(invoice, invoice.number), nameCell(invoice.issued), amountCell(documentMoney(invoice, invoice.total)));
      tr.append(editInvoiceCell(invoice));
      voidBody.append(tr);
    }
    voidTable.append(voidHead, voidBody);
    body.append(wideTable(voidTable));
  }

  // Quotes (estimates): offered to a customer, in no books until made an
  // invoice. Listed so they can be found, sent and made into one.
  const quotes = invoices.filter((i) => isEstimate(i));
  if (quotes.length > 0) {
    const quoteHeading = document.createElement("h3");
    quoteHeading.textContent = `${quoteWord()}s (${quotes.length})`;
    body.append(quoteHeading);
    body.append(note("Not in the books and not owing. Make one an invoice when the customer says yes."));
    const quoteTable = document.createElement("table");
    quoteTable.className = "report-table owner-table match-table";
    const quoteHead = document.createElement("thead");
    quoteHead.innerHTML = `<tr><th>${quoteWord()}</th><th>Date</th><th>Total</th><th></th></tr>`;
    const quoteBody = document.createElement("tbody");
    for (const invoice of [...quotes].sort((x, y) => y.issued.localeCompare(x.issued))) {
      if (!hit(`${invoice.number} ${invoice.contact} ${invoice.reference}`)) continue;
      const tr = document.createElement("tr");
      tr.append(invoiceCell(invoice, invoice.number), nameCell(invoice.issued), amountCell(documentMoney(invoice, invoice.total)));
      tr.append(editInvoiceCell(invoice));
      quoteBody.append(tr);
    }
    quoteTable.append(quoteHead, quoteBody);
    body.append(wideTable(quoteTable));
  }

  if (owing.length > 0) {
    const heading = document.createElement("h3");
    heading.textContent = `Owing (${owing.length})`;
    body.append(heading);
    body.append(
      note(
        "Owing is the invoice less the payments assigned to it. Where the imported file differs, " +
          "its figure is shown too: usually a receipt not yet found, one paid through a processor " +
          "net of its fee, or one banked elsewhere.",
      ),
    );
    const table = document.createElement("table");
    const head = document.createElement("thead");
    table.className = "report-table owner-table match-table";
    head.innerHTML =
      "<tr><th>Invoice</th><th>Due</th><th>Total</th><th>Assigned</th>" +
      "<th>Owing</th><th>File says</th><th>Status</th><th></th></tr>";
    const tbody = document.createElement("tbody");

    for (const balance of owing) {
      const invoice = balance.invoice;
      if (!hit(`${invoice.number} ${invoice.contact} ${invoice.reference}`)) continue;
      const tr = document.createElement("tr");
      tr.append(invoiceCell(invoice, invoice.number));
      tr.append(nameCell(invoice.due ?? ""));
      tr.append(amountCell(documentMoney(invoice, invoice.total)));
      tr.append(amountCell(balance.assigned === 0 ? "" : money(balance.assigned)));

      const left = amountCell(documentMoney(invoice, balance.remaining));
      left.classList.add("match-off");
      tr.append(left);

      // Only when it differs, and only when the file said anything: a column
      // repeating our own figure back at us is noise on every row.
      const differs =
        balance.fileRemaining !== null && balance.fileRemaining !== balance.remaining;
      const fileCell = amountCell(differs ? money(balance.fileRemaining ?? 0) : "");
      if (differs) fileCell.classList.add("match-why");
      tr.append(fileCell);

      // Paid on Stripe but not yet paid out: said, not counted.
      const card = cardPaymentSaid(invoice);
      tr.append(nameCell(card === "" ? balance.status : `${balance.status} · ${card}`));
      tr.append(editInvoiceCell(invoice));
      tbody.append(tr);
    }
    table.append(head, tbody);
    body.append(wideTable(table));
  }

  // --- matched ---
  const heading = document.createElement("h3");
  heading.textContent = `Matched (${result.matched.length})`;
  body.append(heading);
  const table = document.createElement("table");
  table.className = "report-table owner-table";
  const head = document.createElement("thead");
  table.className = "report-table owner-table match-table";
  head.innerHTML =
    "<tr><th>Invoice</th><th>Total</th><th>Settled by</th><th>Received</th><th>How</th><th></th></tr>";
  const tbody = document.createElement("tbody");
  for (const match of result.matched) {
    if (!hit(`${match.invoice.number} ${match.invoice.contact} ${match.invoice.reference}`)) continue;
    const tr = document.createElement("tr");
    tr.append(invoiceCell(match.invoice, match.invoice.number));
    tr.append(amountCell(documentMoney(match.invoice, match.invoice.total)));

    // One settling line per row inside the cell. Several instalments run
    // together on a single line was the unreadable part.
    const lines = document.createElement("td");
    lines.className = "report-name match-lines";
    for (const t of match.transactions) {
      const line = document.createElement("div");
      line.textContent =
        `${t.date} · ${money(t.amount)} · ${bankLabel(t.account)} · ` +
        `${t.otherParty || t.particulars || ""}`;
      lines.append(line);
    }
    tr.append(lines);

    const received = match.transactions.reduce((sum, t) => sum + t.amount, 0);
    const total = amountCell(money(received));
    // Instalments that do not add up to the invoice are worth seeing.
    if (received !== match.invoice.total) total.classList.add("match-off");
    tr.append(total);
    const how = nameCell(match.how);
    how.classList.add("match-how");
    tr.append(how);
    tr.append(editInvoiceCell(match.invoice));
    tbody.append(tr);
  }

  // Invoices settled by hand, which the matcher never proposed and so never
  // reports. Without these a payment split across two invoices cleared them
  // both out of "still owing" and then appeared nowhere at all -- money that
  // had gone somewhere the page could not say.
  const shownAlready = new Set<DocumentKey>([
    ...result.matched.map((m) => documentKey(m.invoice)),
    ...acceptedDifferences.map((p) => p.document),
  ]);
  const byInvoice = new Map<DocumentKey, Transaction[]>();
  for (const [transactionId, key] of invoiceAssignments()) {
    if (shownAlready.has(key)) continue;
    const t = byTransaction.get(transactionId);
    if (t === undefined) continue;
    const list = byInvoice.get(key);
    if (list) list.push(t);
    else byInvoice.set(key, [t]);
  }
  // Counted only where the key is one of these invoices: a bill's payment is
  // assigned the same way, and was counted in "Matched (2)" over one invoice
  // (6 Dec 2026).
  let settledByHand = 0;
  for (const [key, lines] of byInvoice) {
    const invoice = byKey.get(key);
    if (invoice === undefined) continue;
    settledByHand += 1;
    if (!hit(`${invoice.number} ${invoice.contact} ${invoice.reference}`)) continue;
    const tr = document.createElement("tr");
    tr.append(invoiceCell(invoice, invoice.number));
    tr.append(amountCell(documentMoney(invoice, invoice.total)));
    const cell = document.createElement("td");
    cell.className = "report-name match-lines";
    for (const t of lines) {
      const line = document.createElement("div");
      line.textContent =
        `${t.date} · ${money(t.amount)} · ${bankLabel(t.account)} · ` +
        `${t.otherParty || t.particulars || ""}` +
        (t.id.includes(":") ? " · part of a split payment" : "");
      cell.append(line);
    }
    tr.append(cell);
    const received = lines.reduce((sum, t) => sum + t.amount, 0);
    const total = amountCell(money(received));
    if (received !== invoice.total) total.classList.add("match-off");
    tr.append(total);
    tr.append(nameCell("chosen here"));
    tr.append(editInvoiceCell(invoice));
    tbody.append(tr);
  }

  // Settled with no bank line at all: a sales receipt paid at the counter,
  // a balance written off, a payment into undeposited funds.
  let elsewhere = 0;
  for (const invoice of invoices) {
    if ((invoice.paidOutside ?? []).length === 0 || shownAlready.has(documentKey(invoice)) || byInvoice.has(documentKey(invoice))) continue;
    if (!isPosted(invoice) || (balances.get(documentKey(invoice))?.remaining ?? 0) > 0) continue;
    elsewhere += 1;
    if (!hit(`${invoice.number} ${invoice.contact} ${invoice.reference}`)) continue;
    const payments = invoice.paidOutside ?? [];
    const tr = document.createElement("tr");
    tr.append(invoiceCell(invoice, invoice.number));
    tr.append(amountCell(documentMoney(invoice, invoice.total)));
    const cell = document.createElement("td");
    cell.className = "report-name match-lines";
    for (const p of payments) {
      const line = document.createElement("div");
      line.textContent = `${p.date} · ${money(p.amount)} · ${p.accountCode}${p.note ? ` · ${p.note}` : ""}`;
      cell.append(line);
    }
    tr.append(cell);
    tr.append(amountCell(money(payments.reduce((sum, p) => sum + Math.abs(p.amount), 0))));
    tr.append(
      nameCell(
        invoice.receipt === true ? "sales receipt" : payments.every((p) => p.writeOff === true) ? "written off" : "paid elsewhere",
      ),
    );
    tr.append(editInvoiceCell(invoice));
    tbody.append(tr);
  }

  heading.textContent = `Matched (${result.matched.length + settledByHand + elsewhere})`;
  table.append(head, tbody);
  body.append(wideTable(table));

  // --- accepted differences ---
  // Matched, but for an amount that was not the invoice's: the difference is
  // still somebody's to code, so it stays in view rather than disappearing
  // into Matched.
  if (acceptedDifferences.length > 0) {
    const accHeading = document.createElement("h3");
    accHeading.textContent = `Accepted differences (${acceptedDifferences.length})`;
    body.append(accHeading);
    body.append(note("Accepted matches whose amounts differ. Code each difference yourself, as a write-off or a fee."));
    const accTable = document.createElement("table");
    accTable.className = "report-table owner-table match-table";
    const accHead = document.createElement("thead");
    accHead.innerHTML =
      "<tr><th>Invoice</th><th>Invoice total</th><th>Bank line</th><th>Received</th><th>Difference</th><th>Why</th></tr>";
    const accBody = document.createElement("tbody");
    for (const proposal of acceptedDifferences) {
      const invoice = byKey.get(proposal.document);
      const bank = byTransaction.get(proposal.transactionId);
      if (!hit(`${proposal.invoiceNumber} ${invoice?.contact ?? ""} ${invoice?.reference ?? ""} ${bank?.otherParty ?? ""}`)) {
        continue;
      }
      const tr = document.createElement("tr");
      tr.append(invoiceCell(invoice, proposal.invoiceNumber));
      tr.append(amountCell(money(invoice?.total ?? proposal.invoiceAmount)));
      tr.append(
        nameCell(
          bank === undefined
            ? ""
            : `${bank.date} · ${bankLabel(bank.account)} · ${bank.otherParty || bank.particulars || ""}`,
        ),
      );
      tr.append(amountCell(money(proposal.bankAmount)));
      const diff = amountCell(money(proposal.adjustment));
      diff.classList.add(proposal.adjustment === 0 ? "match-ok" : "match-off");
      tr.append(diff);
      const why = nameCell(proposal.source);
      why.classList.add("match-why");
      tr.append(why);
      accBody.append(tr);
    }
    accTable.append(accHead, accBody);
    body.append(wideTable(accTable));
  }
}

/** Record an accepted match, so it is not guessed again. */
async function acceptMatch(transactionId: string, key: DocumentKey): Promise<void> {
  const invoiceMatches = { ...(state.ledger.invoiceMatches ?? {}), [transactionId]: key };
  state.ledger = { ...state.ledger, invoiceMatches };
  state.persistent = await savePart(state.ledger, "invoiceMatches");
  state.invoiceMessage = `Matched ${documentNumberOf(key)}. The difference is still yours to code.`;
  redraw("invoices");
}

/**
 * Begin a fresh invoice.
 *
 * Which invoice is being edited is this page's business and nobody else's, so
 * the sidebar button asks for a new one rather than reaching in and clearing
 * the variable itself.
 */
export function startNewInvoice(): void {
  editorOn = "invoices";
  editingInvoice = "";
  newReceipt = false;
  redraw("invoiceEditor");
}

/** Begin a sales receipt: a sale paid for as it is made. */
export function startNewReceipt(): void {
  editorOn = "invoices";
  editingInvoice = "";
  newReceipt = true;
  redraw("invoiceEditor");
}

/**
 * Approve a draft bill from its row, in one press.
 *
 * Through the same save as the editor, so it is checked the same way: an
 * entity, somewhere for it to sit until paid, and a second look at anything
 * that does not add up.
 */
export async function approveBill(number: string): Promise<void> {
  const existing = (state.ledger.invoices ?? []).find((i) => i.kind === "purchase" && i.number === number);
  if (existing === undefined) return;
  await saveInvoice({ ...existing, status: "Awaiting Payment" }, existing);
}

/** Begin a fresh bill, on the Bills page. */
export function startNewBill(): void {
  editorOn = "bills";
  editingInvoice = "";
  redraw("invoiceEditor");
}

/** Open an invoice in the editor, on the Invoices page. */
export function editInvoice(number: string): void {
  editorOn = "invoices";
  editingInvoice = documentKey("sales", number);
  newReceipt = false;
  redraw("invoiceEditor");
  document.getElementById("invoice-editor")?.scrollIntoView({ block: "nearest" });
}

/** Open a bill in the editor, on the Bills page. */
export function editBill(number: string): void {
  editorOn = "bills";
  editingInvoice = documentKey("purchase", number);
  redraw("invoiceEditor");
  document.getElementById("bill-editor")?.scrollIntoView({ block: "nearest" });
}

/** Starting an invoice, loading a batch of them, and searching what is there. */
export function wireInvoices(): void {
  $("invoice-new").addEventListener("click", () => startNewInvoice());
  $("receipt-new").addEventListener("click", () => startNewReceipt());
  $("invoice-quick").addEventListener("click", () => openQuickEntry("sales"));

  $("invoices-pick").addEventListener("click", () => $<HTMLInputElement>("invoices-input").click());
  $<HTMLInputElement>("invoices-input").addEventListener("change", (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (file) void loadInvoices(file);
    (e.target as HTMLInputElement).value = "";
  });
  $<HTMLInputElement>("invoice-search").addEventListener("input", () => redraw("invoices"));
}

/**
 * Credit notes, and the invoice each one credits.
 *
 * A credit note reverses a sale that was billed. It is not a payment and it is
 * not a second invoice, and treating it as either gets the debtors figure
 * wrong in a way nobody notices: measured as an invoice it read as overpaid
 * the moment it arrived, and left unapplied it leaves the original sale
 * showing as owing for ever, uncollectable.
 *
 * The link is made here by hand because the accounting system's export does
 * not carry it. On these books one credit note's reference reads "write off
 * bad debt as per the accountant" -- free text, naming no invoice. Matching on
 * the contact and the amount would settle the wrong one silently, and a
 * debtors ledger that is quietly wrong is worse than one that is visibly
 * incomplete.
 *
 * The date is the credit note's own. On the payments basis the GST on a
 * reversal belongs to the period the credit was raised in, not the period of
 * the sale it reverses.
 */
export function creditNoteSection(
  body: HTMLElement,
  balances: Map<DocumentKey, InvoiceBalance>,
  money: (cents: number) => string,
): void {
  const notes = [...balances.values()].filter((b) => isPosted(b.invoice) && b.status === "credit note");
  if (notes.length === 0) return;
  const bills = notes.every((b) => b.invoice.kind === "purchase");

  const links = state.ledger.creditNotes ?? {};
  const index = new DocumentIndex([...balances.values()].map((b) => b.invoice));
  const heading = document.createElement("h3");
  heading.textContent = `Credit notes (${notes.length})`;
  body.append(heading);
  body.append(
    note(
      bills
        ? "Choose the bill each credit note applies to; it then reduces what that bill owes, " +
            "dated on the credit note."
        : "Choose the invoice each credit note applies to; it then reduces what that invoice " +
            "owes, dated on the credit note.",
    ),
  );

  const table = document.createElement("table");
  table.className = "report-table owner-table match-table credit-notes-table";
  const head = document.createElement("thead");
  head.innerHTML =
    "<tr><th>Credit note</th><th>Date</th><th>Contact</th><th>Amount</th>" +
    `<th>Reference</th><th>${bills ? "Bill it credits" : "Credits"}</th><th></th></tr>`;
  const tbody = document.createElement("tbody");

  // Newest first; each credit note's own list then keeps only those that can
  // still take a credit.
  const open = [...balances.values()]
    .filter((b) => b.status !== "credit note" && b.invoice.total > 0 && isPosted(b.invoice))
    .sort(
      (a, b) =>
        Number(b.remaining > 0) - Number(a.remaining > 0) ||
        (a.invoice.issued < b.invoice.issued ? 1 : -1),
    );

  for (const balance of notes) {
    const cn = balance.invoice;
    const tr = document.createElement("tr");
    tr.append(invoiceCell(cn, cn.number));
    const issued = nameCell(cn.issued);
    issued.classList.add("report-date");
    tr.append(issued);
    tr.append(nameCell(cn.contact));
    tr.append(amountCell(money(Math.abs(cn.total))));
    tr.append(nameCell(cn.reference));

    const cell = document.createElement("td");
    const pick = document.createElement("select");
    pick.className = "bank-link";
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "Not applied yet";
    pick.append(none);
    // Its own kind only -- a supplier's credit never reduces a customer's
    // invoice -- and the same contact's first, which is nearly always where
    // it belongs.
    const contact = whoKey(cn);
    const linked = storedFor(links, cn) ?? "";
    const linkedKey = index.resolveKey(linked, (d) => d.kind === cn.kind) ?? "";
    // Only what still owes something -- a credit on a paid document pushes it
    // below nothing -- unless it is the one already chosen, kept so the choice
    // shows.
    const theirs = open.filter(
      (b) => b.invoice.kind === cn.kind && (b.remaining > 0 || documentKey(b.invoice) === linkedKey),
    );
    const optionFor = (other: (typeof open)[number]): HTMLOptionElement => {
      const option = document.createElement("option");
      option.value = documentKey(other.invoice);
      option.textContent =
        `${other.invoice.number} · ${other.invoice.issued} · ${other.invoice.contact} · ` +
        `${money(other.invoice.total)} (${money(other.remaining)} owing)`;
      return option;
    };
    for (const other of theirs.filter((b) => whoKey(b.invoice) === contact)) pick.append(optionFor(other));
    // Another contact's, apart and said so: a name spelled two ways is still
    // the same customer, but nothing should look like this contact's that is not.
    const others = theirs.filter((b) => whoKey(b.invoice) !== contact);
    if (others.length > 0) {
      const group = document.createElement("optgroup");
      group.label = "Other contacts";
      for (const other of others) group.append(optionFor(other));
      pick.append(group);
    }
    pick.value = linkedKey;
    pick.addEventListener("change", () => {
      // Another contact's: it would reduce a different customer's debt, so asked.
      const chosen = theirs.find((b) => documentKey(b.invoice) === pick.value);
      if (chosen !== undefined && whoKey(chosen.invoice) !== contact) {
        void askOnPage(
          `${cn.number} is ${cn.contact}'s, and ${chosen.invoice.number} is ${chosen.invoice.contact}'s. ` +
            `Applying it there reduces what ${chosen.invoice.contact} owes. Apply it anyway?`,
          "Apply it",
          "Cancel",
        ).then((yes) => {
          if (yes) void saveCreditNote(cn, pick.value);
          else pick.value = linkedKey;
        });
        return;
      }
      void saveCreditNote(cn, pick.value);
    });
    // Used in part under Credit on account: applying it whole as well would
    // count it twice.
    if (usedInPart(cn) && linked === "") cell.append("Used in part, under Credit on account");
    else cell.append(pick);
    tr.append(cell);
    // Edit, print and email it as an invoice is: a customer needs the
    // document, and a mistake in it has to be correctable here.
    tr.append(cn.kind === "sales" ? editInvoiceCell(cn) : document.createElement("td"));
    tbody.append(tr);
  }

  table.append(head, tbody);
  body.append(wideTable(table));
}

/** Record which invoice a credit note credits, or take the link away. */
async function saveCreditNote(note: Invoice, target: string): Promise<void> {
  const before = state.ledger.creditNotes ?? {};
  const after = { ...before };
  // Kept by key from now on; the bare number older books used goes with it,
  // when that number meant this note and not another kind's of the same number.
  const index = new DocumentIndex(state.ledger.invoices ?? []);
  const bare = index.resolve(note.number, isCreditNote);
  if (bare !== undefined && documentKey(bare) === documentKey(note)) delete after[note.number];
  delete after[documentKey(note)];
  if (target !== "") after[documentKey(note)] = target;
  // A bare number left because another kind's note shares it: taken away
  // here by an empty link under this note's key, which is read before it.
  else if (after[note.number] !== undefined) after[documentKey(note)] = "";

  state.ledger = { ...state.ledger, creditNotes: after };
  state.persistent = await savePart(state.ledger);
  await record(
    "creditNoteLinks",
    target === "" ? `${note.number} credits nothing` : `${note.number} credits ${documentNumberOf(target)}`,
    before,
    after,
    note.number,
  );
  // Both pages list credit notes: a supplier's chosen on Bills stayed on the
  // screen, still unassigned, until the page was left and opened again.
  redraw("invoices");
  redraw("bills");
}

let addingPrepayment = false;

/** A chart account that reads as one for money held for customers. */
const DEPOSIT_ACCOUNT = /deposit|unearned|in advance|prepaid by customer|customer prepayment/i;

/** The liability accounts a deposit can be held in, likeliest first. */
function depositAccountChoices(): Account[] {
  const control = /\bgst\b|\bvat\b|payable|receivable|paye|kiwisaver|wages|loan|tax/i;
  const liabilities = state.chart.filter((a) => a.code.trim() !== "" && isLiabilityType(a.type) && !control.test(a.name));
  return [...liabilities.filter((a) => DEPOSIT_ACCOUNT.test(a.name)), ...liabilities.filter((a) => !DEPOSIT_ACCOUNT.test(a.name))];
}

/** How the chart names an account where a paid-outside payment stores it. */
function accountLabelOf(code: string): string {
  const account = state.chart.find((a) => a.code.trim() === code.trim());
  return account === undefined ? code : `${account.name} - ${account.code.trim()}`;
}

/**
 * A deposit kept on part of a split line -- the credit a payment left over
 * after the invoices it settled -- as that line and part. Null for a deposit
 * on a whole bank line.
 */
function depositPart(id: string): { line: string; index: number; part: SplitPart } | null {
  if (state.ledger.transactions.some((t) => t.id === id)) return null;
  const found = /^(.*):(\d+)$/.exec(id);
  if (found === null) return null;
  const line = found[1] as string;
  const index = Number(found[2]) - 1;
  const part = (state.ledger.splits ?? {})[line]?.[index];
  return part === undefined ? null : { line, index, part };
}

/** Whether a deposit's bank line, or its part of one, is still coded to its deposits account. */
function depositLineHolds(p: CustomerPrepayment): boolean {
  if (p.transactionId === undefined || p.liabilityAccount === undefined) return false;
  const wanted = p.liabilityAccount.trim();
  const holds = (coded: string | undefined): boolean =>
    coded !== undefined && (coded.trim() === wanted || splitAccountLabel(coded).code === wanted);
  const part = depositPart(p.transactionId);
  if (part !== null) return holds(part.part.code);
  if (!state.ledger.transactions.some((t) => t.id === p.transactionId)) return false;
  return holds(state.ledger.overrides?.[p.transactionId]?.code);
}

/**
 * Keep what a payment left over, after the invoices it settled, as a credit
 * for the customer: the left-over part of its split coded to the customer
 * deposits account, and recorded as a deposit from them, used on their next
 * invoice as any deposit is. No GST on it here: the GST is the invoice's, when
 * the credit is used on one.
 */
export async function keepAsCustomerCredit(t: Transaction, contact: string, settled: string): Promise<void> {
  const parts = (state.ledger.splits ?? {})[t.id];
  const index = parts === undefined ? -1 : parts.length - 1;
  const part = parts?.[index];
  if (parts === undefined || part === undefined || (part.code ?? "") !== "" || part.amount <= 0) return;
  const ours = booksCurrency().toUpperCase();
  if ((t.currency ?? "") !== "" && t.currency!.toUpperCase() !== ours) return;
  const locked = lockedThrough(state.ledger.lockDates);
  if (locked !== undefined && t.date <= locked) {
    await tellOnPage(`That payment is dated ${t.date}, in a period locked to ${locked}: the rest is left to code.`);
    return;
  }
  const model = state.ledger.entities ?? emptyEntityModel();
  const bankEnt = bankEntityOf(t.account);
  let code = depositAccountChoices()
    .find((a) => {
      if (!DEPOSIT_ACCOUNT.test(a.name)) return false;
      if (bankEnt === undefined) return true;
      const acctEnt = model.accounts[accountEntityKey(a)];
      return acctEnt === bankEnt;
    })
    ?.code.trim();
  if (code === undefined) {
    const owner = model.entities.find((e) => e.id === bankEnt);
    const ending = owner?.codeSuffix ?? "";
    const used = new Set(state.chart.map((a) => a.code.trim().toUpperCase()));
    const free = ["835", "836", "837", "838", "839", "2350", "2351"].map((c) => `${c}${ending}`).find((c) => !used.has(c.toUpperCase()));
    if (free === undefined) {
      await tellOnPage("Add a Customer deposits liability account to the chart first: the rest is left to code.");
      return;
    }
    const type = state.chart.find((a) => canonicalType(a.type) === "current liability")?.type ?? "Current Liability";
    await addPostedAccount(free, "Customer deposits", type, owner?.id);
    code = free;
  }
  const overrides = state.ledger.overrides ?? {};
  const label = canonicalCodeFor(code, knownCodes(state.rules, overrides)) ?? accountLabelOf(code);
  const id = splitPartId(t.id, index);
  const nextParts: SplitPart[] = parts.map((p, i) =>
    i === index
      ? { ...p, code: label, treatment: "out-of-scope" as GstTreatment, side: "none" as GstSide, note: `Credit kept for ${contact}, paid with ${settled}` }
      : p,
  );
  const prepayment: CustomerPrepayment = {
    id: `dep-${Date.now().toString(36)}`,
    date: t.date,
    contact,
    reference: `Overpaid with ${settled}`,
    currency: booksCurrency(),
    gross: part.amount as Cents,
    tax: 0 as Cents,
    net: part.amount as Cents,
    taxType: "NONE",
    bankAccount: t.account,
    transactionId: id,
    liabilityAccount: code,
  };
  const was = state.ledger;
  state.ledger = {
    ...state.ledger,
    splits: { ...(state.ledger.splits ?? {}), [t.id]: nextParts },
    customerPrepayments: [...(state.ledger.customerPrepayments ?? []), prepayment],
  };
  try {
    state.persistent = await savePart(state.ledger);
  } catch (error) {
    state.ledger = was;
    await tellOnPage(error instanceof Error ? error.message : String(error));
    return;
  }
  const beforeHeld: DepositHeld = { prepayment: null, override: null, split: { line: t.id, parts: [...parts] } };
  const afterHeld: DepositHeld = { prepayment, override: null, split: { line: t.id, parts: nextParts } };
  await record("deposit", `${t.date} ${booksMoney(part.amount)} kept as a credit for ${contact}`, beforeHeld, afterHeld, id);
}

/** The entity a bank account belongs to, when it belongs to exactly one. */
function bankEntityOf(bank: string): string | undefined {
  const model = state.ledger.entities ?? emptyEntityModel();
  if (model.entities.length <= 1) return undefined;
  const owners = model.banks[bank] ?? [];
  return owners.length === 1 ? owners[0] : undefined;
}

/** The entity an invoice is for: as it says, or as all its lines' accounts do. */
function documentEntityOf(invoice: Invoice): string | undefined {
  if (invoice.entityId !== undefined) return invoice.entityId;
  const model = state.ledger.entities ?? emptyEntityModel();
  const owners = new Set(invoice.lines.map((l) => model.accounts[l.accountCode.trim()]).filter((id): id is string => id !== undefined));
  return owners.size === 1 ? [...owners][0] : undefined;
}

/**
 * Whether a deposit can pay an invoice: in books with several entities, only
 * the same entity's. Its GST was returned by the entity whose bank it arrived
 * in and is handed back by the invoice's; across two, one return would keep
 * GST it never owed and the other give back GST it never had.
 */
function depositFitsInvoice(p: CustomerPrepayment, invoice: Invoice): boolean {
  const mine = bankEntityOf(p.bankAccount);
  if (mine === undefined) return true;
  const theirs = documentEntityOf(invoice);
  return theirs === undefined || theirs === mine;
}

/** Whether an invoice is to the customer who paid the deposit. */
function depositIsTheirs(p: CustomerPrepayment, invoice: Invoice): boolean {
  return whoKey(invoice) === contactKey(p.contact);
}

/** Money received that is free to record as a deposit: in, unsettled, not yet coded by a person. */
function depositLineChoices(): Transaction[] {
  const settled = invoiceAssignments();
  const transfers = state.ledger.transfers ?? {};
  const overrides = state.ledger.overrides ?? {};
  const splits = state.ledger.splits ?? {};
  const taken = new Set((state.ledger.customerPrepayments ?? []).map((p) => p.transactionId));
  const ours = booksCurrency().toUpperCase();
  return state.ledger.transactions
    .filter(
      (t) =>
        t.amount > 0 &&
        !settled.has(t.id) &&
        !(t.id in transfers) &&
        splits[t.id] === undefined &&
        overrides[t.id]?.confirmed !== true &&
        !taken.has(t.id) &&
        ((t.currency ?? "") === "" || (t.currency ?? "").toUpperCase() === ours) &&
        // With an entity chosen at the top, money into its own banks only.
        (state.entityFilter === "" || bankEntityOf(t.account) === state.entityFilter),
    )
    .sort((a, b) => b.date.localeCompare(a.date));
}

/**
 * Customer deposits: money received before there is an invoice for it.
 *
 * A deposit is recorded from the bank line it arrived on, which is coded to a
 * customer-deposits liability account (with GST where it carries it), and is
 * used as a payment on the invoice when one is raised. Both are postings the
 * books already make -- a coded bank line and a payment outside the bank -- so
 * the invoice reads as paid, the receivable and GST accounts are the books'
 * own, and nothing is posted twice. See prepayments-received.ts.
 */
function customerPrepaymentsSection(
  body: HTMLElement,
  balances: ReadonlyMap<DocumentKey, InvoiceBalance>,
): void {
  const section = document.createElement("section");
  section.className = "customer-prepayments-section";
  section.style.marginTop = "1.75rem";

  const header = document.createElement("div");
  header.style.display = "flex";
  header.style.alignItems = "center";
  header.style.justifyContent = "space-between";
  header.style.gap = "1rem";
  header.style.marginBottom = "0.75rem";
  const h3 = document.createElement("h3");
  h3.textContent = "Customer deposits";
  h3.style.margin = "0";
  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.textContent = addingPrepayment ? "Close deposit form" : "+ Record Deposit";
  toggleBtn.addEventListener("click", () => {
    addingPrepayment = !addingPrepayment;
    redraw("invoices");
  });
  header.append(h3, toggleBtn);
  section.append(header);

  const all = state.ledger.customerPrepayments ?? [];
  const invoices = state.ledger.invoices ?? [];
  // With an entity chosen at the top, that entity's deposits: by the bank
  // account each arrived in.
  const list =
    state.entityFilter === "" ? all : all.filter((p) => bankEntityOf(p.bankAccount) === state.entityFilter);

  if (addingPrepayment) section.append(depositForm(all));

  if (list.length === 0) {
    if (!addingPrepayment) {
      section.append(
        note(
          all.length > 0
            ? `No customer deposits for ${chosenEntityName() || "the entity chosen"}. Choose All entities at the top to see the other ${all.length}.`
            : "No customer deposits recorded. Use + Record Deposit on the bank line a deposit arrived on, then use it on the invoice when you raise one.",
        ),
      );
    }
    body.append(section);
    return;
  }

  const ours = booksCurrency().toUpperCase();
  const sameCurrency = (inv: Invoice): boolean => (inv.currency ?? "") === "" || (inv.currency ?? "").toUpperCase() === ours;
  const openSales = [...balances.values()].filter(
    (b) => b.invoice.kind === "sales" && isPosted(b.invoice) && !isCreditNote(b.invoice) && b.remaining > 0 && sameCurrency(b.invoice),
  );

  const table = document.createElement("table");
  table.className = "report-table owner-table match-table credit-notes-table";
  const head = document.createElement("thead");
  head.innerHTML = "<tr><th>Received</th><th>Customer</th><th>Reference</th><th>Amount</th><th>Used on</th><th>Left</th><th></th></tr>";
  const tbody = document.createElement("tbody");

  const removeButton = (p: CustomerPrepayment): HTMLButtonElement => {
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove";
    remove.style.marginLeft = "0.4rem";
    remove.addEventListener("click", () => void removeDeposit(p));
    return remove;
  };

  for (const p of [...list].reverse()) {
    const tr = document.createElement("tr");
    const dCell = nameCell(p.date);
    dCell.classList.add("report-date");
    const uses = depositUses(p, invoices);
    const usedCell = document.createElement("td");
    usedCell.className = "report-name match-lines";
    for (const use of uses) {
      const line = document.createElement("div");
      line.textContent = `${use.invoice.number} · ${use.payment.date} · ${booksMoney(Math.abs(use.payment.amount))} `;
      const off = document.createElement("button");
      off.type = "button";
      off.textContent = "Take off";
      off.addEventListener("click", () => void takeDepositOff(p, use.invoice, use.payment));
      line.append(off);
      usedCell.append(line);
    }
    const rem = prepaymentRemaining(p, invoices);
    tr.append(
      dCell,
      nameCell(p.contact),
      nameCell(p.reference),
      amountCell(booksMoney(p.gross)),
      usedCell,
      amountCell(booksMoney(rem)),
    );
    const act = document.createElement("td");
    if (!depositLineHolds(p)) {
      act.append(
        document.createTextNode(
          p.transactionId === undefined
            ? "Recorded before deposits were tied to their bank line."
            : "Its bank line is no longer coded to the deposits account.",
        ),
      );
      if (uses.length === 0) act.append(removeButton(p));
    } else if (rem > 0 && openSales.some((b) => depositFitsInvoice(p, b.invoice))) {
      const sel = document.createElement("select");
      const fits = openSales.filter((b) => depositFitsInvoice(p, b.invoice));
      // The customer's own invoices first; another's are offered apart, and
      // asked about, since using it there leaves both accounts wrong (F22).
      const sameCustomer = fits.filter((b) => depositIsTheirs(p, b.invoice));
      const others = fits.filter((b) => !depositIsTheirs(p, b.invoice));
      const option = (b: (typeof fits)[number]): HTMLOptionElement => {
        const opt = document.createElement("option");
        opt.value = documentKey(b.invoice);
        opt.textContent = `${b.invoice.number} — ${b.invoice.contact} (${booksMoney(b.remaining)} owing)`;
        return opt;
      };
      sel.append(...sameCustomer.map(option));
      if (others.length > 0) {
        const group = document.createElement("optgroup");
        group.label = `Not ${p.contact}'s`;
        group.append(...others.map(option));
        sel.append(group);
      }
      const applyBtn = document.createElement("button");
      applyBtn.type = "button";
      applyBtn.className = "primary";
      applyBtn.textContent = "Use on invoice";
      applyBtn.style.marginLeft = "0.4rem";
      applyBtn.addEventListener("click", () => void useDeposit(p, sel.value as DocumentKey, balances));
      act.append(sel, applyBtn);
      if (uses.length === 0) act.append(removeButton(p));
    } else if (rem > 0) {
      act.textContent = "No open sales invoice to use it on yet.";
      if (uses.length === 0) act.append(removeButton(p));
    } else {
      act.textContent = "Used in full";
    }
    tr.append(act);
    tbody.append(tr);
  }
  table.append(head, tbody);
  section.append(wideTable(table));
  body.append(section);
}

/** The form that records a deposit from the bank line it arrived on. */
function depositForm(list: readonly CustomerPrepayment[]): HTMLElement {
  const form = document.createElement("div");
  form.className = "invoice-editor";
  const lines = depositLineChoices();
  if (lines.length === 0) {
    form.append(
      note(
        "A deposit is recorded from the bank line it arrived on, and no money received is waiting to be coded. " +
          "Import the statement, or add the line in the Register, then record the deposit here.",
      ),
    );
    return form;
  }
  const grid = document.createElement("div");
  grid.className = "invoice-fields";
  const field = (label: string, control: HTMLElement): void => {
    const wrap = document.createElement("label");
    const span = document.createElement("span");
    span.textContent = label;
    wrap.append(span, control);
    grid.append(wrap);
  };

  const line = document.createElement("select");
  for (const t of lines.slice(0, 300)) {
    const opt = document.createElement("option");
    opt.value = t.id;
    opt.textContent = `${t.date} · ${t.otherParty || t.particulars || "(no name)"} · ${booksMoney(t.amount)} · ${bankLabel(t.account)}`;
    line.append(opt);
  }
  field("Bank line it arrived on", line);

  const customer = document.createElement("input");
  customer.type = "text";
  customer.placeholder = "Customer name";
  let typed = false;
  customer.addEventListener("input", () => {
    typed = true;
  });
  const fillCustomer = (): void => {
    if (typed) return;
    customer.value = lines.find((x) => x.id === line.value)?.otherParty ?? "";
  };
  line.addEventListener("change", fillCustomer);
  fillCustomer();
  field("Customer", customer);

  const ref = document.createElement("input");
  ref.type = "text";
  ref.placeholder = "Deposit reference";
  field("Reference", ref);

  // The deposits account belongs to whoever owns the bank account the money
  // arrived in: in books with several entities, that entity's own accounts
  // and those given to none, never another entity's.
  const model = state.ledger.entities ?? emptyEntityModel();
  const entityOfLine = (): Entity | undefined => {
    const t = lines.find((x) => x.id === line.value);
    const owners = t === undefined ? [] : (model.banks[t.account] ?? []);
    return owners.length === 1 ? model.entities.find((e) => e.id === owners[0]) : undefined;
  };
  const account = document.createElement("select");
  const NEW = "__new";
  const fillAccounts = (): void => {
    const entity = entityOfLine();
    const choices = depositAccountChoices().filter((a) => {
      if (entity === undefined || model.entities.length <= 1) return true;
      const owner = model.accounts[accountEntityKey(a)];
      return owner === undefined || owner === entity.id;
    });
    account.textContent = "";
    for (const a of choices) {
      const opt = document.createElement("option");
      opt.value = a.code.trim();
      opt.textContent = `${a.code.trim()} ${a.name}`;
      account.append(opt);
    }
    const add = document.createElement("option");
    add.value = NEW;
    add.textContent = "Add a Customer deposits account";
    account.append(add);
    account.value = choices[0] !== undefined && DEPOSIT_ACCOUNT.test(choices[0].name) ? choices[0].code.trim() : NEW;
  };
  line.addEventListener("change", fillAccounts);
  fillAccounts();
  field("Held in", account);

  const taxSelect = document.createElement("select");
  const taxLabel = sayTax("GST");
  const taxChoices: readonly (readonly [string, string])[] = noSalesTax()
    ? [["NONE", "No tax"]]
    : [["OUTPUT2", `${gstPercent()}% ${taxLabel} on the deposit`], ["NONE", `No ${taxLabel}`]];
  for (const [val, lbl] of taxChoices) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = lbl;
    taxSelect.append(opt);
  }
  field(noSalesTax() ? "Tax" : taxLabel, taxSelect);
  form.append(grid);

  const actions = document.createElement("div");
  actions.className = "invoice-actions";
  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "primary";
  saveBtn.textContent = "Record deposit";
  saveBtn.addEventListener("click", async () => {
    const t = lines.find((x) => x.id === line.value);
    const who = customer.value.trim();
    if (t === undefined) return await tellOnPage("Choose the bank line the deposit arrived on.");
    if (who === "") return await tellOnPage("Enter a customer name.");
    // Before anything is added: a line in a locked period cannot be coded, and
    // a deposits account made for it would be left behind.
    const locked = lockedThrough(state.ledger.lockDates);
    if (locked !== undefined && t.date <= locked) {
      return await tellOnPage(`That bank line is dated ${t.date}, in a period locked to ${locked}. A deposit cannot be recorded there.`);
    }
    if (saveBtn.disabled) return;
    saveBtn.disabled = true;
    let code = account.value;
    if (code === NEW) {
      // Numbered as the entity's own accounts are, 835KC beside 820KC.
      const ending = entityOfLine()?.codeSuffix ?? "";
      const used = new Set(state.chart.map((a) => a.code.trim().toUpperCase()));
      const free = ["835", "836", "837", "838", "839", "2350", "2351"]
        .map((c) => `${c}${ending}`)
        .find((c) => !used.has(c.toUpperCase()));
      if (free === undefined) {
        saveBtn.disabled = false;
        return await tellOnPage("Add a Customer deposits liability account to the chart first, then record the deposit.");
      }
      const type = state.chart.find((a) => canonicalType(a.type) === "current liability")?.type ?? "Current Liability";
      // And given to that entity, whatever its code says.
      await addPostedAccount(free, "Customer deposits", type, entityOfLine()?.id);
      code = free;
    }
    const taxable = taxSelect.value === "OUTPUT2" && !noSalesTax();
    const gross = t.amount as Cents;
    const tax = depositTax(gross, taxable);
    const prepayment: CustomerPrepayment = {
      id: `dep-${Date.now().toString(36)}`,
      date: t.date,
      contact: who,
      reference: ref.value.trim(),
      currency: booksCurrency(),
      gross,
      tax,
      net: (gross - tax) as Cents,
      taxType: taxable ? "OUTPUT2" : "NONE",
      bankAccount: t.account,
      transactionId: t.id,
      liabilityAccount: code,
    };
    const overrides = { ...(state.ledger.overrides ?? {}) };
    const before = overrides[t.id] ?? null;
    const coded = {
      ...(before ?? {}),
      code: canonicalCodeFor(code, knownCodes(state.rules, overrides)) ?? accountLabelOf(code),
      contact: who,
      treatment: (taxable ? "standard" : "out-of-scope") as GstTreatment,
      side: (taxable ? "sales" : "none") as GstSide,
      confirmed: true,
      how: "changed" as const,
      note: `Customer deposit${prepayment.reference ? ` ${prepayment.reference}` : ""} from ${who}`,
      at: localToday(),
    };
    overrides[t.id] = coded;
    const was = state.ledger;
    state.ledger = { ...state.ledger, overrides, customerPrepayments: [...list, prepayment] };
    try {
      state.persistent = await savePart(state.ledger);
    } catch (error) {
      state.ledger = was;
      saveBtn.disabled = false;
      return await tellOnPage(error instanceof Error ? error.message : String(error));
    }
    // The deposit and its line's coding, as one change to undo.
    const beforeHeld: DepositHeld = { prepayment: null, override: before };
    const afterHeld: DepositHeld = { prepayment, override: coded };
    await record("deposit", `${t.date} ${booksMoney(gross)} recorded as a deposit from ${who}`, beforeHeld, afterHeld, t.id);
    reclassify();
    addingPrepayment = false;
    noteBriefly(`Recorded deposit of ${booksMoney(gross)} from ${who}.`);
    redraw("invoices");
  });
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.textContent = "Cancel";
  cancelBtn.addEventListener("click", () => {
    addingPrepayment = false;
    redraw("invoices");
  });
  actions.append(saveBtn, cancelBtn);
  form.append(actions);
  return form;
}

/** Use what is left of a deposit, up to what the invoice owes, as a payment on it. */
async function useDeposit(
  p: CustomerPrepayment,
  key: DocumentKey,
  balances: ReadonlyMap<DocumentKey, InvoiceBalance>,
): Promise<void> {
  const target = balances.get(key);
  const invoices = state.ledger.invoices ?? [];
  const before = invoices.find((i) => documentKey(i) === key);
  if (target === undefined || before === undefined || p.liabilityAccount === undefined) return;
  if (!depositFitsInvoice(p, before)) {
    await tellOnPage(`${before.number} is another entity's invoice. A deposit pays only invoices of the entity whose bank it arrived in.`);
    return;
  }
  if (
    !depositIsTheirs(p, before) &&
    !(await askOnPage(
      `This deposit came from ${p.contact}, and ${before.number} is ${before.contact}'s. Used on it, ${before.contact}'s ` +
        `invoice shows paid by money ${before.contact} never sent, and ${p.contact}'s deposit is that much less. ` +
        "Use it there only if they asked for that.",
      `Use it on ${before.contact}'s invoice`,
      "Go back",
    ))
  ) {
    return;
  }
  let payment: OutsidePayment;
  try {
    payment = depositPayment(p, invoices, {
      amount: p.gross,
      owing: target.remaining,
      // Not before the deposit arrived, and not before the invoice it pays.
      date: p.date > before.issued ? p.date : before.issued,
      accountCode: accountLabelOf(p.liabilityAccount),
    });
  } catch (error) {
    await tellOnPage(error instanceof Error ? error.message : String(error));
    return;
  }
  const after: Invoice = { ...before, paidOutside: [...(before.paidOutside ?? []), payment] };
  state.ledger = { ...state.ledger, invoices: invoices.map((i) => (i === before ? after : i)) };
  state.persistent = await savePart(state.ledger, "invoices");
  await record("invoice", `${after.number} — ${after.contact}: ${booksMoney(payment.amount)} paid from a deposit`, before, after, after.number);
  noteBriefly(`Used ${booksMoney(payment.amount)} of the deposit on ${after.number}.`);
  redraw("invoices");
}

/** Take a deposit's payment back off an invoice; the deposit has it to use again. */
async function takeDepositOff(p: CustomerPrepayment, invoice: Invoice, payment: OutsidePayment): Promise<void> {
  if (!(await askOnPage(`Take the ${booksMoney(Math.abs(payment.amount))} of ${p.contact}'s deposit off ${invoice.number}?`, "Take off"))) return;
  const invoices = state.ledger.invoices ?? [];
  const before = invoices.find((i) => i === invoice);
  if (before === undefined) return;
  const rest = (before.paidOutside ?? []).filter((x) => x !== payment);
  const { paidOutside: _was, ...without } = before;
  const after: Invoice = rest.length === 0 ? without : { ...without, paidOutside: rest };
  state.ledger = { ...state.ledger, invoices: invoices.map((i) => (i === before ? after : i)) };
  state.persistent = await savePart(state.ledger, "invoices");
  await record("invoice", `${after.number} — ${after.contact}: deposit payment of ${booksMoney(Math.abs(payment.amount))} taken off`, before, after, after.number);
  redraw("invoices");
}

/**
 * Remove a deposit used on nothing. Its bank line goes back to being coded by
 * the rules, unless a person has coded it to something else since.
 */
async function removeDeposit(p: CustomerPrepayment): Promise<void> {
  if (!(await askOnPage(`Remove the deposit of ${booksMoney(p.gross)} from ${p.contact}?`, "Remove"))) return;
  let ledger: typeof state.ledger = {
    ...state.ledger,
    customerPrepayments: (state.ledger.customerPrepayments ?? []).filter((x) => x.id !== p.id),
  };
  const line = p.transactionId;
  const uncode = line !== undefined && depositLineHolds(p);
  // A credit kept on part of a split: that part goes back to uncoded, to be
  // said again, rather than left in the deposits account with no deposit.
  const part = line === undefined ? null : depositPart(line);
  const partsWere = part === null ? undefined : (ledger.splits ?? {})[part.line];
  const was = line === undefined || part !== null ? undefined : ledger.overrides?.[line];
  if (uncode && part !== null && partsWere !== undefined) {
    const { code: _code, treatment: _treatment, side: _side, ...rest } = part.part;
    const parts = partsWere.map((x, i) => (i === part.index ? { ...rest, note: "Not accounted for by the invoices chosen" } : x));
    ledger = { ...ledger, splits: { ...(ledger.splits ?? {}), [part.line]: parts } };
  } else if (uncode) {
    const overrides = { ...(ledger.overrides ?? {}) };
    delete overrides[line];
    ledger = { ...ledger, overrides };
  }
  // The first version posted a deposit as journals of its own: those go with it.
  const own = (id: string): boolean => id === `prepay:${p.id}` || id.startsWith(`prepay:apply:${p.id}:`);
  if ((ledger.manualJournals ?? []).some((j) => own(j.id))) {
    ledger = { ...ledger, manualJournals: (ledger.manualJournals ?? []).filter((j) => !own(j.id)) };
  }
  const prior = state.ledger;
  try {
    if (isPersistedGl(ledger)) {
      const refs = new Set(Object.values(ledger.posted?.entries ?? {}).map((e) => e.sourceRef).filter(own));
      for (const ref of refs) ledger = syncSourceToPosted(ledger, ref, [], { reason: `Deposit from ${p.contact} removed` }).ledger;
    }
    state.ledger = ledger;
    state.persistent = await savePart(state.ledger, "journals");
  } catch (error) {
    // A first-version deposit whose journals sit in a locked period: refused
    // as a whole, the books as they were.
    state.ledger = prior;
    await tellOnPage(error instanceof Error ? error.message : String(error));
    return;
  }
  if (line !== undefined) {
    const beforeHeld: DepositHeld = {
      prepayment: p,
      override: was ?? null,
      ...(part !== null && partsWere !== undefined ? { split: { line: part.line, parts: [...partsWere] } } : {}),
    };
    const afterHeld: DepositHeld = { prepayment: null, override: uncode && part === null ? null : (was ?? null) };
    await record("deposit", `Deposit from ${p.contact} removed${uncode ? "; its bank line is uncoded" : ""}`, beforeHeld, afterHeld, line);
  }
  reclassify();
  redraw("invoices");
}
