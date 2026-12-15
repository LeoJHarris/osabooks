import type { AgedReport, BalanceSheet, Cents, ProfitAndLoss, ReportLine } from "@nzosa/core";

export interface LenderPackGstRow {
  periodEnd: string;
  status: string;
  amount: Cents;
  filedAt?: string | undefined;
}

export interface LenderPackBudgetSummary {
  yearLabel: string;
  income: Cents;
  expenses: Cents;
  net: Cents;
}

export interface LenderPackInput {
  entityName: string;
  gstNumber?: string | undefined;
  nzbn?: string | undefined;
  logo?: string | undefined;
  currency: string;
  preparedOn: string;
  currentYearLabel: string;
  priorYearLabel: string;
  currentRange: { from: string; to: string };
  priorRange: { from: string; to: string };
  currentPl: ProfitAndLoss | null;
  priorPl: ProfitAndLoss | null;
  currentBs: BalanceSheet;
  priorBs: BalanceSheet;
  agedAr: AgedReport;
  agedAp: AgedReport;
  gstRows: readonly LenderPackGstRow[];
  lockDate?: string | undefined;
  unconfirmedCount: number;
  budget?: LenderPackBudgetSummary | null | undefined;
  money: (cents: Cents) => string;
  noSalesTax: boolean;
}

const SAFE_LOGO = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function pctChange(curr: number, prior: number): string {
  if (prior === 0) return curr === 0 ? "—" : "New";
  const pct = ((curr - prior) / Math.abs(prior)) * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

function plLineMap(lines: readonly ReportLine[]): Map<string, { label: string; amount: Cents }> {
  const out = new Map<string, { label: string; amount: Cents }>();
  for (const line of lines) {
    const label = line.code.trim();
    const key = label.toLowerCase();
    const prev = out.get(key);
    out.set(key, { label, amount: ((prev?.amount ?? 0) + line.net) as Cents });
  }
  return out;
}

function renderComparativePlSection(
  title: string,
  currLines: readonly ReportLine[],
  priorLines: readonly ReportLine[],
  currTotal: Cents,
  priorTotal: Cents,
  money: (c: Cents) => string,
): string {
  const cMap = plLineMap(currLines);
  const pMap = plLineMap(priorLines);
  const keys = [...new Set([...cMap.keys(), ...pMap.keys()])];
  if (keys.length === 0 && currTotal === 0 && priorTotal === 0) return "";
  const rows = keys
    .map((k) => {
      const c = cMap.get(k);
      const p = pMap.get(k);
      const ca = (c?.amount ?? 0) as Cents;
      const pa = (p?.amount ?? 0) as Cents;
      if (ca === 0 && pa === 0) return "";
      const diff = (ca - pa) as Cents;
      return `<tr>
        <td>${esc(c?.label ?? p?.label ?? "")}</td>
        <td class="num">${esc(money(ca))}</td>
        <td class="num">${esc(money(pa))}</td>
        <td class="num">${esc(money(diff))}</td>
        <td class="num muted">${esc(pctChange(ca, pa))}</td>
      </tr>`;
    })
    .join("");
  const diffTotal = (currTotal - priorTotal) as Cents;
  return `
    <tr class="section-row"><td colspan="5">${esc(title)}</td></tr>
    ${rows}
    <tr class="subtotal-row">
      <td>Total ${esc(title)}</td>
      <td class="num">${esc(money(currTotal))}</td>
      <td class="num">${esc(money(priorTotal))}</td>
      <td class="num">${esc(money(diffTotal))}</td>
      <td class="num">${esc(pctChange(currTotal, priorTotal))}</td>
    </tr>`;
}

function renderComparativeBsSection(
  title: string,
  currPart: BalanceSheet["currentAssets"],
  priorPart: BalanceSheet["currentAssets"],
  money: (c: Cents) => string,
): string {
  const cMap = new Map<string, { label: string; closing: Cents }>();
  for (const l of currPart.lines) {
    const label = `${l.code} ${l.name}`.trim();
    cMap.set(label.toLowerCase(), { label, closing: l.closing });
  }
  const pMap = new Map<string, { label: string; closing: Cents }>();
  for (const l of priorPart.lines) {
    const label = `${l.code} ${l.name}`.trim();
    pMap.set(label.toLowerCase(), { label, closing: l.closing });
  }
  const keys = [...new Set([...cMap.keys(), ...pMap.keys()])];
  const rows = keys
    .map((k) => {
      const c = cMap.get(k);
      const p = pMap.get(k);
      const ca = (c?.closing ?? 0) as Cents;
      const pa = (p?.closing ?? 0) as Cents;
      if (ca === 0 && pa === 0) return "";
      const diff = (ca - pa) as Cents;
      return `<tr>
        <td>${esc(c?.label ?? p?.label ?? "")}</td>
        <td class="num">${esc(money(ca))}</td>
        <td class="num">${esc(money(pa))}</td>
        <td class="num">${esc(money(diff))}</td>
      </tr>`;
    })
    .join("");
  const diffTotal = (currPart.total - priorPart.total) as Cents;
  return `
    <tr class="section-row"><td colspan="4">${esc(title)}</td></tr>
    ${rows}
    <tr class="subtotal-row">
      <td>Total ${esc(title)}</td>
      <td class="num">${esc(money(currPart.total))}</td>
      <td class="num">${esc(money(priorPart.total))}</td>
      <td class="num">${esc(money(diffTotal))}</td>
    </tr>`;
}

function renderAgedSummaryRow(label: string, aged: AgedReport, money: (c: Cents) => string): string {
  return `<tr>
    <td><strong>${esc(label)}</strong> (${aged.contacts.length} contact${aged.contacts.length === 1 ? "" : "s"})</td>
    <td class="num">${esc(money(aged.totals.current))}</td>
    <td class="num">${esc(money(aged.totals["1-30"]))}</td>
    <td class="num">${esc(money(aged.totals["31-60"]))}</td>
    <td class="num">${esc(money(aged.totals["61-90"]))}</td>
    <td class="num">${esc(money(aged.totals.older))}</td>
    <td class="num"><strong>${esc(money(aged.total))}</strong></td>
  </tr>`;
}

/** Build a clean, watermark-free, print-ready Lender / Bank Pack HTML document. */
export function buildLenderPackHtml(input: LenderPackInput): string {
  const { money, currentPl, priorPl, currentBs, priorBs } = input;
  const rev = (currentPl?.totalIncome ?? 0) as Cents;
  const priorRev = (priorPl?.totalIncome ?? 0) as Cents;
  const exp = (currentPl?.totalExpenses ?? 0) as Cents;
  const priorExp = (priorPl?.totalExpenses ?? 0) as Cents;
  const np = (currentPl?.netProfit ?? 0) as Cents;
  const priorNp = (priorPl?.netProfit ?? 0) as Cents;
  const netMargin = rev !== 0 ? `${((np / rev) * 100).toFixed(1)}%` : "—";
  const currentRatio =
    currentBs.currentLiabilities.total !== 0
      ? `${(currentBs.currentAssets.total / Math.abs(currentBs.currentLiabilities.total)).toFixed(2)}x`
      : "—";

  const logoHtml =
    input.logo !== undefined && SAFE_LOGO.test(input.logo)
      ? `<img class="logo" src="${input.logo}" alt="${esc(input.entityName)} logo">`
      : "";

  const metaBits = [
    input.gstNumber ? `GST / IRD: ${esc(input.gstNumber)}` : "",
    input.nzbn ? `NZBN: ${esc(input.nzbn)}` : "",
    `Currency: ${esc(input.currency)}`,
    `Prepared: ${esc(input.preparedOn)}`,
  ]
    .filter((s) => s !== "")
    .join(" &middot; ");

  const gstSection = input.noSalesTax
    ? ""
    : `<section class="card">
        <h2>GST &amp; Compliance Summary</h2>
        <p class="meta">
          Lock date: <strong>${esc(input.lockDate ?? "Not set")}</strong> &middot;
          Unconfirmed bank lines: <strong>${input.unconfirmedCount}</strong>
        </p>
        ${
          input.gstRows.length === 0
            ? `<p class="muted">No filed GST returns recorded in these books yet.</p>`
            : `<table>
                <thead><tr><th>Period ending</th><th>Status</th><th>Filed</th><th class="num">Amount</th></tr></thead>
                <tbody>
                  ${input.gstRows
                    .slice(0, 8)
                    .map(
                      (r) => `<tr>
                        <td>${esc(r.periodEnd)}</td>
                        <td>${esc(r.status)}</td>
                        <td>${esc(r.filedAt ?? "—")}</td>
                        <td class="num">${esc(money(r.amount))}</td>
                      </tr>`,
                    )
                    .join("")}
                </tbody>
              </table>`
        }
      </section>`;

  const budgetSection =
    input.budget != null
      ? `<section class="card">
          <h2>Budget Outlook (${esc(input.budget.yearLabel)})</h2>
          <table>
            <thead><tr><th>Metric</th><th class="num">Budgeted Amount</th></tr></thead>
            <tbody>
              <tr><td>Budgeted Income</td><td class="num">${esc(money(input.budget.income))}</td></tr>
              <tr><td>Budgeted Expenses</td><td class="num">${esc(money(input.budget.expenses))}</td></tr>
              <tr class="total-row"><td>Projected Net Profit</td><td class="num">${esc(money(input.budget.net))}</td></tr>
            </tbody>
          </table>
        </section>`
      : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Financial Pack — ${esc(input.entityName)} (${esc(input.currentYearLabel)})</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #111827; background: #f8fafc; margin: 0; padding: 0; line-height: 1.45; }
    .toolbar { position: sticky; top: 0; background: #0f172a; color: #fff; padding: 12px 24px; display: flex; justify-content: space-between; align-items: center; gap: 12px; z-index: 10; }
    .toolbar button { background: #f97316; color: #fff; border: 0; border-radius: 6px; padding: 8px 16px; font-weight: 600; cursor: pointer; font-size: 14px; }
    .toolbar button:hover { background: #ea580c; }
    .page { max-width: 920px; margin: 24px auto; background: #fff; padding: 36px 42px; box-shadow: 0 2px 12px rgba(15, 23, 42, 0.08); border-radius: 8px; }
    header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0f172a; padding-bottom: 16px; margin-bottom: 24px; gap: 16px; }
    header .logo { max-height: 54px; max-width: 180px; object-fit: contain; }
    h1 { margin: 0 0 4px; font-size: 24px; color: #0f172a; }
    h2 { margin: 26px 0 10px; font-size: 16px; color: #0f172a; border-bottom: 1px solid #e2e8f0; padding-bottom: 4px; }
    .meta { margin: 4px 0 0; font-size: 12.5px; color: #475569; }
    .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin: 16px 0 24px; }
    .kpi { border: 1px solid #e2e8f0; border-radius: 6px; padding: 12px 14px; background: #f8fafc; }
    .kpi .label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: #64748b; }
    .kpi .val { font-size: 19px; font-weight: 700; color: #0f172a; margin-top: 2px; }
    .kpi .sub { font-size: 11.5px; color: #475569; margin-top: 2px; }
    .card { page-break-inside: avoid; margin-bottom: 18px; }
    table { width: 100%; border-collapse: collapse; font-size: 12.5px; margin-top: 6px; }
    th, td { padding: 6px 8px; border-bottom: 1px solid #e2e8f0; text-align: left; }
    th { background: #f1f5f9; font-weight: 600; color: #334155; }
    .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .muted { color: #64748b; }
    .section-row td { font-weight: 700; background: #f8fafc; color: #0f172a; padding-top: 10px; }
    .subtotal-row td { font-weight: 600; border-top: 1px solid #cbd5e1; }
    .total-row td { font-weight: 700; font-size: 13.5px; border-top: 2px solid #0f172a; border-bottom: 2px solid #0f172a; background: #f8fafc; }
    footer { margin-top: 28px; padding-top: 12px; border-top: 1px solid #e2e8f0; font-size: 11px; color: #64748b; display: flex; justify-content: space-between; }
    @media print {
      body { background: #fff; }
      .toolbar { display: none; }
      .page { margin: 0; padding: 16px; box-shadow: none; max-width: none; border-radius: 0; }
      .break-before { page-break-before: always; }
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <span><strong>Financial Pack</strong> — ${esc(input.entityName)} (${esc(input.currentYearLabel)})</span>
    <button type="button" onclick="window.print()">Print / Save as PDF</button>
  </div>
  <div class="page">
    <header>
      <div>
        <h1>${esc(input.entityName)}</h1>
        <p class="meta"><strong>Lender &amp; Bank Financial Pack</strong> &middot; ${esc(input.currentYearLabel)} (${esc(input.currentRange.from)} to ${esc(input.currentRange.to)})</p>
        <p class="meta">${metaBits}</p>
      </div>
      ${logoHtml}
    </header>

    <section class="card">
      <h2>Executive Summary</h2>
      <div class="kpis">
        <div class="kpi"><div class="label">Total Revenue</div><div class="val">${esc(money(rev))}</div><div class="sub">vs ${esc(input.priorYearLabel)}: ${esc(pctChange(rev, priorRev))}</div></div>
        <div class="kpi"><div class="label">Total Expenses</div><div class="val">${esc(money(exp))}</div><div class="sub">vs ${esc(input.priorYearLabel)}: ${esc(pctChange(exp, priorExp))}</div></div>
        <div class="kpi"><div class="label">Net Profit</div><div class="val">${esc(money(np))}</div><div class="sub">Net margin: ${esc(netMargin)}</div></div>
        <div class="kpi"><div class="label">Total Assets</div><div class="val">${esc(money(currentBs.totalAssets))}</div><div class="sub">Current: ${esc(money(currentBs.currentAssets.total))}</div></div>
        <div class="kpi"><div class="label">Total Liabilities</div><div class="val">${esc(money(currentBs.totalLiabilities))}</div><div class="sub">Net Equity: ${esc(money(currentBs.totalEquity))}</div></div>
        <div class="kpi"><div class="label">Current Ratio</div><div class="val">${esc(currentRatio)}</div><div class="sub">Current assets / liabilities</div></div>
      </div>
    </section>

    <section class="card">
      <h2>Comparative Profit &amp; Loss (Accrual)</h2>
      <table>
        <thead>
          <tr>
            <th>Account</th>
            <th class="num">${esc(input.currentYearLabel)}</th>
            <th class="num">${esc(input.priorYearLabel)}</th>
            <th class="num">Change</th>
            <th class="num">%</th>
          </tr>
        </thead>
        <tbody>
          ${renderComparativePlSection("Income", currentPl?.income ?? [], priorPl?.income ?? [], rev, priorRev, money)}
          ${renderComparativePlSection("Expenses", currentPl?.expenses ?? [], priorPl?.expenses ?? [], exp, priorExp, money)}
          <tr class="total-row">
            <td>Net Profit</td>
            <td class="num">${esc(money(np))}</td>
            <td class="num">${esc(money(priorNp))}</td>
            <td class="num">${esc(money((np - priorNp) as Cents))}</td>
            <td class="num">${esc(pctChange(np, priorNp))}</td>
          </tr>
        </tbody>
      </table>
    </section>

    <section class="card break-before">
      <h2>Comparative Balance Sheet</h2>
      <table>
        <thead>
          <tr>
            <th>Account</th>
            <th class="num">As at ${esc(input.currentRange.to)}</th>
            <th class="num">As at ${esc(input.priorRange.to)}</th>
            <th class="num">Change</th>
          </tr>
        </thead>
        <tbody>
          ${renderComparativeBsSection("Current Assets", currentBs.currentAssets, priorBs.currentAssets, money)}
          ${renderComparativeBsSection("Non-Current Assets", currentBs.nonCurrentAssets, priorBs.nonCurrentAssets, money)}
          ${renderComparativeBsSection("Current Liabilities", currentBs.currentLiabilities, priorBs.currentLiabilities, money)}
          ${renderComparativeBsSection("Non-Current Liabilities", currentBs.nonCurrentLiabilities, priorBs.nonCurrentLiabilities, money)}
          ${renderComparativeBsSection("Equity", currentBs.equity, priorBs.equity, money)}
          <tr class="total-row">
            <td>Net Assets / Total Equity</td>
            <td class="num">${esc(money(currentBs.netAssets))}</td>
            <td class="num">${esc(money(priorBs.netAssets))}</td>
            <td class="num">${esc(money((currentBs.netAssets - priorBs.netAssets) as Cents))}</td>
          </tr>
        </tbody>
      </table>
    </section>

    <section class="card">
      <h2>Aged Receivables &amp; Payables (As at ${esc(input.currentRange.to)})</h2>
      <table>
        <thead>
          <tr>
            <th>Ledger</th>
            <th class="num">Current</th>
            <th class="num">1–30d</th>
            <th class="num">31–60d</th>
            <th class="num">61–90d</th>
            <th class="num">90+d</th>
            <th class="num">Total</th>
          </tr>
        </thead>
        <tbody>
          ${renderAgedSummaryRow("Accounts Receivable", input.agedAr, money)}
          ${renderAgedSummaryRow("Accounts Payable", input.agedAp, money)}
        </tbody>
      </table>
    </section>

    ${gstSection}
    ${budgetSection}

    <footer>
      <span>${esc(input.entityName)} — Financial Pack (${esc(input.currentYearLabel)})</span>
      <span>Prepared on ${esc(input.preparedOn)} from posted ledger records</span>
    </footer>
  </div>
</body>
</html>`;
}

/** Open the Lender / Bank Pack in a clean new tab ready to Print / Save as PDF. */
export function openLenderPack(input: LenderPackInput): void {
  const html = buildLenderPackHtml(input);
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const win = window.open(url, "_blank", "noopener");
  if (win === null) {
    const a = document.createElement("a");
    a.href = url;
    a.download = `lender-pack-${input.currentYearLabel.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.html`;
    a.click();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
