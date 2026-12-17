/**
 * Cloud-hosted Online Invoice link manager for the Invoices page.
 *
 * Lets owners/accountants/bookkeepers share a public online invoice link
 * (/invoice/#<token>) for any sales invoice or quote, see whether the customer
 * has viewed it, include the link in emails, and revoke it anytime.
 */
import type { Invoice, InvoiceBalance, InvoiceSupplier } from "@nzosa/core";
import { formatAmount, isEstimate, localToday } from "@nzosa/core";
import { rpc } from "../cloud.js";
import { booksCountry, booksMoney, sayTax } from "../country.js";
import { backendKind, openCloudBookId } from "../store.js";
import { onlineInvoiceUrl, type SharedInvoiceSnapshot } from "../invoice/snapshot.js";
import { tellOnPage } from "../ui.js";

export interface SharedInvoiceMeta {
  id: string;
  invoice_key: string;
  status_label: string;
  created_at: string;
  updated_at: string;
  expires_at: string;
  first_viewed_at: string | null;
  last_viewed_at: string | null;
  view_count: number;
}

const TOKEN_STORAGE_PREFIX = "nzosa:online-invoice-tokens:";

let loadedBook = "";
let metaByKey = new Map<string, SharedInvoiceMeta>();
let loadingPromise: Promise<void> | null = null;

export function onlineInvoiceKey(invoice: Invoice): string {
  return `${invoice.kind ?? "sales"}:${invoice.number}`;
}

function readStoredTokens(bookId: string): Record<string, string> {
  try {
    const raw = localStorage.getItem(TOKEN_STORAGE_PREFIX + bookId);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function rememberToken(bookId: string, key: string, token: string): void {
  try {
    const all = readStoredTokens(bookId);
    all[key] = token;
    localStorage.setItem(TOKEN_STORAGE_PREFIX + bookId, JSON.stringify(all));
  } catch {
    // ignore storage quota errors
  }
}

function forgetToken(bookId: string, key: string): void {
  try {
    const all = readStoredTokens(bookId);
    delete all[key];
    localStorage.setItem(TOKEN_STORAGE_PREFIX + bookId, JSON.stringify(all));
  } catch {
    // ignore
  }
}

export function storedOnlineInvoiceUrl(invoice: Invoice): string | null {
  const bookId = openCloudBookId();
  if (!bookId || backendKind() !== "cloud") return null;
  const token = readStoredTokens(bookId)[onlineInvoiceKey(invoice)];
  if (!token) return null;
  return onlineInvoiceUrl(location.origin, token);
}

export function sharedMetaFor(invoice: Invoice): SharedInvoiceMeta | undefined {
  const bookId = openCloudBookId();
  if (!bookId || loadedBook !== bookId) return undefined;
  return metaByKey.get(onlineInvoiceKey(invoice));
}

export function ensureSharedInvoicesLoaded(onLoaded: () => void): void {
  if (backendKind() !== "cloud") return;
  const bookId = openCloudBookId();
  if (!bookId || loadedBook === bookId || loadingPromise !== null) return;
  loadingPromise = (async () => {
    try {
      const rows = await rpc<SharedInvoiceMeta[]>("list_shared_invoices", { p_book_id: bookId });
      if (rows !== null) {
        loadedBook = bookId;
        metaByKey = new Map(rows.map((r) => [r.invoice_key, r]));
        onLoaded();
      }
    } catch {
      // Migration may not be installed on self-hosted Supabase projects.
      loadedBook = bookId;
      metaByKey = new Map();
    } finally {
      loadingPromise = null;
    }
  })();
}

export function buildInvoiceSnapshot(
  invoice: Invoice,
  balance: InvoiceBalance | undefined,
  supplier: InvoiceSupplier,
  opts: { title: string; dueLabel: string; customerEmail?: string | undefined; customerAddress?: string | undefined },
): { snapshot: SharedInvoiceSnapshot; statusLabel: string } {
  const currency = invoice.currency ?? booksCountry().currency;
  const fmt = (cents: number): string => (invoice.currency ? formatAmount(cents, currency) : booksMoney(cents));
  const taxWord = sayTax("GST");
  const isQuote = isEstimate(invoice);
  const outstanding = balance ? balance.remaining : invoice.outstanding;
  const paid = balance ? balance.assigned + balance.paidOutside + balance.credited : invoice.paid;
  const isPaid = !isQuote && outstanding <= 0 && invoice.total > 0;
  const today = localToday();
  const isOverdue = !isQuote && !isPaid && invoice.due !== null && invoice.due < today;

  const statusLabel = isQuote
    ? "Quote"
    : isPaid
      ? "Paid"
      : isOverdue
        ? "Overdue"
        : "Awaiting payment";

  const lines = (invoice.lines ?? []).map((l) => {
    const unitPrice = l.quantity && l.quantity > 0 ? Math.round(l.gross / l.quantity) : undefined;
    return {
      description: l.description || "Item",
      ...(l.quantity !== undefined ? { quantity: String(l.quantity) } : {}),
      ...(unitPrice !== undefined ? { unitPrice: fmt(unitPrice) } : {}),
      ...(l.taxType ? { taxLabel: l.taxType } : {}),
      amount: fmt(l.gross),
    };
  });

  const subtotalCents = invoice.total - invoice.tax;

  const snapshot: SharedInvoiceSnapshot = {
    version: 1,
    title: opts.title,
    number: invoice.number,
    reference: invoice.reference ?? "",
    issued: invoice.issued,
    due: invoice.due,
    dueLabel: opts.dueLabel,
    currency,
    supplier: {
      name: supplier.name,
      ...(supplier.gstNumber ? { taxNumberLabel: `${taxWord} number`, taxNumber: supplier.gstNumber } : {}),
      ...(supplier.businessNumber ? { nzbn: supplier.businessNumber.value } : {}),
      ...(supplier.address ? { address: supplier.address } : {}),
      ...(supplier.email ? { email: supplier.email } : {}),
      ...(supplier.phone ? { phone: supplier.phone } : {}),
      ...(supplier.payTo ? { payTo: supplier.payTo } : {}),
      ...(supplier.logo ? { logoDataUrl: supplier.logo } : {}),
    },
    customer: {
      name: invoice.contact,
      ...(opts.customerEmail ? { email: opts.customerEmail } : {}),
      ...(opts.customerAddress ? { address: opts.customerAddress } : {}),
    },
    lines,
    subtotal: fmt(subtotalCents),
    taxLabel: taxWord,
    taxTotal: invoice.tax !== 0 ? fmt(invoice.tax) : "",
    total: fmt(invoice.total),
    paid: paid !== 0 ? fmt(paid) : "",
    amountDue: fmt(Math.max(0, outstanding)),
    message: invoice.message ?? "",
    isPaid,
    isQuote,
  };

  return { snapshot, statusLabel };
}

export async function shareOrRefreshOnlineInvoice(
  invoice: Invoice,
  balance: InvoiceBalance | undefined,
  supplier: InvoiceSupplier,
  opts: {
    title: string;
    dueLabel: string;
    payUrl?: string | undefined;
    customerEmail?: string | undefined;
    customerAddress?: string | undefined;
    rotate?: boolean | undefined;
  },
): Promise<{ ok: true; url: string | null; refreshed: boolean } | { ok: false; why: string }> {
  const bookId = openCloudBookId();
  if (!bookId || backendKind() !== "cloud") {
    return { ok: false, why: "Online invoice links are available for cloud-hosted books." };
  }
  const key = onlineInvoiceKey(invoice);
  const { snapshot, statusLabel } = buildInvoiceSnapshot(invoice, balance, supplier, opts);
  try {
    const res = await rpc<{ id: string; token?: string; refreshed?: boolean }>("share_invoice", {
      p_book_id: bookId,
      p_invoice_key: key,
      p_snapshot: snapshot,
      p_pay_url: opts.payUrl ?? "",
      p_status_label: statusLabel,
      p_rotate: opts.rotate === true,
    });
    if (!res) return { ok: false, why: "Could not create online invoice link." };
    if (res.token) rememberToken(bookId, key, res.token);
    // Refresh metadata cache
    loadedBook = "";
    const url = res.token ? onlineInvoiceUrl(location.origin, res.token) : storedOnlineInvoiceUrl(invoice);
    return { ok: true, url, refreshed: res.refreshed === true };
  } catch (err) {
    return { ok: false, why: err instanceof Error ? err.message : "Could not share invoice." };
  }
}

export async function openOnlineInvoiceDialog(
  invoice: Invoice,
  balance: InvoiceBalance | undefined,
  supplier: InvoiceSupplier,
  opts: {
    title: string;
    dueLabel: string;
    payUrl?: string | undefined;
    customerEmail?: string | undefined;
    customerAddress?: string | undefined;
    onChanged: () => void;
  },
): Promise<void> {
  const bookId = openCloudBookId();
  if (!bookId || backendKind() !== "cloud") {
    await tellOnPage("Online invoice links are available when your books are hosted online.");
    return;
  }

  // Create or refresh immediately so the link always reflects the latest figures & Paid status.
  const first = await shareOrRefreshOnlineInvoice(invoice, balance, supplier, opts);
  if (!first.ok) {
    await tellOnPage(first.why);
    return;
  }

  let currentUrl = first.url;
  const key = onlineInvoiceKey(invoice);
  const meta = metaByKey.get(key);

  const dialog = document.createElement("dialog");
  dialog.className = "email-preview-dialog";

  const render = (): void => {
    dialog.textContent = "";
    const head = document.createElement("div");
    head.className = "email-preview-head";
    const h3 = document.createElement("h3");
    h3.textContent = `Online invoice — ${invoice.number || "Invoice"}`;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "email-preview-close";
    closeBtn.textContent = "\u00d7";
    closeBtn.addEventListener("click", () => dialog.close());
    head.append(h3, closeBtn);
    dialog.append(head);

    const p = document.createElement("p");
    p.className = "page-hint";
    p.style.margin = "0.5rem 0 0.75rem";
    p.textContent =
      "Anyone with this link can view and print this invoice without signing in. Only this invoice is shared — never the rest of your books.";
    dialog.append(p);

    if (meta && meta.view_count > 0) {
      const viewed = document.createElement("p");
      viewed.className = "page-hint";
      viewed.style.fontWeight = "600";
      const last = meta.last_viewed_at ? new Date(meta.last_viewed_at).toLocaleString("en-NZ") : "";
      viewed.textContent = `Viewed ${meta.view_count} time${meta.view_count === 1 ? "" : "s"}${last ? ` · last viewed ${last}` : ""}.`;
      dialog.append(viewed);
    }

    const row = document.createElement("div");
    row.style.display = "flex";
    row.style.gap = "0.5rem";
    row.style.margin = "0.75rem 0";
    if (currentUrl) {
      const input = document.createElement("input");
      input.type = "text";
      input.readOnly = true;
      input.value = currentUrl;
      input.style.flex = "1";
      input.addEventListener("focus", () => input.select());

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "primary";
      copyBtn.textContent = "Copy link";
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(currentUrl!);
          copyBtn.textContent = "Copied!";
          setTimeout(() => (copyBtn.textContent = "Copy link"), 2000);
        } catch {
          input.select();
        }
      });

      const openLink = document.createElement("a");
      openLink.href = currentUrl;
      openLink.target = "_blank";
      openLink.rel = "noopener";
      openLink.className = "button";
      openLink.textContent = "Preview";
      row.append(input, copyBtn, openLink);
    } else {
      const msg = document.createElement("p");
      msg.className = "page-hint";
      msg.textContent =
        "An active link already exists from another device (its token is hashed on the server). Generate a fresh link to copy it here — that will replace the previous link.";
      row.append(msg);
    }
    dialog.append(row);

    const actions = document.createElement("div");
    actions.style.display = "flex";
    actions.style.justifyContent = "space-between";
    actions.style.gap = "0.5rem";
    actions.style.marginTop = "1rem";

    const leftBtns = document.createElement("div");
    leftBtns.style.display = "flex";
    leftBtns.style.gap = "0.5rem";

    const rotateBtn = document.createElement("button");
    rotateBtn.type = "button";
    rotateBtn.className = "ghost";
    rotateBtn.textContent = currentUrl ? "New link (replace old)" : "Generate fresh link";
    rotateBtn.addEventListener("click", async () => {
      rotateBtn.disabled = true;
      const rotated = await shareOrRefreshOnlineInvoice(invoice, balance, supplier, { ...opts, rotate: true });
      rotateBtn.disabled = false;
      if (!rotated.ok) {
        await tellOnPage(rotated.why);
        return;
      }
      currentUrl = rotated.url;
      render();
      opts.onChanged();
    });

    const revokeBtn = document.createElement("button");
    revokeBtn.type = "button";
    revokeBtn.className = "ghost";
    revokeBtn.textContent = "Revoke link";
    revokeBtn.addEventListener("click", async () => {
      revokeBtn.disabled = true;
      try {
        const revoked = await rpc<boolean>("revoke_shared_invoice", { p_book_id: bookId, p_invoice_key: key });
        if (revoked !== true) {
          await tellOnPage("Could not revoke the online invoice link right now. Please try again.");
          return;
        }
        forgetToken(bookId, key);
        metaByKey.delete(key);
        dialog.close();
        opts.onChanged();
      } finally {
        revokeBtn.disabled = false;
      }
    });

    leftBtns.append(rotateBtn, revokeBtn);
    const doneBtn = document.createElement("button");
    doneBtn.type = "button";
    doneBtn.textContent = "Done";
    doneBtn.addEventListener("click", () => dialog.close());
    actions.append(leftBtns, doneBtn);
    dialog.append(actions);
  };

  render();
  document.body.append(dialog);
  dialog.addEventListener("close", () => {
    dialog.remove();
    opts.onChanged();
  });
  dialog.showModal();
}
