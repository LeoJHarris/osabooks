import type { AssociateDealings, Ir4Inputs } from "./ir4.js";
import type { Cents } from "./money.js";

/**
 * A company's annual accounts to the minimum Inland Revenue sets: the Tax
 * Administration (Financial Statements) Order 2014 (LI 2014/69).
 *
 * Clause 8 asks for a balance sheet and a profit and loss, on double-entry and
 * accrual accounting, with last year's figures beside this year's, a statement
 * of accounting policies, and whether amounts include GST. The schedule adds a
 * reconciliation of profit to taxable income, a tax-based fixed asset
 * schedule, the IR10's amounts, and -- from the 2016 year -- dealings with
 * associated persons that are not companies or are overseas, with the
 * movements in shareholders' equity and current accounts.
 *
 * What is worked out here is what the books cannot simply print: whether the
 * company is exempt, the statement of policies, and the associated-person
 * table. The figures themselves come from the reports and the IR4.
 */

/** Clause 5: small means not in a group, and neither income nor expenditure over $30,000. */
export const SMALL_COMPANY_LIMIT: Cents = 3_000_000;

export interface AccountsExemption {
  exempt: boolean;
  why: string;
}

/**
 * Whether the company is exempt from the minimum requirements for the year.
 *
 * Small (clause 5): not part of a group of companies, and income and
 * expenditure each $30,000 or less. Non-active (clause 6): not required to
 * file a return under section 43A, which these books cannot tell, so it is
 * said rather than decided. An exempt company may still prepare them.
 */
export function accountsExemption(options: { income: Cents; expenditure: Cents; inGroup: boolean }): AccountsExemption {
  const dollars = (c: Cents): string => `$${(c / 100).toLocaleString("en-NZ", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (options.inGroup) {
    return { exempt: false, why: "Part of a group of companies, so not a small company: the minimum requirements apply." };
  }
  if (options.income <= SMALL_COMPANY_LIMIT && options.expenditure <= SMALL_COMPANY_LIMIT) {
    return {
      exempt: true,
      why:
        `Income of ${dollars(options.income)} and expenditure of ${dollars(options.expenditure)} are each $30,000 or less, and it is not in a group: ` +
        "a small company, exempt from the minimum requirements (clause 5). These accounts can still be prepared.",
    };
  }
  const over = [
    options.income > SMALL_COMPANY_LIMIT ? `income of ${dollars(options.income)}` : "",
    options.expenditure > SMALL_COMPANY_LIMIT ? `expenditure of ${dollars(options.expenditure)}` : "",
  ].filter((s) => s !== "");
  const said = over.join(" and ");
  return {
    exempt: false,
    why:
      `${said.charAt(0).toUpperCase()}${said.slice(1)} ${over.length > 1 ? "are each" : "is"} more than $30,000, so the minimum requirements apply ` +
      "(unless the company is non-active under section 43A, or reports under the Companies Act or another enactment's standard).",
  };
}

/** The statement of accounting policies (clause 8(d) and (e)), as paragraphs. */
export function accountingPolicies(options: {
  companyName: string;
  gstRegistered: boolean;
  hasAssets: boolean;
  investmentBoost: boolean;
  changed?: string | undefined;
}): string[] {
  const out = [
    `These are special purpose financial statements of ${options.companyName}, prepared for income tax purposes to the minimum requirements of the Tax Administration (Financial Statements) Order 2014.`,
    "They are prepared on the double-entry method and the accrual basis. Amounts are at tax values where those are consistent with double-entry and accrual accounting, and otherwise at historical cost.",
    options.gstRegistered
      ? "The company is registered for GST. Amounts are shown exclusive of GST, except receivables and payables, which include it."
      : "The company is not registered for GST. Amounts are shown inclusive of GST.",
  ];
  if (options.hasAssets) {
    out.push(
      "Fixed assets are shown at cost less accumulated depreciation. Depreciation is at the rates Inland Revenue sets, diminishing value or straight line as each asset's schedule shows, with full month averaging, and none in the year an asset is disposed of." +
        (options.investmentBoost ? " Investment Boost is claimed as depreciation in the year an eligible asset is first available for use." : ""),
    );
  }
  out.push("Interest and dividends received are shown before resident withholding tax, and dividends before imputation credits, as the tax reconciliation adds them.");
  const changed = options.changed?.trim() ?? "";
  out.push(changed === "" ? "There have been no changes in accounting policies since the previous year's statements." : `Changes in accounting policies: ${changed}`);
  return out;
}

export interface AssociateRow {
  name: string;
  interest: Cents;
  advances: Cents;
  services: Cents;
  rent: Cents;
  intangibles: Cents;
}

/**
 * The associated-person table (schedule clause 2(3)(a)): one row for each
 * person entered, and each shareholder question 40 of the IR4 already names
 * -- their remuneration as services, their loans as advances, where nothing
 * else is entered for them.
 */
export function associateRows(inputs: Pick<Ir4Inputs, "associates" | "shareholders">): AssociateRow[] {
  const names = new Set([...Object.keys(inputs.shareholders ?? {}), ...Object.keys(inputs.associates ?? {})]);
  const rows: AssociateRow[] = [];
  for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
    const typed: AssociateDealings = inputs.associates?.[name] ?? {};
    const q40 = inputs.shareholders?.[name] ?? {};
    const row: AssociateRow = {
      name,
      interest: typed.interest ?? 0,
      advances: typed.advances ?? q40.loans ?? 0,
      services: typed.services ?? q40.remuneration ?? 0,
      rent: typed.rent ?? 0,
      intangibles: typed.intangibles ?? 0,
    };
    if (row.interest || row.advances || row.services || row.rent || row.intangibles) rows.push(row);
  }
  return rows;
}
