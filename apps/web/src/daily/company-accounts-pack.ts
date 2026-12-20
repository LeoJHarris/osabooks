import { IR10_LAYOUT, isFullAtPurchase } from "@nzosa/core";
import type {
  AccountsExemption,
  AssociateRow,
  BalanceSheet,
  Cents,
  DepreciationSchedule,
  Ir10Summary,
  Ir4Worksheet,
  ProfitAndLoss,
  ReportLine,
  ShareholderSchedule,
} from "@nzosa/core";

/**
 * A company's annual accounts to Inland Revenue's minimum: the Tax
 * Administration (Financial Statements) Order 2014. One printable page in a
 * new tab: the statement of accounting policies, profit and loss and balance
 * sheet with last year beside them, the reconciliation to taxable income, the
 * fixed asset schedule, the movements in equity and current accounts,
 * dealings with associated persons, and the IR10's amounts.
 */
export interface CompanyAccountsInput {
  companyName: string;
  irdNumber?: string | undefined;
  nzbn?: string | undefined;
  yearEndSaid: string;
  priorYearEndSaid: string;
  yearLabel: string;
  priorYearLabel: string;
  preparedOn: string;
  exemption: AccountsExemption;
  policies: readonly string[];
  currentPl: ProfitAndLoss | null;
  priorPl: ProfitAndLoss | null;
  currentBs: BalanceSheet;
  priorBs: BalanceSheet;
  reconciliation: Ir4Worksheet["reconciliation"];
  lossCarriedForward: Cents;
  depreciation: DepreciationSchedule;
  shareholders: ShareholderSchedule | null;
  associates: readonly AssociateRow[];
  ir10: Ir10Summary;
  money: (cents: Cents) => string;
}

function esc(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function comparativeLines(
  current: readonly { label: string; amount: Cents }[],
  prior: readonly { label: string; amount: Cents }[],
  money: (c: Cents) => string,
): string {
  const now = new Map(current.map((l) => [l.label.toLowerCase(), l]));
  const before = new Map(prior.map((l) => [l.label.toLowerCase(), l]));
  return [...new Set([...now.keys(), ...before.keys()])]
    .map((k) => {
      const a = now.get(k)?.amount ?? 0;
      const b = before.get(k)?.amount ?? 0;
      if (a === 0 && b === 0) return "";
      const label = now.get(k)?.label ?? before.get(k)?.label ?? "";
      return `<tr><td>${esc(label)}</td><td class="num">${esc(money(a))}</td><td class="num">${esc(money(b))}</td></tr>`;
    })
    .join("");
}

/** Each line as the statement shows it: income and expenses both as positive amounts (`sign` -1 for expenses, whose net is a debit). */
const plLines = (lines: readonly ReportLine[], sign: 1 | -1 = 1): { label: string; amount: Cents }[] => {
  const out = new Map<string, { label: string; amount: Cents }>();
  for (const line of lines) {
    const key = line.code.trim().toLowerCase();
    const prev = out.get(key);
    out.set(key, { label: line.code.trim(), amount: ((prev?.amount ?? 0) + sign * line.net) as Cents });
  }
  return [...out.values()];
};

const bsLines = (part: BalanceSheet["currentAssets"]): { label: string; amount: Cents }[] =>
  part.lines.map((l) => ({ label: `${l.code} ${l.name}`.trim(), amount: l.closing }));

function row(label: string, now: Cents, before: Cents | null, money: (c: Cents) => string, cls = ""): string {
  return `<tr${cls ? ` class="${cls}"` : ""}><td>${esc(label)}</td><td class="num">${esc(money(now))}</td>${
    before === null ? "" : `<td class="num">${esc(money(before))}</td>`
  }</tr>`;
}

export function buildCompanyAccountsHtml(input: CompanyAccountsInput): string {
  const { money, currentPl, priorPl, currentBs, priorBs } = input;
  const yearHead = `<thead><tr><th></th><th class="num">${esc(input.yearLabel)}</th><th class="num">${esc(input.priorYearLabel)}</th></tr></thead>`;
  const bsSection = (title: string, now: BalanceSheet["currentAssets"], before: BalanceSheet["currentAssets"]): string =>
    `<tr class="section"><td colspan="3">${esc(title)}</td></tr>${comparativeLines(bsLines(now), bsLines(before), money)}${row(`Total ${title.toLowerCase()}`, now.total, before.total, money, "subtotal")}`;

  const rec = input.reconciliation;
  const dep = input.depreciation;
  const equityMoved = (currentBs.totalEquity - priorBs.totalEquity - (currentPl?.netProfit ?? 0)) as Cents;
  const sh = input.shareholders;

  const ir10Rows = IR10_LAYOUT.filter((l) => l.box !== 1)
    .map((l) => {
      const b = input.ir10.boxes[l.box];
      return b === undefined ? "" : `<tr${l.total ? ' class="subtotal"' : ""}><td>${l.box}</td><td>${esc(l.title)}</td><td class="num">${esc(b.text !== undefined ? b.text : money(b.amount))}</td></tr>`;
    })
    .join("");

  const meta = [
    input.irdNumber ? `IRD / GST number ${esc(input.irdNumber)}` : "",
    input.nzbn ? `NZBN ${esc(input.nzbn)}` : "",
  ].filter((s) => s !== "").join(" &middot; ");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Annual accounts — ${esc(input.companyName)} — ${esc(input.yearEndSaid)}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: Georgia, "Times New Roman", serif; color: #111; margin: 0; background: #f4f4f4; line-height: 1.4; }
  .toolbar { position: sticky; top: 0; background: #222; color: #fff; padding: 10px 24px; display: flex; justify-content: space-between; align-items: center; font-family: system-ui, sans-serif; }
  .toolbar button { background: #fff; color: #111; border: 0; border-radius: 4px; padding: 6px 14px; cursor: pointer; }
  .page { max-width: 820px; margin: 20px auto; background: #fff; padding: 40px 48px; }
  h1 { font-size: 24px; margin: 0 0 6px; }
  h2 { font-size: 17px; margin: 30px 0 8px; border-bottom: 1px solid #999; padding-bottom: 3px; }
  p { margin: 6px 0; }
  .meta { color: #444; font-size: 13px; }
  table { width: 100%; border-collapse: collapse; font-size: 13.5px; margin: 6px 0; }
  th, td { padding: 4px 6px; text-align: left; vertical-align: top; }
  th { border-bottom: 1px solid #333; font-weight: 600; }
  .num { text-align: right; white-space: nowrap; }
  tr.section td { font-weight: 600; padding-top: 10px; }
  tr.subtotal td { border-top: 1px solid #999; font-weight: 600; }
  tr.total td { border-top: 1px solid #333; border-bottom: 3px double #333; font-weight: 700; }
  .note { font-size: 12.5px; color: #333; }
  .small td, .small th { font-size: 12px; }
  .break { page-break-before: always; }
  @media print { body { background: #fff; } .toolbar { display: none; } .page { margin: 0; padding: 0; max-width: none; } }
</style>
</head>
<body>
<div class="toolbar"><span>Annual accounts — ${esc(input.companyName)}</span><button type="button" onclick="window.print()">Print / Save as PDF</button></div>
<div class="page">
  <h1>${esc(input.companyName)}</h1>
  <p><strong>Financial statements for the year ended ${esc(input.yearEndSaid)}</strong></p>
  ${meta ? `<p class="meta">${meta}</p>` : ""}
  <p class="meta">Prepared ${esc(input.preparedOn)} to the Tax Administration (Financial Statements) Order 2014.</p>
  <p class="note">${esc(input.exemption.why)}</p>

  <h2>Statement of accounting policies</h2>
  ${input.policies.map((p) => `<p>${esc(p)}</p>`).join("")}

  <h2>Profit and loss for the year ended ${esc(input.yearEndSaid)}</h2>
  <table>${yearHead}<tbody>
    <tr class="section"><td colspan="3">Income</td></tr>
    ${comparativeLines(plLines(currentPl?.income ?? []), plLines(priorPl?.income ?? []), money)}
    ${row("Total income", (currentPl?.totalIncome ?? 0) as Cents, (priorPl?.totalIncome ?? 0) as Cents, money, "subtotal")}
    <tr class="section"><td colspan="3">Expenses</td></tr>
    ${comparativeLines(plLines(currentPl?.expenses ?? [], -1), plLines(priorPl?.expenses ?? [], -1), money)}
    ${row("Total expenses", (currentPl?.totalExpenses ?? 0) as Cents, (priorPl?.totalExpenses ?? 0) as Cents, money, "subtotal")}
    ${row("Net profit (loss)", (currentPl?.netProfit ?? 0) as Cents, (priorPl?.netProfit ?? 0) as Cents, money, "total")}
  </tbody></table>

  <h2 class="break">Balance sheet as at ${esc(input.yearEndSaid)}</h2>
  <table>${yearHead}<tbody>
    ${bsSection("Current assets", currentBs.currentAssets, priorBs.currentAssets)}
    ${bsSection("Non-current assets", currentBs.nonCurrentAssets, priorBs.nonCurrentAssets)}
    ${row("Total assets", currentBs.totalAssets, priorBs.totalAssets, money, "subtotal")}
    ${bsSection("Current liabilities", currentBs.currentLiabilities, priorBs.currentLiabilities)}
    ${bsSection("Non-current liabilities", currentBs.nonCurrentLiabilities, priorBs.nonCurrentLiabilities)}
    ${row("Total liabilities", currentBs.totalLiabilities, priorBs.totalLiabilities, money, "subtotal")}
    ${row("Net assets", currentBs.netAssets, priorBs.netAssets, money, "total")}
    ${bsSection("Equity", currentBs.equity, priorBs.equity)}
  </tbody></table>
  ${currentBs.imbalance !== 0 ? `<p class="note"><strong>The balance sheet does not balance by ${esc(money(currentBs.imbalance))}.</strong> Find the cause before these are used.</p>` : ""}

  <h2>Movements in shareholders' equity</h2>
  <table><tbody>
    ${row(`Equity at ${input.priorYearEndSaid}`, priorBs.totalEquity, null, money)}
    ${row("Net profit (loss) for the year", (currentPl?.netProfit ?? 0) as Cents, null, money)}
    ${equityMoved !== 0 ? row("Dividends, capital and other movements", equityMoved, null, money) : ""}
    ${row(`Equity at ${input.yearEndSaid}`, currentBs.totalEquity, null, money, "total")}
  </tbody></table>
  ${sh === null ? "" : `
  <h2>Shareholders' current accounts</h2>
  <table><tbody>
    ${row("Owed to shareholders at the start of the year", sh.opening, null, money)}
    ${row("Put in by shareholders", sh.introduced, null, money)}
    ${row("Taken out by shareholders", -sh.drawings as Cents, null, money)}
    ${row("Owed to shareholders at the end of the year", sh.closing, null, money, "total")}
  </tbody></table>
  ${sh.overdrawn ? `<p class="note">The current account is overdrawn: the shareholders owe the company. Interest at Inland Revenue's prescribed rate, or fringe benefit tax, applies to that loan.</p>` : ""}`}

  <h2 class="break">Reconciliation of profit to taxable income</h2>
  <table><tbody>
    ${row("Net profit (loss) in the books", rec.profit, null, money)}
    ${rec.lines.map((l) => row(l.label, l.amount, null, money)).join("")}
    ${row("Taxable income (IR4 box 29)", rec.taxableIncome, null, money, "total")}
  </tbody></table>
  ${input.lossCarriedForward > 0 ? `<p class="note">Tax loss carried forward to next year: ${esc(money(input.lossCarriedForward))}.</p>` : ""}

  <h2>Fixed assets and depreciation, for tax</h2>
  ${dep.rows.length === 0 ? "<p>The company held no fixed assets.</p>" : `
  <table class="small"><thead><tr><th>Asset</th><th>Bought</th><th class="num">Cost</th><th>Rate</th><th class="num">Opening value</th><th class="num">Depreciation</th><th class="num">Of which Investment Boost</th><th class="num">Closing value</th></tr></thead><tbody>
  ${dep.rows.map((r) => `<tr><td>${esc(r.asset.number)} ${esc(r.asset.name)}${r.disposedInPeriod ? ` (disposed of ${esc(r.asset.disposed ?? "")})` : ""}</td><td>${esc(r.asset.purchased ?? "")}</td><td class="num">${esc(money(r.asset.cost))}</td><td>${esc(isFullAtPurchase(r.asset.method) ? "100% write-off" : /no dep/i.test(r.asset.method) ? "none" : `${r.asset.rate}% ${/straight/i.test(r.asset.method) ? "SL" : "DV"}`)}</td><td class="num">${esc(money(r.opening))}</td><td class="num">${esc(money(r.depreciation))}</td><td class="num">${r.investmentBoost ? esc(money(r.investmentBoost)) : ""}</td><td class="num">${esc(money(r.closing))}</td></tr>`).join("")}
  <tr class="subtotal"><td colspan="2">Total</td><td class="num">${esc(money(dep.totalCost))}</td><td></td><td class="num">${esc(money(dep.totalOpening))}</td><td class="num">${esc(money(dep.totalDepreciation))}</td><td class="num">${dep.totalInvestmentBoost ? esc(money(dep.totalInvestmentBoost)) : ""}</td><td class="num">${esc(money(dep.totalClosing))}</td></tr>
  </tbody></table>
  <p class="note">Depreciation in the accounts is the tax depreciation: book values are tax values.</p>`}

  <h2>Dealings with associated persons</h2>
  <p class="note">With associated persons that are not companies, such as shareholders and trusts, or are companies not resident in New Zealand.</p>
  ${input.associates.length === 0 ? "<p>None recorded for the year.</p>" : `
  <table class="small"><thead><tr><th>Associated person</th><th class="num">Interest paid to them</th><th class="num">Loans and advances to them</th><th class="num">Wages, salaries, fees and services</th><th class="num">Rent and leases</th><th class="num">Intangibles and royalties</th></tr></thead><tbody>
  ${input.associates.map((a) => `<tr><td>${esc(a.name)}</td>${[a.interest, a.advances, a.services, a.rent, a.intangibles].map((c) => `<td class="num">${c ? esc(money(c)) : ""}</td>`).join("")}</tr>`).join("")}
  </tbody></table>`}

  <h2 class="break">Amounts for the IR10</h2>
  <table class="small"><thead><tr><th>Box</th><th></th><th class="num">${esc(input.yearLabel)}</th></tr></thead><tbody>${ir10Rows}</tbody></table>
</div>
</body>
</html>`;
}

/** Open the accounts in a new tab, ready to print or save as a PDF. */
export function openCompanyAccounts(input: CompanyAccountsInput): void {
  const html = buildCompanyAccountsHtml(input);
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const win = window.open(url, "_blank");
  if (win !== null) {
    win.opener = null;
  } else {
    const a = document.createElement("a");
    a.href = url;
    a.download = `annual-accounts-${input.yearLabel.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.html`;
    a.click();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
