/**
 * Customer-facing Xero-style Online Invoice viewer (/invoice/#<token>).
 *
 * Reads the 64-hex-character token from the URL fragment (never sent to web
 * servers or Referer headers), fetches the frozen invoice snapshot via the
 * public `get_shared_invoice` Supabase RPC, and renders it using safe DOM APIs
 * (zero innerHTML).
 */
import { CLOUD, cloudConfigured } from "../cloud-config.js";
import {
  extractTokenFromHash,
  isSafeLogoDataUrl,
  isSafePayUrl,
  type SharedInvoiceSnapshot,
} from "./snapshot.js";

interface SharedInvoiceReply {
  snapshot: SharedInvoiceSnapshot;
  payUrl: string;
  statusLabel: string;
  updatedAt: string;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showState(message: string): void {
  const stateEl = document.getElementById("oi-state");
  const sheetEl = document.getElementById("oi-sheet");
  const barEl = document.getElementById("oi-bar");
  if (stateEl) {
    stateEl.textContent = message;
    stateEl.hidden = false;
  }
  if (sheetEl) sheetEl.hidden = true;
  if (barEl) barEl.hidden = true;
}

function safeAccent(color: string | undefined): string | null {
  if (!color) return null;
  return /^#[0-9a-f]{6}$/i.test(color.trim()) ? color.trim() : null;
}

function renderInvoice(reply: SharedInvoiceReply): void {
  const s = reply.snapshot;
  const accent = safeAccent(s.supplier.accentColor);
  if (accent !== null) {
    document.documentElement.style.setProperty("--oi-accent", accent);
  }

  document.title = `${s.title} ${s.number} — ${s.supplier.name}`;

  const bar = document.getElementById("oi-bar")!;
  const statusEl = document.getElementById("oi-status")!;
  const barTitle = document.getElementById("oi-bar-title")!;
  const barDue = document.getElementById("oi-bar-due")!;
  const payBtn = document.getElementById("oi-pay-btn") as HTMLAnchorElement;
  const printBtn = document.getElementById("oi-print-btn")!;

  const statusText = reply.statusLabel || (s.isPaid ? "Paid" : s.isQuote ? "Quote" : "Awaiting payment");
  statusEl.textContent = statusText;
  statusEl.className = "oi-status";
  const lower = statusText.toLowerCase();
  if (s.isPaid || lower.includes("paid")) statusEl.classList.add("paid");
  else if (lower.includes("overdue")) statusEl.classList.add("overdue");
  else if (s.isQuote || lower.includes("quote")) statusEl.classList.add("quote");

  barTitle.textContent = s.isPaid
    ? `${s.title} ${s.number} · ${s.total}`
    : `${s.title} ${s.number} · ${s.amountDue} due`;
  barDue.textContent = s.due ? `${s.dueLabel}: ${s.due}` : `Issued: ${s.issued}`;

  if (!s.isPaid && isSafePayUrl(reply.payUrl)) {
    payBtn.href = reply.payUrl;
    payBtn.hidden = false;
  } else {
    payBtn.hidden = true;
  }

  printBtn.addEventListener("click", () => window.print());
  bar.hidden = false;

  const sheet = document.getElementById("oi-sheet")!;
  sheet.textContent = "";

  // Header: supplier branding on left, document title & dates on right
  const head = el("div", "oi-head");
  const brand = el("div", "oi-brand");
  if (isSafeLogoDataUrl(s.supplier.logoDataUrl)) {
    const img = el("img", "oi-logo");
    img.src = s.supplier.logoDataUrl!;
    img.alt = s.supplier.name;
    brand.append(img);
  }
  brand.append(el("h1", "oi-supplier-name", s.supplier.name));
  const metaLines: string[] = [];
  if (s.supplier.taxNumber) {
    metaLines.push(`${s.supplier.taxNumberLabel || "GST"}: ${s.supplier.taxNumber}`);
  }
  if (s.supplier.nzbn) metaLines.push(`NZBN: ${s.supplier.nzbn}`);
  if (s.supplier.address) metaLines.push(s.supplier.address);
  if (s.supplier.email) metaLines.push(s.supplier.email);
  if (s.supplier.phone) metaLines.push(s.supplier.phone);
  if (metaLines.length > 0) {
    brand.append(el("div", "oi-supplier-meta", metaLines.join("\n")));
  }

  const docHead = el("div", "oi-doc-head");
  docHead.append(el("h2", "oi-doc-title", s.title));
  const dl = el("dl", "oi-doc-meta");
  const addMeta = (label: string, val: string): void => {
    if (!val) return;
    dl.append(el("dt", "", label), el("dd", "", val));
  };
  addMeta("Number", s.number);
  addMeta("Date", s.issued);
  if (s.due) addMeta(s.dueLabel || "Due date", s.due);
  if (s.reference) addMeta("Reference", s.reference);
  docHead.append(dl);

  head.append(brand, docHead);
  sheet.append(head);

  // Bill to
  const billTo = el("div", "oi-bill-to");
  billTo.append(
    el("div", "oi-label", s.isQuote ? "Prepared for" : "Bill to"),
    el("div", "oi-customer-name", s.customer.name || "Customer"),
  );
  const custMeta = [s.customer.address, s.customer.email].filter(Boolean).join("\n");
  if (custMeta) billTo.append(el("div", "oi-customer-meta", custMeta));
  sheet.append(billTo);

  // Line items table
  const hasQty = s.lines.some((l) => Boolean(l.quantity));
  const hasUnit = s.lines.some((l) => Boolean(l.unitPrice));
  const hasTax = s.lines.some((l) => Boolean(l.taxLabel));

  const table = el("table", "oi-table");
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  headRow.append(el("th", "", "Description"));
  if (hasQty) headRow.append(el("th", "num", "Qty"));
  if (hasUnit) headRow.append(el("th", "num", "Unit price"));
  if (hasTax) headRow.append(el("th", "", "Tax"));
  headRow.append(el("th", "num", `Amount (${s.currency})`));
  thead.append(headRow);
  table.append(thead);

  const tbody = document.createElement("tbody");
  for (const line of s.lines) {
    const tr = document.createElement("tr");
    tr.append(el("td", "", line.description));
    if (hasQty) tr.append(el("td", "num", line.quantity ?? ""));
    if (hasUnit) tr.append(el("td", "num", line.unitPrice ?? ""));
    if (hasTax) tr.append(el("td", "", line.taxLabel ?? ""));
    tr.append(el("td", "num", line.amount));
    tbody.append(tr);
  }
  table.append(tbody);
  sheet.append(table);

  // Totals
  const totalsWrap = el("div", "oi-totals-wrap");
  const totals = el("table", "oi-totals");
  const tBody = document.createElement("tbody");
  const addTotal = (label: string, val: string, cls = ""): void => {
    const tr = el("tr", cls);
    tr.append(el("td", "", label), el("td", "", val));
    tBody.append(tr);
  };
  addTotal("Subtotal", s.subtotal);
  if (s.taxTotal) addTotal(s.taxLabel || "GST", s.taxTotal);
  addTotal(`Total (${s.currency})`, s.total, "total");
  if (s.paid) addTotal("Less paid", s.paid);
  if (!s.isQuote) {
    addTotal(s.isPaid ? "Balance due" : "Amount due", s.amountDue, "due");
  }
  totals.append(tBody);
  totalsWrap.append(totals);
  sheet.append(totalsWrap);

  // Payment details
  if (s.supplier.payTo) {
    const payBox = el("div", "oi-payment-box");
    payBox.append(el("div", "oi-label", "Payment details"), document.createTextNode(s.supplier.payTo));
    sheet.append(payBox);
  }

  // Note / terms
  if (s.message) {
    sheet.append(el("div", "oi-message", s.message));
  }

  const stateEl = document.getElementById("oi-state");
  if (stateEl) stateEl.hidden = true;
  sheet.hidden = false;
}

async function boot(): Promise<void> {
  const token = extractTokenFromHash(location.hash);
  if (token === null) {
    showState("This invoice link is incomplete or invalid. Please ask the sender for a fresh link.");
    return;
  }
  if (!cloudConfigured()) {
    showState("Online invoices are not configured in this build.");
    return;
  }

  try {
    const res = await fetch(`${CLOUD.url}/rest/v1/rpc/get_shared_invoice`, {
      method: "POST",
      headers: {
        apikey: CLOUD.publishableKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({ p_token: token }),
    });
    if (!res.ok) {
      showState("Could not load this invoice right now. Please try again shortly.");
      return;
    }
    const data = (await res.json()) as SharedInvoiceReply | null;
    if (!data || !data.snapshot) {
      showState("This online invoice link has expired or been revoked by the sender.");
      return;
    }
    renderInvoice(data);
  } catch {
    showState("Could not reach the server to load this invoice. Please check your connection.");
  }
}

void boot();
