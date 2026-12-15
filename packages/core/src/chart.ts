import { ACCOUNT_CODE } from "./account-code.js";
import { canonicalType } from "./account-types.js";
import { findHeaderRow, parseCsvRecords, spreadsheetCell } from "./csv.js";
import { ColumnReader } from "./importers/shared.js";
import type { GstSide, GstTreatment } from "./gst.js";

/**
 * The chart of accounts.
 *
 * Without one, an account code is whatever string a rule happened to use, and
 * the same account appears under several spellings -- `200` and `200 - Sales`,
 * `506 - Stripe Fees` and `506 Stripe Fees`. Nothing that groups or compares by
 * account can be trusted until they resolve to one thing.
 *
 * The chart also carries a default tax treatment per account, which is the same
 * information our rules have been maintaining by hand.
 */

/**
 * Structured sub-classification for accounts whose behaviour in Cash Flow,
 * Fixed Assets, or Tax depends on more than their top-level account type.
 *
 * Every account is given one and a person confirms it: `standard` says
 * "nothing special", so an account with none is one nobody has decided yet,
 * not an ordinary one. Reports read only what was confirmed, never the
 * account's name (P4); names only make the suggestion a person confirms.
 */
export type AccountDetailType =
  | "standard"
  | "accumulated_depreciation"
  | "depreciation_expense"
  | "non_deductible_expense"
  | "loan_payable"
  | "loan_receivable"
  | "shareholder_current"
  | "owner_drawings"
  | "owner_capital"
  | "gst_control"
  | "transfers_in_transit";

export const ACCOUNT_DETAIL_TYPES: readonly AccountDetailType[] = [
  "standard",
  "accumulated_depreciation",
  "depreciation_expense",
  "non_deductible_expense",
  "loan_payable",
  "loan_receivable",
  "shareholder_current",
  "owner_drawings",
  "owner_capital",
  "gst_control",
  "transfers_in_transit",
] as const;

export function parseAccountDetailType(raw: string): AccountDetailType | undefined {
  const norm = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return (ACCOUNT_DETAIL_TYPES as readonly string[]).includes(norm)
    ? (norm as AccountDetailType)
    : undefined;
}

/** The sub-types an account of this type can have, "Standard" first. */
export function detailTypesForAccountType(
  type: string,
): readonly { value: AccountDetailType; label: string }[] {
  return [{ value: "standard", label: "Standard" }, ...specialDetailTypes(type)];
}

/** A sub-type's words, for a picker or History. */
export function detailTypeLabel(detailType: AccountDetailType): string {
  if (detailType === "standard") return "Standard";
  for (const type of ["Fixed Asset", "Current Asset", "Current Liability", "Equity", "Expense"]) {
    const found = specialDetailTypes(type).find((c) => c.value === detailType);
    if (found) return found.label;
  }
  return detailType.replace(/_/g, " ");
}

/**
 * The sub-type to suggest for an account: by its standard Xero code first,
 * then by what its name says, and Standard otherwise. Only ever a suggestion
 * for a person to confirm or change; nothing reads it as the answer.
 */
export function suggestDetailType(account: Pick<Account, "code" | "name" | "type">): AccountDetailType {
  const allowed = new Set(specialDetailTypes(account.type).map((c) => c.value));
  const ok = (d: AccountDetailType): AccountDetailType | undefined => (allowed.has(d) ? d : undefined);
  const byCode = defaultDetailTypeForCode(account.code, account.type);
  if (byCode !== undefined && allowed.has(byCode)) return byCode;
  const n = account.name.toLowerCase();
  const byName =
    (/accumulated\s+(depreciation|amorti[sz]ation)|accum\.?\s*dep|depreciation\s+provision/.test(n) ? ok("accumulated_depreciation") : undefined) ??
    (/depreciation|amorti[sz]ation/.test(n) ? ok("depreciation_expense") : undefined) ??
    (/in transit|clearing/.test(n) || account.code.trim() === "899" ? ok("transfers_in_transit") : undefined) ??
    (/\bgst\b|sales tax|\bvat\b/.test(n) ? ok("gst_control") : undefined) ??
    (/\bloan to\b|advance to/.test(n) ? ok("loan_receivable") : undefined) ??
    (/\bloans?\b|mortgage|borrow|hire purchase|finance lease/.test(n) ? ok("loan_payable") : undefined) ??
    (/shareholder|current account/.test(n) ? ok("shareholder_current") : undefined) ??
    (/drawings|dividends? paid/.test(n) ? ok("owner_drawings") : undefined) ??
    (/funds introduced|capital/.test(n) ? ok("owner_capital") : undefined) ??
    (/entertainment|non-?deductible|fines|penalt/.test(n) ? ok("non_deductible_expense") : undefined);
  return byName ?? "standard";
}

/** Accounts whose sub-type nobody has confirmed yet: the ones to ask about. */
export function accountsNeedingDetailType(chart: readonly Account[]): Account[] {
  return chart.filter((a) => a.detailType === undefined && a.inactive !== true);
}

/** Charts this app ships: every account's sub-type is settled, so a blank is Standard. */
export function withStandardDetailTypes(accounts: Account[]): Account[] {
  return accounts.map((a) => (a.detailType === undefined ? { ...a, detailType: "standard" as const } : a));
}

function specialDetailTypes(type: string): readonly { value: AccountDetailType; label: string }[] {
  const canon = canonicalType(type);
  if (canon === "fixed asset" || canon === "non-current asset") {
    return [
      { value: "accumulated_depreciation", label: "Accumulated depreciation" },
      { value: "loan_receivable", label: "Loan receivable" },
    ];
  }
  if (canon === "current asset") {
    return [
      { value: "loan_receivable", label: "Loan receivable" },
      { value: "transfers_in_transit", label: "Transfers in transit" },
    ];
  }
  if (canon === "current liability" || canon === "liability") {
    return [
      { value: "loan_payable", label: "Loan / finance lease" },
      { value: "shareholder_current", label: "Shareholder current account" },
      { value: "gst_control", label: "GST / sales tax control" },
    ];
  }
  if (canon === "non-current liability" || canon === "term liability") {
    return [
      { value: "loan_payable", label: "Loan / finance lease" },
      { value: "shareholder_current", label: "Shareholder current account" },
    ];
  }
  if (canon === "gst") {
    return [{ value: "gst_control", label: "GST / sales tax control" }];
  }
  if (canon === "equity") {
    return [
      { value: "owner_drawings", label: "Owner drawings" },
      { value: "owner_capital", label: "Funds introduced / capital" },
      { value: "shareholder_current", label: "Shareholder current account" },
    ];
  }
  if (canon === "expense" || canon === "expenses" || canon === "overhead" || canon === "overheads" || canon === "depreciation") {
    return [
      { value: "depreciation_expense", label: "Depreciation" },
      { value: "non_deductible_expense", label: "Non-deductible" },
    ];
  }
  return [];
}

export interface Account {
  /** Chart code, e.g. `200`. Bank accounts in Xero's export have none. */
  code: string;
  name: string;
  /** The account type, e.g. `Revenue`, `Overhead`, `Current Liability`. */
  type: string;
  /** Optional structured sub-type (overrides name heuristics in Cash Flow, Fixed Assets, and Tax). */
  detailType?: AccountDetailType;
  /** Tax code as the source names it, e.g. `15% GST on Income`. */
  taxCode: string;
  description: string;
  /**
   * Which entity this account belongs to.
   *
   * Xero has no such column, so it is only present in a file this app wrote.
   * Reading it back is what makes the chart the place entity assignments live,
   * rather than a browser database nobody can back up or diff.
   */
  entity?: string;
  /**
   * The GST treatment this app applies to anything coded here, in the wording
   * the app itself uses: `standard`, `out-of-scope`, `imports`, or a
   * percentage such as `standard 50%` for a half-deductible account.
   */
  gstTreatment?: string;
  /** Owners of this account's entity, e.g. `Ana 50%; Tom 50%`. */
  entityOwners?: string;
  /** What kind of income the entity produces: residential, commercial, business. */
  entityKind?: string;
  /** Explicit IR10/Balance Sheet shareholder current account flag (overrides regex heuristic when set). */
  shareholderCurrentAccount?: boolean;
  /**
   * For a bank account: which account in this ledger it is.
   *
   * The same real account has two names and neither system knows the other's.
   * A chart calls it "Platinum Credit Card used for Business Transactions";
   * the bank feed calls it by the id it issues. Import the chart and then the
   * transactions and both appear, so one card is two accounts -- one with a
   * name and no money, one with money and no name -- and no amount of matching
   * on words can safely join them, because to a computer that name and "BNZ
   * Advantage Visa Platinum" have nothing in common.
   *
   * So it is said once, by the person who knows, and kept with the chart where
   * the rest of the setup lives. Empty means not yet said; `none` means said
   * and the answer is that this ledger holds no money in it.
   */
  ledgerAccount?: string;
  /**
   * Kept for what is already in it, and offered for nothing new: left out of
   * the account pickers. Reports show it as before.
   */
  inactive?: boolean;
  /**
   * The code of the account this one is a sub-account of: shown under it,
   * with a total for the two, in the chart and the reports. One level only.
   */
  parent?: string;
}

export interface ChartImportResult {
  accounts: Account[];
  problems: { message: string; line: number }[];
}

const REQUIRED = ["*Code", "*Name", "*Type"];

/**
 * Default sub-type for standard NZ Xero account codes when importing a chart
 * that has no explicit "Detail Type" column. Matches strictly by code AND
 * top-level account type — never by account-name keywords.
 */
export function defaultDetailTypeForCode(code: string, type: string): AccountDetailType | undefined {
  const c = code.trim();
  if (c === "") return undefined;
  const canon = canonicalType(type);
  if (canon === "expense" || canon === "overhead" || canon === "direct costs" || canon === "depreciation") {
    if (c === "416") return "depreciation_expense";
    if (c === "424") return "non_deductible_expense";
  }
  if (canon === "fixed asset" || canon === "non-current asset") {
    if (c === "711" || c === "721" || c === "731" || c === "741" || c === "751" || c === "761") {
      return "accumulated_depreciation";
    }
  }
  if (canon === "current liability" || canon === "liability" || canon === "non-current liability" || canon === "term liability") {
    if (c === "820") return "gst_control";
    if (c === "900") return "loan_payable";
    if (c === "910") return "shareholder_current";
  }
  if (canon === "equity") {
    if (c === "970") return "owner_capital";
    if (c === "980") return "owner_drawings";
    if (c === "910") return "shareholder_current";
  }
  return undefined;
}

/** Read a Xero chart-of-accounts export. */
export function parseChartOfAccounts(text: string): ChartImportResult {
  const records = parseCsvRecords(text);
  const header = findHeaderRow(records, REQUIRED);

  if (!header) {
    return {
      accounts: [],
      problems: [{ message: "Not a chart of accounts: required columns missing.", line: 0 }],
    };
  }

  const reader = new ColumnReader(header.columns);
  // Asked through the reader, which spells headers its own way: the raw
  // "detail type" never matched, so every chart was read as having none.
  const hasDetailColumn = reader.has("Detail Type");
  const accounts: Account[] = [];
  const problems: { message: string; line: number }[] = [];
  const seen = new Set<string>();

  for (let i = header.index + 1; i < records.length; i += 1) {
    const record = records[i];
    if (!record) continue;

    const cells = reader.at(record.fields);
    const name = cells.get("*Name");
    if (name === "") continue;

    const code = cells.get("*Code");
    if (code !== "" && seen.has(code)) {
      problems.push({ message: `duplicate account code ${code}`, line: record.line });
    }
    if (code !== "") seen.add(code);

    // Our own columns, absent from a Xero export and present in one this app
    // wrote. Absent is not the same as empty: an empty cell in a file that has
    // the column means "deliberately unassigned".
    const entity = cells.get("Entity");
    const gstTreatment = cells.get("GST Treatment");
    const entityOwners = cells.get("Entity Owners");
    const entityKind = cells.get("Entity Kind");
    const ledgerAccount = cells.get("Ledger Account");
    const parent = cells.get("Parent");
    const inactive = cells.get("Inactive");
    // Xero exports its payroll clearing account ("Wage Payables") with no
    // type at all; a payable is a current liability.
    const given = cells.get("*Type");
    const type = given === "" && /payables?\b/i.test(name) ? "Current Liability" : given;
    // Only as the file says: a Xero export has no sub-types, and the ones its
    // codes suggest are offered for a person to confirm (suggestDetailType),
    // not filled in here unseen.
    const detailType = hasDetailColumn ? parseAccountDetailType(cells.get("Detail Type")) : undefined;
    accounts.push({
      code,
      name,
      type,
      ...(detailType !== undefined ? { detailType } : {}),
      taxCode: cells.get("*Tax Code"),
      description: cells.get("Description"),
      ...(entity !== "" ? { entity } : {}),
      ...(gstTreatment !== "" ? { gstTreatment } : {}),
      ...(entityOwners !== "" ? { entityOwners } : {}),
      ...(entityKind !== "" ? { entityKind } : {}),
      ...(ledgerAccount !== "" ? { ledgerAccount } : {}),
      ...(parent !== "" && parent !== code ? { parent } : {}),
      ...(/^(yes|true|1)$/i.test(inactive) ? { inactive: true } : {}),
    });
  }

  return { accounts, problems };
}

/**
 * Resolve one of our free-text codes to a chart account.
 *
 * Three ways, in order of how much they can be trusted:
 *
 *  1. a chart code appearing anywhere in the string -- the workbook writes
 *     `NB Sales - 200` with the code at the end, while rules write `200 - Sales`
 *     with it at the front, and both mean account 200;
 *  2. an exact account name;
 *  3. a name ignoring case, spacing and punctuation.
 *
 * Returns null rather than guessing. A code belonging to a different entity --
 * `Totara Place Rates`, `Home Loan ANZ 1001 Interest` -- genuinely has no place in
 * this chart, and inventing a match for it would be worse than saying so.
 */
export function resolveAccount(text: string, accounts: readonly Account[]): Account | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;

  const byCode = new Map(accounts.filter((a) => a.code !== "").map((a) => [a.code, a]));
  // A suffixed code first and whole: `420MS` is not the account at 420.
  for (const digits of trimmed.match(new RegExp(ACCOUNT_CODE, "g")) ?? []) {
    const hit = byCode.get(digits);
    if (hit) return hit;
  }

  const exact = accounts.find((a) => a.name === trimmed);
  if (exact) return exact;

  const flatten = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  const flat = flatten(trimmed);
  const loose = accounts.filter((a) => flatten(a.name) === flat);
  // Only when unambiguous: two accounts flattening to the same name is a
  // question for a person, not something to resolve by picking the first.
  return loose.length === 1 ? (loose[0] ?? null) : null;
}

/**
 * The GST treatment an account implies, from its tax code.
 *
 * A default, not a rule: the account says what is normally true, and a
 * transaction's own coding or an override still wins.
 *
 * Order matters. "Zero Rated Income" and "GST on Imports" both contain a word
 * the standard-rated tests look for, so the specific treatments are checked
 * first and the plain income/expense codes are what is left.
 */
export function accountTreatment(
  account: Account,
): { treatment: GstTreatment; side?: GstSide } | null {
  const code = account.taxCode.toLowerCase();
  if (code === "") return null;

  // GST charged at the border is the tax itself rather than a tax-inclusive
  // cost, and is claimed through Box 13.
  if (code.includes("import")) return { treatment: "standard", side: "imports" };

  if (code.includes("exempt")) return { treatment: "exempt", side: "none" };
  if (code.includes("no gst")) return { treatment: "out-of-scope", side: "none" };
  // The same said in other words, as a chart typed in or brought from another
  // program says it. Unread, each was taken as standard-rated and claimed GST.
  if (/out of scope|outside (the )?scope|not reportable|non-?reportable|non-?taxable|not taxable|\bno tax\b/.test(code)) {
    return { treatment: "out-of-scope", side: "none" };
  }
  // MYOB's tax codes, for a chart that carries them as they are. Not "E" or
  // "EXP": somebody's own code for expenses reads the same, and taken as
  // exempt or an export it would claim no GST. Those are named instead, as
  // codes nothing reads (`unreadTaxCodesIn`).
  const bare = code.trim();
  if (bare === "n-t" || bare === "nt") return { treatment: "out-of-scope", side: "none" };
  if (bare === "exe" || bare === "its" || bare === "inp") return { treatment: "exempt", side: "none" };
  if (bare === "z" || bare === "fre") return { treatment: "zero-rated" };
  if (bare === "cap") return { treatment: "standard", side: "purchases" };
  // Other countries' words for the same things. Australia (Xero's codes):
  // input taxed is exempt, GST free is zero-rated, BAS excluded is outside the
  // return. South Korea: no VAT is outside it. None of these words is in a New
  // Zealand code, so New Zealand's charts read exactly as before.
  if (code.includes("input taxed")) return { treatment: "exempt", side: "none" };
  if (code.includes("bas excluded") || code.includes("no vat") || code.includes("no sales tax")) {
    return { treatment: "out-of-scope", side: "none" };
  }
  if (code.includes("gst free") || code.includes("vat free")) return { treatment: "zero-rated" };
  // "GST on Capital": a capital purchase with GST in it (G10 on the BAS).
  if (code.includes("capital")) return { treatment: "standard", side: "purchases" };

  // Side is left open on zero-rated: exports are sales and a zero-rated
  // purchase is a purchase, and the sign of the transaction says which without
  // having to guess from the account.
  if (code.includes("zero")) return { treatment: "zero-rated" };

  if (code.includes("income")) return { treatment: "standard", side: "sales" };
  if (code.includes("expense")) return { treatment: "standard", side: "purchases" };
  return null;
}

/**
 * Tax codes in a chart that say nothing `accountTreatment` can read and do not
 * look like a standard rate either ("GST", "15%", "Standard"), each once, as
 * the chart writes them. An account with one is taken as standard-rated, so
 * they are named when the chart comes in rather than assumed in silence.
 */
export function unreadTaxCodesIn(chart: readonly Account[]): string[] {
  const out = new Map<string, string>();
  for (const account of chart) {
    const code = account.taxCode.trim();
    if (code === "" || accountTreatment(account) !== null) continue;
    if (/\b(gst|vat|tax|standard|taxable)\b|\d+(\.\d+)?\s*%|^s$/i.test(code)) continue;
    if (!out.has(code.toLowerCase())) out.set(code.toLowerCase(), code);
  }
  return [...out.values()];
}

/** Columns a Xero import expects, in the order it expects them. */
const XERO_COLUMNS = [
  "*Code",
  "*Name",
  "*Type",
  "*Tax Code",
  "Description",
  "Dashboard",
  "Expense Claims",
  "Enable Payments",
] as const;

/** Our own columns, appended so the file still imports into Xero unchanged. */
const OUR_COLUMNS = [
  "Entity",
  "GST Treatment",
  "Entity Owners",
  "Entity Kind",
  "Ledger Account",
  "Parent",
  "Inactive",
  "Detail Type",
] as const;

/** A cell kept as text where it starts like a formula: see `spreadsheetCell`. */
const csvCell = spreadsheetCell;

/**
 * Write a chart of accounts back out.
 *
 * Deliberately the same shape Xero exports, with our two columns on the end
 * rather than woven in: a spreadsheet or Xero itself reads the file either
 * way, and a column it does not know about is ignored rather than fatal. That
 * keeps one file as the source of truth for what the accounts are, which
 * entity each belongs to, and how each is treated for GST -- instead of the
 * last two living only in a browser database.
 */
export function formatChartOfAccounts(accounts: readonly Account[]): string {
  const lines = [[...XERO_COLUMNS, ...OUR_COLUMNS].join(",")];

  for (const account of accounts) {
    lines.push(
      [
        account.code,
        account.name,
        account.type,
        account.taxCode,
        account.description,
        "",
        "",
        "",
        account.entity ?? "",
        account.gstTreatment ?? "",
        account.entityOwners ?? "",
        account.entityKind ?? "",
        account.ledgerAccount ?? "",
        account.parent ?? "",
        account.inactive === true ? "yes" : "",
        account.detailType ?? "",
      ]
        .map(csvCell)
        .join(","),
    );
  }

  return `${lines.join("\r\n")}\r\n`;
}
