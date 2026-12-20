import {
  balancesAsOf,
  emptyEntityModel,
  isProfitAndLossType,
  localToday,
  searchBooks,
} from "@nzosa/core";
import type { Cents, Invoice, PostedJournal } from "@nzosa/core";
import {
  bankLabel,
  bookYears,
  gstBasis,
  isPostedBankLine,
  postedJournals,
  confirmedVarianceInput,
} from "./books.js";
import { booksCountry, booksMoney, taxWord } from "./country.js";
import { settingsItems } from "./daily/settings-page.js";
import { state } from "./state.js";
import { taxYearEnd, taxYearStart } from "./tax-year.js";
import { computeOurReturns } from "./variance.js";

/**
 * Read-only tools and book context for the Ask AI slide-over panel.
 *
 * Principle P12: every tool here inspects the open books and app navigation
 * without mutating any ledger data, decisions, or posted entries.
 *
 * Privacy: raw bank account numbers are never sent to the model — bank
 * accounts are referred to only by their chart/display label.
 */

export interface AskToolDeclaration {
  name: string;
  description: string;
  parameters: {
    type: "OBJECT";
    properties: Record<string, { type: string; description: string; enum?: string[] }>;
    required?: string[];
  };
}

export const ASK_AI_TOOLS: readonly AskToolDeclaration[] = [
  {
    name: "get_books_summary",
    description:
      "Overview of the open books: country, currency, entities, financial years, lock date, confirmed/unconfirmed transaction counts, unpaid/overdue invoice and bill counts, fixed assets, and employees.",
    parameters: { type: "OBJECT", properties: {} },
  },
  {
    name: "get_profit_and_loss",
    description:
      "Compute Profit & Loss totals by account (income, cost of sales, other income, expenses, and net profit) for a financial year or custom ISO date range.",
    parameters: {
      type: "OBJECT",
      properties: {
        year: { type: "INTEGER", description: "Tax year ending year (e.g. 2026 for year ending 31 Mar 2026). Defaults to the latest year in the books." },
        from: { type: "STRING", description: "Optional start date (YYYY-MM-DD) overriding year." },
        to: { type: "STRING", description: "Optional end date (YYYY-MM-DD) overriding year." },
      },
    },
  },
  {
    name: "get_account_balances",
    description:
      "Get closing balances by chart account as of a date (assets, liabilities, equity, income, expenses) plus trial balance check.",
    parameters: {
      type: "OBJECT",
      properties: {
        asOf: { type: "STRING", description: "Optional cut-off date (YYYY-MM-DD). Defaults to the end of the latest tax year." },
        type: { type: "STRING", description: "Optional filter by account type substring (e.g. asset, liability, equity, revenue, expense, bank)." },
        query: { type: "STRING", description: "Optional filter by account code or name substring." },
      },
    },
  },
  {
    name: "search_transactions",
    description:
      "Search imported bank transactions by payee, reference, amount, coded account, date range, or unconfirmed status. Returns matching lines with clickable open links and total sum.",
    parameters: {
      type: "OBJECT",
      properties: {
        query: { type: "STRING", description: "Text to match against payee, particulars, reference, or amount (e.g. 'Spark', '230', 'rent')." },
        account: { type: "STRING", description: "Filter by coded account code or name substring (e.g. '469' or 'Rent')." },
        from: { type: "STRING", description: "Earliest date inclusive (YYYY-MM-DD)." },
        to: { type: "STRING", description: "Latest date inclusive (YYYY-MM-DD)." },
        unconfirmedOnly: { type: "BOOLEAN", description: "When true, return only unconfirmed bank lines." },
        limit: { type: "INTEGER", description: "Max rows to return (default 20, max 40)." },
      },
    },
  },
  {
    name: "search_invoices_and_bills",
    description:
      "Search sales invoices and supplier bills by kind, status (unpaid, overdue, paid, draft, all), or contact name. Returns amounts, due dates, owing balances, and clickable links.",
    parameters: {
      type: "OBJECT",
      properties: {
        kind: { type: "STRING", enum: ["sales", "purchase", "all"], description: "Sales invoices, supplier bills (purchase), or all." },
        status: { type: "STRING", enum: ["unpaid", "overdue", "paid", "draft", "all"], description: "Filter by payment/approval status." },
        contact: { type: "STRING", description: "Optional customer or supplier name substring." },
        limit: { type: "INTEGER", description: "Max documents to return (default 20, max 40)." },
      },
    },
  },
  {
    name: "get_gst_summary",
    description:
      "Get GST / BAS / VAT return periods and figures (sales, purchases, net tax payable/refundable, and filed return comparison) for a financial year.",
    parameters: {
      type: "OBJECT",
      properties: {
        year: { type: "INTEGER", description: "Tax year ending year (e.g. 2026). Defaults to the latest year in the books." },
      },
    },
  },
  {
    name: "find_pages_and_settings",
    description:
      "Find OsaBooks pages, reports, and settings matching a keyword or 'how do I…' question, returning clickable in-app navigation links.",
    parameters: {
      type: "OBJECT",
      properties: {
        query: { type: "STRING", description: "Feature, setting, report, or task to find (e.g. 'lock dates', 'payroll', 'bank feed', 'depreciation')." },
      },
      required: ["query"],
    },
  },
  {
    name: "get_current_screen",
    description:
      "Read the visible rendered text and tables from the page or report currently open in OsaBooks (such as Bank Reconciliation, Balance Sheet, GST return, Actions required, Depreciation, Lock-date exceptions, or Settings). Call this whenever the user asks about what is currently on screen.",
    parameters: { type: "OBJECT", properties: {} },
  },
];

/** Today where the books are kept, not in UTC: before 1pm in New Zealand UTC is still on yesterday. */
function todayIso(): string {
  return localToday();
}

/** Never leak a raw bank account number to the model. */
function safeBankName(account: string): string {
  const label = bankLabel(account).trim();
  if (label === "" || /^\d{2}[-\s]?\d{4}[-\s]?\d{6,}/.test(label)) return "Bank account";
  return label;
}

function chartLookup(): Map<string, { code: string; name: string; type: string; taxCode: string }> {
  const map = new Map<string, { code: string; name: string; type: string; taxCode: string }>();
  for (const a of state.chart) {
    const code = a.code.trim();
    if (code !== "") {
      map.set(code, { code, name: a.name.trim(), type: a.type.trim(), taxCode: (a.taxCode ?? "").trim() });
    }
  }
  return map;
}

function filterJournalsByPeriod(journals: readonly PostedJournal[], from?: string, to?: string): PostedJournal[] {
  return journals.filter((j) => {
    if (from && j.date < from) return false;
    if (to && j.date > to) return false;
    return true;
  });
}

function invoicePaidCents(inv: Invoice): Cents {
  let paid = 0;
  const allocations = state.ledger.allocations ?? [];
  for (const alloc of allocations) {
    if (alloc.invoiceNumber === inv.number) {
      paid += Math.abs(alloc.amount);
    }
  }
  const matches = state.ledger.invoiceMatches ?? {};
  const txsById = new Map(state.ledger.transactions.map((t) => [t.id, t]));
  for (const [txId, matchedNum] of Object.entries(matches)) {
    if (matchedNum === inv.number) {
      const tx = txsById.get(txId);
      if (tx !== undefined) paid += Math.abs(tx.amount);
    }
  }
  for (const out of inv.paidOutside ?? []) {
    paid += Math.abs(out.amount);
  }
  return Math.min(Math.abs(inv.total), paid) as Cents;
}

export interface NavItem {
  label: string;
  where: string;
  description: string;
  link: string;
}

/** Collect all visible pages, reports, and settings in the live app. */
export function collectAppNavigation(): NavItem[] {
  const items: NavItem[] = [];
  const seen = new Set<string>();
  const add = (item: NavItem): void => {
    if (seen.has(item.link)) return;
    seen.add(item.link);
    items.push(item);
  };

  if (typeof document !== "undefined") {
    for (const btn of document.querySelectorAll<HTMLButtonElement>(".sidebar-nav button[data-page], .sidebar-foot button[data-page]")) {
      if (btn.hidden || btn.closest(".sidebar-group")?.hasAttribute("hidden")) continue;
      const page = btn.dataset["page"] ?? "";
      const label = (btn.querySelector("span")?.textContent ?? btn.textContent ?? "").trim();
      if (page !== "" && label !== "") {
        add({ label, where: "Page", description: label, link: `app:page:${page}` });
      }
    }
    for (const btn of document.querySelectorAll<HTMLButtonElement>(".sidebar-nav button[data-report]")) {
      if (btn.hidden) continue;
      const report = btn.dataset["report"] ?? "";
      const label = (btn.querySelector("span")?.textContent ?? btn.textContent ?? "").trim();
      if (report !== "" && label !== "") {
        add({ label, where: "Report", description: label, link: `app:report:${report}` });
      }
    }
    const select = document.getElementById("report-kind");
    if (select instanceof HTMLSelectElement) {
      for (const opt of select.options) {
        if (opt.hidden || opt.value === "" || opt.value === "home") continue;
        const group = opt.closest("optgroup")?.label ?? "Reports";
        add({ label: opt.textContent?.trim() ?? opt.value, where: `Report · ${group}`, description: `${opt.textContent ?? ""} ${group}`, link: `app:report:${opt.value}` });
      }
    }
  }

  for (const s of settingsItems()) {
    add({
      label: s.name,
      where: `Settings · ${s.group}`,
      description: s.what,
      link: `app:setting:${s.id}`,
    });
  }
  return items;
}

function getBooksSummary(): Record<string, unknown> {
  const country = booksCountry();
  const model = state.ledger.entities ?? emptyEntityModel();
  const years = bookYears();
  const txs = state.ledger.transactions;
  const overrides = state.ledger.overrides ?? {};
  let confirmed = 0;
  for (const t of txs) {
    if (isPostedBankLine(t.id) || overrides[t.id]?.confirmed === true) confirmed += 1;
  }
  const invoices = state.ledger.invoices ?? [];
  const today = todayIso();
  let unpaidSales = 0;
  let overdueSales = 0;
  let unpaidBills = 0;
  let overdueBills = 0;
  for (const inv of invoices) {
    if (inv.status === "draft" || inv.status === "voided" || inv.status === "deleted") continue;
    const owing = Math.abs(inv.total) - invoicePaidCents(inv);
    if (owing <= 0) continue;
    const due = inv.due ?? "";
    const overdue = due !== "" && due < today;
    if (inv.kind === "purchase") {
      unpaidBills += 1;
      if (overdue) overdueBills += 1;
    } else {
      unpaidSales += 1;
      if (overdue) overdueSales += 1;
    }
  }
  return {
    country: country.name,
    currency: country.currency,
    taxName: taxWord(),
    gstBasis: gstBasis(),
    activeEntityFilter: state.entityFilter === "all" ? "All entities" : state.entityFilter,
    entities: model.entities.map((e) => ({
      name: e.name,
      kind: e.kind ?? "business",
      gstRegistered: e.gstRegistered !== false,
    })),
    financialYears: years,
    latestYear: years[0] ?? null,
    lockDates: state.ledger.lockDates ?? null,
    transactions: { total: txs.length, confirmed, unconfirmed: txs.length - confirmed },
    invoices: { unpaidSales, overdueSales, unpaidBills, overdueBills, total: invoices.length },
    chartAccounts: state.chart.length,
    fixedAssets: (state.ledger.assets ?? []).length,
    employees: (state.ledger.payroll?.employees ?? []).length,
    manualJournals: (state.ledger.manualJournals ?? []).filter((j) => j.deleted === undefined).length,
    quickLinks: {
      reconcile: "app:page:reconcile",
      reports: "app:page:reports",
      profitAndLoss: "app:report:pl",
      balanceSheet: "app:report:bs",
      gst: "app:page:variance",
      settings: "app:page:settings",
    },
  };
}

function getProfitAndLoss(args: Record<string, unknown>): Record<string, unknown> {
  const years = bookYears();
  const year = typeof args["year"] === "number" ? args["year"] : (years[0] ?? new Date().getFullYear());
  const from = typeof args["from"] === "string" && args["from"].trim() !== "" ? args["from"].trim() : taxYearStart(year);
  const to = typeof args["to"] === "string" && args["to"].trim() !== "" ? args["to"].trim() : taxYearEnd(year);

  const chart = chartLookup();
  const journals = filterJournalsByPeriod(postedJournals(), from, to);
  const byCode = new Map<string, number>();
  for (const j of journals) {
    for (const line of j.lines) {
      const code = line.accountCode.trim();
      const acct = chart.get(code);
      if (!acct || !isProfitAndLossType(acct.type)) continue;
      byCode.set(code, (byCode.get(code) ?? 0) + line.amount);
    }
  }

  let totalIncome = 0;
  let totalExpenses = 0;
  const incomeAccounts: { code: string; name: string; amount: string; rawCents: number; link: string }[] = [];
  const expenseAccounts: { code: string; name: string; amount: string; rawCents: number; link: string }[] = [];

  for (const [code, netDebit] of byCode.entries()) {
    if (netDebit === 0) continue;
    const acct = chart.get(code)!;
    const lower = acct.type.toLowerCase();
    const isRev = lower.includes("revenue") || lower.includes("income") || lower.includes("sales");
    if (isRev) {
      const credit = -netDebit;
      totalIncome += credit;
      incomeAccounts.push({ code, name: acct.name, amount: booksMoney(credit as Cents), rawCents: credit, link: `app:account:${code}` });
    } else {
      totalExpenses += netDebit;
      expenseAccounts.push({ code, name: acct.name, amount: booksMoney(netDebit as Cents), rawCents: netDebit, link: `app:account:${code}` });
    }
  }

  incomeAccounts.sort((a, b) => Math.abs(b.rawCents) - Math.abs(a.rawCents));
  expenseAccounts.sort((a, b) => Math.abs(b.rawCents) - Math.abs(a.rawCents));

  return {
    period: { from, to, year },
    totalIncome: booksMoney(totalIncome as Cents),
    totalExpenses: booksMoney(totalExpenses as Cents),
    netProfit: booksMoney((totalIncome - totalExpenses) as Cents),
    incomeAccounts: incomeAccounts.slice(0, 25).map(({ rawCents: _r, ...rest }) => rest),
    expenseAccounts: expenseAccounts.slice(0, 35).map(({ rawCents: _r, ...rest }) => rest),
    openReport: "app:report:pl",
  };
}

function getAccountBalances(args: Record<string, unknown>): Record<string, unknown> {
  const years = bookYears();
  const defaultAsOf = years[0] !== undefined ? taxYearEnd(years[0]) : todayIso();
  const asOf = typeof args["asOf"] === "string" && args["asOf"].trim() !== "" ? args["asOf"].trim() : defaultAsOf;
  const typeFilter = typeof args["type"] === "string" ? args["type"].trim().toLowerCase() : "";
  const queryFilter = typeof args["query"] === "string" ? args["query"].trim().toLowerCase() : "";

  const { balances, imbalance } = balancesAsOf(postedJournals(), state.ledger.openingBalances, asOf);
  const chart = chartLookup();
  // Bank lines are posted under the bank account's own id (a number, or a
  // feed's id), not a chart code: known as banks by imported lines or entity
  // bank mappings (so opening-balance-only bank accounts are included too).
  const bankIds = new Set<string>([
    ...state.ledger.transactions.map((t) => t.account.trim()),
    ...Object.keys(state.ledger.entities?.banks ?? {}).map((k) => k.trim()),
  ]);

  const rows: { code: string; name: string; type: string; balance: string; side: string; absCents: number; link: string }[] = [];
  for (const [code, net] of balances.entries()) {
    if (net === 0) continue;
    const acct = chart.get(code);
    let shown: { code: string; name: string; type: string; link: string };
    if (acct !== undefined) {
      const isBank = acct.type.toLowerCase() === "bank";
      shown = { code, name: isBank ? safeBankName(acct.name) : acct.name, type: acct.type, link: `app:account:${code}` };
    } else if (bankIds.has(code)) {
      // Never the id itself: it can be the account number.
      shown = { code: "", name: safeBankName(code), type: "Bank", link: "app:page:reconcile" };
    } else {
      continue;
    }
    if (typeFilter !== "" && !shown.type.toLowerCase().includes(typeFilter)) continue;
    if (queryFilter !== "" && !`${shown.code} ${shown.name}`.toLowerCase().includes(queryFilter)) continue;
    rows.push({
      ...shown,
      balance: booksMoney(Math.abs(net) as Cents),
      side: net >= 0 ? "Dr" : "Cr",
      absCents: Math.abs(net),
    });
  }
  rows.sort((a, b) => b.absCents - a.absCents);

  return {
    asOf,
    trialBalanceImbalance: booksMoney(imbalance),
    openingBalancesSet: state.ledger.openingBalances !== undefined,
    matchingCount: rows.length,
    accounts: rows.slice(0, 40).map(({ absCents: _a, ...rest }) => rest),
    openReport: "app:report:tb",
  };
}

function searchTransactionsTool(args: Record<string, unknown>): Record<string, unknown> {
  const query = typeof args["query"] === "string" ? args["query"].trim().toLowerCase() : "";
  const accountFilter = typeof args["account"] === "string" ? args["account"].trim().toLowerCase() : "";
  const from = typeof args["from"] === "string" && args["from"].trim() !== "" ? args["from"].trim() : "";
  const to = typeof args["to"] === "string" && args["to"].trim() !== "" ? args["to"].trim() : "";
  const unconfirmedOnly = args["unconfirmedOnly"] === true;
  const limit = Math.min(40, Math.max(1, typeof args["limit"] === "number" ? Math.round(args["limit"]) : 20));

  const words = query.split(/\s+/).filter((w) => w !== "");
  const cleanedNum = query.replace(/[$,\s]/g, "");
  const amountCents = /^-?\d+(\.\d{1,2})?$/.test(cleanedNum) ? Math.abs(Math.round(Number(cleanedNum) * 100)) : null;

  const matches: {
    id: string;
    date: string;
    payee: string;
    amount: string;
    cents: number;
    codedTo: string;
    confirmed: boolean;
    bank: string;
    link: string;
  }[] = [];

  const overrides = state.ledger.overrides ?? {};
  const splits = state.ledger.splits ?? {};
  for (const t of state.ledger.transactions) {
    if (from !== "" && t.date < from) continue;
    if (to !== "" && t.date > to) continue;
    const override = overrides[t.id];
    const confirmed = isPostedBankLine(t.id) || override?.confirmed === true;
    if (unconfirmedOnly && confirmed) continue;
    const split = splits[t.id];
    const codedTo = split && split.length > 0
      ? `Split (${split.map((p) => p.code ?? "uncoded").join(", ")})`
      : override?.code ?? (confirmed ? "Confirmed" : "Unconfirmed");
    if (accountFilter !== "" && !codedTo.toLowerCase().includes(accountFilter)) continue;

    if (words.length > 0) {
      const hay = `${t.otherParty} ${t.particulars} ${t.code} ${t.reference} ${String(t.extras?.["description"] ?? "")} ${codedTo}`.toLowerCase();
      const byAmt = amountCents !== null && amountCents !== 0 && Math.abs(t.amount) === amountCents;
      if (!byAmt && !words.every((w) => hay.includes(w))) continue;
    }

    const payee = (t.otherParty || t.particulars || t.reference || "Transaction").trim();
    matches.push({
      id: t.id,
      date: t.date,
      payee,
      amount: booksMoney(t.amount),
      cents: t.amount,
      codedTo,
      confirmed,
      bank: safeBankName(t.account),
      link: `app:tx:${t.id}`,
    });
  }

  matches.sort((a, b) => b.date.localeCompare(a.date));
  const totalCents = matches.reduce((sum, m) => sum + m.cents, 0);

  return {
    totalMatches: matches.length,
    netTotal: booksMoney(totalCents as Cents),
    shown: matches.slice(0, limit).map(({ cents: _c, ...rest }) => rest),
    openReconcile: "app:page:reconcile",
  };
}

function searchInvoicesTool(args: Record<string, unknown>): Record<string, unknown> {
  const kind = typeof args["kind"] === "string" ? args["kind"] : "all";
  const status = typeof args["status"] === "string" ? args["status"] : "all";
  const contact = typeof args["contact"] === "string" ? args["contact"].trim().toLowerCase() : "";
  const limit = Math.min(40, Math.max(1, typeof args["limit"] === "number" ? Math.round(args["limit"]) : 20));
  const today = todayIso();

  const matches: {
    number: string;
    kind: string;
    contact: string;
    issued: string;
    due: string;
    total: string;
    owing: string;
    owingCents: number;
    status: string;
    link: string;
  }[] = [];

  for (const inv of state.ledger.invoices ?? []) {
    if (inv.status === "voided" || inv.status === "deleted") continue;
    const isBill = inv.kind === "purchase";
    if (kind === "sales" && isBill) continue;
    if (kind === "purchase" && !isBill) continue;
    if (contact !== "" && !inv.contact.toLowerCase().includes(contact)) continue;

    const isDraft = inv.status === "draft";
    const paid = isDraft ? 0 : invoicePaidCents(inv);
    const owing = isDraft ? Math.abs(inv.total) : Math.max(0, Math.abs(inv.total) - paid);
    const due = inv.due ?? "";
    const isOverdue = !isDraft && owing > 0 && due !== "" && due < today;
    const computedStatus = isDraft ? "draft" : owing === 0 ? "paid" : isOverdue ? "overdue" : "unpaid";

    if (status === "draft" && !isDraft) continue;
    if (status === "paid" && computedStatus !== "paid") continue;
    if (status === "unpaid" && (isDraft || owing <= 0)) continue;
    if (status === "overdue" && !isOverdue) continue;

    matches.push({
      number: inv.number,
      kind: isBill ? "bill" : "invoice",
      contact: inv.contact,
      issued: inv.issued,
      due,
      total: booksMoney(inv.total),
      owing: booksMoney(owing as Cents),
      owingCents: owing,
      status: computedStatus,
      link: isBill ? `app:bill:${inv.number}` : `app:invoice:${inv.number}`,
    });
  }

  matches.sort((a, b) => b.issued.localeCompare(a.issued));
  const totalOwing = matches.reduce((sum, m) => sum + m.owingCents, 0);

  return {
    totalMatches: matches.length,
    totalOwing: booksMoney(totalOwing as Cents),
    shown: matches.slice(0, limit).map(({ owingCents: _o, ...rest }) => rest),
  };
}

function getGstSummary(args: Record<string, unknown>): Record<string, unknown> {
  const years = bookYears();
  const year = typeof args["year"] === "number" ? args["year"] : (years[0] ?? new Date().getFullYear());
  const from = taxYearStart(year);
  const to = taxYearEnd(year);
  try {
    // As the GST return is worked and filed: confirmed lines only (P8).
    const { input, unconfirmedCount } = confirmedVarianceInput({ from, to });
    const returns = computeOurReturns(input, from, to);
    return {
      taxName: taxWord(),
      basis: gstBasis(),
      year,
      period: { from, to },
      // Left out, as the return leaves them out until they are confirmed.
      unconfirmedLinesLeftOut: unconfirmedCount,
      periods: returns.map((r) => ({
        from: r.period.from,
        to: r.period.to,
        totalSales: booksMoney(r.boxes.box5),
        gstOnSales: booksMoney(r.boxes.box10),
        totalPurchases: booksMoney(r.boxes.box11),
        gstOnPurchases: booksMoney(r.boxes.box14),
        netGst: booksMoney(r.boxes.box15),
        direction: r.boxes.outcome === "pay" ? "to pay" : r.boxes.outcome === "refund" ? "refund" : "nil",
      })),
      openPage: "app:page:variance",
    };
  } catch (error) {
    return { error: `Could not compute ${taxWord()} summary: ${(error as Error).message}`, openPage: "app:page:variance" };
  }
}

export function findPagesAndSettings(query: string): NavItem[] {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w !== "");
  const all = collectAppNavigation();
  if (words.length === 0) return all.slice(0, 15);
  const scored = all
    .map((item) => {
      const hay = `${item.label} ${item.where} ${item.description}`.toLowerCase();
      const matched = words.filter((w) => hay.includes(w)).length;
      if (matched === 0) return null;
      const exact = item.label.toLowerCase().includes(query.toLowerCase()) ? 10 : 0;
      return { item, score: matched * 3 + exact };
    })
    .filter((x): x is { item: NavItem; score: number } => x !== null)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, 12).map((x) => x.item);
}

const UNSHARED_PAGES = new Set(["aisetup", "books"]);

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "DATALIST", "SVG", "TEMPLATE"]);
const BLOCK_TAGS = new Set([
  "TR", "P", "DIV", "H1", "H2", "H3", "H4", "H5", "H6", "LI", "SECTION", "ARTICLE", "HEADER", "FOOTER", "DT", "DD", "SUMMARY",
]);

/**
 * Extract clean visible text from a DOM subtree without dumping unselected
 * <select> options (which previously bloated tables like IR10 and hid which
 * box was actually selected on each row).
 */
function extractVisibleScreenText(root: HTMLElement): string {
  const out: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      const t = (node.textContent ?? "").replace(/\s+/g, " ");
      if (t.trim() !== "") out.push(t);
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    const tag = node.tagName;
    if (SKIP_TAGS.has(tag) || node.hidden) return;
    if (typeof window !== "undefined" && window.getComputedStyle(node).display === "none") return;

    if (tag === "BR") {
      out.push("\n");
      return;
    }
    if (node instanceof HTMLSelectElement) {
      const selected = node.selectedOptions[0]?.textContent?.trim() ?? node.value;
      if (selected !== "") out.push(` ${selected} `);
      return;
    }
    if (node instanceof HTMLInputElement) {
      const type = node.type.toLowerCase();
      if (type === "hidden" || type === "password" || type === "file") return;
      if (type === "checkbox" || type === "radio") {
        out.push(node.checked ? " [checked] " : " [unchecked] ");
        return;
      }
      if (node.value.trim() !== "") out.push(` ${node.value.trim()} `);
      return;
    }
    if (node instanceof HTMLTextAreaElement) {
      if (node.value.trim() !== "") out.push(` ${node.value.trim()} `);
      return;
    }

    const isCell = tag === "TD" || tag === "TH";
    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock) out.push("\n");
    for (const child of node.childNodes) walk(child);
    if (isCell) out.push("\t");
    else if (isBlock) out.push("\n");
  };
  walk(root);
  return out
    .join("")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\t+/g, " | ")
    .replace(/[ ]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Capture the visible rendered text of the currently active OsaBooks page.
 * Skips sensitive setup/account screens, masks full NZ bank account numbers,
 * and caps length so huge tables never exhaust the user's token quota.
 */
function captureCurrentScreen(maxChars = 18_000): Record<string, unknown> {
  if (UNSHARED_PAGES.has(state.page)) {
    return {
      page: state.page,
      shared: false,
      reason: "Sensitive setup and account screens are not shared with AI.",
    };
  }
  if (typeof document === "undefined") {
    return { page: state.page, shared: false, reason: "No browser screen available." };
  }
  const active = document.querySelector<HTMLElement>("section.page:not([hidden])");
  if (!active) {
    return { page: state.page, shared: false, reason: "No active page found." };
  }

  const reportSelect = state.page === "reports"
    ? document.querySelector<HTMLSelectElement>("#report-kind")
    : null;
  const yearSelect = state.page === "reports"
    ? document.querySelector<HTMLSelectElement>("#report-year")
    : null;

  const raw = extractVisibleScreenText(active)
    // Mask full NZ bank account numbers (XX-XXXX-XXXXXXX-XX) if rendered in text.
    .replace(/\b\d{2}-\d{4}-\d{7}-\d{2,3}\b/g, "[bank account]")
    // IRD and GST numbers (12-345-678, 123-456-789, or the bare 8 or 9
    // digits), which payroll, contact and tax pages show for each person.
    .replace(/(?<![\d.,-])(?:\d{2,3}-\d{3}-\d{3}|\d{8,9})(?![\d.,-])/g, "[IRD number]")
    // Email addresses of employees and contacts.
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
    .trim();

  const truncated = raw.length > maxChars;
  const text = truncated ? `${raw.slice(0, maxChars)}\n…[truncated, showing first ${maxChars} characters]` : raw;

  return {
    page: state.page,
    ...(reportSelect !== null
      ? {
          report: reportSelect.value,
          reportLabel: reportSelect.selectedOptions[0]?.textContent?.trim() ?? reportSelect.value,
        }
      : {}),
    ...(yearSelect !== null && yearSelect.value !== "" ? { year: yearSelect.value } : {}),
    ...(state.entityFilter !== "" ? { entityFilter: state.entityFilter } : {}),
    shared: true,
    truncated,
    text,
  };
}

/** Execute one read-only Ask AI tool call and return a compact JSON string. */
export function runAskAiTool(name: string, args: Record<string, unknown>): string {
  try {
    switch (name) {
      case "get_books_summary":
        return JSON.stringify(getBooksSummary());
      case "get_profit_and_loss":
        return JSON.stringify(getProfitAndLoss(args));
      case "get_account_balances":
        return JSON.stringify(getAccountBalances(args));
      case "search_transactions":
        return JSON.stringify(searchTransactionsTool(args));
      case "search_invoices_and_bills":
        return JSON.stringify(searchInvoicesTool(args));
      case "get_gst_summary":
        return JSON.stringify(getGstSummary(args));
      case "find_pages_and_settings": {
        const query = String(args["query"] ?? "");
        return JSON.stringify({ query, matches: findPagesAndSettings(query) });
      }
      case "get_current_screen":
        return JSON.stringify(captureCurrentScreen());
      default:
        return JSON.stringify({ error: `Unknown tool: ${name}` });
    }
  } catch (error) {
    return JSON.stringify({ error: (error as Error).message });
  }
}

/** System instructions shared by Gemini tool-calling and non-Gemini snapshot mode. */
export function askAiSystemPrompt(): string {
  const country = booksCountry();
  return [
    "You are the read-only AI assistant inside OsaBooks accounting software.",
    `These books are kept in ${country.name} (${country.currency}, sales tax: ${taxWord()}).`,
    "",
    "Rules:",
    "1. Answer clearly and concisely in plain English with exact figures from the tools/data provided. Never invent numbers.",
    "2. You are strictly read-only: you cannot change books, post entries, or edit settings. Instead, give the user clickable in-app links so they can open the exact page, report, setting, invoice, bill, or bank line.",
    "3. Format clickable in-app links as standard Markdown links using the exact `app:` target returned by tools, e.g.:",
    "   - `[Open Profit & Loss](app:report:pl)`",
    "   - `[Lock dates](app:setting:lock-dates)`",
    "   - `[INV-0012](app:invoice:INV-0012)`",
    "   - `[View bank line](app:tx:<id>)`",
    "   - `[Reconcile](app:page:reconcile)`",
    "4. For 'how do I…' or 'where is…' questions, call `find_pages_and_settings` first and include clickable links to the matching page or setting.",
    "5. When the user asks about what is currently on screen ('this page', 'on the page', 'this report', 'why does this say…') or asks about a label, heading, count, or item not obvious from the summary, inspect `currentScreen` (or call `get_current_screen` when tools are available).",
    "6. Keep tables and bullet lists compact so they read well inside a narrow side panel.",
  ].join("\n");
}

const SCREEN_STOPWORDS = new Set([
  "what", "when", "where", "which", "this", "that", "these", "those", "with", "from", "have", "does",
  "about", "your", "there", "their", "they", "them", "been", "were", "will", "would", "could", "should",
  "show", "tell", "give", "much", "many", "some", "into", "more", "than", "then", "only", "also", "mean",
  "means", "please", "help", "check", "find", "list", "total", "year", "last", "next", "books",
]);

function questionAsksAboutScreen(question: string, screenText: string): boolean {
  if (
    /\b(page|screen|report|currently open|looking at|why does this|what is this|what does this|showing here|this table|this figure|these numbers|on here|listed here|above|below|reconciliation)\b/i.test(
      question,
    )
  ) {
    return true;
  }
  const haystack = screenText.toLowerCase();
  if (haystack.trim() === "") return false;
  const words = question
    .toLowerCase()
    .split(/[^a-z0-9-]+/)
    .filter((w) => w.length >= 4 && !SCREEN_STOPWORDS.has(w));
  if (words.length === 0) return false;
  let hits = 0;
  for (const w of words) {
    if (haystack.includes(w)) hits += 1;
  }
  return words.length === 1 ? hits === 1 : hits >= 2;
}

/**
 * Compact grounded snapshot for non-Gemini providers (Claude, OpenAI, OpenRouter)
 * that use the single-prompt `/api/ai/ask` route instead of Gemini tool calling.
 */
export function buildBookSnapshotForQuestion(question: string): string {
  const summary = getBooksSummary();
  const pl = getProfitAndLoss({});
  const unpaidSales = searchInvoicesTool({ kind: "sales", status: "unpaid", limit: 10 });
  const unpaidBills = searchInvoicesTool({ kind: "purchase", status: "unpaid", limit: 10 });
  const gst = getGstSummary({});
  const navMatches = findPagesAndSettings(question);
  const directHits = searchBooks(question, {
    contacts: state.ledger.contacts ?? [],
    invoices: state.ledger.invoices ?? [],
    transactions: state.ledger.transactions,
    journals: state.ledger.manualJournals ?? [],
    money: booksMoney,
    bankName: safeBankName,
  }, 12);

  const screenCandidate = captureCurrentScreen(16_000);
  const screenText = typeof screenCandidate["text"] === "string"
    ? `${String(screenCandidate["title"] ?? "")}\n${screenCandidate["text"]}`
    : "";
  const includeScreen =
    screenCandidate["shared"] === true && questionAsksAboutScreen(question, screenText);

  return JSON.stringify(
    {
      booksSummary: summary,
      latestYearProfitAndLoss: pl,
      unpaidSalesInvoices: unpaidSales,
      unpaidSupplierBills: unpaidBills,
      gstSummary: gst,
      matchingRecords: directHits.map((h) => ({
        kind: h.kind,
        title: h.title,
        detail: h.detail,
        link:
          h.kind === "line"
            ? `app:tx:${h.id}`
            : h.kind === "invoice"
              ? `app:invoice:${h.id}`
              : h.kind === "bill"
                ? `app:bill:${h.id}`
                : h.kind === "journal"
                  ? "app:report:manual"
                  : "app:page:contacts",
      })),
      matchingPagesAndSettings: navMatches,
      ...(includeScreen ? { currentScreen: screenCandidate } : {}),
    },
    null,
    2,
  );
}
