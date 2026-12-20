import {
  settledGst,
  categorise,
  expandSplits,
  explained,
  filedDifference,
  gstPeriods,
  gstResolver,
  gstReturn,
  gstReturnFromPosted,
  isGstReturnSummary,
  parseFiledReturn,
  parseGstReturnSummary,
  readXlsx,
  sheetToCsv,
  validateFiledReturn,
} from "@nzosa/core";
import type {
  FiledReturn,
  FrozenLine,
  GstRulesOptions,
  GstReturnResult,
  LedgerEntry,
  OtherPurchase,
  Overrides,
  PostedPart,
  RuleSet,
  Settlement,
  Splits,
  Transaction,
  GstSide,
  GstTreatment,
  VarianceNote,
} from "@nzosa/core";
import { taxWithin } from "@nzosa/core";
import { booksCountry } from "./country.js";

/**
 * The GST reconciliation view.
 *
 * Everything happens in the page: the filed returns are read from the same
 * `.xlsx` files the accounting system exports, the returns are recomputed from
 * the ledger already loaded here, and the two are compared. No upload, no
 * server, which is what lets this run from a free static host.
 */

export interface VarianceInput {
  transactions: readonly Transaction[];
  splits: Splits;
  overrides: Overrides;
  rules: RuleSet | undefined;
  notes: readonly VarianceNote[];
  accounts: readonly string[];
  /**
   * Which lines are on this return, where an entity decides rather than a
   * choice of bank accounts: given a line's bank account and its coding (empty
   * when uncoded). A line coded to the entity is on its return whichever
   * account it went through; an uncoded one, when it is on the entity's own
   * account. When set, it is used in place of `accounts` to choose lines.
   */
  belongsTo?: (account: string, code: string) => boolean;
  /**
   * Principle P8: when set (Persisted-GL books in confirmed-only mode),
   * `computeOurReturns` computes returns directly from frozen `posted` GL
   * entries instead of re-deriving from live rules or settings.
   */
  posted?: PostedPart;
  postedBasis?: "invoice" | "payments";
  includePostedLine?: (line: FrozenLine, entry: LedgerEntry) => boolean;
  /**
   * How the chart of accounts says a code is treated, when nothing else does.
   *
   * Every other report consults this and the return did not, so an account
   * whose treatment came from the chart -- which is where it comes from for
   * anybody who has not hand-set one -- reached the profit and loss correctly
   * treated and reached the GST return as an assumption. The two then differed,
   * and the difference looked like a disagreement with what was filed.
   */
  chartTreatment?: (code: string) => unknown | null;
  /** The side of the return an account is on by its type. */
  sideOf?: (code: string) => "sales" | "purchases" | undefined;
  /**
   * The transfers recorded between your own accounts.
   *
   * The ledger posts a paired transfer as a transfer; the return has to treat
   * it the same way, or a card repayment the books show as a transfer is
   * claimed on the return as a purchase.
   */
  transfers?: Readonly<Record<string, string>>;
  /** Whether a code belongs to an entity not registered for GST. */
  unregistered?: (code: string) => boolean;
  /** Whether a bank account is used only by entities not registered for GST. */
  unregisteredBank?: (account: string) => boolean;
  /** Months in a GST period: 1, 2 (the default) or 6. */
  months?: 1 | 2 | 3 | 6;
  /** Box 9 debit adjustments for a period: the private use of a vehicle. */
  debitAdjustments?: (period: { from: string; to: string }) => number;
  /**
   * The invoice or bill a bank line (or a part of one) settles, and what it
   * is for GST: such a payment is the sale or purchase it pays for.
   */
  settles?: (transactionId: string) => Settlement | undefined;
  /** Bills paid in a period other than through a bank line, for Box 11. */
  otherPurchases?: (period: { from: string; to: string }) => OtherPurchase[];
  /** Sales in a period no bank line shows -- a manual journal's -- for Box 5. */
  otherSales?: (period: { from: string; to: string }) => OtherPurchase[];
  /**
   * On the accruals basis, every invoice, bill, credit note and claim line,
   * dated as issued. Given, the bank lines that settle documents are left
   * out -- their GST is these lines' -- and these are counted instead.
   */
  accrualDocuments?: readonly AccrualDocumentLine[];
  /**
   * Which payments the documents above stand in for, where they are only some
   * documents: on New Zealand's payments basis, a sale over $225,000 is
   * counted when invoiced, and its payments are not counted again. The other
   * payments stay the sales and purchases they pay for. Unset, the documents
   * stand in for every payment that settles one.
   */
  documentSettles?: (transactionId: string) => Settlement | undefined;
  /**
   * One owner's share, as a percentage, where the owners each file for their
   * own share: every line of the return is taken at this share. Unset, the
   * whole return.
   */
  sharePercent?: number;
}

/** One line of an invoice or bill as the return takes it on the accruals basis. */
export interface AccrualDocumentLine {
  transaction: Transaction;
  treatment: GstTreatment;
  side: GstSide;
  /** The account it is coded to, as the books label it. */
  code: string;
}

export interface VarianceRow {
  periodEnd: string;
  filed: number;
  ours: number | null;
  difference: number | null;
  explained: number;
  left: number | null;
  filedReturn: FiledReturn;
  computed: GstReturnResult | undefined;
}

interface RuleFile extends RuleSet {
  gstRules?: GstRulesOptions["rules"];
  codeTreatments?: GstRulesOptions["codeTreatments"];
}

/** Read filed returns from workbooks chosen in the page. */
export async function readFiledReturns(
  files: readonly File[],
): Promise<{ returns: FiledReturn[]; problems: string[] }> {
  const returns: FiledReturn[] = [];
  const problems: string[] = [];

  for (const file of files) {
    try {
      // myIR's return summary: every period on the GST account in one file,
      // as a workbook or saved out as CSV. Its boxes are checked as it is
      // read, so it does not need the validation below.
      const bytes = new Uint8Array(await file.arrayBuffer());
      const isWorkbook = /\.xlsx$/i.test(file.name);
      const workbook = isWorkbook ? await readXlsx(bytes) : null;
      const firstSheet = workbook?.sheets[0];
      const asText =
        workbook === null
          ? new TextDecoder().decode(bytes)
          : firstSheet !== undefined
            ? sheetToCsv(firstSheet)
            : "";
      if (isGstReturnSummary(asText)) {
        const summary = parseGstReturnSummary(asText);
        for (const problem of summary.problems) problems.push(`${file.name}: ${problem.message}`);
        returns.push(...summary.returns);
        continue;
      }
      if (workbook === null) {
        problems.push(`${file.name}: not a GST return workbook or a myIR GST return summary.`);
        continue;
      }
      const parsed = parseFiledReturn(workbook);
      for (const problem of parsed.problems) problems.push(`${file.name}: ${problem.message}`);
      for (const one of parsed.returns) {
        // A return whose own boxes do not add up has been misread. Storing it
        // would put a wrong baseline somewhere nobody looks again.
        const issues = validateFiledReturn(one);
        if (issues.length > 0) {
          for (const issue of issues) problems.push(`${file.name}: ${issue.message}`);
          continue;
        }
        returns.push(one);
      }
    } catch (error) {
      problems.push(`${file.name}: ${(error as Error).message}`);
    }
  }

  returns.sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
  return { returns, problems };
}

/**
 * Recompute our own returns for the periods the filed ones cover.
 *
 * Deliberately the same core calls the command line makes, in the same order,
 * so the two cannot drift apart and quietly compare different things.
 */
/**
 * Whether a bank line is one this return is for: the chosen entity's (by its
 * coding, else its bank account), or on the bank accounts picked. The one
 * rule, so what the return says it leaves out is counted from the same lines
 * it covers: the unconfirmed count once took every entity's (F9).
 */
export function lineInReturnScope(
  input: Pick<VarianceInput, "accounts" | "belongsTo" | "rules" | "overrides">,
  codeFor?: (t: Transaction) => string | null | undefined,
): (t: Transaction) => boolean {
  const belongs = input.belongsTo;
  if (belongs !== undefined) {
    const rules: RuleSet = { ...((input.rules as RuleFile | undefined) ?? {}), overrides: input.overrides };
    const code = codeFor ?? ((t: Transaction) => categorise(t, rules).code);
    return (t) => belongs(t.account, code(t) ?? "");
  }
  if (input.accounts.length === 0) return () => true;
  return (t) => input.accounts.includes(t.account);
}

export function computeOurReturns(input: VarianceInput, from: string, to: string): GstReturnResult[] {
  // Principle P8: on Persisted-GL books (outside unconfirmed preview mode),
  // the boxes come from the frozen `posted` entries, so a rule or setting
  // changed after posting cannot alter a return. The arithmetic is the live
  // return's own (Xero's per-line rounding in New Zealand), and what the
  // ledger cannot know -- lines left out, and lines with no tax point -- is
  // still read from the coding as it stands.
  if (input.posted?.migratedAt !== undefined) {
    const posted = input.posted;
    const live = computeLiveReturns(input, from, to);
    const liveFor = new Map(live.map((r) => [r.period.to, r]));
    const bankLines = new Map(input.transactions.map((t) => [t.id, t]));
    const nz = booksCountry().id === "nz";
    const periods = gstPeriods({ from, to }, { months: input.months ?? 2, anchorMonth: booksCountry().yearEnd.endMonth });
    const basis = input.postedBasis ?? (input.accrualDocuments !== undefined ? "invoice" : "payments");
    return periods.map((period) => {
      const result = gstReturnFromPosted(posted, period, {
        basis,
        rounding: nz ? "per-line" : "form",
        refundsAsAdjustments: nz,
        ...(input.sharePercent !== undefined ? { sharePercent: input.sharePercent } : {}),
        adjustments: Math.round(((input.debitAdjustments?.(period) ?? 0) * (input.sharePercent ?? 100)) / 100),
        ...(input.includePostedLine !== undefined ? { includeLine: input.includePostedLine } : {}),
        bankLine: (id) => bankLines.get(id),
      });
      const same = liveFor.get(period.to);
      return same === undefined ? result : { ...result, excluded: same.excluded, missingTaxPoint: same.missingTaxPoint };
    });
  }
  return computeLiveReturns(input, from, to);
}

/** The returns worked out from the coding as it stands: the books' own rules, settings and documents. */
function computeLiveReturns(input: VarianceInput, from: string, to: string): GstReturnResult[] {
  const split = expandSplits(input.transactions, input.splits, input.overrides);
  const documents = input.accrualDocuments;
  const settles = input.settles;
  // On the payments basis a payment settling an invoice is the sale or
  // purchase it pays for. On the accruals basis the document itself is, on
  // the day it was issued, and the payment only clears what is owed.
  // The payments the documents stand in for are left out; the rest, where
  // only some documents are counted, are the sales and purchases they pay.
  const replaced = documents === undefined ? undefined : (input.documentSettles ?? settles);
  const kept = replaced ? split.transactions.filter((t) => replaced(t.id) === undefined) : split.transactions;
  const paying = documents === undefined || input.documentSettles !== undefined ? settles : undefined;
  const paid = paying ? settledGst(kept, split.overrides, paying) : { transactions: kept, overrides: split.overrides };
  const expanded =
    documents !== undefined
      ? {
          transactions: paid.transactions,
          overrides: {
            ...paid.overrides,
            ...Object.fromEntries(
              documents.map((d) => [
                d.transaction.id,
                { confirmed: true, code: d.code, treatment: d.treatment, side: d.side, note: `document ${d.transaction.reference}` },
              ]),
            ),
          } as typeof split.overrides,
        }
      : paid;
  const ruleFile = input.rules as RuleFile | undefined;
  const codingRules: RuleSet = { ...(ruleFile ?? {}), overrides: expanded.overrides };
  // Each line's code, worked out once: choosing the lines and resolving their
  // GST both ask, and every rule is tried each time.
  const codes = new Map<Transaction, ReturnType<typeof categorise>["code"]>();
  const codeFor = (t: Transaction): ReturnType<typeof categorise>["code"] => {
    if (!codes.has(t)) codes.set(t, categorise(t, codingRules).code);
    return codes.get(t) ?? null;
  };

  const inScope = lineInReturnScope(input, codeFor);
  const selected = [
    ...expanded.transactions.filter(inScope),
    // Chosen by entity when they were made, not by bank account: a document
    // goes through no bank account.
    ...(documents ?? []).map((d) => d.transaction),
  ];

  const resolve = gstResolver({
    ownAccounts: new Set(
      input.accounts.length > 0 ? input.accounts : input.transactions.map((t) => t.account),
    ),
    relatedAccounts: new Set(input.transactions.map((t) => t.account)),
    ...(ruleFile?.gstRules ? { rules: ruleFile.gstRules } : {}),
    ...(ruleFile?.codeTreatments ? { codeTreatments: ruleFile.codeTreatments } : {}),
    ...(input.chartTreatment ? { chartTreatment: input.chartTreatment as never } : {}),
    ...(input.sideOf ? { sideOf: input.sideOf } : {}),
    codeOf: (t) => codeFor(t),
    overrides: expanded.overrides,
    ...(input.transfers ? { transfers: input.transfers } : {}),
    ...(input.unregistered ? { unregistered: input.unregistered } : {}),
    ...(input.unregisteredBank ? { unregisteredBank: input.unregisteredBank } : {}),
  });

  // Every cycle for a 31 March balance date ends in March: monthly, the
  // odd months, or September and March.
  return gstPeriods({ from, to }, { months: input.months ?? 2, anchorMonth: booksCountry().yearEnd.endMonth }).map((period) =>
    gstReturn(selected, period, {
      resolve,
      claimIn: (t) => expanded.overrides[t.id]?.claimIn ?? null,
      basis: "payments",
      // New Zealand's returns match Xero's, which rounds each line's GST and
      // works Box 5 back from it. Elsewhere the form's way: the totals, so an
      // Australian BAS's G1 is the sales as they were, not a cent off them.
      rounding: booksCountry().id === "nz" ? "per-line" : "form",
      // The GST101A has no sign on Boxes 5 and 11: a period's net refunds are
      // adjustments there, and only there (a BAS and a Korean return read
      // these boxes their own way).
      refundsAsAdjustments: booksCountry().id === "nz",
      ...(input.sharePercent !== undefined ? { sharePercent: input.sharePercent } : {}),
      // The lines are shared out by the return itself; an adjustment is a
      // figure of the whole, so the share is taken of it here.
      adjustments: Math.round(((input.debitAdjustments?.(period) ?? 0) * (input.sharePercent ?? 100)) / 100),
      otherPurchases: input.otherPurchases?.(period) ?? [],
      otherSales: input.otherSales?.(period) ?? [],
    }),
  ).map((result) =>
    // Worked from the documents on the day they were issued: the invoice
    // basis, whatever the dating option above says.
    documents !== undefined ? { ...result, basis: "invoice" as const } : result,
  );
}

/** Line up filed returns against ours. */
export function buildRows(
  filed: readonly FiledReturn[],
  input: VarianceInput,
): VarianceRow[] {
  if (filed.length === 0) return [];

  const first = filed[0];
  const last = filed[filed.length - 1];
  if (!first || !last) return [];

  const ours = new Map(
    computeOurReturns(input, first.periodStart ?? first.periodEnd, last.periodEnd).map((r) => [
      r.period.to,
      r,
    ]),
  );

  return filed.map((one) => {
    const computed = ours.get(one.periodEnd);
    // Box 8 less Box 12 on both sides. Box 15 also carries Boxes 9 and 13,
    // which hold late claims and year-end corrections that a bank-derived
    // ledger cannot contain -- comparing against it would report those as ours.
    // A return filed from these books adds back the net refunds it moved into
    // Boxes 9 and 13, which it knows (filedDifference).
    const compared = computed ? filedDifference(one, computed) : null;
    const difference = compared === null ? null : compared.difference;
    const accounted = explained(input.notes, one.periodEnd);
    return {
      periodEnd: one.periodEnd,
      filed: compared?.filed ?? one.trading ?? one.core,
      ours: compared === null ? null : compared.ours,
      difference,
      explained: accounted,
      left: difference === null ? null : difference - accounted,
      filedReturn: one,
      computed,
    };
  });
}

export interface DetailLine {
  date: string;
  amount: number;
  who: string;
  what: string;
}

export interface Detail {
  matched: number;
  /** Bank lines that match two or three of the filed lines added together. */
  grouped: number;
  onlyFiled: DetailLine[];
  onlyOurs: DetailLine[];
  filedGst: number;
  ourGst: number;
}

const gstOf = (lines: readonly { amount: number }[]): number =>
  lines.reduce((sum, line) => sum + taxWithin(line.amount), 0);

/** The lines behind one period, matched up. */
export function detailFor(row: VarianceRow): Detail | null {
  if (!row.computed) return null;

  const ourLines: DetailLine[] = row.computed.lines
    // Import GST is already a tax figure bound for Box 13, not a rated line.
    .filter((line) => line.classification.side !== "imports")
    .map((line) => {
      return {
        date: line.transaction.date,
        amount: line.amount,
        who: line.transaction.otherParty,
        what: line.transaction.particulars || line.transaction.reference || "",
      };
    });

  const filedLines: DetailLine[] = row.filedReturn.lines
    // Late claims sit in Boxes 9 and 13, so they are no part of this comparison.
    .filter((line) => !line.lateClaim && (/^15%/.test(line.taxRate) || /^15%/.test(line.section)))
    .map((line) => ({
      date: line.date,
      amount: line.gross,
      who: line.contact,
      what: line.description,
    }));

  // Amount alone cannot pair these: a period with three receipts of 800.00
  // would match them arbitrarily and report two as differences. Nearest date
  // wins, within three weeks.
  const available = [...filedLines];
  const onlyOurs: DetailLine[] = [];
  let matched = 0;

  for (const line of [...ourLines].sort((a, b) => a.date.localeCompare(b.date))) {
    let best = -1;
    let bestGap = Number.POSITIVE_INFINITY;
    for (let i = 0; i < available.length; i += 1) {
      const candidate = available[i];
      if (!candidate || candidate.amount !== line.amount) continue;
      const gap = Math.abs(Date.parse(candidate.date) - Date.parse(line.date)) / 86_400_000;
      if (gap < bestGap) {
        best = i;
        bestGap = gap;
      }
    }
    if (best >= 0 && bestGap <= 21) {
      available.splice(best, 1);
      matched += 1;
    } else {
      onlyOurs.push(line);
    }
  }

  // A payment the other system divided between invoices is one line in the
  // bank and two or three in the return: a receipt of 890.00 against lines of
  // 800.00 and 90.00. Paired by amount alone they read as differences on both
  // sides, though the GST agrees, and on real books they were most of what the
  // detail listed. So what is left on our side is tried against two or three
  // filed lines within a week that add up to it exactly -- nearest dates first.
  const near = (a: string, b: string): number => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
  let grouped = 0;
  const unmatchedOurs: DetailLine[] = [];
  for (const line of onlyOurs) {
    const pool = available
      .map((candidate, index) => ({ candidate, index }))
      .filter(({ candidate }) => near(candidate.date, line.date) <= 7);
    let best: { indices: number[]; gap: number } | null = null;
    const consider = (picked: { candidate: DetailLine; index: number }[]): void => {
      if (picked.reduce((sum, p) => sum + p.candidate.amount, 0) !== line.amount) return;
      const gap = picked.reduce((sum, p) => sum + near(p.candidate.date, line.date), 0);
      if (best === null || gap < best.gap) best = { indices: picked.map((p) => p.index), gap };
    };
    for (let i = 0; i < pool.length; i += 1) {
      for (let j = i + 1; j < pool.length; j += 1) {
        const a = pool[i];
        const b = pool[j];
        if (a === undefined || b === undefined) continue;
        consider([a, b]);
        for (let k = j + 1; k < pool.length; k += 1) {
          const c = pool[k];
          if (c !== undefined) consider([a, b, c]);
        }
      }
    }
    const chosen = best as { indices: number[]; gap: number } | null;
    if (chosen === null) {
      unmatchedOurs.push(line);
      continue;
    }
    for (const index of [...chosen.indices].sort((x, y) => y - x)) available.splice(index, 1);
    grouped += 1;
  }

  return {
    matched,
    grouped,
    onlyFiled: available,
    onlyOurs: unmatchedOurs,
    filedGst: gstOf(filedLines),
    ourGst: gstOf(ourLines),
  };
}

