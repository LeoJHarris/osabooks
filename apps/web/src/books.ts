import { isCostOfSalesType, canonicalType, invoiceTaxShares, isProfitAndLossType, matchPayoutTransfers } from "@nzosa/core";
import { newStockShortfalls, stockShortfalls } from "@nzosa/core";
import { provisionalDueDates } from "@nzosa/core";
import { redraw, showPage } from "./app.js";
import { filedByPeriod, filedKey, filedReturnIsFor, reportsNetOfGst, sameFiler, type ReturnsOf,
  betweenEntityJournals,
  lineOwners,
  isSeparatePerson,
  isShareholderCurrentAccount,
  shareholderSchedule,
  splitByShareholding,
  bankOwner as coreBankOwner,
  betweenAccountPlan,
  suggestSuffix,
  splitPartId,
  withoutStaleTreatments,
  expenseClaimsFromJournals,
  localToday,
  localStamp,
  documentKey,
  documentNumberOf,
  namesInvoice,
  historicalAccountIn,
  owingAtStart,
  openingDocumentJournals,
} from "@nzosa/core";
import type { CarriesGst, OpeningFromDocuments, PostLedgerOptions } from "@nzosa/core";
import type { DocumentKey } from "@nzosa/core";
import type { StockAdjustment } from "@nzosa/core";
import { appendEvent, makeEvent } from "./events.js";
import type { EventKind } from "./events.js";
import { knownCodes, suggest, transferCandidates } from "./reconcile.js";
import type { Suggestion } from "./reconcile.js";
import { describeRules } from "./rules-ui.js";
import { setOptionDescriber } from "./combobox.js";
import type { OptionInfo } from "./combobox.js";
import { buildRows } from "./variance.js";
import type { AccrualDocumentLine, VarianceInput } from "./variance.js";
import type { RuleFileShape } from "./rules-ui.js";
import { caches, state } from "./state.js";
import { aiSuggestionFor } from "./ai.js";
import { clearStore, emptyLedger, partChanged, save, saveEvents, savePart, saveRules } from "./store.js";
import { takeLockedMove } from "./locked-changes.js";
import { currentSession } from "./cloud.js";
import { accountingDocument, accountingLines, accountingSplitParts, exchangeAccounts, fxRates, paymentInDocumentCurrency } from "./fx-books.js";
import { activeEntries, documentRevaluationJournals, entriesForSource, isForeign, PostedLedgerError, postedPartToJournals, realisedFxJournals, revaluationJournals, relabelOpeningBalances } from "@nzosa/core";
import type { PostedWatermarks } from "@nzosa/core";
import type { DocumentPayment } from "@nzosa/core";
import type { StoredLedger } from "./store.js";
import { LockedChange, MissingRateChange, resetLockBaseline } from "./lock.js";
import { canonicalSourceRef, isPersistedGl, syncSourceToPosted } from "./posted-gl.js";
import { applyModules } from "./modules.js";
import { chosenStartDate } from "./migrate/onboarding-state.js";
import {
  agentStatementJournal,
  agentStatementProblems,
  assertFxRatesPresent,
  DEFAULT_ENTITY_NAME,
  chartTreatments,
  codingCounts,
  codingEngine,
  depreciationJournals as coreDepreciationJournals,
  bestAccountMatch,
  disposalJournals as coreDisposalJournals,
  disposalAccountsNeeded as coreDisposalAccountsNeeded,
  codeEnding,
  proceedsFromDisposalJournals,
  decodeText,
  invoiceBalancesFor,
  payrollJournal,
  auPayRunJournal,
  payrollRegisterJournal,
  usPayRunAsPayday,
  postLedger,
  prepaymentAdjustments,
  readXlsx,
  readXls,
  isXls,
  vehicleAdjustment,
  emptyTripLog,
  incomeYearOf,
  tripClaims,
  tripJournals,
  sheetToCsv,
  dedupe,
  defaultEntityModel,
  accountEntityKey,
  isGstControlCode,
  emptyEntityModel,
  formatAmount,
  labelForChartAccount,
  splitAccountLabel,
  directionCaution,
  rateForTreatment,
  gstSideForType,
  invoiceAssignments as coreInvoiceAssignments,
  uncodedParts,
  documentsInPlay,
  isPosted,
  isCreditNote as isCreditDocument,
  isTrackedItem,
  trackStock,
  outsidePurchases,
  outsideSales,
  depositGstReturned,
  journalGstFor,
  accountTreatment as accountTreatmentOfCode,
  isPosted as documentIsPosted,
  canonicalCodeFor as canonicalCodeForNumber,
  mapToOurVocabulary as coreMapToOurVocabulary,
  sameEntityBanks as coreSameEntityBanks,
  firstOpenDay,
} from "@nzosa/core";
import type {
  FiledReturn,
  ShareholderSchedule,
  ShareholderShare,
  Account,
  Cents,
  ManualJournal,
  CodingCounts,
  CodingEngine,
  DatedPayment,
  Entity,
  OpeningBalances,
  EntityModel,
  Invoice,
  IsoDate,
  InvoiceBalance,
  OtherPurchase,
  Settlement,
  PayrollAccounts,
  PostedJournal,
  PostedLine,
  RuleSet,
  Transaction,
  VehicleAdjustment,
  VehicleUse,
  TripAccounts,
  TripClaim,
  BetweenAccount,
  PlannedBetweenAccount,
  LineChoice,
  TransactionOverride,
  GstTreatment,
  GstSide,
} from "@nzosa/core";
import { taxYearEnd, taxYearOf, taxYearStart, depreciationRules } from "./tax-year.js";
import { booksCountry, booksCurrency, booksLocale, moneyPlaces } from "./country.js";
import { tellOnPage } from "./ui.js";

/**
 * What every page asks of the books, and what changes them.
 *
 * These are the questions no single page owns. Which accounts the bank
 * statements mention, which lines are still waiting to be coded, which
 * payments settle which invoices -- the coding queue asks, the reports ask,
 * the entity screen asks, and all three have to get the same answer or the
 * page beside you disagrees with the one in front of you.
 *
 * None of it is the accounting. The rules that decide what a transfer is, or
 * which payment clears which invoice, are in core where they are tested
 * against figures. What is here is the binding between those rules and the
 * state this app happens to be holding: the arguments, the caches keyed on
 * the ledger they were derived from, and the save that tells a page it is
 * now out of date.
 *
 * That binding is the reason they could not stay in `main.ts`. A page that
 * needed one of them had to be in the same file as it, which meant every page
 * was in the same file as every other.
 */

/**
 * Re-run deduplication over the whole ledger.
 *
 * Cheap enough to do on every change at this size, and it means the displayed
 * status is always derived from the current allowlist rather than cached from
 * whenever the import happened.
 */
export function reclassify(): void {
  state.entries = dedupe(state.ledger.transactions, {
    legitimateDuplicates: state.ledger.legitimateDuplicates,
  }).entries;
}

export function banks(): { accounts: Set<string>; labels: Map<string, string> } {
  const source = state.ledger.transactions;
  if (caches.bank?.source === source) return caches.bank;

  const accounts = new Set<string>();
  const labels = new Map<string, string>();
  for (const t of source) {
    accounts.add(t.account);
    if (!labels.has(t.account)) {
      const label = t.extras?.["accountLabel"] as string | undefined;
      if (label !== undefined) labels.set(t.account, label);
    }
  }
  caches.bank = { source, accounts, labels };
  return caches.bank;
}

/**
 * Drop the bank rows a saved chart carries, once they have been read.
 *
 * The chart this app writes ends with one row per bank account, named by the
 * ledger's own account id, so that which entities an account pays for
 * survives a browser being cleared. They are a way of carrying the mapping in
 * a file, not accounts anybody keeps books in -- and loading that file back
 * put them in the chart beside the accounting system's own bank accounts, so
 * "BNZ 01 - Trading Account" and "02-1100-0022001-000" both sat
 * there as separate accounts. They are one account.
 *
 * Read for their entity column first, by applyChartColumns, and dropped here
 * afterwards. Only rows naming an account the ledger actually holds money in:
 * a bank account the accounting system named itself is a real chart row and
 * stays.
 */
export function withoutBankMapping(chart: readonly Account[]): Account[] {
  const held = banks().accounts;
  return chart.filter((a) => !(canonicalType(a.type) === "bank" && held.has(a.name.trim())));
}

/**
 * The bank accounts the chosen entity uses.
 *
 * Empty means no restriction, which is both the answer for "all entities" and
 * the honest answer when an entity has no bank account assigned yet — showing
 * nothing at all would look like a fault rather than a gap in the setup.
 */
export function entityBankAccounts(): string[] {
  if (state.entityFilter === "") return [];
  const model = state.ledger.entities ?? emptyEntityModel();
  const mine = Object.entries(model.banks)
    .filter(([, ids]) => ids.includes(state.entityFilter))
    .map(([account]) => account);
  return mine;
}

/** A page's account selection, narrowed by the entity when one is chosen. */
export function accountsFor(chosen: readonly string[]): string[] {
  const entity = entityBankAccounts();
  if (chosen.length === 0) return entity;
  if (entity.length === 0) return [...chosen];
  return chosen.filter((account) => entity.includes(account));
}

/**
 * The bank accounts kept for the same entity as this one.
 *
 * `scoped` says whether an entity actually decided it. With no entity model
 * set up there is nothing to scope by, and refusing every candidate would make
 * the feature look broken rather than unconfigured -- so every account is
 * offered and the caller says the scoping is missing.
 */
export function sameEntityBanks(account: string): { accounts: Set<string>; scoped: boolean } {
  return coreSameEntityBanks(account, {
    model: state.ledger.entities ?? emptyEntityModel(),
    allBanks: banks().accounts,
  });
}

/**
 * A caution on a rule's suggestion that runs against the money.
 *
 * Money in suggested to an expense, or out to income. Right for a refund and
 * wrong for nearly anything else -- a loan's interest received, suggested as
 * a rental's interest paid, is how it was found. Said on the row, and the
 * line is left out of Accept all so that somebody reads it first. Nothing
 * once the line is confirmed: then a person has answered it.
 */
export function ruleCaution(one: Suggestion): string | undefined {
  if (one.confirmed || one.code === null || one.code === "") return undefined;
  // A payout in Xero's export is the invoice payment, surcharge and fee, not
  // one account: a rule naming Stripe offered the whole of it as sales.
  if (payoutLineIds().has(one.transaction.id) && (state.ledger.splits ?? {})[one.transaction.id] === undefined) {
    return "A card payout in Xero's export: split it into the invoice payment, surcharge and fee rather than coding it to one account.";
  }
  const code = splitAccountLabel(one.code).code;
  const account = state.chart.find((a) => a.code.trim() === code);
  if (account === undefined) return undefined;
  return directionCaution(one.transaction.amount > 0 ? "money in" : "money out", account.type);
}

let payoutIdsCache: { ledger: unknown; ids: Set<string> } | null = null;

/** Bank lines that are payouts described in Xero's export (see `matchPayoutTransfers`). */
export function payoutLineIds(): Set<string> {
  if (payoutIdsCache !== null && payoutIdsCache.ledger === state.ledger) return payoutIdsCache.ids;
  const payouts = state.ledger.payouts ?? [];
  const ids =
    payouts.length === 0
      ? new Set<string>()
      : new Set(matchPayoutTransfers({ payouts, transactions: state.ledger.transactions }).map((m) => m.transaction.id));
  payoutIdsCache = { ledger: state.ledger, ids };
  return ids;
}

export function transferSuggestions(): Set<string> {
  if (caches.transfer !== null && caches.transfer.ledger === state.ledger) {
    return caches.transfer.ids;
  }
  // The same rules the row itself uses, so the "suggested" filter and the
  // row cannot disagree: a line marked "not a transfer" suggests nothing, and
  // a line already given an account is nobody's partner.
  const transfers = state.ledger.transfers ?? {};
  const refused = new Set(state.ledger.rejectedTransfers ?? []);
  const decided = accountDecided();
  const taken = new Set([
    ...Object.keys(transfers),
    ...state.ledger.transactions.filter((t) => decided(t.id)).map((t) => t.id),
  ]);
  const ids = new Set<string>();
  for (const transaction of state.ledger.transactions) {
    if (taken.has(transaction.id) || refused.has(transaction.id)) continue;
    const { accounts } = sameEntityBanks(transaction.account);
    const candidates = transferCandidates(transaction, state.ledger.transactions, {
      sameEntity: accounts,
      taken,
    });
    if (candidates.length > 0) ids.add(transaction.id);
  }
  caches.transfer = { ledger: state.ledger, ids };
  return ids;
}

/**
 * Whether a line has been given an account, by any route: a confirmed code, a
 * split, or an invoice it settles.
 *
 * Built once and asked many times, since the invoice matching behind it is not
 * cheap to ask for line by line.
 */
export function accountDecided(): (id: string) => boolean {
  const overrides = state.ledger.overrides ?? {};
  const splits = state.ledger.splits ?? {};
  const assigned = invoiceAssignments();
  return (id) => {
    const override = overrides[id];
    return (
      (override?.confirmed === true && (override.code ?? "") !== "") ||
      splits[id] !== undefined ||
      assigned.has(id)
    );
  };
}

/**
 * Lines recorded as a transfer and given an account as well.
 *
 * The books have no meaning for that. Posted, the transfer wins and the
 * account gets nothing, so a receipt coded to sales that is also paired as a
 * transfer is silently missing from the profit and loss -- which is how two
 * customer payments left real books. Nothing should make one any more; this
 * finds any made before that was so.
 */
/**
 * The chart's account for money between two of your accounts over a year end:
 * a transfer that leaves on 31 March and arrives on 1 April sits here on the
 * 31st, so each bank account agrees with its own statement at year end.
 *
 * Found by name, as Xero leaves it to the person to set one up: nothing here
 * adds it. An asset, since the money is still yours while it travels.
 */
export function transitAccount(chart: readonly Account[] = state.chart): { code: string; name: string } | null {
  // The one confirmed as the transit account first; the name only where
  // nobody has said which it is yet.
  const confirmed = chart.find((a) => a.code.trim() !== "" && a.detailType === "transfers_in_transit" && a.inactive !== true);
  if (confirmed !== undefined) return { code: confirmed.code.trim(), name: confirmed.name };
  const hit = chart.find(
    (a) =>
      a.code.trim() !== "" &&
      /\b(transfers?|funds|money|cash) in transit\b/i.test(a.name) &&
      /asset|^current$/i.test(a.type.trim()),
  );
  return hit === undefined ? null : { code: hit.code.trim(), name: hit.name };
}

/**
 * Whether a transfer that left on one day and arrived on another crosses a
 * financial year end, after the year lock: the only case that goes through
 * the transit account. Inside a year the two journals cancel in every report;
 * in a locked year the single journal it was locked with stays.
 */
export function transferNeedsTransit(left: string, arrived: string): boolean {
  if (taxYearOf(left) === taxYearOf(arrived)) return false;
  const yearLock = state.ledger.lockDates?.year;
  const first = left < arrived ? left : arrived;
  return yearLock === undefined || first > yearLock;
}

/**
 * Paired transfers that cross a year end, after the year lock, while the chart
 * has no account to hold them. Each posts as one journal on the day it arrived
 * until the account is added.
 */
export function transfersWaitingForTransit(): Transaction[] {
  if (transitAccount() !== null) return [];
  const transfers = state.ledger.transfers ?? {};
  const byId = new Map(state.ledger.transactions.map((t) => [t.id, t]));
  const out: Transaction[] = [];
  for (const [id, partnerId] of Object.entries(transfers)) {
    const leg = byId.get(id);
    const partner = byId.get(partnerId);
    if (leg === undefined || partner === undefined || leg.amount >= 0) continue;
    if (transferNeedsTransit(leg.date, partner.date)) out.push(leg);
  }
  return out;
}

export function transfersAlsoCoded(): Transaction[] {
  const transfers = state.ledger.transfers ?? {};
  const decided = accountDecided();
  return state.ledger.transactions.filter(
    (t) => transfers[t.id] !== undefined && decided(t.id),
  );
}

/**
 * Bank lines coded to Accounts Receivable or Payable that settle no invoice.
 *
 * Coded that way a payment clears the balance, but no invoice is marked paid:
 * the invoice still shows as owing, and receivables are overstated by exactly
 * the payment until somebody notices. Matching it to its invoice is the fix,
 * so each one is listed where that can be done.
 *
 * Payables only once there are bills to match against. Without them a payment
 * of an old bill coded to payables is the right answer, not a loose end.
 */
export function clearingWithoutInvoice(): Transaction[] {
  const overrides = state.ledger.overrides ?? {};
  const splits = state.ledger.splits ?? {};
  const transfers = state.ledger.transfers ?? {};
  const assigned = invoiceAssignments();
  const bills = (state.ledger.invoices ?? []).some((i) => i.kind === "purchase");
  const receivable = /\b610\b|accounts\s+receivable/i;
  const payable = /\b800\b|accounts\s+payable/i;
  const flagged = (code: string | undefined): boolean =>
    code !== undefined && (receivable.test(code) || (bills && payable.test(code)));

  return state.ledger.transactions.filter((t) => {
    if (transfers[t.id] !== undefined || assigned.has(t.id)) return false;
    const parts = splits[t.id];
    if (parts !== undefined) {
      return parts.some(
        (part, index) => flagged(part.code) && !assigned.has(`${t.id}:${index + 1}`),
      );
    }
    const override = overrides[t.id];
    return override?.confirmed === true && flagged(override.code);
  });
}

/**
 * Undo a pairing, removing both legs so half a transfer cannot be left.
 *
 * Both legs are also remembered as not a transfer, because either one on its
 * own would be offered the other again. False when the line was not paired.
 * Redrawing is the caller's.
 */
export async function unpairTransfer(transactionId: string): Promise<boolean> {
  const existing = state.ledger.transfers ?? {};
  const partnerId = existing[transactionId];
  if (partnerId === undefined) return false;

  const transfers = { ...existing };
  delete transfers[transactionId];
  delete transfers[partnerId];
  const rejectedTransfers = [
    ...new Set([...(state.ledger.rejectedTransfers ?? []), transactionId, partnerId]),
  ];
  state.ledger = { ...state.ledger, transfers, rejectedTransfers };
  state.persistent = await savePart(state.ledger, "transfers");
  await record(
    "transfer",
    "Unlinked a transfer",
    { from: transactionId, to: partnerId },
    null,
    transactionId,
  );
  return true;
}

/**
 * Refuse to code a line that is one leg of a recorded transfer, and say why.
 *
 * True when refused. Every route that confirms a coding asks this first, so
 * none of them can put an account on a transfer behind the others' backs.
 */
export function codingRefusedForTransfer(transaction: Transaction): boolean {
  if ((state.ledger.transfers ?? {})[transaction.id] === undefined) return false;
  void tellOnPage(
    `${transaction.date} ${formatAmount(transaction.amount)} ${transaction.otherParty} is recorded as a ` +
      "transfer between your own accounts, so it cannot also be coded to an account.\n\n" +
      'If it is not a transfer, choose "not a transfer" on the Reconcile page, then code it.',
  );
  return true;
}

/** The day these books start, where it is known. */
export function booksStartKnown(): string | undefined {
  return chosenStartDate() ?? state.ledger.openingBalances?.asAt;
}

/**
 * The invoices and bills in play in these books.
 *
 * Every one dated from the start, and of those dated earlier only the ones
 * the opening aged receivables or payables list as open -- carried forward
 * owing what that said. The rest were settled before these books began: they
 * are kept in the file, as history, but offered for matching, balances and
 * reports they would only mislead.
 */
export function invoicesInPlay(): Invoice[] {
  const start = booksStartKnown();
  if (caches.inPlay !== null && caches.inPlay.ledger === state.ledger && caches.inPlay.start === start) {
    return caches.inPlay.invoices;
  }
  const invoices = documentsInPlay(
    state.ledger.invoices ?? [],
    start as IsoDate | undefined,
    state.ledger.openingDocuments ?? [],
  );
  caches.inPlay = { ledger: state.ledger, start, invoices };
  return invoices;
}

/**
 * The invoices and bills a payment can be matched to: those in play, less
 * drafts. A draft is not in the books -- nothing is owed on it yet -- so a
 * receipt matched to one would settle a debt that does not exist.
 */
export function invoicesToMatch(): Invoice[] {
  // A sales receipt was paid at the counter: the bank line that banks its
  // takings moves them out of the cash account, and is not its payment.
  return invoicesInPlay().filter((i) => isPosted(i) && i.receipt !== true);
}

export function invoiceAssignments(): Map<string, DocumentKey> {
  // Cached against the ledger it was built from, because this is asked for on
  // every render and the matching is not cheap. The rules themselves are in
  // core, where the ordering that stops a payment being counted twice is
  // tested.
  if (caches.assignment !== null && caches.assignment.ledger === state.ledger) {
    return caches.assignment.map;
  }
  const settled = coreInvoiceAssignments({
    invoices: invoicesToMatch(),
    transactions: state.ledger.transactions,
    ...(state.ledger.allocations ? { allocations: state.ledger.allocations } : {}),
    accepted: state.ledger.invoiceMatches ?? {},
    splits: state.ledger.splits ?? {},
  });
  caches.assignment = { ledger: state.ledger, map: settled };
  return settled;
}

/**
 * The reconcile lines, and which of them the filter and search leave showing.
 *
 * One definition, used both to draw the rows and to accept them in bulk. If
 * the two ever disagreed, "accept all" would confirm lines that were not on
 * screen -- which is the one thing a bulk action must never do.
 */
/**
 * Whether a line has been given an account, by any of the ways there are.
 *
 * A code is the usual one. A split is a better one -- it is what the line
 * actually was. An invoice match is the third: a receipt settling an invoice
 * posts against the debtor rather than to an account of its own.
 */
export function hasCoding(one: Suggestion): boolean {
  return (
    one.code !== null ||
    (state.ledger.splits ?? {})[one.transaction.id] !== undefined ||
    invoiceAssignments().has(one.transaction.id)
  );
}

/**
 * A line that needs nothing further.
 *
 * Confirmed is not enough on its own. A line confirmed with no account is a
 * decision to post nothing, which is not a decision anybody means to make --
 * and because confirming took it out of the queue, it left no trace. A
 * recorded transfer is settled by being paired: there is no coding to confirm
 * and its tick has nothing left to do.
 */
export function settledAlready(one: Suggestion): boolean {
  return (
    (one.confirmed && hasCoding(one)) ||
    (state.ledger.transfers ?? {})[one.transaction.id] !== undefined
  );
}

/**
 * Nothing in these books has anything to say about this line.
 *
 * The one question worth asking before paying to ask a model, and it is not
 * "is the code null". A recorded transfer, a split, a matched invoice and an
 * offered transfer are all answers -- three of them better answers than a
 * single code would be -- and a line carrying one of them wants agreeing to,
 * not describing to a stranger.
 *
 * Written once and shared, because the Reconcile filter and the model queue
 * asking the same question differently is how a transfer already settled ends
 * up in a batch somebody is charged for and then offered an account for.
 */
export function nothingHasAnswered(one: Suggestion): boolean {
  if (settledAlready(one)) return false;
  return !(
    one.code !== null ||
    (state.ledger.splits ?? {})[one.transaction.id] !== undefined ||
    invoiceAssignments().has(one.transaction.id) ||
    transferSuggestions().has(one.transaction.id)
  );
}

/**
 * The lines split with a part that has no account and settles no invoice.
 *
 * Such a line is not finished -- some of its money has not been said to be
 * anything -- so it is never counted as confirmed, and ticking it is refused,
 * until that part is given an account or an invoice.
 */
export function linesWithUncodedPart(): Set<string> {
  const matches = state.ledger.invoiceMatches ?? {};
  const out = new Set<string>();
  for (const [id, parts] of Object.entries(state.ledger.splits ?? {})) {
    if (uncodedParts(id, parts, matches).length > 0) out.add(id);
  }
  return out;
}

export function reconcileRows(): { all: Suggestion[]; shown: Suggestion[] } {
  const all = suggest(
    state.ledger.transactions,
    state.rules,
    state.ledger.overrides ?? {},
    accountsFor(state.reconcileAccounts),
    unregisteredCode(),
    gstLookups(),
    linesWithUncodedPart(),
  );
  // Collapsed, because the search is matched against what the row shows and
   // the row shows collapsed whitespace. A bank pads its fields -- the payee is
  // stored as "Bright   Valley" and drawn as "Bright Valley" -- so typing what is on
  // screen found nothing at all.
  const collapse = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();
  const needle = collapse(state.reconcileSearch);

  /**
   * A line that needs nothing further, whether or not it has a code.
   *
   * A transfer between your own accounts is settled by being paired: there is
   * no coding to confirm and its tick has nothing left to do. Asking only
   * whether a line was confirmed left every paired transfer sitting in "still
   * to confirm" for ever, unable to leave, because confirming was the one
   * thing it could not be made to do.
   */

  /**
   * A line that needs nothing further.
   *
   * Confirmed is not enough on its own. A line confirmed with no account is a
   * decision to post nothing, which is not a decision anybody means to make --
   * and because confirming took it out of this queue, it left no trace: on
   * these books 33 receipts worth 20,551.49 had been accepted in bulk with no
   * code, were absent from every report, and showed nowhere as outstanding.
   * So it stays in the queue until it has an account.
   */
  const settled = settledAlready;

  if (state.reconcileFocus !== null) {
    return { all, shown: all.filter((one) => one.transaction.id === state.reconcileFocus) };
  }

  const shown = all.filter((one) => {
    // What a model proposed and nobody has agreed to yet. Its own view
    // because it is its own kind of work: every one of these wants reading
    // rather than accepting in bulk.
    if (state.reconcileFilter === "ai") {
      if (settled(one)) return false;
      if (aiSuggestionFor(one.transaction.id) === undefined) return false;
    }
    if (state.reconcileFilter === "todo" && settled(one)) return false;
    if (state.reconcileFilter === "coded" && !settled(one)) return false;
    if (state.reconcileFilter === "between" && betweenTagFor(one.transaction, one.code) === null) return false;
    if (state.reconcileFilter === "gstdiff" && !gstDiffers(one)) return false;
    // A line with no code is one no rule matched. Confirming it means deciding
    // what it is, rather than agreeing with a suggestion.
    // A line the list of known businesses or the model has proposed something
    // for is not "nothing suggested": it shows under the suggested-by-the-model
    // filter, and Actions required counts it the same way.
    if (
      state.reconcileFilter === "nocode" &&
      (!nothingHasAnswered(one) || aiSuggestionFor(one.transaction.id) !== undefined)
    )
      return false;
    // The mirror of "no code suggested", and the one that makes accepting in
    // bulk work. Suggestions are scattered through thousands of lines, so
    // "accept everything on screen" met screen after screen with nothing on it
    // to accept; this gathers them.
    // A suggestion is not only a code. The matcher offers invoices and
    // transfers too, and a line carrying one of those had nothing in the code
    // column -- so it fell into "no code suggested" and was hidden from the
    // list whose whole job is gathering what is waiting to be agreed to.
    if (state.reconcileFilter === "suggested") {
      const suggested =
        one.code !== null ||
        // A split is a coding, and a better one than a single code: it is what
        // the line actually was. Left out, a payment already divided correctly
        // fell into "nothing suggested" and stayed there.
        (state.ledger.splits ?? {})[one.transaction.id] !== undefined ||
        invoiceAssignments().has(one.transaction.id) ||
        transferSuggestions().has(one.transaction.id);
      if (settled(one) || !suggested) return false;
    }
    if (needle === "") return true;
    const t = one.transaction;
    // An amount on its own -- "500", "1,265", "56.00", "-500" -- is the amount:
    // the lines of exactly that, in or out. Matched as text it found every
    // line with 500 anywhere in it, 1,500.00 and 5,000.00 among them, and on
    // a busy ledger the one wanted was past the end of the page.
    const amount = /^-?\$?[\d,]+(\.\d{1,2})?$/.test(needle) ? Math.round(Number(needle.replace(/[$,]/g, "")) * 100) : null;
    if (amount !== null && Number.isFinite(amount)) {
      const parts = (state.ledger.splits ?? {})[t.id] ?? [];
      const signed = needle.startsWith("-");
      const same = (cents: number): boolean => (signed ? cents === amount : Math.abs(cents) === Math.abs(amount));
      if (same(t.amount) || parts.some((p) => same(p.amount))) return true;
      // Or the number as a word of its own in what the bank wrote: "0159" in
      // a reference, an invoice's digits, a cheque number.
      const words = collapse([t.otherParty, t.particulars ?? "", t.code ?? "", t.reference ?? "", String(t.extras?.["description"] ?? "")].join(" ")).split(/[^a-z0-9.,-]+/);
      return words.includes(needle);
    }
    // Everything shown on the row is searchable, including the reference and
    // the counterparty account: searching for what you can see should find it.
    // And the invoice or bill a line settles, with its contact: a payment
    // found by "INV-0148" though the bank line only says "James M".
    const settles = [
      invoiceAssignments().get(t.id),
      ...((state.ledger.splits ?? {})[t.id] ?? []).map((_, i) => invoiceAssignments().get(splitPartId(t.id, i))),
    ].filter((k): k is DocumentKey => k !== undefined);
    const documents = settles.map((key) => {
      const invoice = (state.ledger.invoices ?? []).find((i) => documentKey(i) === key);
      return `${documentNumberOf(key)} ${invoice?.contact ?? ""}`;
    });
    const hay = [
      t.otherParty,
      t.particulars ?? "",
      t.code ?? "",
      t.reference ?? "",
      t.otherPartyAccount ?? "",
      String(t.extras?.["description"] ?? ""),
      String(t.extras?.["invoice"] ?? ""),
      ...((state.ledger.splits ?? {})[t.id] ?? []).map((p) => `${p.note ?? ""} ${p.code ?? ""}`),
      ...documents,
      formatAmount(t.amount),
      one.code ?? "",
    ].join(" ");
    if (collapse(hay).includes(needle)) return true;
    // An invoice number however the customer wrote it: "INV-0148" finds a line
    // saying "INV 0148", "Inv148" or "0148".
    return /^[a-z]+-?\d{3,}$/.test(needle) && namesInvoice(hay, needle.toUpperCase());
  });

  // By date, oldest first unless asked otherwise, so the lines are worked
  // through in the order they happened. Same-day lines keep their order.
  const direction = state.reconcileSort === "newest" ? -1 : 1;
  shown.sort((a, b) => direction * a.transaction.date.localeCompare(b.transaction.date));
  return { all, shown };
}

/** Just the lines on screen, for anything that acts on what you can see. */
export function shownSuggestions(): Suggestion[] {
  return reconcileRows().shown;
}

/** `910 - Loan from Director` -> whatever the rules already call account 910. */
export function mapToOurVocabulary(code: string): string | null {
  return coreMapToOurVocabulary(code, {
    chart: state.chart,
    ...(state.rules ? { rules: state.rules as RuleSet } : {}),
    overrides: state.ledger.overrides ?? {},
  });
}

/**
 * Record a change.
 *
 * Called beside the write, not instead of it: state remains the source of
 * truth and this is the log alongside. `before` is what makes it reversible,
 * so it has to be captured before the change is applied — a recorder that
 * reads current state has already lost the thing it needs.
 */
export async function record(
  kind: EventKind,
  summary: string,
  before: unknown,
  after: unknown,
  targetId?: string,
): Promise<void> {
  const actor = state.who.trim() || currentSession()?.email || "";
  const event = makeEvent(actor, kind, summary, before, after, targetId);
  state.events = appendEvent(state.events, event);
  if (!(await saveEvents(state.events))) state.persistent = false;
  // A change into a period that had been locked goes on the books' own record,
  // which lasts as long as they do, where History is only the recent past.
  const moved = takeLockedMove();
  if (moved !== null) {
    state.ledger = {
      ...state.ledger,
      lockedChanges: [...(state.ledger.lockedChanges ?? []), { at: event.at, who: event.who, summary, moved }],
    };
    state.persistent = await save(state.ledger);
  }
}

/**
 * Whether an entity of this kind is usually registered for GST.
 *
 * A starting answer for a tick box, not a rule: a household never is, a
 * residential rental almost never is (its rent is exempt), and a business or a
 * commercial rental usually is.
 */
export function gstUsually(kind: string): boolean {
  return kind === "business" || kind === "commercial";
}

export async function saveEntities(
  model: EntityModel,
  what = "Entities changed",
  /**
   * Leave Start here as it is: for a change it is already showing, such as
   * the description just typed there. Redrawing it replaced the Continue
   * button between the press and the release, and the first press was lost.
   */
  options: { quiet?: boolean } = {},
): Promise<void> {
  const before = state.ledger.entities;
  state.ledger = { ...state.ledger, entities: model };
  state.persistent = await savePart(state.ledger, "entities");
  await record("entities", what, before ?? null, model);
  // A new entity, owner, bank owner or loan may need accounts to post to.
  await ensureBetweenAccounts();
  redraw("entities");
  if (options.quiet !== true) redraw("migration");
  // The picker at the top of every page lists them too, and went on offering
  // the placeholder the guided start had just replaced.
  redraw("entityFilter");
  // What the books use follows the entities (a first rental, a first
  // non-profit), so the menu is brought up to date with them now rather than
  // when something else happens to redraw it.
  applyModules();
}

/**
 * Give a ledger its one entity, if it has none.
 *
 * Books that hold one company used to have no entity at all, and every screen
 * then had to explain what nothing meant: a filter that hid itself, a chart
 * that counted nought assigned, a bank account "not assigned to an entity
 * yet". One entity holding everything says the same thing and reads as a fact
 * rather than an omission, and it gives the person something to rename to
 * their own company on the first day.
 *
 * It changes no figure. Everything belongs to it, so nothing is excluded from
 * anything.
 *
 * Only ever when there are none. Sweeping later arrivals into a lone entity
 * looked like the same kindness and is the opposite: a ledger with one
 * company in it has accounts deliberately left out of that company -- the
 * personal half of a shared bank account -- and assigning those to it would
 * quietly move somebody's groceries into a company's expenses.
 */
export async function ensureDefaultEntity(): Promise<void> {
  const model = state.ledger.entities ?? emptyEntityModel();
  if (model.entities.length > 0) return;
  const bankAccounts = [...banks().accounts];
  if (state.chart.length === 0 && bankAccounts.length === 0) return;
  await saveEntities(
    defaultEntityModel(state.chart, bankAccounts),
    `Started with one entity, ${DEFAULT_ENTITY_NAME}`,
  );
}

/** Strip them from the stored chart, if any are there. */
export async function tidyChart(): Promise<void> {
  const tidied = withoutBankMapping(state.chart);
  if (tidied.length === state.chart.length) return;
  state.chart = tidied;
  state.ledger = { ...state.ledger, chart: tidied };
  state.persistent = await savePart(state.ledger, "chart");
}

/**
 * Put the rules back where they came from.
 *
 * Rules are edited from three screens and undone from a fourth, and every one
 * of them has to leave the same file behind. The dirty flag clears here rather
 * than at each call site for the same reason: whether there is unsaved work is
 * a fact about the rules, not about whichever screen last touched them.
 */
export async function persistRules(): Promise<void> {
  const file = state.rules as RuleFileShape | undefined;
  if (!file) return;
  const saved = await saveRules({
    version: 1,
    name: state.rulesName,
    loadedAt: state.rulesLoadedAt,
    rules: file,
  });
  // Not saved stays unsaved, so the rules are still offered to be saved
  // rather than looking safe when they are not.
  state.rulesDirty = !saved;
  if (!saved) state.persistent = false;
  if (state.page === "rules") redraw("rules");
}

/**
 * An account, paired with the name a coding actually stores against it.
 *
 * These are not the same string. A chart export calls an account `310` /
 * `Cost of Goods Sold`; the rules, and therefore every coded transaction and
 * every GST treatment, call it `NB Cost of Goods Sold - 310`. Looking a
 * treatment up by anything else silently finds nothing, which would show every
 * account as untreated and write new treatments under names nothing reads.
 */
export interface AccountRow {
  account: Account;
  /** The key used in codeTreatments and stored on a coding. */
  label: string;
}

/**
 * Every account worth showing: the chart, plus anything the rules already
 * name.
 *
 * A chart export is not the whole picture. Sixteen accounts here exist only as
 * a GST treatment, because no keyword will ever match them -- deciding a meal
 * was non-deductible is a judgement, not a payee.
 */
export function accountsForEditing(): AccountRow[] {
  const known = knownCodes(state.rules, state.ledger.overrides ?? {});
  const out: AccountRow[] = [];
  const claimed = new Set<string>();

  for (const account of state.chart) {
    const label = labelForChartAccount(account, known);
    claimed.add(label);
    out.push({ account, label });
  }

  for (const code of known) {
    if (claimed.has(code)) continue;
    claimed.add(code);
    const { code: digits, name } = splitAccountLabel(code);
    out.push({
      account: { code: digits, name, type: "From the rules", taxCode: "", description: "" },
      label: code,
    });
  }

  return out.sort((a, b) =>
    (a.account.code || "zzz").localeCompare(b.account.code || "zzz") ||
    a.account.name.localeCompare(b.account.name),
  );
}

/** Set once the demo has been seeded, or a book deliberately cleared. */
export const DEMO_SEEDED = "nzosa:demo-seeded";

/** Remember that this browser has had its one automatic seed. */
export function markDemoSeeded(): void {
  try {
    localStorage.setItem(DEMO_SEEDED, new Date().toISOString());
  } catch {
    // Nothing to do: without storage the seed simply happens again next time,
    // which is the same as any other browser that keeps nothing.
  }
}

/**
 * Empty the browser's store, in memory and on disk.
 *
 * Shared by the demo loader and the clear button: loading a demo over a part
 * coded book would leave the old book's decisions attached to transactions
 * that are no longer there. False when the store could not be cleared.
 */
export async function wipe(): Promise<boolean> {
  state.ledger = emptyLedger();
  // Cleared on purpose: the books that held the locks are gone with them.
  resetLockBaseline();
  state.chart = [];
  state.rules = undefined;
  state.rulesName = "";
  state.rulesLoadedAt = "";
  state.rulesArchive = { version: 1, entries: [] };
  state.suggestions = null;
  state.reference = [];
  state.events = [];
  state.startupMessage = "";
  // Cleared means cleared: without this the automatic seed refills the browser
  // on the next refresh, and a clear that undoes itself is indistinguishable
  // from one that never worked.
  markDemoSeeded();
  return clearStore();
}

export async function clearEverything(button: HTMLButtonElement): Promise<void> {
  button.disabled = true;
  await wipe();
  reclassify();
  state.entityFilter = "";
  showPage("setup");
}

/** Said, and the answer is that this ledger holds no money in this account. */
export const NOT_IN_LEDGER = "none";

/**
 * The ledger account a chart's bank row is, if it is one of them.
 *
 * The same account has two names: the accounting system calls it "BNZ
 * Advantage Visa Classic" and the ledger calls it by the id the bank feed
 * gives, so neither recognises the other. Matched on the id, or on the
 * ledger's own label for the account word for word -- and on nothing looser.
 * "Platinum Credit Card used for Business Transactions" and "BNZ Advantage
 * Visa Platinum" are the same card to a person and nothing a computer should
 * decide, and a wrong guess here files somebody's spending under another
 * entity.
 */
export function ledgerAccountFor(name: string, account?: Account): string | null {
  // What somebody said, before anything a name suggests. "Platinum Credit
  // Card used for Business Transactions" is the same card as the one the feed
  // calls by its id, and only a person can know that.
  const said = account?.ledgerAccount;
  // Case-insensitively: a chart edited by hand, or written by another tool,
  // holds "None" as readily as "none", and reading one of them as the name of
  // a ledger account maps the row to an account that does not exist.
  if (said !== undefined && said.trim().toLowerCase() === NOT_IN_LEDGER) return null;
  if (said !== undefined && said !== "") return said;

  const wanted = name.trim();
  const { accounts, labels } = banks();
  if (accounts.has(wanted)) return wanted;
  const tidy = (text: string): string => text.trim().toLowerCase().replace(/\s+/g, " ");
  const target = tidy(wanted);
  for (const [id, label] of labels) if (tidy(label) === target) return id;
  return null;
}

/**
 * The account each numbered bank row of the chart is, where its lines are
 * imported under one: "090" to the account Xero's "Business Bank Account"
 * lines came in as. Another system numbers its banks where this ledger keys
 * them by the account, so anything read from it -- its trial balance, its
 * journals -- is put under the ledger's key through this.
 */
export function bankAccountsByCode(): Map<string, string> {
  const { accounts } = banks();
  const byCode = new Map<string, string>();
  for (const row of state.chart) {
    const code = row.code.trim();
    if (code === "" || row.type.trim().toLowerCase() !== "bank") continue;
    const id = ledgerAccountFor(row.name, row);
    if (id !== null && id !== code && accounts.has(id)) byCode.set(code, id);
  }
  return byCode;
}

/**
 * Move opening balances held under a bank's chart code onto the account its
 * lines are imported under, where the chart's bank row is linked to one.
 *
 * A trial balance loaded before the bank lines, or one whose bank has a code
 * (Xero's demo numbers its bank 090), kept the figure under the code, and the
 * balance sheet showed the bank twice: the opening balance on one line, the
 * bank's lines on another. In memory only, so books opened to be read are
 * settled too; the next save keeps it. Says whether anything moved.
 */
export function settleBankOpeningBalances(): boolean {
  const held = state.ledger.openingBalances;
  if (held === undefined) return false;
  const byCode = bankAccountsByCode();
  if (byCode.size === 0) return false;
  const { balances, moved } = relabelOpeningBalances(held, (key) => byCode.get(key.trim()));
  if (moved.length === 0) return false;
  state.ledger = { ...state.ledger, openingBalances: balances };
  return true;
}

/** The sentence that has to be typed before anything is cleared. */
export const CLEAR_PHRASE = "Confirm this will clear all records";

/**
 * Drop GST treatments left on a name the chart no longer gives that number.
 *
 * Kept only while something is coded to them: a coding, a split, a manual
 * journal or a rule. Says whether anything went, so the caller can save.
 */
export function tidyStaleTreatments(chart: readonly Account[] = state.chart): boolean {
  if (chart.length === 0) return false;
  const used = new Set<string>();
  for (const o of Object.values(state.ledger.overrides ?? {})) if (o.code) used.add(o.code);
  for (const parts of Object.values(state.ledger.splits ?? {})) for (const p of parts) if (p.code) used.add(p.code);
  for (const j of state.ledger.manualJournals ?? []) for (const l of j.lines) used.add(l.code);
  const tidied = withoutStaleTreatments(state.rules, used, chart);
  if (tidied === state.rules) return false;
  state.rules = tidied;
  return true;
}

export async function useRules(rules: RuleFileShape, name: string, verb: string): Promise<void> {
  state.rules = rules;
  state.rulesName = name;
  state.rulesLoadedAt = localStamp();
  state.pendingRules = null;
  state.rulesMessage = `${verb} ${name}: ${describeRules(rules)}.`;
  await saveRules({ version: 1, name, loadedAt: state.rulesLoadedAt, rules });
  redraw("rules");
}

/**
 * What the comparison with filed returns was last worked out from.
 *
 * It was recalculated on a handful of named events, and accepting a batch
 * of coding was not one of them: the GST page went on showing 470 lines as
 * uncoded and differences in the thousands until the page was reloaded. The
 * ledger's parts are replaced rather than edited, so comparing what they are
 * now with what they were is enough to know.
 */
let varianceFrom: readonly unknown[] = [];

function varianceKey(): unknown[] {
  const led = state.ledger;
  return [
    led.transactions,
    led.overrides,
    led.splits,
    led.transfers,
    led.entities,
    led.posted,
    led.invoiceMatches,
    led.varianceNotes,
    led.journals,
    state.rules,
    state.chart,
    state.filed,
    state.varianceAccounts.join("\n"),
  ];
}

/** Whether anything the comparison depends on has changed since it was worked out. */
export function varianceStale(): boolean {
  const now = varianceKey();
  return now.length !== varianceFrom.length || now.some((value, i) => value !== varianceFrom[i]);
}

export function recomputeVariance(): void {
  varianceFrom = varianceKey();
  if (state.filed.length === 0) {
    state.varianceRows = [];
    return;
  }
  // Confirmed lines only, as the GST return, the GST account and the returns
  // listed to mark as filed are worked (P8): a filed return is set against what
  // these books would have filed, so a line still unconfirmed is no difference.
  state.varianceRows = buildRows(filedByPeriod(state.filed), confirmedVarianceInput().input);
}

/**
 * What a GST return is recomputed from.
 *
 * One definition, used for the comparison with filed returns and for the
 * returns listed to be marked as filed, so the figure recorded as filed is the
 * figure the comparison would have produced.
 */
export function varianceInput(basis: "cash" | "accruals" = gstBasis()): VarianceInput {
  const accruals = basis === "accruals";
  const nz = booksCountry().id === "nz";
  const large = accruals ? new Set<DocumentKey>() : largeSalesOnInvoice();
  return {
    transactions: accountingLines(),
    splits: accountingSplitParts(),
    overrides: state.ledger.overrides ?? {},
    rules: state.rules,
    notes: state.ledger.varianceNotes ?? [],
    // A pairing the ledger posts as a transfer is out of scope on the return
    // too, rather than left to what the bank line happens to say.
    transfers: state.ledger.transfers ?? {},
    // The same fallback the profit and loss uses, so an account treated by the
    // chart is treated the same way in both.
    chartTreatment: (code: string) => chartTreatmentOf(code),
    sideOf: accountSideOf,
    // A line of an entity not registered for GST is on no return.
    unregistered: unregisteredCode(),
    unregisteredBank: unregisteredBank(),
    // Narrowed by the chosen entity, as every other page's selection is.
    // Choosing an entity narrowed the account chips here and left the figures
    // alone, so a page headed by one company's name compared everybody's bank
    // accounts against that company's filed returns and reported the rest of
    // the household as a disagreement.
    accounts: accountsFor(state.varianceAccounts),
    // With an entity chosen and no bank accounts picked, the entity's return is
    // what is coded to it, from any account: a commercial lease paid into the
    // owners' joint account is still the property's output tax. Going by the
    // property's own accounts alone left it off.
    ...gstBelongsTo(),
    months: gstFrequency(),
    // The private use of a vehicle gives back GST once a year, in Box 9 of
    // the return covering the balance date.
    debitAdjustments: vehicleBox9(accountsFor(state.varianceAccounts)),
    // Documents paid other than through the bank count when paid on the cash
    // basis. On the accruals basis every document counts when issued, so
    // their payments are not counted again.
    otherPurchases: (period) => [...(accruals ? [] : otherPurchasesFor(period)), ...journalGstIn(period).purchases],
    // A customer deposit's GST was returned when it came in; using it on an
    // invoice hands that back, on either basis (prepayments-received.ts).
    otherSales: (period) => [
      ...(accruals ? [] : otherSalesFor(period, large)),
      ...journalGstIn(period).sales,
      ...depositGstReturned(invoicesInPlay(), period as { from: IsoDate; to: IsoDate }, documentCounts),
    ],
    settles: settlementOf,
    // The invoice basis: every document when issued, or, in New Zealand, when
    // paid where that came first. The payments basis: a sale over $225,000
    // still counts when invoiced, unless paid in full within the year.
    ...(accruals
      ? { accrualDocuments: accrualDocumentLines({ paidEarly: nz }) }
      : large.size > 0
        ? {
            accrualDocuments: accrualDocumentLines({ only: (doc) => large.has(documentKey(doc)) }),
            documentSettles: (id: string) => {
              const key = invoiceAssignments().get(id);
              return key !== undefined && large.has(key) ? settlementOf(id) : undefined;
            },
          }
        : {}),
  };
}

/**
 * Principle P8: GST / BAS / VAT returns exclude unconfirmed bank lines by
 * default so uncoded lines cannot over-claim tax. Normalises split-part
 * invoice match keys (`txId:1` -> `txId`) and includes paired transfers.
 */
export function confirmedVarianceInput(options: {
  base?: VarianceInput;
  includeUnconfirmed?: boolean;
  from?: string;
  to?: string;
} = {}): { input: VarianceInput; unconfirmedCount: number } {
  const base = options.base ?? varianceInput();
  const overrides = state.ledger.overrides ?? {};
  const matchedBases = new Set(
    Object.keys(state.ledger.invoiceMatches ?? {}).map((k) => bankLineOf(k)),
  );
  const transfers = state.ledger.transfers ?? {};
  const isConfirmed = (id: string): boolean =>
    overrides[id]?.confirmed === true || matchedBases.has(id) || id in transfers;
  const inPeriod =
    options.from !== undefined && options.to !== undefined
      ? base.transactions.filter((t) => t.date >= options.from! && t.date <= options.to!)
      : base.transactions;
  const unconfirmedCount = inPeriod.filter((t) => !isConfirmed(t.id)).length;
  if (options.includeUnconfirmed === true) return { input: base, unconfirmedCount };
  const posted = isPersistedGl(state.ledger) ? state.ledger.posted : undefined;
  let includePostedLine: VarianceInput["includePostedLine"];
  if (posted !== undefined) {
    const model = state.ledger.entities ?? emptyEntityModel();
    if (model.entities.length >= 2) {
      const allowed = new Set(
        state.entityFilter !== ""
          ? [state.entityFilter]
          : model.entities.filter((e) => e.gstRegistered !== false && e.kind !== "personal").map((e) => e.id),
      );
      includePostedLine = (line) => line.entityId === "" || allowed.has(line.entityId);
    }
  }
  return {
    input: {
      ...base,
      transactions: base.transactions.filter((t) => isConfirmed(t.id)),
      ...(posted !== undefined
        ? {
            posted,
            postedBasis: gstBasis() === "accruals" ? "invoice" : "payments",
            ...(includePostedLine !== undefined ? { includePostedLine } : {}),
          }
        : {}),
    },
    unconfirmedCount,
  };
}

/**
 * Whether these books report GST on the cash basis or on accruals: in New
 * Zealand the payments basis or the invoice basis. Asked of New Zealand and
 * Australian books; everywhere else it is cash, as the return is worked.
 */
export function gstBasis(): "cash" | "accruals" {
  const country = booksCountry().id;
  // Korean VAT falls due when the supply is made, on the tax invoice, never
  // when it is paid: an unpaid invoice was missing from the return.
  if (country === "kr") return "accruals";
  if (country !== "au" && country !== "nz") return "cash";
  const model = state.ledger.entities ?? emptyEntityModel();
  const chosen = model.entities.find((e) => e.id === state.entityFilter);
  if (chosen !== undefined) return chosen.gstBasis ?? "cash";
  const registered = model.entities.filter((e) => e.gstRegistered !== false && e.kind !== "personal");
  return registered.some((e) => e.gstBasis === "accruals") ? "accruals" : "cash";
}

/**
 * Every line of every invoice, bill, credit note and expense claim the return
 * covers, as the accruals basis counts it: on the day issued, at the rate the
 * line carries, a sale or a purchase by the document rather than by the sign.
 * Drafts are left out, as they are of the books.
 */
function accrualDocumentLines(options: { only?: (invoice: Invoice) => boolean; paidEarly?: boolean } = {}): AccrualDocumentLine[] {
  const known = knownCodes(state.rules, state.ledger.overrides ?? {});
  const out: AccrualDocumentLine[] = [];
  const payments = options.paidEarly === true ? documentPayments() : new Map<DocumentKey, { date: string; amount: number }[]>();
  for (const raw of invoicesInPlay()) {
    if (!documentIsPosted(raw) || !documentCounts(raw)) continue;
    if (options.only !== undefined && !options.only(raw)) continue;
    const doc = accountingDocument(raw);
    // New Zealand: a payment made before the invoice is issued makes the GST
    // on it due when it was paid. That share of each line is dated then; the
    // rest on the day of issue.
    const total = Math.abs(raw.total);
    const early = (payments.get(documentKey(raw)) ?? []).filter((p) => p.date < doc.issued);
    const shares: { date: string; share: number }[] = [];
    let left = 1;
    for (const p of early) {
      if (total === 0 || left <= 0) break;
      const share = Math.min(left, Math.abs(p.amount) / total);
      shares.push({ date: p.date, share });
      left -= share;
    }
    if (left > 0) shares.push({ date: doc.issued, share: left });
    doc.lines.forEach((line, index) => {
      if (line.gross === 0) return;
      let given = 0;
      shares.forEach(({ date, share }, part) => {
        const last = part === shares.length - 1;
        const gross = last ? line.gross - given : Math.round(line.gross * share);
        given += gross;
        if (gross === 0) return;
        out.push(documentLine(doc, line, index, part, date, gross, known));
      });
    });
  }
  return out;
}

/** Each document's payments, with their dates: bank lines settling it and payments outside the bank. */
function documentPayments(): Map<DocumentKey, { date: string; amount: number }[]> {
  const byId = new Map(state.ledger.transactions.map((t) => [t.id, t]));
  const out = new Map<DocumentKey, { date: string; amount: number }[]>();
  const add = (key: DocumentKey, date: string, amount: number): void => {
    const list = out.get(key) ?? [];
    list.push({ date, amount });
    out.set(key, list);
  };
  for (const [id, key] of invoiceAssignments()) {
    const t = byId.get(id);
    if (t !== undefined) add(key, t.date, t.amount);
  }
  for (const doc of invoicesInPlay()) {
    for (const p of doc.paidOutside ?? []) if (p.writeOff !== true) add(documentKey(doc), p.date, p.amount);
  }
  for (const list of out.values()) list.sort((a, b) => a.date.localeCompare(b.date));
  return out;
}

/**
 * New Zealand's payments basis, for a large sale: a supply for more than
 * $225,000 is counted when invoiced, not as it is paid, unless it was paid in
 * full within 365 days of the invoice. The sales it covers, by number.
 */
function largeSalesOnInvoice(): Set<DocumentKey> {
  const out = new Set<DocumentKey>();
  if (booksCountry().id !== "nz") return out;
  const payments = documentPayments();
  for (const raw of invoicesInPlay()) {
    if (raw.kind !== "sales" || !documentIsPosted(raw)) continue;
    const total = Math.abs(accountingDocument(raw).total);
    if (total <= 22_500_000) continue;
    const paid = payments.get(documentKey(raw)) ?? [];
    const sum = paid.reduce((n, p) => n + Math.abs(p.amount), 0);
    const last = paid[paid.length - 1]?.date;
    const yearOn = new Date(Date.parse(`${raw.issued}T00:00:00Z`) + 365 * 86_400_000).toISOString().slice(0, 10);
    const paidInAYear = sum >= Math.abs(raw.total) && last !== undefined && last <= yearOn;
    if (!paidInAYear) out.add(documentKey(raw));
  }
  return out;
}

function documentLine(
  doc: Invoice,
  line: Invoice["lines"][number],
  index: number,
  part: number,
  date: string,
  gross: number,
  known: ReturnType<typeof knownCodes>,
): AccrualDocumentLine {
  const read = accountTreatmentOfCode({ code: "", name: "", type: "", taxCode: line.taxType, description: "" });
  const treatment: GstTreatment = read?.treatment ?? (line.tax !== 0 ? "standard" : "out-of-scope");
  const side: GstSide =
    read?.side === "imports"
      ? "imports"
      : treatment === "out-of-scope"
        ? "none"
        : doc.kind === "sales"
          ? "sales"
          : "purchases";
  return {
    transaction: {
      id: part === 0 ? `doc:${doc.kind}:${doc.number}:${index}` : `doc:${doc.kind}:${doc.number}:${index}:${part}`,
      date,
      amount: (doc.kind === "sales" ? gross : -gross) as Cents,
      currency: doc.currency,
      serial: "",
      trn: "",
      particulars: line.description,
      code: line.accountCode,
      reference: doc.number,
      otherParty: doc.contact,
      origin: "",
      type: "",
      batch: "",
      otherPartyAccount: "",
      account: "",
      occurrence: 1,
      source: { importer: "document", file: "", line: index },
      extras: {},
    } as Transaction,
    treatment,
    side,
    code: canonicalCodeForNumber(line.accountCode, known) ?? line.accountCode,
  };
}

function gstBelongsTo(): { belongsTo?: (account: string, code: string) => boolean } {
  if (state.entityFilter === "" || state.varianceAccounts.length > 0) return {};
  const entity = state.entityFilter;
  const own = new Set(entityBankAccounts());
  const entityOf = entityOfCoding();
  return {
    belongsTo: (account, code) => {
      const whose = code === "" ? undefined : entityOf(code);
      return whose !== undefined ? whose === entity : own.has(account);
    },
  };
}

/**
 * Lines that belong to an entity registered for GST: coded to one, or with no
 * entity in the coding, on a bank account one of them uses. What a BAS covers
 * -- a rental kept as an entity of its own and not registered stays off it,
 * its rent and costs included.
 */
export function registeredForGst(): (account: string, code: string) => boolean {
  const entities = state.ledger.entities?.entities ?? [];
  const registered = new Set(entities.filter((e) => e.gstRegistered !== false).map((e) => e.id));
  const banks = state.ledger.entities?.banks ?? {};
  const entityOf = entityOfCoding();
  return (account, code) => {
    const whose = code === "" ? undefined : entityOf(code);
    if (whose !== undefined) return registered.has(whose);
    const users = banks[account] ?? [];
    return users.length === 0 || users.some((id) => registered.has(id));
  };
}

/**
 * The invoice or bill a bank line settles, as the GST return needs it: which
 * side, and how much of the document carries GST.
 */
function settlementOf(transactionId: string): Settlement | undefined {
  const key = invoiceAssignments().get(transactionId);
  if (key === undefined) return undefined;
  const invoice = invoicesInPlay().find((i) => documentKey(i) === key);
  if (invoice === undefined || invoice.total === 0) return undefined;
  const shares = invoiceTaxShares(invoice);
  return {
    side: invoice.kind === "sales" ? "sales" : "purchases",
    taxable: shares.taxable,
    ...(shares.zeroRated > 0 ? { zeroRated: shares.zeroRated } : {}),
    number: invoice.number,
  };
}

/** How many entities in these books file GST returns of their own. */
export function gstEntityCount(): number {
  // Counted generously: one too many only keeps an older, unattributed
  // record from being shown as an entity's; one too few would show it as two.
  return (state.ledger.entities?.entities ?? []).filter((e) => reportsNetOfGst(e)).length;
}

/**
 * The filed returns that are `who`'s: an entity's (its id and GST number),
 * or every one when `who` is empty, as the books as a whole.
 */
export function filedReturnsOf(who: ReturnsOf): FiledReturn[] {
  const n = gstEntityCount();
  return state.filed.filter((f) => filedReturnIsFor(f, who, n));
}

/** An entity as the one whose returns are wanted. */
export function returnsOfEntity(entity: { id: string; gstNumber?: string | undefined } | undefined): ReturnsOf {
  return entity === undefined ? {} : { entityId: entity.id, gstNumber: entity.gstNumber?.trim() || undefined };
}

/**
 * Keep a filed return with the books, replacing any held for the same period.
 *
 * One place, used by the reconciliation and by the GST return report, so a
 * return marked as filed from either is kept the same way and compared the same
 * way afterwards.
 */
export async function recordFiledReturn(one: FiledReturn, replaces?: FiledReturn): Promise<void> {
  // The same registration however it was written: a co-owner's return marked
  // as filed under their GST number replaces the one myIR's file named by its
  // account, and leaves the other owner's alone. `replaces` is a record this
  // one is instead of, under another key (an older one now said to be an
  // entity's).
  const before = state.filed;
  const was =
    replaces ?? before.find((f) => f.periodEnd === one.periodEnd && sameFiler(f, one)) ?? null;
  const kept = before.filter((f) => f !== replaces && !(f.periodEnd === one.periodEnd && sameFiler(f, one)));
  const byPeriod = new Map(kept.map((f) => [filedKey(f), f]));
  byPeriod.set(filedKey(one), one);
  state.filed = [...byPeriod.values()].sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
  state.ledger = { ...state.ledger, filedReturns: state.filed };
  state.persistent = await save(state.ledger);
  recomputeVariance();
  // On History, with Undo, only once it is kept: a save refused records nothing.
  if (state.persistent) {
    const who = one.registration ?? (one.entityId !== undefined ? state.ledger.entities?.entities.find((e) => e.id === one.entityId)?.name : undefined);
    await record(
      "filedReturn",
      `GST return to ${one.periodEnd}${who !== undefined && who !== "" ? ` (${who})` : ""} marked as filed`,
      was,
      one,
      filedKey(one),
    );
  }
}

/**
 * The entities that keep bills: companies and commercial rentals.
 *
 * A household or a residential rental pays its bills as they come, and the
 * bank line is the whole record -- a payable in between is bookkeeping for
 * its own sake. A business whose structure nobody has said yet is counted as
 * a company, which is what nearly every one arriving from Xero is.
 */
export function billEntities(): Entity[] {
  const model = state.ledger.entities ?? emptyEntityModel();
  // Outside New Zealand a sole trader's or a partnership's business keeps
  // bills too: an Australian sole trader registered for GST claims it on them.
  const anyBusiness = booksCountry().id !== "nz";
  return model.entities.filter(
    (e) =>
      e.kind === "commercial" ||
      ((e.kind ?? "business") === "business" &&
        (anyBusiness || e.structure === undefined || e.structure === "company")),
  );
}

/** Whether these books have a Bills page at all. */
export function billsAvailable(): boolean {
  return billEntities().length > 0;
}

/**
 * Whether an account is a receivable or payable that documents post to: its
 * balance is what the invoices and bills say is owed, so a line coded to it
 * by hand leaves the aged reports apart from the ledger (P7). Read as the
 * documents' own control account is found.
 */
export function isDocumentControlAccount(account: { type: string; name: string }): boolean {
  const wanted = /accounts\s+(payable|receivable)/i;
  return wanted.test(account.type) || wanted.test(account.name);
}

/**
 * The receivable or payable an entity's documents sit in.
 *
 * The chart account belonging to that entity whose type (or, failing that,
 * name) says Accounts Payable or Receivable. Undefined when it has none, which
 * the Bills page says, rather than falling back to a shared 800 that belongs
 * to somebody else.
 */
export function controlAccountFor(
  entityId: string,
  kind: "sales" | "purchase",
): { code: string; name: string } | undefined {
  const model = state.ledger.entities ?? emptyEntityModel();
  const wanted = kind === "purchase" ? /accounts\s+payable/i : /accounts\s+receivable/i;
  const mine = state.chart.filter((a) => model.accounts[accountEntityKey(a)] === entityId);
  const found = mine.find((a) => wanted.test(a.type)) ?? mine.find((a) => wanted.test(a.name));
  return found === undefined ? undefined : { code: found.code, name: found.name };
}

/**
 * The one entity a document's lines are coded to, in books with several:
 * undefined when there is only one entity, when the lines name none, or when
 * they belong to more than one.
 */
export function entityOfLines(invoice: Invoice): string | undefined {
  const model = state.ledger.entities ?? emptyEntityModel();
  if (model.entities.length < 2) return undefined;
  // A line's account is a code ("200KC") or a label ("Sales - 200KC"); the
  // coding lookup reads either.
  const ownerOf = entityOfCoding();
  const owners = new Set<string>();
  for (const line of invoice.lines ?? []) {
    const code = (line.accountCode ?? "").trim();
    if (code === "") continue;
    const owner = ownerOf(code) ?? model.accounts[code];
    if (owner !== undefined) owners.add(owner);
  }
  return owners.size === 1 ? [...owners][0] : undefined;
}

/** A document's own control account, for posting; undefined keeps 610 or 800. */
export function documentControl(invoice: Invoice): { code: string; name: string } | undefined {
  // A claim is owed to the person in Unpaid Expense Claims, where its
  // repayment from the bank is coded, not to suppliers in Accounts Payable.
  if (invoice.claim === true) {
    const claims = /unpaid\s+expense\s+claims?/i;
    const own = state.chart.find((a) => claims.test(a.name) || claims.test(a.type));
    return own !== undefined ? { code: own.code, name: own.name } : { code: "801", name: "Unpaid Expense Claims" };
  }
  if (invoice.entityId === undefined) {
    // In books with several entities, an invoice made on the Invoices page
    // carries no entity of its own, and its receivable went to a plain 610
    // beside the entity's own (610KC): two receivables lines on the balance
    // sheet, and an aged report out by the invoice. Its lines say whose it is.
    const owner = entityOfLines(invoice);
    if (owner !== undefined) {
      const own = controlAccountFor(owner, invoice.kind === "purchase" ? "purchase" : "sales");
      if (own !== undefined) return own;
    }
    // Books kept elsewhere than New Zealand bring their own chart, whose
    // receivables and payables are not numbered 610 and 800: the one account of
    // that type is the control. New Zealand's keep 610 and 800 where the chart
    // has them; a New Zealand chart brought from MYOB or QuickBooks numbers
    // them otherwise, and the invoice went to a 610 the chart did not hold.
    const standard = invoice.kind === "sales" ? "610" : "800";
    if (booksCountry().id === "nz" && (state.chart.length === 0 || state.chart.some((a) => a.code.trim() === standard))) return undefined;
    const type = invoice.kind === "sales" ? "accounts receivable" : "accounts payable";
    const own = state.chart.filter((a) => canonicalType(a.type) === type);
    if (own.length === 1 && own[0] !== undefined) return { code: own[0].code, name: own[0].name };
    // The US and Korean starter charts type it a current asset or liability;
    // its name says what it is ("1200 Accounts receivable", "108 외상매출금
    // Accounts receivable"). Missed, the invoice went to a 610 not in the chart.
    if (own.length === 0) {
      const pattern = invoice.kind === "sales" ? /accounts\s+receivable/i : /accounts\s+payable/i;
      const named = state.chart.filter((a) => pattern.test(a.name));
      if (named.length === 1 && named[0] !== undefined) return { code: named[0].code, name: named[0].name };
    }
    return undefined;
  }
  return controlAccountFor(invoice.entityId, invoice.kind);
}

/**
 * The expense claims in the journal report, kept as documents.
 *
 * Read again whenever the books open or a journal report arrives, so they
 * follow it: claims are put back as the journals say, and anything else held
 * is left alone. Only those dated from the start -- earlier ones are in the
 * opening balance of Unpaid Expense Claims. True when they changed.
 */
export async function syncExpenseClaims(): Promise<boolean> {
  const journals = state.ledger.journals ?? [];
  const held = state.ledger.invoices ?? [];
  const start = booksStartKnown();
  const claims =
    journals.length === 0 ? [] : expenseClaimsFromJournals(journals, start as IsoDate | undefined, claimCarriesGst(), booksCurrency());
  const before = held.filter((i) => i.claim === true);
  if (JSON.stringify(before) === JSON.stringify(claims)) return false;
  state.ledger = { ...state.ledger, invoices: [...held.filter((i) => i.claim !== true), ...claims] };
  state.persistent = await savePart(state.ledger, "invoices");
  return true;
}

/**
 * Whether a claim's cost account carries GST, by the treatment the chart and
 * the rules give it, so a claim's GST goes only on the costs that had any.
 * Matched by code, or by name for an account with none.
 */
function claimCarriesGst(): CarriesGst {
  const known = knownCodes(state.rules, state.ledger.overrides ?? {});
  const file = state.rules as RuleFileShape | undefined;
  const byCode = new Map<string, boolean>();
  const byName = new Map<string, boolean>();
  for (const account of state.chart) {
    const label = labelForChartAccount(account, known);
    const held = (file?.codeTreatments ?? {})[label] ?? chartTreatmentOf(label);
    const treatment = typeof held === "string" ? held : (held as { treatment?: string } | null)?.treatment;
    if (treatment === undefined) continue;
    const carries = treatment === "standard";
    if (account.code.trim() !== "") byCode.set(account.code.trim(), carries);
    else byName.set(account.name.trim().toLowerCase(), carries);
  }
  return (line) => byCode.get(line.accountCode.trim()) ?? byName.get(line.accountName.trim().toLowerCase());
}

/**
 * Every payment against a document, with its date.
 *
 * Bank lines and split parts, from the same assignments the balances use.
 * Payments outside the bank are on the documents themselves.
 */
export function datedInvoicePayments(options: { postedOnly?: boolean } = {}): DatedPayment[] {
  const byId = new Map(state.ledger.transactions.map((t) => [t.id, t]));
  const out: DatedPayment[] = [];
  for (const [id, document] of invoiceAssignments()) {
    // Posted only: a receipt matched by a suggestion nobody has confirmed has
    // no journal, so in the ledger the document is still owing.
    if (options.postedOnly === true && !isPostedBankLine(bankLineOf(id))) continue;
    const colon = id.lastIndexOf(":");
    const direct = byId.get(id);
    if (direct !== undefined) {
      out.push({ document, date: direct.date, amount: direct.amount, ...(direct.currency ? { currency: direct.currency } : {}) });
      continue;
    }
    if (colon < 0) continue;
    const parent = byId.get(id.slice(0, colon));
    const index = Number(id.slice(colon + 1)) - 1;
    const part = parent === undefined ? undefined : (state.ledger.splits ?? {})[parent.id]?.[index];
    if (parent !== undefined && part !== undefined) {
      out.push({ document, date: parent.date, amount: part.amount, ...(parent.currency ? { currency: parent.currency } : {}) });
    }
  }
  return out;
}

/**
 * An entity's own bank accounts, by the account id their lines are posted
 * under, with their names: those given to it, or every one where the books
 * keep one entity.
 */
export function banksOfEntity(entityId: string): { account: string; name: string }[] {
  const model = state.ledger.entities ?? emptyEntityModel();
  const ids = new Set(state.ledger.transactions.map((t) => t.account));
  for (const id of Object.keys(model.banks)) ids.add(id);
  return [...ids]
    .filter((id) => (model.banks[id] ?? []).includes(entityId) || (model.banks[id] === undefined && model.entities.length <= 1))
    .map((id) => ({ account: id, name: bankLabel(id) }));
}

/**
 * Manual journal lines given GST, for the GST return: those of the entity
 * chosen, and of an entity registered for GST.
 */
function journalGstIn(period: { from: string; to: string }): { purchases: OtherPurchase[]; sales: OtherPurchase[] } {
  const chosen = state.entityFilter;
  const entityOf = entityOfCoding();
  const unregistered = unregisteredCode();
  return journalGstFor(state.ledger.manualJournals ?? [], period as { from: IsoDate; to: IsoDate }, (code) => {
    if (unregistered(code)) return false;
    return chosen === "" || entityOf(code) === chosen;
  });
}

/**
 * Bills paid outside the bank lines, for the GST return's Box 11.
 *
 * Only those of the entity chosen, and only an entity registered for GST: a
 * bill with no entity said counts when all of them are showing.
 */
function otherPurchasesFor(period: { from: string; to: string }): OtherPurchase[] {
  return outsidePurchases(invoicesInPlay(), period, documentCounts);
}

/** Sales paid other than through a bank line -- cash at the counter -- for Box 5. */
function otherSalesFor(period: { from: string; to: string }, counted: ReadonlySet<DocumentKey> = new Set()): OtherPurchase[] {
  // A sale already counted when invoiced is not counted again as it is paid.
  return outsideSales(invoicesInPlay().filter((i) => !counted.has(documentKey(i))), period, documentCounts);
}

/**
 * Whether a document's GST belongs on the return showing: the entity chosen's,
 * and an entity registered for GST. One with no entity said counts when all
 * of them are showing.
 */
function documentCounts(doc: Invoice): boolean {
  const model = state.ledger.entities ?? emptyEntityModel();
  const chosen = state.entityFilter;
  if (chosen !== "" && doc.entityId !== chosen) return false;
  const entity = model.entities.find((e) => e.id === doc.entityId);
  return entity === undefined || entity.gstRegistered !== false;
}

export function invoiceBalanceMap(): Map<DocumentKey, InvoiceBalance> {
  // Owing in each document's own currency: a payment in another is turned into it.
  const inCurrency = paymentInDocumentCurrency();
  return invoiceBalancesFor({
    invoices: invoicesInPlay(),
    transactions: state.ledger.transactions,
    splits: state.ledger.splits ?? {},
    assignments: invoiceAssignments(),
    credits: state.ledger.creditNotes ?? {},
    allocations: state.ledger.creditAllocations ?? [],
    ...(inCurrency !== undefined ? { inCurrency } : {}),
  });
}

/**
 * What each document still owes by the answers alone -- what people accepted
 * and what the accounting system said -- with no matcher's guesses. A payment
 * Xero names an invoice for is weighed against this: an invoice a guess gave
 * to the wrong line still owes, as far as Xero is concerned.
 */
export function firmInvoiceBalanceMap(): Map<DocumentKey, InvoiceBalance> {
  const inCurrency = paymentInDocumentCurrency();
  const firm = coreInvoiceAssignments({
    invoices: invoicesToMatch(),
    transactions: state.ledger.transactions,
    accepted: state.ledger.invoiceMatches ?? {},
    splits: state.ledger.splits ?? {},
    guess: false,
  });
  return invoiceBalancesFor({
    invoices: invoicesInPlay(),
    transactions: state.ledger.transactions,
    splits: state.ledger.splits ?? {},
    assignments: firm,
    credits: state.ledger.creditNotes ?? {},
    allocations: state.ledger.creditAllocations ?? [],
    ...(inCurrency !== undefined ? { inCurrency } : {}),
  });
}

/**
 * Exchange differences: on each payment of a document in another currency,
 * and on each balance date for a bank account held in one. None for books
 * with nothing foreign, or with no exchange account in the chart yet.
 */
function exchangeJournals(): PostedJournal[] {
  const books = booksCountry().currency;
  const accounts = exchangeAccounts();
  if (accounts === null) return [];
  const rates = fxRates();
  const foreignDocs = new Map(invoicesInPlay().filter((i) => isPosted(i) && isForeign(i.currency, books)).map((i) => [documentKey(i), i]));
  const payments: DocumentPayment[] = [];
  if (foreignDocs.size > 0) {
    const byId = new Map(state.ledger.transactions.map((t) => [t.id, t]));
    for (const [id, key] of invoiceAssignments()) {
      const invoice = foreignDocs.get(key);
      if (invoice === undefined) continue;
      const direct = byId.get(id);
      const colon = id.lastIndexOf(":");
      const parent = direct ?? (colon < 0 ? undefined : byId.get(id.slice(0, colon)));
      if (parent === undefined) continue;
      const amount = direct !== undefined ? direct.amount : (state.ledger.splits ?? {})[parent.id]?.[Number(id.slice(colon + 1)) - 1]?.amount;
      if (amount === undefined) continue;
      payments.push({ invoice, date: parent.date, amount: Math.abs(amount), currency: parent.currency || books, id });
    }
    for (const invoice of foreignDocs.values()) {
      (invoice.paidOutside ?? []).forEach((p, i) => {
        if (p.writeOff === true) return;
        payments.push({ invoice, date: p.date, amount: Math.abs(p.amount), currency: invoice.currency, id: `paid${i + 1}` });
      });
    }
  }
  const today = localToday();
  const balanceDates = bookYears().map((y) => taxYearEnd(y)).filter((d) => d <= today);
  return [
    ...realisedFxJournals(payments, books, rates, {
      controlFor: (invoice) => documentControl(invoice) ?? (invoice.kind === "sales" ? { code: "610", name: "Accounts Receivable" } : { code: "800", name: "Accounts Payable" }),
      account: accounts.realised,
    }),
    ...revaluationJournals(state.ledger.transactions, books, rates, balanceDates, {
      nameOf: (account) => bankLabel(account),
      account: accounts.unrealised,
    }),
    ...documentRevaluationJournals([...foreignDocs.values()], payments, books, rates, balanceDates, {
      controlFor: (invoice) => documentControl(invoice) ?? (invoice.kind === "sales" ? { code: "610", name: "Accounts Receivable" } : { code: "800", name: "Accounts Payable" }),
      account: accounts.unrealised,
    }),
  ];
}

export function bankLabel(account: string): string {
  // The chart's name where a bank row is linked to the account: "BNZ Visa -
  // Business Card", which is what the person calls it, rather than the feed's
  // "Kea Coffee Tradin" cut short, or an id like kea-coffee-tradin-4996.
  if (chartNames.chart !== state.chart) {
    chartNames.chart = state.chart;
    chartNames.byAccount = new Map(
      state.chart
        .filter((a) => (a.ledgerAccount ?? "").trim() !== "" && a.name.trim() !== "")
        .map((a) => [(a.ledgerAccount ?? "").trim(), a.name.trim()]),
    );
  }
  return chartNames.byAccount.get(account) ?? banks().labels.get(account) ?? account;
}

/** The chart's names for bank accounts, by account, for the chart they came from. */
const chartNames: { chart: unknown; byAccount: Map<string, string> } = { chart: null, byAccount: new Map() };

export function codingProgress(): CodingCounts {
  if (
    caches.coded !== undefined &&
    caches.coded.transactions === state.ledger.transactions &&
    caches.coded.rules === state.rules &&
    // A line coded by hand changes only the overrides: without them here the
    // count stayed as it was until something else changed, and a rule made
    // from that coding said it reached one more line than it did.
    caches.coded.overrides === state.ledger.overrides
  ) {
    return caches.coded.counts;
  }
  const counts = codingCounts(state.ledger.transactions, {
    ...((state.rules as RuleFileShape | undefined) ?? {}),
    overrides: state.ledger.overrides ?? {},
  } as RuleSet);
  caches.coded = { transactions: state.ledger.transactions, rules: state.rules, overrides: state.ledger.overrides, counts };
  return counts;
}

export function cachedChartTreatments(): Map<string, unknown> {
  // Built once and kept until one of the three things it derives from is
  // replaced. It is consulted per transaction, and rebuilding a ninety-row map
  // three thousand times is the difference between a report and a wait.
  // Identity is the key rather than a flag somebody has to remember to clear:
  // the chart, the rules and the ledger are all replaced wholesale, never
  // edited in place, so a stale cache cannot survive a change.
  if (
    caches.chartTreatment !== null &&
    caches.chartTreatment.chart === state.chart &&
    caches.chartTreatment.rules === state.rules &&
    caches.chartTreatment.ledger === state.ledger
  ) {
    return caches.chartTreatment.map;
  }

  // The map itself is core's; what stays here is the cache in front of it.
  const map: Map<string, unknown> = chartTreatments(
    state.chart,
    state.rules,
    state.ledger.overrides ?? {},
  );

  caches.chartTreatment = {
    chart: state.chart,
    rules: state.rules,
    ledger: state.ledger,
    map,
  };
  return map;
}

/**
 * Which codes are accounts of an entity not registered for GST.
 *
 * Asked once for a whole page rather than per line: the answer comes from the
 * entities and the chart, which do not change while a page is drawn. A code
 * with no entity is not in the set, so books that have never been divided
 * into entities are treated exactly as before.
 */
/**
 * The GST rate an account's own setting gives, for the Reconcile row to
 * follow when the account is picked; null where it says nothing the row can
 * show. An account of an entity not registered for GST is always 0%.
 */
export function accountRate(label: string): "0" | "15" | "100" | "free" | "taxed" | null {
  if (label === "") return null;
  if (unregisteredCode()(label)) return "0";
  // Australia's GST-free and input taxed accounts, by name, as the line shows
  // them; New Zealand's zero-rated ones.
  if (booksCountry().id === "au" || booksCountry().id === "nz") {
    const own = accountZeroOrExempt(label);
    if (own === "zero-rated") return "free";
    if (own === "exempt" && booksCountry().id === "au") return "taxed";
    // New Zealand has no rate of its own for exempt: there is no GST on it to
    // claim, so nothing -- not the 15% a line falls back to with no rate.
    if (own === "exempt") return "0";
  }
  const file = state.rules as RuleFileShape | undefined;
  const rate = rateForTreatment((file?.codeTreatments ?? {})[label] ?? chartTreatmentOf(label));
  return rate === "0" || rate === "15" || rate === "100" ? rate : null;
}

/**
 * The entity a coding belongs to, by the account it names, or undefined.
 *
 * What decides whose a line is: the account it is coded to. Which bank account
 * it went through says only whose money paid it.
 */
let entityOfCodingCache: { model: unknown; chart: unknown; rules: unknown; overrides: unknown; fn: (code: string) => string | undefined } | null = null;

export function entityOfCoding(): (code: string) => string | undefined {
  const model = state.ledger.entities ?? emptyEntityModel();
  const c = entityOfCodingCache;
  if (c !== null && c.model === model && c.chart === state.chart && c.rules === state.rules && c.overrides === state.ledger.overrides) return c.fn;
  const fn = entityOfCodingFresh(model);
  entityOfCodingCache = { model, chart: state.chart, rules: state.rules, overrides: state.ledger.overrides, fn };
  return fn;
}

function entityOfCodingFresh(model: EntityModel): (code: string) => string | undefined {
  const byLabel = new Map<string, string>();
  for (const { account, label } of accountsForEditing()) {
    const id = model.accounts[accountEntityKey(account)];
    if (id !== undefined) byLabel.set(label, id);
  }
  return (code) => {
    const direct = byLabel.get(code);
    if (direct !== undefined) return direct;
    const { code: digits, name } = splitAccountLabel(code);
    return model.accounts[accountEntityKey({ code: digits, name })];
  };
}

/**
 * Whether a posted journal belongs in a report narrowed to the chosen entity:
 * it moves one of the entity's own bank accounts, or one of its lines is
 * posted to an account of the entity's. Null when no entity is chosen.
 */
export function journalInEntity(): ((journal: PostedJournal) => boolean) | null {
  if (state.entityFilter === "") return null;
  const entity = state.entityFilter;
  const model = state.ledger.entities ?? emptyEntityModel();
  const banks = new Set(entityBankAccounts());
  const own = (line: { accountCode: string; accountName: string }): boolean =>
    banks.has(line.accountCode) ||
    model.accounts[accountEntityKey({ code: line.accountCode, name: line.accountName })] === entity;
  return (journal) => journal.lines.some(own);
}

let reachCache: { overrides: unknown; model: unknown; transactions: unknown; coded: Map<string, Set<string>> } | null = null;

/**
 * The entities a bank account pays for: the one it belongs to, and every one
 * its lines have been coded to.
 *
 * What the account is for, as against whose it is. The household's card is the
 * household's, but it also pays a rental's repairs, and the AI, the order of
 * the account list and the care taken before a coding becomes a rule all need
 * to know it reaches that far. Read from the codings themselves rather than
 * from ticks somebody has to keep up to date.
 */
export function bankReach(account: string): string[] {
  const model = state.ledger.entities ?? emptyEntityModel();
  const overrides = state.ledger.overrides ?? {};
  if (
    reachCache === null ||
    reachCache.overrides !== overrides ||
    reachCache.model !== model ||
    reachCache.transactions !== state.ledger.transactions
  ) {
    const entityOf = entityOfCoding();
    const accountOf = new Map(state.ledger.transactions.map((t) => [t.id, t.account]));
    const coded = new Map<string, Set<string>>();
    for (const [id, decision] of Object.entries(overrides)) {
      const bank = accountOf.get(id);
      const code = (decision as { code?: string } | undefined)?.code ?? "";
      if (bank === undefined || code === "") continue;
      const whose = entityOf(code);
      if (whose === undefined) continue;
      const set = coded.get(bank) ?? new Set<string>();
      set.add(whose);
      coded.set(bank, set);
    }
    reachCache = { overrides, model, transactions: state.ledger.transactions, coded };
  }
  const ticked = model.banks[account] ?? [];
  const coded = reachCache.coded.get(account) ?? new Set<string>();
  return model.entities.map((e) => e.id).filter((id) => ticked.includes(id) || coded.has(id));
}

/**
 * The suffix an entity's codes carry: the one it was given, or the one its
 * accounts already share, or one made from its name.
 */
function suffixOfEntity(entity: Entity): string {
  if (entity.codeSuffix !== undefined && entity.codeSuffix !== "") return entity.codeSuffix;
  const model = state.ledger.entities ?? emptyEntityModel();
  const counts = new Map<string, number>();
  for (const account of state.chart) {
    if (model.accounts[accountEntityKey(account)] !== entity.id) continue;
    const found = /^\d+([A-Z]{1,3})$/.exec(account.code.trim());
    if (found?.[1] !== undefined) counts.set(found[1], (counts.get(found[1]) ?? 0) + 1);
  }
  const usual = [...counts.entries()].sort((x, y) => y[1] - x[1])[0]?.[0];
  if (usual !== undefined) return usual;
  const taken = new Set(model.entities.filter((e) => e.id !== entity.id).map((e) => e.codeSuffix ?? "").filter((x) => x !== ""));
  return suggestSuffix(entity.name, taken);
}

/** The accounts money between entities posts to, each held in the chart or still to add. */
export function betweenPlan(): PlannedBetweenAccount[] {
  const model = state.ledger.entities ?? emptyEntityModel();
  return betweenAccountPlan(model, state.chart, suffixOfEntity, model.between);
}

/**
 * Add to the chart the accounts money between entities needs and does not
 * have yet, each assigned to its entity. Run when the books open and when the
 * entities change: a new entity, a new owner, a bank account given an owner, a
 * pair set to a loan. Adding an account moves no figure.
 */
export async function ensureBetweenAccounts(): Promise<number> {
  const wanted = betweenPlan().filter((a) => !a.exists);
  if (wanted.length === 0) return 0;
  const model = state.ledger.entities ?? emptyEntityModel();
  const added: Account[] = wanted.map((a) => ({
    code: a.code,
    name: a.name,
    type: a.type,
    taxCode: "No GST",
    description:
      a.role === "introduced"
        ? `Money ${a.person} put in, from another entity's account`
        : a.role === "drawings"
          ? `Money ${a.person} took out, into another entity's account`
          : a.role === "current"
            ? `What ${a.person} has lent to it, or owes it`
            : "A balance owed between the two entities",
  }));
  const accounts = { ...model.accounts };
  for (const account of added) accounts[accountEntityKey(account)] = wanted.find((w) => w.code === account.code)!.entityId;
  const chart = [...state.chart, ...added];
  state.chart = chart;
  state.ledger = { ...state.ledger, chart, entities: { ...model, accounts } };
  state.persistent = await savePart(state.ledger, "chart", "entities");
  await record(
    "chart",
    `Added ${added.length} account${added.length === 1 ? "" : "s"} for money between entities: ${added.map((x) => `${x.code} ${x.name}`).join("; ")}`,
    null,
    added,
  );
  return added.length;
}

let betweenCache: { ledger: unknown; chart: unknown; rules: unknown; value: { journals: PostedJournal[]; accounts: BetweenAccount[] } } | null = null;

/**
 * Money passing between entities, as posted: the ledger's between-entity
 * journals and the accounts they use. Cached until the books, the chart or the
 * rules change, because Actions required asks on every redraw.
 */
export function betweenEntities(): { journals: PostedJournal[]; accounts: BetweenAccount[] } {
  if (betweenCache !== null && betweenCache.ledger === state.ledger && betweenCache.chart === state.chart && betweenCache.rules === state.rules) {
    return betweenCache.value;
  }
  const value = {
    journals: postedJournals().filter((j) => j.source === "between"),
    accounts: betweenPlan().filter((a) => a.exists),
  };
  betweenCache = { ledger: state.ledger, chart: state.chart, rules: state.rules, value };
  return value;
}

export interface BetweenTag {
  /** "Totara Street, paid by Both". */
  label: string;
  /** What the books record for it, account by account. */
  title: string;
}

let tagCache: { value: unknown; byLine: Map<string, PostedJournal> } | null = null;

/**
 * Whether a bank line is for another entity than the one whose account it went
 * through, and if so, said plainly: whose line it is and whose money.
 *
 * `code` is the line's coding (a split line's parts are read from the split).
 * Null for a line that stays with the account's owner, or whose account has no
 * single owner.
 */
export function betweenTagFor(transaction: Transaction, code: string | null): BetweenTag | null {
  const model = state.ledger.entities ?? emptyEntityModel();
  if (model.entities.length < 2) return null;
  const owner = coreBankOwner(model, transaction.account);
  if (owner === undefined) return null;
  const entityOf = entityOfCoding();
  const parts = (state.ledger.splits ?? {})[transaction.id];
  const codes = parts !== undefined ? parts.map((p) => p.code ?? "").filter((c) => c !== "") : code !== null && code !== "" ? [code] : [];
  const nameOf = (id: string): string => model.entities.find((e) => e.id === id)?.name ?? id;
  const others = [...new Set(codes.map((c) => entityOf(c)).filter((id): id is string => id !== undefined && id !== owner))];
  if (others.length === 0) return null;
  const label = `${others.map(nameOf).join(", ")}, ${transaction.amount < 0 ? "paid" : "received"} by ${nameOf(owner)}`;

  // The entries the books hold for it, from the ledger itself.
  const between = betweenEntities();
  if (tagCache === null || tagCache.value !== between) {
    tagCache = { value: between, byLine: new Map(between.journals.map((j) => [j.transactionId, j])) };
  }
  const journal = tagCache.byLine.get(transaction.id);
  const money = (cents: number): string =>
    `$${(Math.abs(cents) / 100).toLocaleString(booksLocale(), { minimumFractionDigits: moneyPlaces(), maximumFractionDigits: moneyPlaces() })}`;
  const title =
    journal === undefined
      ? `Money passing between ${nameOf(owner)} and ${others.map(nameOf).join(", ")}. It is recorded once the line is coded.`
      : "Recorded in the books:\n" +
        journal.lines
          .map((l) => {
            const whose = model.accounts[accountEntityKey({ code: l.accountCode, name: l.accountName })];
            return `${whose !== undefined ? nameOf(whose) : ""}: ${l.accountCode} ${l.accountName} ${money(l.amount)} ${l.amount > 0 ? "debit" : "credit"}`;
          })
          .join("\n");
  return { label, title };
}

/** The between-entity journals for what has been posted, on the chart's accounts. */
let lastChoices: { ledger: unknown; choices: Map<string, LineChoice> } | null = null;

export function betweenJournalsFor(posted: readonly PostedJournal[]): PostedJournal[] {
  const model = state.ledger.entities ?? emptyEntityModel();
  if (model.entities.length < 2) return [];
  const held = new Set(state.ledger.transactions.map((t) => t.account));
  const stored = state.ledger.betweenLines ?? {};
  const result = betweenEntityJournals(posted, {
    model,
    bankOwner: (account) => coreBankOwner(model, account),
    isBank: (code) => held.has(code),
    overrides: model.between,
    plan: betweenPlan().filter((a) => a.exists),
    stored: (id) => stored[id],
  });
  lastChoices = { ledger: state.ledger, choices: result.choices };
  return result.journals;
}

/**
 * The shareholder current accounts to report, in books with several entities:
 * only a company's. A rental's or a person's funds introduced and drawings are
 * their owners' equity, and counted in, every payment between the two sides
 * cancelled out. The chosen entity's where it is a company, every company's
 * on All entities. Undefined in books with one entity, where the chart's own
 * names decide; null where the chosen entity is not a company.
 */
/** A company, an LTC included: a separate person that is not a trust or a society. */
export function isCompanyEntity(e: Entity): boolean {
  return isSeparatePerson(e) && e.kind !== "trust" && e.kind !== "nonprofit" && e.structure !== "trust";
}

export function companyCurrentAccounts(everyCompany = false): { introducedCodes: string[]; drawingsCodes: string[] } | null | undefined {
  const model = state.ledger.entities ?? emptyEntityModel();
  if (model.entities.length < 2) return undefined;
  const isCompany = isCompanyEntity;
  const chosen = everyCompany ? undefined : model.entities.find((e) => e.id === state.entityFilter);
  if (chosen !== undefined && !isCompany(chosen)) return null;
  const companies = new Set((chosen !== undefined ? [chosen] : model.entities.filter(isCompany)).map((e) => e.id));
  if (companies.size === 0) return null;
  const found = state.chart.filter(
    (a) => isShareholderCurrentAccount(a.code, a.name, a.type ?? "") && companies.has(model.accounts[accountEntityKey(a)] ?? ""),
  );
  return {
    introducedCodes: found.filter((a) => !/drawing/i.test(a.name)).map((a) => a.code),
    drawingsCodes: found.filter((a) => /drawing/i.test(a.name)).map((a) => a.code),
  };
}

/**
 * Each shareholder's current account balance at a day, company by company:
 * their own current account in full, and their share of the accounts held
 * jointly. Credit positive, so a negative closing is an overdrawn account.
 * The Shareholder current accounts report, Actions required and Money between
 * entities all read this, so they cannot disagree about who owes whom.
 */
export function shareholderPositions(
  from: IsoDate,
  to: IsoDate,
): { entityId: string; schedule: ShareholderSchedule; parts: ShareholderShare[] }[] {
  const model = state.ledger.entities ?? emptyEntityModel();
  const owners = betweenPlan().filter((a) => a.exists && a.role === "current");
  const journals = postedJournals();
  const out: { entityId: string; schedule: ShareholderSchedule; parts: ShareholderShare[] }[] = [];
  for (const company of model.entities) {
    const shareholders = company.shareholders ?? [];
    if (!isCompanyEntity(company) || shareholders.length === 0) continue;
    const found = state.chart.filter(
      (a) => isShareholderCurrentAccount(a.code, a.name, a.type ?? "") && model.accounts[accountEntityKey(a)] === company.id,
    );
    if (found.length === 0) continue;
    const schedule = shareholderSchedule({
      from,
      to,
      journals,
      ...(state.ledger.openingBalances ? { openingBalances: state.ledger.openingBalances } : {}),
      chart: state.chart,
      accounts: {
        introducedCodes: found.filter((a) => !/drawing/i.test(a.name)).map((a) => a.code),
        drawingsCodes: found.filter((a) => /drawing/i.test(a.name)).map((a) => a.code),
      },
    });
    const own = Object.fromEntries(owners.filter((a) => a.entityId === company.id).map((a) => [a.code, a.person]));
    out.push({ entityId: company.id, schedule, parts: splitByShareholding(schedule, shareholders, own) });
  }
  return out;
}

/** Every shareholder's current account at a day, for `owedBetween`. */
export function shareholderClosings(asAt: IsoDate): { entityId: string; person: string; closing: Cents }[] {
  return shareholderPositions(asAt, asAt).flatMap((company) =>
    company.parts.map((part) => ({ entityId: company.entityId, person: part.name, closing: part.closing })),
  );
}

/**
 * The journals and opening balances of the entity chosen at the top: each line
 * by the rule the between-entity journals follow, so an uncoded line stays
 * with the bank account that moved. Everything, with no entity chosen or
 * only one entity in the books. The balance sheet, the IR10 and the Excel
 * extract all narrow this way, so they agree.
 */
export function entityView(
  journals: readonly PostedJournal[],
  opening: OpeningBalances | undefined,
): { journals: PostedJournal[]; opening: OpeningBalances | undefined } {
  const entity = state.entityFilter;
  const model = state.ledger.entities ?? emptyEntityModel();
  if (entity === "" || model.entities.length < 2) return { journals: [...journals], opening };
  const banks = new Set(entityBankAccounts());
  const mine = (code: string, name = ""): boolean =>
    banks.has(code) || model.accounts[accountEntityKey({ code, name })] === entity;
  const owners = postedLineOwners();
  const kept = journals
    .map((j) => {
      const whose = owners(j);
      return { ...j, lines: j.lines.filter((l, i) => (whose[i] !== undefined ? whose[i] === entity : mine(l.accountCode, l.accountName))) };
    })
    .filter((j) => j.lines.length > 0);
  if (opening === undefined) return { journals: kept, opening };
  const only = (accounts: Record<string, Cents>): Record<string, Cents> =>
    Object.fromEntries(Object.entries(accounts).filter(([code]) => mine(code)));
  return {
    journals: kept,
    opening: {
      ...opening,
      accounts: only(opening.accounts),
      ...(opening.byDate !== undefined
        ? { byDate: Object.fromEntries(Object.entries(opening.byDate).map(([d, a]) => [d, only(a as Record<string, Cents>)])) }
        : {}),
    },
  };
}

/**
 * Whose each line of a posted journal is, in books with several entities, by
 * the rule the between-entity journals follow: an uncoded line goes with the
 * bank account that moved. Undefined for every line in books with one entity.
 */
export function postedLineOwners(): (journal: PostedJournal) => (string | undefined)[] {
  const model = state.ledger.entities ?? emptyEntityModel();
  if (model.entities.length < 2) return (journal) => journal.lines.map(() => undefined);
  const held = new Set(state.ledger.transactions.map((t) => t.account));
  const stored = state.ledger.betweenLines ?? {};
  const options = {
    model,
    bankOwner: (account: string) => coreBankOwner(model, account),
    isBank: (code: string) => held.has(code),
    stored: (id: string) => stored[id],
  };
  return (journal) => {
    const derived = lineOwners(journal, options);
    // Principle P9: honour frozen entityId on Persisted-GL lines so entity reassignments don't shift history.
    return journal.lines.map((line, i) => (line.entityId && line.entityId !== "" ? line.entityId : derived[i]));
  };
}

/**
 * Store, with each line confirmed since the last save, the choice it was
 * posted with: whose money paid it and how the money between entities is
 * recorded. From then on the line keeps it, whatever the settings or the
 * account's owner become; changing it is a deliberate act (see
 * `applyBetweenNow`). A line coded afresh to other entities is stored afresh;
 * a line no longer confirmed loses its choice and follows the settings again.
 *
 * Run as the first step of every save, so the choice is written by the save
 * that confirmed the line.
 */
/** Confirmed lines whose stored choice differs from what the settings say now, by test. */
export function betweenLinesDiffering(test: (id: string, choice: LineChoice) => boolean): string[] {
  return Object.entries(state.ledger.betweenLines ?? {})
    .filter(([id, choice]) => test(id, choice))
    .map(([id]) => id);
}

/**
 * Record some confirmed lines' money between entities as the settings say now:
 * the deliberate act a change of setting or owner needs before it reaches
 * lines already confirmed. Lines in a locked year are left as they are.
 * Recorded in History, and undone there.
 */
export async function applyBetweenNow(ids: readonly string[], what: string): Promise<{ applied: number; locked: number }> {
  const model = state.ledger.entities ?? emptyEntityModel();
  const yearLock = state.ledger.lockDates?.year;
  const dateOf = new Map(state.ledger.transactions.map((t) => [t.id, t.date]));
  const chosen = new Set(ids.filter((id) => yearLock === undefined || (dateOf.get(id) ?? "9999") > yearLock));
  const locked = ids.length - chosen.size;
  if (chosen.size === 0) return { applied: 0, locked };
  const stored = state.ledger.betweenLines ?? {};
  const held = new Set(state.ledger.transactions.map((t) => t.account));
  const posted = postedJournals().filter((j) => j.source !== "between");
  const fresh = betweenEntityJournals(posted, {
    model,
    bankOwner: (account) => coreBankOwner(model, account),
    isBank: (code) => held.has(code),
    overrides: model.between,
    plan: betweenPlan().filter((a) => a.exists),
    stored: (id) => (chosen.has(id) ? undefined : stored[id]),
  }).choices;
  const before = state.ledger.betweenLines ?? {};
  const next = { ...before };
  let applied = 0;
  for (const id of chosen) {
    const choice = fresh.get(id);
    if (choice === undefined) continue;
    next[id] = choice;
    applied += 1;
  }
  state.ledger = { ...state.ledger, betweenLines: next };
  state.persistent = await savePart(state.ledger);
  await record("betweenLines", `${what}: ${applied} confirmed line${applied === 1 ? "" : "s"}`, before, next);
  return { applied, locked };
}

export function storeBetweenChoices(ledger: StoredLedger): StoredLedger {
  if (ledger !== state.ledger) return ledger;
  const model = ledger.entities ?? emptyEntityModel();
  if (model.entities.length < 2) return ledger;
  postedJournals();
  if (lastChoices === null || lastChoices.ledger !== ledger) return ledger;
  const overrides = ledger.overrides ?? {};
  const splits = ledger.splits ?? {};
  const transfers = ledger.transfers ?? {};
  const isBankLine = new Set(ledger.transactions.map((t) => t.id));
  const confirmed = (id: string): boolean =>
    !isBankLine.has(id) || overrides[id]?.confirmed === true || splits[id] !== undefined || transfers[id] !== undefined;
  const before = ledger.betweenLines ?? {};
  const next: Record<string, LineChoice> = { ...before };
  let changed = false;
  for (const [id, choice] of lastChoices.choices) {
    if (!confirmed(id)) continue;
    const had = before[id];
    const same =
      had !== undefined &&
      Object.keys(had.with).sort().join("|") === Object.keys(choice.with).sort().join("|");
    if (same) continue;
    next[id] = choice;
    changed = true;
  }
  for (const id of Object.keys(next)) {
    if (isBankLine.has(id) && !confirmed(id)) {
      delete next[id];
      changed = true;
    }
  }
  if (!changed) return ledger;
  const stamped = { ...ledger, betweenLines: next };
  state.ledger = stamped;
  return stamped;
}

/**
 * Store, on every confirmed line that has none, the GST it shows now.
 *
 * A confirmed line keeps its own GST: registration, rules and the chart only
 * suggest it for lines not yet confirmed. That holds only if the GST is stored
 * with the line, and some ways of confirming (bulk confirmations among them)
 * stored the account alone. Stored as it is shown, so no figure moves.
 * Returns the new overrides and splits, and what changed, or null if nothing.
 */
function confirmedGstToStore(): {
  overrides: Record<string, TransactionOverride>;
  splits: NonNullable<StoredLedger["splits"]>;
  batch: { id: string; before: TransactionOverride | null }[];
  splitIds: string[];
} | null {
  const current = state.ledger.overrides ?? {};
  const currentSplits = state.ledger.splits ?? {};
  const unregistered = unregisteredCode();
  const missing = Object.entries(current).filter(
    ([, o]) =>
      o.confirmed === true &&
      (o.treatment === undefined ||
        // Shown with no GST only because its entity is not registered.
        (o.code !== undefined && o.treatment !== "out-of-scope" && unregistered(o.code) && state.ledger.gstKeptFrom === undefined)),
  );
  const partsMissing = Object.entries(currentSplits).filter(([, parts]) => parts.some((p) => p.code !== undefined && p.treatment === undefined));
  if (missing.length === 0 && partsMissing.length === 0) return null;

  const engine = reportEngine();
  if (engine === null) return null;
  const byId = new Map(engine.transactions.map((t) => [t.id, t]));
  const overrides = { ...current };
  const batch: { id: string; before: TransactionOverride | null }[] = [];
  for (const [id, override] of missing) {
    let treatment: GstTreatment;
    let side: GstSide;
    if (override.treatment !== undefined) {
      treatment = "out-of-scope";
      side = "none";
    } else {
      const line = byId.get(id);
      if (line === undefined) continue;
      const shown = engine.classify(line);
      treatment = shown.treatment;
      side = shown.side;
    }
    batch.push({ id, before: override });
    overrides[id] = { ...override, treatment, side };
  }
  const splits = { ...currentSplits };
  const splitIds: string[] = [];
  for (const [id, parts] of partsMissing) {
    splits[id] = parts.map((part, index) => {
      if (part.code === undefined || part.treatment !== undefined) return part;
      const line = byId.get(splitPartId(id, index));
      if (line === undefined) return part;
      const shown = engine.classify(line);
      return { ...part, treatment: shown.treatment, side: shown.side };
    });
    splitIds.push(id);
  }
  if (batch.length === 0 && splitIds.length === 0) return null;
  return { overrides, splits, batch, splitIds };
}

/**
 * Once, as books open: store the GST every confirmed line shows today where it
 * has none stored. In memory; the caller saves it and records it in History.
 * Null when there was nothing to store.
 */
export function keepConfirmedGst(): { batch: { id: string; before: TransactionOverride | null }[]; splitIds: string[] } | null {
  const found = confirmedGstToStore();
  const first = state.ledger.gstKeptFrom === undefined;
  if (found === null) {
    if (first) state.ledger = { ...state.ledger, gstKeptFrom: localToday() };
    return first ? { batch: [], splitIds: [] } : null;
  }
  state.ledger = {
    ...state.ledger,
    overrides: found.overrides,
    splits: found.splits,
    gstKeptFrom: state.ledger.gstKeptFrom ?? localToday(),
  };
  return { batch: found.batch, splitIds: found.splitIds };
}

/**
 * Before every save: a line confirmed by any route, without its GST, gets the
 * GST it shows stored with it, in the same save.
 */
export function storeConfirmedGst(ledger: StoredLedger): StoredLedger {
  if (ledger !== state.ledger) return ledger;
  const found = confirmedGstToStore();
  if (found === null) return ledger;
  const stored = { ...ledger, overrides: found.overrides, splits: found.splits };
  state.ledger = stored;
  return stored;
}

/**
 * A confirmed line whose GST does not follow its entity's registration: GST on
 * a line of an entity not registered, or no GST on a line of a registered one
 * coded to an account that usually carries it. The lines to look at after a
 * change of registration; most of the second kind are right (an overseas
 * purchase), which is why each is a decision on Reconcile.
 */
export function gstDiffers(one: Suggestion): boolean {
  if (one.code === null || one.code === "") return false;
  const override = (state.ledger.overrides ?? {})[one.transaction.id];
  if (override?.confirmed !== true) return false;
  if ((state.ledger.transfers ?? {})[one.transaction.id] !== undefined) return false;
  const whose = entityOfCoding()(one.code);
  if (whose === undefined) return false;
  const entity = (state.ledger.entities ?? emptyEntityModel()).entities.find((e) => e.id === whose);
  if (entity === undefined) return false;
  const carries = one.classification.treatment === "standard";
  if (entity.gstRegistered === false) return carries;
  if (carries) return false;
  const file = state.rules as RuleFileShape | undefined;
  const usual = (file?.codeTreatments ?? {})[one.code] ?? chartTreatmentOf(one.code);
  const usualTreatment = typeof usual === "string" ? usual : (usual as { treatment?: string } | null)?.treatment;
  return usualTreatment === "standard";
}

export function unregisteredCode(): (code: string) => boolean {
  // Asked once for every line by Accept all, and it reads the whole chart:
  // eight thousand lines accepted spent most of a minute here. Worked out
  // once for the work in hand, while the books, chart and rules are the same.
  const held = unregisteredHeld;
  if (held !== null && held.ledger === state.ledger && held.chart === state.chart && held.rules === state.rules) {
    return held.test;
  }
  const test = unregisteredCodeNow();
  unregisteredHeld = { test, ledger: state.ledger, chart: state.chart, rules: state.rules };
  queueMicrotask(() => {
    if (unregisteredHeld?.test === test) unregisteredHeld = null;
  });
  return test;
}

let unregisteredHeld: { test: (code: string) => boolean; ledger: unknown; chart: unknown; rules: unknown } | null =
  null;

function unregisteredCodeNow(): (code: string) => boolean {
  const model = state.ledger.entities ?? emptyEntityModel();
  const unregistered = new Set(
    model.entities.filter((e) => e.gstRegistered === false).map((e) => e.id),
  );
  if (unregistered.size === 0) return () => false;
  const codes = new Set<string>();
  for (const { account, label } of accountsForEditing()) {
    const id = model.accounts[accountEntityKey(account)];
    if (id !== undefined && unregistered.has(id)) codes.add(label);
  }
  return (code) => codes.has(code);
}

/**
 * Which side of the GST return an account is on, from its type.
 *
 * For an account whose tax code does not say -- one added here rather than
 * loaded from a chart -- so that a refund to it lands on the side its
 * account is on, not the side its sign suggests.
 */
export function accountSideOf(label: string): "sales" | "purchases" | undefined {
  const { code, name } = splitAccountLabel(label);
  const account =
    (code !== "" ? state.chart.find((a) => a.code.trim() === code) : undefined) ??
    state.chart.find((a) => a.name.trim().toLowerCase() === name.trim().toLowerCase());
  const side = account === undefined ? undefined : gstSideForType(account.type);
  return side === "sales" || side === "purchases" ? side : undefined;
}

/** What every GST resolver in the app is told about the chart. */
export function gstLookups(): {
  chartTreatment: (code: string) => unknown | null;
  sideOf: (code: string) => "sales" | "purchases" | undefined;
  unregisteredBank: (account: string) => boolean;
} {
  return {
    chartTreatment: (code) => chartTreatmentOf(code),
    sideOf: accountSideOf,
    unregisteredBank: unregisteredBank(),
  };
}

/**
 * Whether a bank account's uncoded lines carry no GST: none of its entities is
 * registered for GST.
 *
 * GST follows the entities a bank account is for: GST if any one of them is
 * registered, none if none is. In books of one entity, every bank account is
 * that entity's. A bank account ticked to nobody has no registered entity, so
 * no GST either -- it used to fall back to GST, which put GST on lines nobody
 * had said belonged to a registered entity. Books with no entities set up yet
 * say nothing, and are left to the defaults.
 */
export function unregisteredBank(): (account: string) => boolean {
  const model = state.ledger.entities ?? emptyEntityModel();
  if (model.entities.length === 0) return () => false;
  const registered = new Set(
    model.entities.filter((e) => e.gstRegistered !== false).map((e) => e.id),
  );
  const only = model.entities.length === 1 ? model.entities[0]?.id : undefined;
  return (account) => {
    const ticked = model.banks[account] ?? [];
    const ids = ticked.length === 0 && only !== undefined ? [only] : ticked;
    return ids.every((id) => !registered.has(id));
  };
}

export function chartTreatmentOf(label: string): unknown | null {
  return cachedChartTreatments().get(label) ?? null;
}

/**
 * Whether an account is GST-free (zero-rated) or input taxed (exempt), by the
 * treatment set for it here or its chart tax code. A line confirmed at 0% on
 * such an account keeps that treatment outside New Zealand, where the BAS
 * counts both (G1, G2 to G4, G14) and "no GST" would leave them out.
 */
export function accountZeroOrExempt(label: string): "zero-rated" | "exempt" | null {
  const set = ((state.rules as { codeTreatments?: Record<string, unknown> } | undefined)?.codeTreatments ?? {})[label];
  const held = set ?? chartTreatmentOf(label);
  const treatment = typeof held === "string" ? held : (held as { treatment?: string } | null)?.treatment;
  return treatment === "zero-rated" || treatment === "exempt" ? treatment : null;
}

/**
 * Coding and GST, set up once for a report.
 *
 * Splits are expanded first: a payment divided across accounts reaches the
 * profit figure as its parts, not as whichever code the parent carries.
 */
export function reportEngine(): CodingEngine | null {
  // Coding and GST treatment are decided together in core, because a
  // correction to either has to reach both. This says only where the app keeps
  // the inputs -- and passes the chart lookup rather than repeating it, so a
  // report and the Entities page cannot come to different answers.
  return codingEngine({
    // In the books' currency: a line in another is converted at its date's rate.
    transactions: accountingLines(),
    splits: accountingSplitParts(),
    overrides: state.ledger.overrides ?? {},
    ...(state.rules ? { rules: state.rules as RuleFileShape } : {}),
    chartTreatment: (code: string) => chartTreatmentOf(code) as never,
    sideOf: accountSideOf,
    unregistered: unregisteredCode(),
    unregisteredBank: unregisteredBank(),
  });
}

/**
 * A dropped file as CSV text, whichever of the two shapes it arrived in.
 *
 * The readers here are written against the CSV a system exports, because that
 * is where the column names are stable. But the same report often comes out of
 * the same system as a spreadsheet -- Xero's Journal Report does -- and
 * refusing it means going back to export it again in another format, knowing
 * to. The sheet is turned into the text the reader already understands.
 */
export async function asCsvText(name: string, bytes: Uint8Array): Promise<string> {
  // The old Excel format: QuickBooks Online exports its lists in it.
  if (isXls(bytes)) {
    const sheet = readXls(bytes).sheets[0];
    if (sheet !== undefined) return sheetToCsv(sheet);
  }
  // A spreadsheet is a zip, and every zip starts "PK". Checked as well as the
  // extension, because a spreadsheet saved as .csv is still a zip inside.
  const zipped = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (/[.]xlsx$/i.test(name) || zipped) {
    const workbook = await readXlsx(bytes);
    const sheet = workbook.sheets[0];
    if (sheet !== undefined) return sheetToCsv(sheet);
  }

  // A plain UTF-8 read mangles anything written in Windows-1252, which is what
  // Xero writes. `decodeText` tries UTF-8 strictly and falls back.
  return decodeText(bytes);
}

/**
 * What each disposed asset sold for, as the journal report's disposal journals
 * say.
 *
 * Read rather than asked for: the other system has already posted the sale,
 * and its journal carries everything needed to work the proceeds back out.
 */
export function importedAssetProceeds(): Map<string, Cents> {
  return proceedsFromDisposalJournals({
    assets: state.ledger.assets ?? [],
    journals: state.ledger.journals ?? [],
    transactions: state.ledger.transactions,
    ...depreciationRules(),
  });
}

/**
 * The proceeds the disposals are posted with.
 *
 * An amount entered by hand wins, because it is a person's decision; the
 * journal report fills in every disposal nobody has entered.
 */
export function assetProceedsInUse(): Record<string, Cents> {
  return {
    ...Object.fromEntries(importedAssetProceeds()),
    ...(state.ledger.assetProceeds ?? {}),
  };
}

function disposalJournals(options: {
  resolveAccount: (code: string) => { code: string; name: string };
}): PostedJournal[] {
  return coreDisposalJournals({
    assets: state.ledger.assets ?? [],
    proceeds: assetProceedsInUse(),
    transactions: accountingLines(),
    chart: state.chart,
    posting: options,
    alsoYears: disposalYears(),
    ...depreciationRules(),
  });
}

/**
 * The years a disposal can post in beyond those the bank lines reach: every
 * year the books reach (invoices, journals, pay runs), and the year of a sale
 * already made. A sale dated after the last bank line was saved and never
 * posted. One dated still to come waits, as before, for its year.
 */
function disposalYears(): number[] {
  const today = localToday();
  return [
    ...bookYears(),
    ...(state.ledger.assets ?? []).flatMap((a) =>
      a.disposed !== null && a.disposed <= today ? [taxYearOf(a.disposed)] : [],
    ),
  ];
}

/**
 * Accounts the disposals post to that the chart does not hold: a loss on sale,
 * a capital gain or depreciation recovered, for a chart that has none. Until
 * they are added the balance sheet sets them out as not placed.
 */
export function disposalAccountsMissing(): { role: string; code: string; name: string; type: string }[] {
  return coreDisposalAccountsNeeded({
    assets: state.ledger.assets ?? [],
    proceeds: assetProceedsInUse(),
    transactions: accountingLines(),
    chart: state.chart,
    alsoYears: disposalYears(),
    ...depreciationRules(),
  });
}

/**
 * Add them, each to the entity its code's ending belongs to (470KC beside
 * 710KC), as the asset it was sold from is. The count added.
 */
export async function addDisposalAccounts(): Promise<number> {
  const missing = disposalAccountsMissing();
  if (missing.length === 0) return 0;
  const ending = codeEnding;
  const model = state.ledger.entities;
  const added: Account[] = missing.map((m) => ({
    code: m.code,
    name: m.name,
    type: m.type,
    taxCode: "No GST",
    description: m.role === "loss" ? "What an asset sold for below its book value." : m.role === "gain" ? "What an asset sold for above its cost." : "Depreciation claimed and recovered when an asset sold above its book value.",
  }));
  const before = state.chart;
  const chart = [...state.chart, ...added];
  state.chart = chart;
  if (model !== undefined && model.entities.length > 0) {
    const accounts = { ...model.accounts };
    for (const account of added) {
      const sibling = before.find(
        (a) => /fixed asset/i.test(a.type) && ending(a.code) === ending(account.code) && model.accounts[accountEntityKey(a)] !== undefined,
      );
      const entity = sibling !== undefined ? model.accounts[accountEntityKey(sibling)] : model.entities.length === 1 ? model.entities[0]!.id : undefined;
      if (entity !== undefined) accounts[accountEntityKey(account)] = entity;
    }
    state.ledger = { ...state.ledger, chart, entities: { ...model, accounts } };
    state.persistent = await savePart(state.ledger, "chart", "entities");
  } else {
    state.ledger = { ...state.ledger, chart };
    state.persistent = await savePart(state.ledger, "chart");
  }
  await record("chartImport", `Added for disposals: ${added.map((a) => `${a.code} ${a.name}`).join("; ")}`, before, chart);
  return added.length;
}

/**
 * Add one account the books already post to and the chart does not hold, so
 * what is posted there is placed. It goes to the entity its code's ending
 * belongs to (470KC beside 710KC), or the only entity. False when the chart
 * has the code already.
 */
export async function addPostedAccount(code: string, name: string, type: string, entityId?: string): Promise<boolean> {
  const wanted = code.trim();
  if (wanted === "" || state.chart.some((a) => a.code.trim() === wanted)) return false;
  // No tax code for income or an expense: while missing, its lines were taken
  // as standard-rated, and "No GST" here would quietly take them off the GST
  // return. The person sets it; a balance-sheet account carries none.
  const taxCode = isProfitAndLossType(type) ? "" : "No GST";
  const account: Account = { code: wanted, name: name.trim() || wanted, type, taxCode, description: "" };
  // The letters a code ends in name its entity (470KC beside 710KC).
  const ending = (c: string): string => /[A-Za-z]+$/.exec(c.trim())?.[0] ?? "";
  const before = state.chart;
  const chart = [...state.chart, account];
  state.chart = chart;
  const model = state.ledger.entities;
  if (model !== undefined && model.entities.length > 0) {
    // Whose its ending says, where it says one entity's; a plain code in books
    // whose plain codes belong to several entities is left for the person.
    const owners = new Set(
      before
        .filter((a) => a.code.trim() !== "" && ending(a.code) === ending(wanted))
        .map((a) => model.accounts[accountEntityKey(a)])
        .filter((id): id is string => id !== undefined),
    );
    // An entity the caller names is the one: a deposits account for the bank
    // line's owner, whatever its code says.
    const named = entityId !== undefined && model.entities.some((e) => e.id === entityId) ? entityId : undefined;
    const entity = named ?? (owners.size === 1 ? [...owners][0] : model.entities.length === 1 ? model.entities[0]!.id : undefined);
    const accounts = entity === undefined ? model.accounts : { ...model.accounts, [accountEntityKey(account)]: entity };
    state.ledger = { ...state.ledger, chart, entities: { ...model, accounts } };
    state.persistent = await savePart(state.ledger, "chart", "entities");
  } else {
    state.ledger = { ...state.ledger, chart };
    state.persistent = await savePart(state.ledger, "chart");
  }
  await record("chartImport", `Added ${wanted} ${account.name} (${type}), already posted to`, before, chart);
  return true;
}

function depreciationJournals(): PostedJournal[] {
  // The matching and the arithmetic are in core, where they are tested. The
  // `resolveAccount` this used to take was never read.
  //
  // Books that post depreciation once a year stop at the last year end, in
  // the derived books, the upgrade and every run alike: the button alone
  // honouring it left the upgrade posting the year in progress month by month.
  const through = depreciationAsAt(localToday() as IsoDate);
  return coreDepreciationJournals({
    assets: state.ledger.assets ?? [],
    transactions: accountingLines(),
    chart: state.chart,
    // Today where the books are kept: the year in progress is posted month by month.
    today: localToday(),
    // Each asset type's own expense account, where Settings chose one.
    expenseFor: (type) => state.ledger.settings?.assetExpense?.[type],
    ...depreciationRules(),
  }).filter((j) => j.date <= through);
}

/**
 * Post the ledger as double entry.
 *
 * Postings are derived, not stored: recomputed from the transaction and its
 * coding every time, so correcting a rule corrects the journal. The bank data
 * stays the source of truth.
 *
 * Split lines are posted from their expanded rows rather than their raw parts,
 * because a part written without a side has one resolved for it from the
 * direction of the money — posting the raw part would silently drop its GST.
 */
/**
 * The journals property manager statements imply, for the ones that add up.
 *
 * One that does not is left out rather than posted with its gap, the same rule
 * a manual journal is held to; the statements page says why.
 */
export function agentStatementJournals(): ManualJournal[] {
  return (state.ledger.agentStatements ?? [])
    .filter((statement) => agentStatementProblems(statement).length === 0)
    .map((statement) => agentStatementJournal(statement));
}

/** The inventory and cost of sales accounts stock is posted between, where the chart has them. */
export function stockAccounts(): { inventory?: { code: string; name: string }; cost?: { code: string; name: string } } {
  const inventory = state.chart.find(
    (a) => /inventory|stock on hand/i.test(a.name) && !/expense|adjust/i.test(a.name) && /asset|inventory/i.test(canonicalType(a.type)),
  );
  // Cost of goods sold before Purchases: stock sold is a cost of goods sold,
  // and Xero's chart lists 300 Purchases first.
  const costOfSales = state.chart.filter((a) => isCostOfSalesType(a.type));
  const cost =
    costOfSales.find((a) => /cost of (goods|sales)/i.test(a.name)) ??
    costOfSales.find((a) => /purchases/i.test(a.name)) ??
    costOfSales[0];
  return {
    ...(inventory !== undefined ? { inventory: { code: inventory.code.trim(), name: inventory.name } } : {}),
    ...(cost !== undefined ? { cost: { code: cost.code.trim(), name: cost.name } } : {}),
  };
}

/**
 * Where opening stock's other side goes: the opening equity. The chart's
 * Historical adjustment account, as Xero sets opening balances against, or its
 * retained earnings; failing both, an equity account by name.
 */
export function openingStockAccount(): { code: string; name: string } | undefined {
  // By the list's own names, so "Owner's Equity" is equity. Failing those by
  // name, the chart's only equity account: with none found, opening stock was
  // not posted at all, and nothing said so.
  const type = (a: Account): string => canonicalType(a.type);
  const equity = state.chart.filter((a) => a.code.trim() !== "" && type(a) === "equity");
  // Only an account with a code: a journal to a blank code is no posting at all.
  const coded = state.chart.filter((a) => a.code.trim() !== "");
  const found =
    coded.find((a) => type(a) === "historical") ??
    coded.find((a) => type(a) === "retained earnings") ??
    equity.find((a) => /opening|retained/i.test(a.name)) ??
    (equity.length === 1 ? equity[0] : undefined);
  return found === undefined ? undefined : { code: found.code.trim(), name: found.name };
}

/**
 * Whether a document is the chosen entity's, with one chosen at the top: by
 * its own entity, or its lines' accounts. Every list of invoices narrows by
 * this, so a page and its pickers agree (F34).
 */
export function inChosenEntity(invoice: Invoice): boolean {
  if (state.entityFilter === "") return true;
  const model = state.ledger.entities ?? emptyEntityModel();
  return invoice.entityId !== undefined
    ? invoice.entityId === state.entityFilter
    : invoice.lines.some((l) => model.accounts[l.accountCode.trim()] === state.entityFilter);
}

/** The chosen entity's name, or "" with none chosen. */
export function chosenEntityName(): string {
  if (state.entityFilter === "") return "";
  return (state.ledger.entities?.entities ?? []).find((e) => e.id === state.entityFilter)?.name ?? "";
}

/** Each stocked product's invoices and bills, as the stock tracking reads them. */
export function stockTracked(
  adjustments: readonly StockAdjustment[] = state.ledger.stockAdjustments ?? [],
  /** The invoices and bills to read, where not the books' own: a change being weighed. */
  invoices?: readonly Invoice[],
): ReturnType<typeof trackStock> | null {
  const items = state.ledger.items ?? [];
  if (!items.some((i) => isTrackedItem(i))) return null;
  const inPlay =
    invoices === undefined
      ? invoicesInPlay()
      : documentsInPlay([...invoices], booksStartKnown() as IsoDate | undefined, state.ledger.openingDocuments ?? []);
  const documents = inPlay
    .filter(isPosted)
    .map((i) => ({
      number: i.number,
      kind: i.kind,
      issued: i.issued,
      credit: isCreditDocument(i),
      lines: i.lines.map((l) => ({
        ...(l.itemCode !== undefined ? { itemCode: l.itemCode } : {}),
        ...(l.quantity !== undefined ? { quantity: l.quantity } : {}),
        net: l.net,
        description: l.description,
      })),
    }));
  return trackStock(items, documents, state.ledger.stockCounts ?? [], adjustments);
}

/**
 * Why saving these invoices and bills in place of the books' own is refused,
 * or null: when it would take a tracked product below nothing on hand, as
 * Xero refuses, on any day from then on. Selling it before it is bought,
 * deleting the bill that brought it in, or moving a sale earlier all count.
 * A product already short is held to no worse.
 */
export function stockShortRefusal(next: readonly Invoice[]): string | null {
  const before = stockTracked();
  if (before === null) return null;
  const after = stockTracked(undefined, next);
  if (after === null) return null;
  const items = state.ledger.items ?? [];
  const made = newStockShortfalls(stockShortfalls(items, before.history), stockShortfalls(items, after.history));
  if (made.length === 0) return null;
  const said = made
    .map((s) => `${s.name}: ${Math.round(s.onHand * 100) / 100} on hand on ${s.date}`)
    .join("; ");
  return (
    `Not saved: this would leave less than nothing on hand (${said}). ` +
    "Enter the bill that brings the stock in first, or record opening stock on Products and services."
  );
}

/**
 * The cost of stocked products sold (and single-item stock adjustments), from
 * inventory to cost of goods sold, on each document's date. Derived each time,
 * as depreciation is.
 */
/**
 * Records kept in their own registers that post nothing, and so are missing
 * from every report: pay runs before their accounts are chosen, stock sold
 * with no Inventory or Cost of Goods Sold account, and assets disposed of
 * with no sale price entered. Each is said, with where it is put right,
 * rather than left out quietly (Principle P7).
 */
export function postingNowhere(): { what: string; count: number; fix: string; page: string }[] {
  const out: { what: string; count: number; fix: string; page: string }[] = [];
  const nzRuns = state.ledger.payroll?.payRuns?.length ?? 0;
  if (nzRuns > 0 && payrollAccounts() === null) {
    out.push({ what: "pay runs", count: nzRuns, fix: "choose the accounts pay runs post to on Payroll", page: "payroll" });
  }
  const usRuns = state.ledger.usPayroll?.payRuns?.length ?? 0;
  const usPosted = usRuns === 0 ? 0 : usPayRunJournals().length;
  if (usRuns > usPosted) {
    out.push({ what: "US pay runs", count: usRuns - usPosted, fix: "choose the accounts pay runs post to on Payroll", page: "uspayroll" });
  }
  const tracked = stockTracked();
  if (tracked !== null) {
    const { inventory, cost } = stockAccounts();
    const openingOffset = openingStockAccount();
    const unposted = tracked.costs.filter((c) => {
      const invCode = c.inventoryAccountCode ?? inventory?.code;
      const cogsCode = c.cogsAccountCode ?? (c.opening === true ? openingOffset?.code : cost?.code);
      return c.cost !== 0 && (!invCode || !cogsCode);
    }).length;
    if (unposted > 0) {
      out.push({
        what: "stock movements",
        count: unposted,
        fix: "add an Inventory and a Cost of Goods Sold account to the chart, or choose them on the product",
        page: "items",
      });
    }
  }
  const proceeds = assetProceedsInUse();
  const start = booksStartKnown();
  const unsold = (state.ledger.assets ?? []).filter(
    (a) => a.disposed !== null && a.cost > 0 && (start === undefined || a.disposed >= start) && proceeds[a.number] === undefined,
  ).length;
  if (unsold > 0) {
    out.push({
      what: "disposed assets",
      count: unsold,
      fix: "enter what each sold for on Fixed assets (0 if scrapped): until then each stays on the balance sheet",
      page: "assets",
    });
  }
  return out;
}

function stockCostJournals(): PostedJournal[] {
  const tracked = stockTracked();
  const { inventory, cost } = stockAccounts();
  const openingOffset = openingStockAccount();
  if (tracked === null) return [];
  const nameOf = (code: string, fallback: string): string =>
    state.chart.find((a) => a.code.trim() === code)?.name ?? fallback;
  const out: PostedJournal[] = [];
  for (const c of tracked.costs) {
    const invCode = c.inventoryAccountCode ?? inventory?.code;
    const cogsCode = c.cogsAccountCode ?? (c.opening === true ? openingOffset?.code : cost?.code);
    if (!invCode || !cogsCode) continue;
    const invName = nameOf(invCode, inventory?.name ?? "Inventory");
    const cogsName = nameOf(cogsCode, (c.opening === true ? openingOffset?.name : cost?.name) ?? "Cost of Goods Sold");
    const desc = c.narration ?? `Stock sold, ${c.number}`;
    out.push({
      transactionId: c.transactionId,
      ...(c.number !== "" ? { document: documentKey("sales", c.number) } : {}),
      date: c.date as IsoDate,
      narration: c.narration ?? `Cost of stock sold on ${c.number}`,
      lines: [
        { accountCode: cogsCode, accountName: cogsName, amount: c.cost, taxType: "NONE", description: desc },
        { accountCode: invCode, accountName: invName, amount: -c.cost, taxType: "NONE", description: desc },
      ],
      source: "adjustment",
      taxBasis: "both",
    });
  }
  return out;
}

/**
 * Whether the books hold a general ledger brought in from another system --
 * QuickBooks or SlowBooks -- which runs from the start and so carries every
 * balance itself, with no opening balances needed.
 */
export function ledgerFromStart(): boolean {
  return state.ledger.transactions.some((t) =>
    /^(quickbooks-ledger|quickbooks-iif|quickbooks-desktop-detail|quickbooks-export|slowbooks-ledger|myob-journal|gnucash-transactions)$/.test(t.source?.importer ?? ""),
  );
}

/**
 * The years whose figures a change to the books would move, earliest first.
 *
 * Depreciation and pay runs are worked out from the register and Payroll each
 * time, so editing an asset or the payroll accounts moves every year they
 * reach. Asked before saving, so the years are said rather than found later.
 */
export function yearsChangedBy(next: StoredLedger, from: StoredLedger = state.ledger): number[] {
  const totals = (): Map<string, number> => {
    const out = new Map<string, number>();
    for (const journal of postedJournals()) {
      for (const line of journal.lines) {
        const key = `${taxYearOf(journal.date)}|${line.accountCode !== "" ? line.accountCode : line.accountName}`;
        out.set(key, (out.get(key) ?? 0) + line.amount);
      }
    }
    return out;
  };
  const was = state.ledger;
  let before: Map<string, number>;
  let after: Map<string, number>;
  try {
    state.ledger = from;
    before = totals();
    state.ledger = next;
    after = totals();
  } finally {
    state.ledger = was;
  }
  const years = new Set<number>();
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    if ((before.get(key) ?? 0) !== (after.get(key) ?? 0)) years.add(Number(key.split("|")[0]));
  }
  return [...years].sort((x, y) => x - y);
}

/** "FY2025 and FY2026": years as the books name them. */
export function yearsSaid(years: readonly number[]): string {
  const named = years.map((y) => `FY${y}`);
  return named.length <= 1 ? (named[0] ?? "") : `${named.slice(0, -1).join(", ")} and ${named[named.length - 1]}`;
}

/**
 * How documents dated before the start are brought in, Xero's way: their
 * owing on the start day, against Historical Adjustment (or retained
 * earnings). Null where the start is not known or the chart has neither.
 */
function owingAtStartOptions(): NonNullable<PostLedgerOptions["owingAtStart"]> | null {
  if (booksStartKnown() === undefined) return null;
  const any = historicalAccountIn(state.chart);
  if (any === null) return null;
  return {
    // Each entity's receivable balanced in its own: 610KC in 840KC.
    historical: (control) => historicalAccountIn(state.chart, control.code) ?? any,
    openingFigures: state.ledger.openingBalances?.accounts ?? {},
    agedKinds: (state.ledger.openingDocuments ?? []).map((list) => list.kind),
  };
}

/**
 * Per receivable or payable account, what the documents owing at the start
 * make it, against the opening figure given for it. Empty when nothing dated
 * before the start is brought in.
 */
export function openingFromDocuments(): OpeningFromDocuments[] {
  const start = booksStartKnown();
  const options = owingAtStartOptions();
  if (start === undefined || options === null) return [];
  const controlOf = (invoice: Invoice): { code: string; name: string } =>
    documentControl(invoice) ??
    (invoice.kind === "sales" ? { code: "610", name: "Accounts Receivable" } : { code: "800", name: "Accounts Payable" });
  return openingDocumentJournals(
    owingAtStart(invoicesInPlay().map(accountingDocument), start as IsoDate, { controlOf, agedKinds: options.agedKinds }),
    { start: start as IsoDate, historical: options.historical, openingFigures: options.openingFigures },
  ).accounts;
}

/** The coding of books with no bank lines: nothing to code. */
const NO_BANK_LINES: CodingEngine = {
  transactions: [],
  overrides: {},
  codeOf: () => null,
  classify: () => ({ treatment: "standard", side: "none" }) as never,
};

/**
 * Bank lines whose invoice match somebody ticked or chose, as against one the
 * matcher found by itself. Like Xero's suggested match, a found one waits for
 * a person's OK: it shows on every report as it stands, but it is posted to
 * the General Ledger -- and counted on a GST return -- only once ticked
 * (Principle P5).
 */
function acceptedSettlements(): Set<string> {
  return new Set(
    Object.entries(state.ledger.invoiceMatches ?? {})
      .filter(([, key]) => key !== "")
      .map(([id]) => id),
  );
}

/**
 * Whether a bank line, or one part of a split line, is posted rather than
 * read live: confirmed, settling a document somebody accepted, or one leg of
 * a transfer. A split part goes with its line -- the same rule the sync posts
 * by. Asking of the part's own id alone read every part of a confirmed split
 * as unconfirmed, so the split was posted and shown again on top of itself.
 */
function postedLine(id: string, accepted: ReadonlySet<string>): boolean {
  const overrides = state.ledger.overrides ?? {};
  const transfers = state.ledger.transfers ?? {};
  const prepays = state.ledger.customerPrepayments ?? [];
  const line = bankLineOf(id);
  return (
    overrides[id]?.confirmed === true ||
    overrides[line]?.confirmed === true ||
    accepted.has(id) ||
    accepted.has(line) ||
    prepays.some((p) => p.transactionId === id || p.transactionId === line) ||
    id in transfers ||
    line in transfers
  );
}

/** Whether a bank line is posted (confirmed, accepted match, transfer) rather than read live. */
export function isPostedBankLine(id: string): boolean {
  return postedLine(id, acceptedSettlements());
}

/**
 * The journals behind posted figures only: what is posted, without the live
 * preview of lines nobody has coded or confirmed yet.
 */
export function confirmedJournals(): PostedJournal[] {
  return state.ledger.posted?.migratedAt !== undefined
    ? postedJournals({ includeProvisional: false })
    : confirmedDerivedJournalsNow();
}

export function postedJournals(options?: { includeReversals?: boolean; includeProvisional?: boolean }): PostedJournal[] {
  // Persisted-GL mode (Option 2): read immutable posted entries directly from
  // `state.ledger.posted` (O(N)), optionally overlaying live-derived journals
  // ONLY for unconfirmed bank lines that have not yet been committed.
  if (state.ledger.posted?.migratedAt !== undefined) {
    const frozen = postedPartToJournals(state.ledger.posted, {
      ...(options?.includeReversals !== undefined ? { includeReversals: options.includeReversals } : {}),
    });
    if (options?.includeProvisional === false) return frozen;
    const engine = reportEngine();
    if (engine === null) return frozen;
    const settled = invoiceAssignments();
    const accepted = acceptedSettlements();
    const waiting = engine.transactions.filter((t) => !postedLine(t.id, accepted));
    if (waiting.length === 0) return frozen;
    const unconfirmed = waiting.filter((t) => !settled.has(t.id));
    // A payment the matcher settled by itself and nobody has ticked: shown
    // settling its invoice, as it would post, but not posted yet. Only its own
    // bank journal is kept -- the invoice it settles is posted already.
    const found = waiting.filter((t) => settled.has(t.id));
    const foundIds = new Set(found.map((t) => t.id));
    const foundJournals =
      found.length === 0
        ? []
        : postLedger({
            transactions: found,
            codeOf: engine.codeOf,
            classify: engine.classify,
            chart: state.chart,
            bankLabels: new Map(
              state.ledger.transactions.map((t) => [t.account, String(t.extras?.["accountLabel"] ?? t.account)]),
            ),
            byId: new Map(accountingLines().map((t) => [t.id, t])),
            invoices: invoicesInPlay().map(accountingDocument),
            settled: new Map([...settled].filter(([id]) => foundIds.has(id))),
            controlFor: documentControl,
            gstAccount: gstAccount(),
            gstAccountFor: gstAccountForEntities(),
            ...(booksStartKnown() !== undefined ? { startDate: booksStartKnown()! } : {}),
            transfers: {},
            manualJournals: [],
            assetJournals: [],
          }).filter((j) => j.source === "bank" && foundIds.has(j.transactionId));
    const provisional = unconfirmed.length === 0 ? [] : postLedger({
      transactions: unconfirmed,
      codeOf: engine.codeOf,
      classify: engine.classify,
      chart: state.chart,
      bankLabels: new Map(
        state.ledger.transactions.map((t) => [
          t.account,
          String(t.extras?.["accountLabel"] ?? t.account),
        ]),
      ),
      byId: new Map(accountingLines().map((t) => [t.id, t])),
      invoices: [],
      settled: new Map(),
      controlFor: documentControl,
      gstAccount: gstAccount(),
      gstAccountFor: gstAccountForEntities(),
      ...(booksStartKnown() !== undefined ? { startDate: booksStartKnown()! } : {}),
      transfers: {},
      manualJournals: [],
      assetJournals: [],
    });
    const overlay = [...foundJournals, ...provisional];
    return [...frozen, ...overlay, ...betweenJournalsFor(overlay)];
  }
  return derivedJournalsNow();
}

/**
 * Confirmed/posted derived journals only — excludes unconfirmed bank lines
 * (and their between-entity companions) so migrating into `posted` never
 * double-counts provisional lines overlaid by `postedJournals()`.
 */
export function confirmedDerivedJournalsNow(): PostedJournal[] {
  // A match the matcher found by itself is not a person's say-so: it waits
  // to be ticked, as Xero's suggested match waits for OK.
  const accepted = acceptedSettlements();
  const unconfirmedIds = new Set<string>();
  const engine = reportEngine();
  if (engine !== null) {
    for (const t of engine.transactions) {
      if (!postedLine(t.id, accepted)) {
        unconfirmedIds.add(t.id);
      }
    }
  }
  const all = derivedJournalsNow();
  if (unconfirmedIds.size === 0) return all;
  return all.filter((j) => {
    if (j.source === "bank" && unconfirmedIds.has(j.transactionId)) return false;
    if (j.source === "between" && unconfirmedIds.has(j.transactionId.replace(/^between:/, ""))) return false;
    return true;
  });
}
export function derivedJournalsNow(): PostedJournal[] {
  // Composition is in core, where the three rules that go expensively wrong --
  // a settled invoice not counting as a fresh sale, a transfer posting once
  // rather than twice, judgements coming last -- are tested. This gathers what
  // the app knows and hands it over.
  // Books with no bank lines yet still post what they hold: invoices, pay
  // runs, journals and depreciation. Without one, a pay run saved on books
  // started from scratch reached no report at all.
  const engine = reportEngine() ?? NO_BANK_LINES;

  // Built once, not once per lookup: this is called for every line of every
  // journal, and rebuilding the chart index inside it made posting the ledger
  // quadratic in the size of the chart.
  const byName = new Map(state.chart.map((a) => [a.name.trim().toLowerCase(), a]));
  const resolveAccount = (code: string): { code: string; name: string } => {
    const { code: digits, name } = splitAccountLabel(code);
    const account = byName.get(name.toLowerCase());
    return { code: digits || account?.code || "", name: account?.name ?? name };
  };

  const posted = postLedger({
    transactions: engine.transactions,
    codeOf: engine.codeOf,
    classify: engine.classify,
    chart: state.chart,
    bankLabels: new Map(
      state.ledger.transactions.map((t) => [
        t.account,
        String(t.extras?.["accountLabel"] ?? t.account),
      ]),
    ),
    byId: new Map(accountingLines().map((t) => [t.id, t])),
    // Each document at its own date's rate, where it is in another currency.
    invoices: invoicesInPlay().map(accountingDocument),
    settled: invoiceAssignments(),
    ...(exchangeAccounts() !== null ? { exchangeAccount: exchangeAccounts()!.realised } : {}),
    controlFor: documentControl,
    gstAccount: gstAccount(),
    gstAccountFor: gstAccountForEntities(),
    ...(booksStartKnown() !== undefined ? { startDate: booksStartKnown()! } : {}),
    ...(owingAtStartOptions() !== null ? { owingAtStart: owingAtStartOptions()! } : {}),
    transfers: state.ledger.transfers ?? {},
    ...(transitAccount() !== null ? { transitAccount: transitAccount()!, yearOf: taxYearOf } : {}),
    ...(state.ledger.lockDates?.year !== undefined ? { transitAfter: state.ledger.lockDates.year as IsoDate } : {}),
    // A property manager's statement posts as a journal of its own, derived
    // each time so an edited statement cannot leave its old journal behind.
    manualJournals: [...(state.ledger.manualJournals ?? []), ...agentStatementJournals(), ...usPayRunJournals()],
    // Pay runs post like depreciation: derived from what was stored, each time.
    assetJournals: [
      ...depreciationJournals(),
      ...disposalJournals({ resolveAccount }),
      ...payrollJournals(),
      ...auPayrollJournals(),
      ...stockCostJournals(),
    ],
  });
  // The year-end adjustments come last, because they are worked out from
  // everything else: a share of what the vehicle accounts ended up holding, a
  // part of what a prepayment was coded to.
  const withYearEnd = [...posted, ...exchangeJournals(), ...yearEndJournals(posted)];
  // Last of all, money that passed between entities: a line coded to one
  // entity on another's bank account leaves each of them out of balance until
  // the owners' money in and out, or a loan, is written on both sides.
  return [...withYearEnd, ...betweenJournalsFor(withYearEnd)];
}

/**
 * Where pay runs post, from the accounts chosen on the Payroll page.
 *
 * Null until wages, wages payable and PAYE payable are all chosen and still in
 * the chart. Guessing would be worse than waiting: a pay run posted to an
 * account that happens to share a code with Xero's wages account is how wages
 * ended up in telephone and internet.
 */
/**
 * How often the GST return is filed, for the entity chosen.
 *
 * The entity chosen says, when one is; with all entities showing, the one
 * frequency every registered entity shares, and two-monthly -- IRD's default
 * -- when they differ or nobody has said.
 */
export function gstFrequency(): 1 | 2 | 3 | 6 {
  // The country's usual period where nobody has said: two-monthly in New
  // Zealand, quarterly in Australia, six-monthly in South Korea.
  const usual = booksCountry().id === "au" ? 3 : booksCountry().id === "kr" ? 6 : 2;
  const model = state.ledger.entities ?? emptyEntityModel();
  const chosen = model.entities.find((e) => e.id === state.entityFilter);
  if (chosen !== undefined) return chosen.gstFrequency ?? usual;
  const registered = model.entities.filter((e) => e.gstRegistered !== false && e.kind !== "personal");
  const set = new Set(registered.map((e) => e.gstFrequency ?? usual));
  return set.size === 1 ? ([...set][0] ?? usual) : usual;
}

/**
 * How many provisional tax instalments a New Zealand taxpayer here pays on the
 * standard option: two for a GST-registered six-monthly filer, who pays with
 * its GST returns (28 October and 7 May), three for everyone else.
 */
export function provisionalInstalmentCount(entity?: Pick<Entity, "gstRegistered" | "gstFrequency">): 2 | 3 {
  if (booksCountry().id !== "nz") return 3;
  // A return for one entity (a company's IR4, a trust's IR6) goes by that entity's GST.
  if (entity !== undefined) return entity.gstRegistered !== false && entity.gstFrequency === 6 ? 2 : 3;
  const model = state.ledger.entities ?? emptyEntityModel();
  const chosen = model.entities.find((e) => e.id === state.entityFilter);
  if (chosen !== undefined && chosen.gstRegistered === false) return 3;
  return gstFrequency() === 6 ? 2 : 3;
}

/**
 * Provisional tax instalments said with their dates, for the year named by the
 * 31 March it ends on: "$4,321 by 28 August 2026, $4,321 by 15 January 2027
 * and $4,320 by 7 May 2027".
 */
export function provisionalInstalmentsSaid(instalments: readonly Cents[], year: number, money: (c: Cents) => string): string {
  const count = instalments.length === 2 ? 2 : 3;
  const dates = provisionalDueDates(year, count);
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const said = instalments.map((amount, i) => {
    const d = dates[i] ?? "";
    return `${money(amount)} by ${Number(d.slice(8, 10))} ${months[Number(d.slice(5, 7)) - 1] ?? ""} ${d.slice(0, 4)}`;
  });
  return said.length <= 1 ? (said[0] ?? "") : `${said.slice(0, -1).join(", ")} and ${said[said.length - 1]}`;
}

/**
 * Every income year the books hold anything for, newest first.
 *
 * Bank lines were the only thing asked, so a year with pay runs, a year-end
 * adjustment or a hand journal and no bank lines yet had no year to show it
 * in -- the figures were posted and no report could reach them.
 */
/**
 * Each account's figure for the chart of accounts, keyed by account code:
 * for income and expenses the year to date, for everything else the balance
 * today -- the way an accounting system's chart shows it.
 *
 * Both are worked out here and the page picks by type. Built once per set of
 * books and chart, since the page redraws on every edit.
 */
let balancesCache: {
  ledger: unknown;
  rules: unknown;
  chart: unknown;
  yearToDate: Map<string, Cents>;
  today: Map<string, Cents>;
} | null = null;

export function chartBalances(): { yearToDate: Map<string, Cents>; today: Map<string, Cents> } {
  if (
    balancesCache !== null &&
    balancesCache.ledger === state.ledger &&
    balancesCache.rules === state.rules &&
    balancesCache.chart === state.chart
  ) {
    return balancesCache;
  }
  const now = localToday();
  const yearStart = taxYearStart(taxYearOf(now));
  const opening = state.ledger.openingBalances;
  const yearToDate = new Map<string, Cents>();
  const today = new Map<string, Cents>();
  const add = (map: Map<string, Cents>, code: string, amount: Cents): void => {
    map.set(code, (map.get(code) ?? 0) + amount);
  };
  for (const [code, amount] of Object.entries(opening?.accounts ?? {})) add(today, code.trim(), amount);
  for (const journal of postedJournals()) {
    if (journal.date > now) continue;
    for (const line of journal.lines) {
      const code = line.accountCode.trim();
      if (code === "") continue;
      if (journal.date >= yearStart) add(yearToDate, code, line.amount);
      if (opening === undefined || journal.date > opening.asAt) add(today, code, line.amount);
    }
  }
  balancesCache = { ledger: state.ledger, rules: state.rules, chart: state.chart, yearToDate, today };
  return balancesCache;
}

/**
 * An account label's entity, for the account pickers: shown beside it, and
 * searchable by its name and code suffix, so "totara rates" still finds the
 * rental's rates now that the name alone is "Rates and water". Only with
 * more than one entity; with one it would say the same thing on every line.
 */
let accountInfoCache: { entities: unknown; chart: unknown; info: Map<string, OptionInfo | undefined> } | null = null;

export function accountSearchInfo(label: string): OptionInfo | undefined {
  const model = state.ledger.entities;
  if (model === undefined || model.entities.length < 2) return undefined;
  if (accountInfoCache === null || accountInfoCache.entities !== model || accountInfoCache.chart !== state.chart) {
    accountInfoCache = { entities: model, chart: state.chart, info: new Map() };
  }
  const cached = accountInfoCache.info;
  if (cached.has(label)) return cached.get(label);
  const { code, name } = splitAccountLabel(label);
  const id = model.accounts[accountEntityKey({ code, name })];
  const entity = id === undefined ? undefined : model.entities.find((e) => e.id === id);
  const info =
    entity === undefined
      ? undefined
      : { note: entity.name, words: `${entity.name} ${entity.codeSuffix ?? ""}` };
  cached.set(label, info);
  return info;
}
setOptionDescriber(accountSearchInfo);

export function bookYears(): number[] {
  const dates: string[] = [
    ...state.ledger.transactions.map((t) => t.date),
    ...(state.ledger.journals ?? []).map((j) => j.date),
    // Not a reversal on its own: a year-end entry reversing the next day put
    // the next year, with nothing else in it, at the top of every report.
    ...(state.ledger.manualJournals ?? []).filter((j) => j.reverses === undefined && j.deleted === undefined).map((j) => j.date),
    ...(state.ledger.payroll?.payRuns ?? []).map((r) => r.payDate),
    ...(state.ledger.auPayroll?.payRuns ?? []).map((r) => r.payDate),
    ...(state.ledger.usPayroll?.payRuns ?? []).map((r) => r.payDate),
    ...(state.ledger.agentStatements ?? []).map((a) => a.to),
    ...(state.ledger.prepayments ?? []).map((p) => p.from),
    // Invoices and bills are in the books too: books with only those, and no
    // bank file yet, had no year to report on.
    // One dated before the start also makes the start's year: what it still
    // owed opens the books on the start day. Its own year stays too -- books
    // taken over from Xero are reported on for the year before they began.
    ...(state.ledger.invoices ?? []).filter((i) => isPosted(i)).flatMap((i) => {
      const start = booksStartKnown();
      return start !== undefined && i.issued < start ? [i.issued, start] : [i.issued];
    }),
  ];
  const years = new Set(dates.filter((d) => d !== "").map((d) => taxYearOf(d)));
  for (const use of state.ledger.vehicleUse ?? []) years.add(use.year);
  // Books brought across with only their opening balances so far -- from a
  // trial balance, before the first bank file -- still have the year they
  // start in, so their balance sheet and invoices can be reported on.
  const opening = state.ledger.openingBalances?.asAt;
  if (years.size === 0 && opening !== undefined) years.add(taxYearOf(opening));
  return [...years].sort((a, b) => b - a);
}

export function payrollAccounts(): PayrollAccounts | null {
  const chosen = state.ledger.payroll?.accounts ?? {};
  const find = (code: string | undefined) => {
    if (code === undefined || code === "") return undefined;
    const account = state.chart.find((a) => a.code === code);
    return account === undefined ? undefined : { code: account.code, name: account.name };
  };
  const wages = find(chosen.wages);
  const wagesPayable = find(chosen.wagesPayable);
  const payePayable = find(chosen.payePayable);
  if (wages === undefined || wagesPayable === undefined || payePayable === undefined) return null;
  return {
    wages,
    wagesPayable,
    payePayable,
    kiwiSaverExpense: find(chosen.kiwiSaverExpense),
    kiwiSaverPayable: find(chosen.kiwiSaverPayable),
    // An allowance, reimbursement or deduction's own account, by its code.
    named: (code: string) => find(code),
  };
}

function payrollJournals(): PostedJournal[] {
  const accounts = payrollAccounts();
  if (accounts === null) return [];
  return (state.ledger.payroll?.payRuns ?? [])
    .map((run) => payrollJournal(run, accounts))
    .filter((j): j is PostedJournal => j !== null);
}

/**
 * United States pay runs, as the journals they post: the same shape a payroll
 * register brought in posts, a line for each employee's wages, withholding and
 * net pay, so the Form 941 worksheet and the W-2 check read both alike.
 * Derived each time from the stored runs, as the Australian ones are.
 */
export function usPayRunJournals(): ManualJournal[] {
  const payroll = state.ledger.usPayroll;
  if (payroll === undefined || payroll.payRuns.length === 0) return [];
  const accounts = payroll.accounts ?? {};
  const nameOf = (id: string): string => payroll.employees.find((e) => e.id === id)?.name ?? id;
  const out: ManualJournal[] = [];
  for (const run of payroll.payRuns) {
    const journal = payrollRegisterJournal(usPayRunAsPayday(run, nameOf), accounts, "OsaBooks");
    if (journal === null) continue;
    out.push({
      ...journal,
      id: `us-payrun-${run.id}`,
      narration: `Pay run, ${run.periodStart} to ${run.periodEnd}, paid ${run.payDate}`,
      source: "Payroll",
    });
  }
  return out;
}

/** Australian pay runs, posted to the payroll accounts the Payroll page adds to the chart. */
function auPayrollJournals(): PostedJournal[] {
  const runs = state.ledger.auPayroll?.payRuns ?? [];
  if (runs.length === 0) return [];
  const chosen = state.ledger.auPayroll?.accounts ?? {};
  const find = (code: string): { code: string; name: string } => ({ code, name: state.chart.find((a) => a.code === code)?.name ?? code });
  const accounts = {
    wages: find(chosen.wages ?? "477"),
    superExpense: find(chosen.superExpense ?? "478"),
    paygPayable: find(chosen.paygPayable ?? "825"),
    superPayable: find(chosen.superPayable ?? "826"),
    wagesPayable: find(chosen.wagesPayable ?? "804"),
  };
  return runs.map((run) => auPayRunJournal(run, accounts)).filter((j): j is PostedJournal => j !== null);
}

function chartName(code: string): string {
  return state.chart.find((a) => a.code === code)?.name ?? code;
}

export function booksGstAccount(): { code: string; name: string } {
  return gstAccount();
}

function gstAccount(): { code: string; name: string } {
  // Korea's chart keeps VAT payable at 255; its 820 is Repairs.
  const korea = booksCountry().id === "kr";
  const stem = korea ? "255" : "820";
  const account =
    state.chart.find((a) => a.code === stem) ??
    state.chart.find((a) => isGstControlCode(a.code)) ??
    state.chart.find((a) => (korea ? /부가세예수금|vat payable/i : /^gst\b/i).test(a.name.trim()));
  return { code: account?.code ?? stem, name: account?.name ?? (korea ? "부가세예수금 VAT payable" : "GST") };
}

/**
 * The GST account for a supply posted to a chart account: the GST control
 * account of the entity that owns it, where that entity has one of its own.
 *
 * With several entities, Standard accounts gives each GST-registered one its
 * own control account -- 820KC, 820MS -- and each entity's GST belongs in its
 * own. Undefined leaves the books' single GST account to take it.
 */
function gstAccountForEntities(): (accountCode: string) => { code: string; name: string } | undefined {
  const model = state.ledger.entities ?? emptyEntityModel();
  const byEntity = new Map<string, { code: string; name: string }>();
  for (const account of state.chart) {
    if (!isGstControlCode(account.code)) continue;
    const entity = model.accounts[accountEntityKey(account)];
    if (entity !== undefined && !byEntity.has(entity)) byEntity.set(entity, { code: account.code, name: account.name });
  }
  if (byEntity.size < 2) return () => undefined;
  return (accountCode) => {
    const entity = model.accounts[accountCode.trim()];
    return entity === undefined ? undefined : byEntity.get(entity);
  };
}

/**
 * The GST account a manual journal line's GST is posted to, for a line that
 * carries GST: the control account of the entity that owns the chart account,
 * where it has one of its own, and otherwise the books' GST account.
 */
export function manualJournalGstAccount(label: string): { code: string; name: string } {
  return gstAccountForEntities()(splitAccountLabel(label).code) ?? gstAccount();
}

function prepaymentsAccount(): { code: string; name: string } {
  const account =
    // "Prepaid expenses" in a US or Korean chart: missed, prepayments went to a 620 the chart does not hold.
    state.chart.find((a) => /prepayment|prepaid/i.test(a.name) && /asset/i.test(a.type)) ?? state.chart.find((a) => a.code === "620");
  return { code: account?.code ?? "620", name: account?.name ?? "Prepayments" };
}

/** Each vehicle's private-use adjustment, worked from the journals as posted. */
export function vehicleAdjustments(
  posted: readonly PostedJournal[],
): { use: VehicleUse; result: VehicleAdjustment }[] {
  const books = gstAccount();
  const ownFor = gstAccountForEntities();
  return (state.ledger.vehicleUse ?? []).map((use) => {
    // The vehicle's own entity's GST account, where it has one.
    const gst = ownFor(use.counterCode) ?? books;
    return {
      use,
      result: vehicleAdjustment(
        { ...use, counterName: use.counterName ?? chartName(use.counterCode) },
        posted,
        { gstAccountCode: gst.code, gstAccountName: gst.name },
      ),
    };
  });
}

/** The fiscal years any prepayment runs across, oldest first. */
export function prepaymentYears(): number[] {
  const years = new Set<number>();
  const fiscal = (date: string): number => taxYearOf(date);
  for (const p of state.ledger.prepayments ?? []) {
    for (let y = fiscal(p.from); y <= fiscal(p.to); y += 1) years.add(y);
  }
  return [...years].sort((a, b) => a - b);
}

export function prepaymentsFor(posted: readonly PostedJournal[], year: number) {
  const account = prepaymentsAccount();
  return prepaymentAdjustments(state.ledger.prepayments ?? [], posted, year, {
    prepaymentsCode: account.code,
    prepaymentsName: account.name,
    accountName: chartName,
  });
}

/**
 * Where a property's vehicle claim posts: its Travel account, and its owners'
 * funds introduced -- found by the entity's code suffix, as Standard accounts
 * names them (`493MS`, `970MS`).
 */
export function tripAccounts(entityId: string): TripAccounts | null {
  const entity = (state.ledger.entities ?? emptyEntityModel()).entities.find((e) => e.id === entityId);
  const suffix = entity?.codeSuffix ?? "";
  const find = (base: string, name: RegExp) =>
    state.chart.find((a) => a.code.trim() === `${base}${suffix}`) ??
    state.chart.find((a) => name.test(a.name) && a.code.trim().endsWith(suffix) && suffix !== "");
  const travel = find("493", /^travel/i);
  const counter = find("970", /funds introduced|owner'?s equity|capital/i);
  if (travel === undefined || counter === undefined) return null;
  return {
    travel: { code: travel.code.trim(), name: travel.name },
    counter: { code: counter.code.trim(), name: counter.name },
  };
}

/** The years trips were made in, oldest first. */
export function tripYears(): number[] {
  return [...new Set((state.ledger.tripLog?.trips ?? []).map((t) => incomeYearOf(t.date)))].sort((a, b) => a - b);
}

/** Each year's vehicle claims and their journals. */
export function tripsFor(year: number): { claims: TripClaim[]; journals: PostedJournal[]; notes: string[] } {
  const claims = tripClaims(state.ledger.tripLog ?? emptyTripLog(), year);
  const { journals, notes } = tripJournals(claims, tripAccounts);
  return { claims, journals, notes };
}

function yearEndJournals(posted: readonly PostedJournal[]): PostedJournal[] {
  const journals: PostedJournal[] = [];
  for (const year of tripYears()) journals.push(...tripsFor(year).journals);
  for (const { result } of vehicleAdjustments(posted)) {
    if (result.journal !== null) journals.push(result.journal);
  }
  if ((state.ledger.prepayments ?? []).length > 0) {
    for (const year of prepaymentYears()) journals.push(...prepaymentsFor(posted, year).journals);
  }
  // Each is a year-end adjustment by its nature.
  return journals.map((j) => ({ ...j, adjusting: true }));
}

/**
 * The GST on vehicles' private use falling in a return, for Box 9.
 *
 * A return is worked from bank accounts, and the adjustment belongs to an
 * entity, so it is counted where the return covers one of that entity's banks
 * -- or every bank, when no selection is made.
 */
function vehicleBox9(accounts: readonly string[]): (period: { from: string; to: string }) => Cents {
  return (period) => {
    const uses = (state.ledger.vehicleUse ?? []).filter((use) => {
      const end = taxYearEnd(use.year);
      return end >= period.from && end <= period.to;
    });
    if (uses.length === 0) return 0;
    const model = state.ledger.entities ?? emptyEntityModel();
    const covers = (entityId: string): boolean =>
      accounts.length === 0 ||
      accounts.some((account) => (model.banks[account] ?? []).includes(entityId));
    const posted = postedJournals();
    return vehicleAdjustments(posted)
      .filter(({ use }) => uses.includes(use) && covers(use.entityId))
      .reduce((sum, { result }) => sum + result.privateGst, 0);
  };
}

/**
 * Keep a set of manual journals with the books.
 *
 * Year-end adjustments are the entries nobody can re-derive: an accountant
 * decided them, and they exist in the other system's journal report and
 * nowhere else. They are saved here rather than from the page that happened to
 * read them, because two screens now take them -- the Reports page on request,
 * and the file load as the report arrives -- and both have to leave the same
 * books behind.
 *
 * `reclassify` runs because a manual journal changes what the coding queue has
 * left to say about a transaction.
 */
export async function saveManualJournals(journals: ManualJournal[], what: string): Promise<void> {
  const before = state.ledger.manualJournals ?? null;
  // In Immutable General Ledger books the journals that changed are posted by
  // the save itself (syncBankAndDocumentChangesToPosted), as Undo's are.
  state.ledger = { ...state.ledger, manualJournals: journals };
  state.persistent = await savePart(state.ledger, "posted");
  await record("manualJournal", what, before, journals, "manualJournals");
  reclassify();
  redraw("reports");
}

/** What an explicit posting run did: journals posted, and journals left because their period is locked. */
export interface PostingRunResult {
  posted: number;
  locked: number;
}

/** A posting's own figures, for knowing it is in the ledger whatever name it was posted under. */
function postingSaid(journal: { date: string; source: string; lines: readonly { accountCode: string; amount: number }[] }): string {
  return `${journal.source}|${journal.date}|${journal.lines.map((l) => `${l.accountCode}:${l.amount}`).sort().join(",")}`;
}

/**
 * Post each journal of a run not already in the ledger, one at a time under
 * the name the upgrade gives it.
 *
 * A journal already posted -- by an earlier run, under that name or the older
 * one-name-per-run, or by the upgrade -- is left as it is: depreciation and
 * revaluations at a date, once posted, are not worked out again (Principle
 * P4). Before, a second run, or a first one after the upgrade, posted every
 * journal again. One in a locked period is left and counted, rather than the
 * whole run refused.
 */
async function postRunOnce(journals: readonly PostedJournal[], reason: string, watermarks: PostedWatermarks): Promise<PostingRunResult> {
  const start = state.ledger;
  if (start.posted?.migratedAt === undefined) return { posted: 0, locked: 0 };
  const already = new Set(activeEntries(start.posted).map((e) => postingSaid(e)));
  // Several journals can share a name -- one asset's depreciation beside
  // another's on the same account and date -- and are posted together.
  const byRef = new Map<string, PostedJournal[]>();
  for (const journal of journals) {
    const ref = canonicalSourceRef(journal);
    if (!ref.includes(":topup:") && already.has(postingSaid(journal))) continue;
    byRef.set(ref, [...(byRef.get(ref) ?? []), journal]);
  }
  let current = start;
  let posted = 0;
  let locked = 0;
  const entryIds: string[] = [];
  for (const [ref, group] of byRef) {
    if (entriesForSource(current.posted!, ref).length > 0) continue;
    try {
      const res = syncSourceToPosted(current, ref, group, { companions: betweenJournalsFor, reason });
      current = res.ledger;
      entryIds.push(...res.created.map((e) => e.id));
      if (res.created.length > 0) posted += group.length;
    } catch (error) {
      if (!(error instanceof PostedLedgerError)) throw error;
      locked += group.length;
    }
  }
  const wasWatermarks = start.posted.watermarks;
  current = { ...current, posted: { ...current.posted!, watermarks } };
  partChanged("posted");
  state.ledger = current;
  state.persistent = await savePart(state.ledger, "posted");
  // In History, to be seen and undone as one (F26). Undo reverses what it
  // posted and puts the watermarks back.
  if (entryIds.length > 0 && state.persistent) {
    await record(
      "postingRun",
      `${reason}: ${posted} journal${posted === 1 ? "" : "s"} posted`,
      wasWatermarks === undefined ? {} : { watermarks: wasWatermarks },
      { entryIds },
      reason,
    );
  }
  return { posted, locked };
}

/**
 * Explicit posting runs (Principle P5 -- no silent calendar drift): in
 * Immutable General Ledger books, depreciation, FX revaluation (foreign banks
 * and open foreign documents) and year-end adjustments are posted when asked.
 * Disposals are posted by the save that records them.
 */
/**
 * Depreciation already posted at a date that the register now works out
 * differently -- an asset added or backdated after the date was posted, one
 * removed, a rate changed -- as a top-up journal for the difference.
 *
 * Depreciation posts one journal per expense account and date, and a run
 * leaves a posted one as it is (Principle P4), so before this an asset added
 * later never had its depreciation for those dates posted at all: only "Check
 * against the books" showed it. The posted journal is never touched (P2, P3);
 * the difference is posted beside it under its own name, dated with it, or on
 * the first open day where the year lock has closed that date (P6).
 */
function depreciationTopUps(journals: readonly PostedJournal[], asAt: IsoDate): PostedJournal[] {
  const posted = state.ledger.posted;
  if (posted?.migratedAt === undefined) return [];
  const isTopUp = (ref: string): boolean => ref.includes(":topup:");
  const wanted = new Map<string, PostedJournal[]>();
  for (const journal of journals) {
    const ref = canonicalSourceRef(journal);
    wanted.set(ref, [...(wanted.get(ref) ?? []), journal]);
  }
  const lockYear = state.ledger.lockDates?.year;
  const active = activeEntries(posted);
  // A date posted for an asset since removed is caught up too, to nothing --
  // except mid-year monthly entries in a finished financial year that has
  // rolled over to a single year-end journal (or is year-locked).
  for (const entry of active) {
    if (entry.source === "depreciation" && entry.sourceRef.startsWith("depreciation:") && !isTopUp(entry.sourceRef) && entry.date <= asAt) {
      if (wanted.has(entry.sourceRef)) continue;
      const fyEnd = taxYearEnd(taxYearOf(entry.date));
      const code = entry.sourceRef.split(":")[1] ?? "";
      if (entry.date < fyEnd && (wanted.has(`depreciation:${code}:${fyEnd}`) || (lockYear !== undefined && fyEnd <= lockYear))) {
        continue;
      }
      wanted.set(entry.sourceRef, []);
    }
  }
  const open = firstOpenDay(state.ledger.lockDates);
  const everUsed = new Set(Object.values(posted.entries).map((e) => e.sourceRef));
  const out: PostedJournal[] = [];
  for (const [ref, group] of wanted) {
    // Not currently posted under its own name (including after a cross-date
    // reversal): the run posts the primary journal whole rather than topping up.
    if (entriesForSource(posted, ref).length === 0) continue;
    const mine = active.filter((e) => e.sourceRef === ref || e.sourceRef.startsWith(`${ref}:topup:`));
    const names = new Map<string, string>();
    const sums = new Map<string, number>();
    for (const journal of group) {
      for (const line of journal.lines) {
        names.set(line.accountCode, line.accountName);
        sums.set(line.accountCode, (sums.get(line.accountCode) ?? 0) + line.amount);
      }
    }
    for (const entry of mine) {
      for (const line of entry.lines) {
        if (!names.has(line.accountCode)) names.set(line.accountCode, line.accountName);
        sums.set(line.accountCode, (sums.get(line.accountCode) ?? 0) - line.amount);
      }
    }
    const lines: PostedLine[] = [...sums]
      .filter(([, cents]) => cents !== 0)
      .map(([code, cents]) => ({
        accountCode: code,
        accountName: names.get(code) ?? code,
        amount: cents as Cents,
        taxType: "NONE",
        description: "Depreciation catch-up",
      }));
    if (lines.length < 2 || lines.reduce((s, l) => s + l.amount, 0) !== 0) continue;
    let n = 1;
    while (everUsed.has(`${ref}:topup:${n}`)) n += 1;
    const date = (group[0]?.date ?? mine[0]!.date) as IsoDate;
    const when = lockYear !== undefined && date <= lockYear ? open : date;
    if (when === undefined || when > asAt) continue;
    const what = group[0]?.narration.replace(/^Depreciation — /, "") ?? "assets no longer held";
    out.push({
      transactionId: `${ref}:topup:${n}`,
      date: when,
      narration: `Depreciation catch-up for ${date} — ${what}`,
      lines,
      source: "depreciation",
      taxBasis: "both",
    });
  }
  return out;
}

/** The depreciation a run would post up to `asAt`: what is due, and the top-ups for dates posted since changed. */
function depreciationToPost(asAt: IsoDate): PostedJournal[] {
  const due = depreciationJournals().filter((j) => j.date <= asAt);
  return [...due, ...depreciationTopUps(due, asAt)];
}

/** Assets on the register whose cost the posted ledger does not hold, by fixed asset account. */
export interface AssetCostGap {
  /** The fixed asset account, or "" where no account matches the asset type. */
  accountCode: string;
  accountName: string;
  /** What the register says these assets cost. */
  register: Cents;
  /** What the posted ledger holds in the account. */
  ledger: Cents;
  assets: string[];
}

/**
 * Depreciation is posted from the register; the cost it wears down must be in
 * the posted ledger first, or the balance sheet holds accumulated depreciation
 * on assets it does not hold (Principle P7). Each asset's type names its fixed
 * asset account, as the depreciation journals match theirs; only what is
 * posted counts, not lines still waiting on Reconcile.
 */
/**
 * The accounts an asset type posts to, found as the depreciation journals find
 * them: its fixed asset (cost) account, its accumulated depreciation account,
 * the expense the depreciation goes to, and the entity those belong to. Said
 * on the asset form and in Settings, so the type chosen shows where it goes.
 */
export function assetTypeAccounts(type: string): { cost?: Account; contra?: Account; expense?: Account; entityId?: string } {
  const costAccounts = state.chart.filter(
    (a) =>
      ["fixed asset", "non-current asset"].includes(canonicalType(a.type)) &&
      !/accumulated|depreciation/i.test(a.name),
  );
  const accumulated = state.chart.filter((a) => /accumulated depreciation/i.test(a.name));
  const named = state.chart.filter((a) => /^depreciation$/i.test(a.name.trim()));
  const ending = (code: string): string => code.trim().replace(/^[0-9]+/, "");
  const words = type.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);
  const score = (a: Account): number => words.reduce((sum, w) => (a.name.toLowerCase().includes(w) ? sum + w.length : sum), 0);
  const best = Math.max(0, ...costAccounts.map(score));
  const top = best === 0 ? [] : costAccounts.filter((a) => score(a) === best);
  const contra = accumulated.length === 0 ? undefined : bestAccountMatch(accumulated, type);
  // Where several entities hold an account of that name, the one beside the
  // type's accumulated depreciation account (710KC beside 711KC).
  const cost = (contra === undefined ? undefined : top.find((a) => ending(a.code) === ending(contra.code))) ?? top[0];
  const chosen = state.ledger.settings?.assetExpense?.[type];
  const expense =
    (chosen === undefined ? undefined : state.chart.find((a) => a.code === chosen)) ??
    (contra === undefined ? undefined : named.find((a) => ending(a.code) === ending(contra.code))) ??
    named[0];
  const model = state.ledger.entities ?? emptyEntityModel();
  const entityId = [contra, cost].map((a) => (a === undefined ? undefined : model.accounts[accountEntityKey(a)])).find((id) => id !== undefined);
  return {
    ...(cost !== undefined ? { cost } : {}),
    ...(contra !== undefined ? { contra } : {}),
    ...(expense !== undefined ? { expense } : {}),
    ...(entityId !== undefined ? { entityId } : {}),
  };
}

export function assetCostsNotPosted(asAt: IsoDate): AssetCostGap[] {
  const held = (state.ledger.assets ?? []).filter(
    (a) => a.cost > 0 && a.purchased !== null && a.purchased <= asAt && (a.disposed === null || a.disposed > asAt),
  );
  if (held.length === 0) return [];
  const accountFor = (type: string): Account | undefined => assetTypeAccounts(type).cost;
  const groups = new Map<string, AssetCostGap>();
  for (const asset of held) {
    const account = accountFor(asset.type);
    const key = account?.code.trim() ?? `type:${asset.type}`;
    const group = groups.get(key) ?? {
      accountCode: account?.code.trim() ?? "",
      accountName: account?.name ?? `no fixed asset account for "${asset.type}"`,
      register: 0,
      ledger: 0,
      assets: [],
    };
    group.register += asset.cost;
    group.assets.push(`${asset.number} ${asset.name}`);
    groups.set(key, group);
  }
  const opening = state.ledger.openingBalances;
  const journals = postedJournals({ includeProvisional: false }).filter((j) => j.date <= asAt);
  const out: AssetCostGap[] = [];
  for (const group of groups.values()) {
    if (group.accountCode !== "") {
      const code = group.accountCode;
      const fromOpening = opening !== undefined && opening.asAt <= asAt ? (opening.accounts[code] ?? 0) : 0;
      const fromJournals = journals.reduce(
        (sum, j) => sum + j.lines.reduce((s, l) => (l.accountCode.trim() === code ? s + l.amount : s), 0),
        0,
      );
      group.ledger = fromOpening + fromJournals;
    }
    if (group.register > group.ledger) out.push(group);
  }
  return out;
}

/** The gaps in words, for a warning before depreciation is posted. */
export function assetCostGapsSaid(gaps: readonly AssetCostGap[], money: (c: Cents) => string): string {
  return gaps
    .map((g) =>
      g.accountCode === ""
        ? `${g.assets.join(", ")}: ${money(g.register)} at cost, and ${g.accountName}.`
        : `${g.accountCode} ${g.accountName}: the register has ${money(g.register)} at cost ` +
          `(${g.assets.join(", ")}), the posted ledger ${money(g.ledger)}.`,
    )
    .join("\n");
}

export async function postDepreciationRun(asAt: IsoDate): Promise<PostingRunResult> {
  const due = depreciationToPost(asAt);
  const postedThrough: Record<string, IsoDate> = {
    ...(state.ledger.posted?.watermarks?.assetPostedThrough ?? {}),
  };
  for (const asset of state.ledger.assets ?? []) postedThrough[asset.number] = asAt;
  return postRunOnce(due, `Depreciation run through ${asAt}`, {
    ...(state.ledger.posted?.watermarks ?? {}),
    assetPostedThrough: postedThrough,
  });
}

/**
 * Revaluations at every balance date up to `asAt` not yet posted. Before, only
 * one dated `asAt` itself was posted, and balance dates are year ends: a run
 * on any other day posted nothing.
 */
export async function postFxRevaluationRun(asAt: IsoDate): Promise<PostingRunResult> {
  const revals = exchangeJournals().filter((j) => j.adjusting === true && j.date <= asAt);
  return postRunOnce(revals, `FX revaluation to ${asAt}`, {
    ...(state.ledger.posted?.watermarks ?? {}),
    fxRevalPostedThrough: { ...(state.ledger.posted?.watermarks?.fxRevalPostedThrough ?? {}), all: asAt },
  });
}

/**
 * The year-end adjustments for one year, worked out from what is posted and
 * posted each under its own name. Run again, each is replaced by what it now
 * comes to; one no longer due is reversed.
 *
 * They are worked out from the ledger without any year-end adjustment or
 * revaluation already posted, as the derived books work them out: before, a
 * second run counted the first run's adjustments in, and a run after the
 * upgrade posted again what the upgrade had.
 */
function yearEndDue(year: number): { due: PostedJournal[]; yearEndDate: IsoDate; nextYearStart: IsoDate } {
  const yearEndDate = taxYearEnd(year);
  const nextYearStart = taxYearStart(year + 1);
  const isYearEnd = (j: { adjusting?: boolean; source: string }): boolean =>
    j.adjusting === true && (j.source === "adjustment" || j.source === "fx");
  const base = postedJournals({ includeProvisional: false }).filter(
    (j) => !isYearEnd(j) && !j.transactionId.startsWith("ye:") && !j.transactionId.startsWith("between:ye:"),
  );
  const due = yearEndJournals(base).filter((j) => j.date === yearEndDate || j.date === nextYearStart);
  return { due, yearEndDate, nextYearStart };
}

export async function postYearEndAdjustmentsRun(year: number): Promise<PostingRunResult> {
  const start = state.ledger;
  if (start.posted?.migratedAt === undefined) return { posted: 0, locked: 0 };
  const { due, yearEndDate, nextYearStart } = yearEndDue(year);
  const byRef = new Map<string, PostedJournal[]>();
  for (const journal of due) {
    const ref = canonicalSourceRef(journal);
    byRef.set(ref, [...(byRef.get(ref) ?? []), journal]);
  }
  // This year's adjustments already posted that are no longer due, and an
  // earlier run's one name for the whole year: reversed.
  for (const entry of activeEntries(start.posted)) {
    if (entry.sourceRef.startsWith("between:") || entry.source !== "adjustment" || entry.adjusting !== true) continue;
    if (entry.date === yearEndDate || entry.date === nextYearStart) byRef.set(entry.sourceRef, byRef.get(entry.sourceRef) ?? []);
  }
  if (Object.values(start.posted.entries).some((e) => e.sourceRef === `ye:${year}`)) {
    byRef.set(`ye:${year}`, byRef.get(`ye:${year}`) ?? []);
  }
  let current = start;
  let posted = 0;
  let locked = 0;
  for (const [ref, journals] of byRef) {
    try {
      const res = syncSourceToPosted(current, ref, journals, {
        companions: betweenJournalsFor,
        reason: `Year-end adjustments for FY${year}`,
      });
      current = res.ledger;
      if (res.created.length > 0) posted += journals.length;
    } catch (error) {
      if (!(error instanceof PostedLedgerError)) throw error;
      locked += 1;
    }
  }
  if (current === start) return { posted, locked };
  state.ledger = current;
  state.persistent = await savePart(state.ledger, "posted");
  return { posted, locked };
}

/**
 * What a posting run would post now and has not, so somebody is told it is
 * waiting rather than left to find the button (Principle P5: it still posts
 * only when asked). Counted the way the run itself skips what is posted, and
 * leaving out what a year lock would refuse.
 */
export interface RunWaiting {
  /** Journals the run would post. */
  count: number;
  /** Their debits added up; for depreciation, the expense not yet in the books, less where a top-up takes some back. */
  amount: Cents;
  /** The latest date among them. */
  through: IsoDate;
}

function waitingOf(
  journals: readonly PostedJournal[],
  amountOf: (j: PostedJournal) => number = (j) => j.lines.reduce((s, l) => s + (l.amount > 0 ? l.amount : 0), 0),
): RunWaiting | null {
  const posted = state.ledger.posted;
  if (posted?.migratedAt === undefined) return null;
  const already = new Set(activeEntries(posted).map((e) => postingSaid(e)));
  const lockYear = state.ledger.lockDates?.year;
  const left = journals.filter((j) => {
    const ref = canonicalSourceRef(j);
    return (
      (ref.includes(":topup:") || !already.has(postingSaid(j))) &&
      entriesForSource(posted, ref).length === 0 &&
      (lockYear === undefined || j.date > lockYear)
    );
  });
  if (left.length === 0) return null;
  return {
    count: left.length,
    amount: left.reduce((sum, j) => sum + amountOf(j), 0) as Cents,
    through: left.reduce((max, j) => (j.date > max ? j.date : max), left[0]!.date),
  };
}

/**
 * The day depreciation is posted to, from `now`: the latest month end, or,
 * where the books say so, the end of the last financial year -- posted once a
 * year, as many accountants do in Xero, with nothing for the year in progress.
 */
export function depreciationAsAt(now: IsoDate): IsoDate {
  return state.ledger.settings?.depreciationTo === "yearEnd" ? (taxYearEnd(taxYearOf(now) - 1) as IsoDate) : now;
}

/** Depreciation due up to `asAt` and not posted, and top-ups for dates posted since changed: the amount is the expense, negative where it comes down. */
export function depreciationWaiting(asAt: IsoDate): RunWaiting | null {
  if (state.ledger.posted?.migratedAt === undefined) return null;
  return waitingOf(depreciationToPost(asAt), (j) =>
    j.lines
      .filter((l) => { const account = state.chart.find((a) => a.code === l.accountCode); return account !== undefined && isProfitAndLossType(account.type); })
      .reduce((s, l) => s + l.amount, 0),
  );
}

/** The latest date depreciation is posted to, for saying how far it reaches. */
export function depreciationPostedThrough(): IsoDate | undefined {
  const posted = state.ledger.posted;
  if (posted?.migratedAt === undefined) return undefined;
  let latest: IsoDate | undefined;
  for (const entry of activeEntries(posted)) {
    if (entry.source === "depreciation" && (latest === undefined || entry.date > latest)) latest = entry.date;
  }
  return latest;
}

/** Depreciation waiting, in words: an amount to post, or one to take back where assets were removed or changed. */
export function depreciationWaitingSaid(waiting: RunWaiting, money: (cents: number) => string): string {
  return waiting.amount >= 0
    ? `depreciation to ${waiting.through} of ${money(waiting.amount)}`
    : `${money(-waiting.amount)} to take off depreciation already posted, for assets removed or changed (to ${waiting.through})`;
}

/** Revaluations at balance dates up to `asAt` not posted. */
export function fxRevaluationWaiting(asAt: IsoDate): RunWaiting | null {
  if (state.ledger.posted?.migratedAt === undefined) return null;
  return waitingOf(exchangeJournals().filter((j) => j.adjusting === true && j.date <= asAt));
}

/**
 * The last finished year's adjustments, where what is posted is not what they
 * now come to: one not posted, or one posted that is no longer due. Null for a
 * year locked or not over.
 */
export function yearEndWaiting(now: IsoDate): { year: number; count: number } | null {
  const posted = state.ledger.posted;
  if (posted?.migratedAt === undefined) return null;
  const year = taxYearOf(now) - 1;
  const { due, yearEndDate, nextYearStart } = yearEndDue(year);
  if (yearEndDate >= now) return null;
  const lockYear = state.ledger.lockDates?.year;
  if (lockYear !== undefined && yearEndDate <= lockYear) return null;
  const onDates = activeEntries(posted).filter(
    (e) =>
      !e.sourceRef.startsWith("between:") &&
      e.source === "adjustment" &&
      e.adjusting === true &&
      (e.date === yearEndDate || e.date === nextYearStart),
  );
  const have = new Set(onDates.map((e) => postingSaid(e)));
  const want = new Set(due.map((j) => postingSaid(j)));
  const count = [...want].filter((s) => !have.has(s)).length + [...have].filter((s) => !want.has(s)).length;
  return count === 0 ? null : { year, count };
}

/**
 * Posting what each save changed, in Immutable General Ledger books
 * (Principles P2, P3, P4, P6).
 *
 * Every save is compared with the one before, and each record that changed --
 * a bank line's coding, split or match, a transfer, a document, a manual
 * journal, a pay run, an agent's statement, an asset's sale -- has its journals
 * posted, or reversed, under the name the upgrade gives them. Undo, and edits
 * from any page, arrive here like any other save. Nothing else is touched, so
 * editing rules, the chart, payroll accounts, asset rates or exchange rates
 * never moves what is already posted.
 */
let postedSyncBaseline: StoredLedger | null = null;

/**
 * The books to compare the next save with, with a payroll of their own. The
 * Payroll page changes `state.ledger.payroll` in place, so a baseline sharing
 * that object already held every new pay run and the save posted none of
 * them, while the page said "In the books" (P5, P7).
 */
function remembered(ledger: StoredLedger): StoredLedger {
  if (ledger.payroll === undefined || !isPersistedGl(ledger)) return ledger;
  return { ...ledger, payroll: structuredClone(ledger.payroll) };
}

export function resetPostedSyncBaseline(ledger: StoredLedger): void {
  postedSyncBaseline = remembered(ledger);
}

/** The keys whose value differs between two maps. */
function changedKeys<T>(before: Readonly<Record<string, T>> | undefined, after: Readonly<Record<string, T>> | undefined): string[] {
  const a = before ?? {};
  const b = after ?? {};
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]));
}

function keyedById<T extends { id: string }>(list: readonly T[] | undefined): Record<string, T> {
  return Object.fromEntries((list ?? []).map((item) => [item.id, item]));
}

/** The bank line a split part ("abc:2") belongs to: the name its journals are posted under. */
function bankLineOf(id: string): string {
  const colon = id.lastIndexOf(":");
  return colon > 0 && /^\d+$/.test(id.slice(colon + 1)) ? id.slice(0, colon) : id;
}

export function syncBankAndDocumentChangesToPosted(ledger: StoredLedger): StoredLedger {
  if (!isPersistedGl(ledger)) {
    postedSyncBaseline = ledger;
    return ledger;
  }
  if (postedSyncBaseline === null || postedSyncBaseline.posted?.migratedAt !== ledger.posted?.migratedAt) {
    postedSyncBaseline = remembered(ledger);
    return ledger;
  }
  const prev = postedSyncBaseline;
  if (prev === ledger) return ledger;

  // Each record changed, by its posted name, with any older name the same
  // record was posted under before posting used the upgrade's names.
  const refs = new Map<string, Set<string>>();
  const want = (ref: string, ...older: string[]): void => {
    const held = refs.get(ref) ?? new Set<string>();
    for (const name of older) if (name !== ref) held.add(name);
    refs.set(ref, held);
  };

  const lines = new Set<string>();
  for (const id of [
    ...changedKeys(prev.overrides, ledger.overrides),
    ...changedKeys(prev.splits, ledger.splits),
    ...changedKeys(prev.invoiceMatches, ledger.invoiceMatches),
  ]) {
    lines.add(id);
    want(`tx:${bankLineOf(id)}`, `tx:${id}`);
  }

  // A transfer is posted once for its two legs, named by both.
  const prevTr = prev.transfers ?? {};
  const nextTr = ledger.transfers ?? {};
  for (const id of changedKeys(prevTr, nextTr)) {
    for (const partner of [prevTr[id], nextTr[id]]) {
      if (partner === undefined || partner === "") continue;
      want(`xfer:transfer:${[id, partner].sort().join(":")}`, `xfer:${id}`, `xfer:${partner}`);
    }
  }

  const numbers = new Set<string>();
  const prevDocs = new Map((prev.invoices ?? []).map((inv) => [documentKey(inv), inv]));
  const nextDocs = new Map((ledger.invoices ?? []).map((inv) => [documentKey(inv), inv]));
  for (const key of new Set([...prevDocs.keys(), ...nextDocs.keys()])) {
    if (JSON.stringify(prevDocs.get(key)) === JSON.stringify(nextDocs.get(key))) continue;
    want(`doc:${key}`);
    for (const inv of [prevDocs.get(key), nextDocs.get(key)]) if (inv !== undefined) numbers.add(inv.number);
  }

  for (const id of changedKeys(keyedById(prev.manualJournals), keyedById(ledger.manualJournals))) want(`manual:${id}`, `mj:${id}`);
  for (const id of changedKeys(keyedById(prev.payroll?.payRuns), keyedById(ledger.payroll?.payRuns))) want(`payroll:${id}`, `pay:nz:${id}`);
  for (const id of changedKeys(keyedById(prev.auPayroll?.payRuns), keyedById(ledger.auPayroll?.payRuns))) want(`au-payroll:${id}`, `pay:au:${id}`);
  for (const id of changedKeys(keyedById(prev.usPayroll?.payRuns), keyedById(ledger.usPayroll?.payRuns))) want(`manual:us-payrun-${id}`, `pay:us:${id}`);
  for (const id of changedKeys(keyedById(prev.agentStatements), keyedById(ledger.agentStatements))) want(`manual:agent-${id}`, `agent:${id}`);
  for (const id of changedKeys(keyedById(prev.stockAdjustments), keyedById(ledger.stockAdjustments))) want(`stock-adj:${id}`);

  // A sale is worked out from the asset and what it sold for.
  const disposalOf = (books: StoredLedger): Record<string, unknown> =>
    Object.fromEntries((books.assets ?? []).map((asset) => [asset.number, [asset, books.assetProceeds?.[asset.number] ?? null]]));
  for (const number of changedKeys(disposalOf(prev), disposalOf(ledger))) want(`disposal:${number}`, `disp:${number}`);

  if (refs.size === 0) {
    postedSyncBaseline = remembered(ledger);
    return ledger;
  }

  const held = state.ledger;
  state.ledger = ledger;
  let current = ledger;
  try {
    // Principle P9: refuse silent 1:1 posting when a changed foreign bank line
    // or posted foreign document has no exchange rate loaded.
    const foreignCurrencies: string[] = [];
    const overridesNow = ledger.overrides ?? {};
    const matchesNow = ledger.invoiceMatches ?? {};
    for (const id of lines) {
      const baseId = bankLineOf(id);
      const isPosting =
        overridesNow[baseId]?.confirmed === true ||
        overridesNow[id]?.confirmed === true ||
        (matchesNow[id] ?? "") !== "" ||
        (matchesNow[baseId] ?? "") !== "";
      if (!isPosting) continue;
      const tx = ledger.transactions.find((t) => t.id === baseId);
      if (tx?.currency) foreignCurrencies.push(tx.currency);
    }
    for (const key of new Set([...prevDocs.keys(), ...nextDocs.keys()])) {
      if (JSON.stringify(prevDocs.get(key)) === JSON.stringify(nextDocs.get(key))) continue;
      const inv = nextDocs.get(key);
      if (inv !== undefined && inv.status !== "Draft" && inv.status !== "Voided" && inv.currency) {
        foreignCurrencies.push(inv.currency);
      }
    }
    if (foreignCurrencies.length > 0) {
      try {
        assertFxRatesPresent(foreignCurrencies, booksCurrency(), fxRates());
      } catch (fxErr) {
        state.ledger = prev;
        throw new MissingRateChange((fxErr as Error).message);
      }
    }

    const derived = derivedJournalsNow();

    // A realised exchange difference is named after its document and the
    // payment ("fx:INV-1:<bank line>"): it changes when either does.
    const paidBy = (ref: string): boolean => {
      for (const id of lines) {
        if (ref.endsWith(`:${id}`)) return true;
        const colon = ref.lastIndexOf(":");
        if (/^\d+$/.test(ref.slice(colon + 1)) && ref.slice(0, colon).endsWith(`:${id}`)) return true;
      }
      for (const number of numbers) if (ref.startsWith(`fx:${number}:`)) return true;
      return false;
    };
    // Also the opening receivable or payable that documents open at the start were taken from.
    const touched = (ref: string, source: string, adjusting: boolean | undefined): boolean =>
      (ref.startsWith("fx:") && source === "fx" && adjusting !== true && paidBy(ref)) ||
      (numbers.size > 0 && ref.startsWith("start:opening:"));
    for (const journal of derived) {
      const ref = canonicalSourceRef(journal);
      if (touched(ref, journal.source, journal.adjusting)) want(ref);
    }
    for (const entry of activeEntries(ledger.posted!)) {
      if (touched(entry.sourceRef, entry.source, entry.adjusting)) want(entry.sourceRef);
    }

    // A bank line is posted once it is confirmed or settles a document; until
    // then it is read live, as provisional.
    const overrides = ledger.overrides ?? {};
    const matches = ledger.invoiceMatches ?? {};
    const prepayTxIds = new Set((ledger.customerPrepayments ?? []).map((p) => p.transactionId));
    const settledOrConfirmed = (id: string): boolean => {
      const line = bankLineOf(id);
      return (
        overrides[line]?.confirmed === true ||
        overrides[id]?.confirmed === true ||
        (matches[id] ?? "") !== "" ||
        (matches[line] ?? "") !== "" ||
        prepayTxIds.has(id) ||
        prepayTxIds.has(line)
      );
    };
    const journalsFor = new Map<string, PostedJournal[]>();
    for (const journal of derived) {
      if (journal.source === "between") continue;
      const ref = canonicalSourceRef(journal);
      if (!refs.has(ref)) continue;
      if (ref.startsWith("tx:") && !settledOrConfirmed(journal.transactionId)) continue;
      journalsFor.set(ref, [...(journalsFor.get(ref) ?? []), journal]);
    }

    for (const [ref, older] of refs) {
      const claimIn = ref.startsWith("tx:") ? overrides[ref.slice(3)]?.claimIn : undefined;
      current = syncSourceToPosted(current, ref, journalsFor.get(ref) ?? [], {
        companions: betweenJournalsFor,
        legacyRefs: [...older],
        ...(claimIn !== undefined ? { claimIn } : {}),
      }).ledger;
    }
  } catch (err) {
    if (err instanceof PostedLedgerError) {
      // Roll back state.ledger immediately so callers (like Reconcile) see the
      // refusal synchronously and skip History logging / stale-rule prompts.
      state.ledger = prev;
      throw new LockedChange(err.message);
    }
    state.ledger = held;
    throw err;
  }
  state.ledger = held;

  postedSyncBaseline = remembered(current);
  // Keep in-memory state.ledger in sync with the newly committed `posted` part.
  if (current !== ledger) state.ledger = current;
  return current;
}

/**
 * Where a proposed invoice match stands.
 *
 * Accepted when this bank line was matched to this invoice. Waiting when
 * nothing was said, and also when the line was marked "not an invoice
 * payment" -- which accepting another system's coding does on its own -- since
 * the proposal is still on offer. Elsewhere when the line went to a different
 * invoice: the proposal cannot be accepted as it stands, and calling it
 * "accepted", as the page did, said the opposite of what had happened.
 */
/**
 * A proposed match still asking for a decision.
 *
 * Not one already accepted, not one whose bank line is matched to another
 * invoice, and not one for an invoice already settled. The matcher looks for
 * each recorded payment by amount alone, so an invoice paid as part of one
 * larger receipt -- $800 split across two invoices -- has its payment looked
 * for again, and is offered the nearest line: often one another invoice has.
 */
export function proposalOpen(
  proposal: { transactionId: string; document: DocumentKey },
  balances: ReadonlyMap<DocumentKey, { remaining: number }> = invoiceBalanceMap(),
): boolean {
  if (proposalState(proposal) !== "waiting") return false;
  const balance = balances.get(proposal.document);
  return balance === undefined || balance.remaining > 0;
}

export function proposalState(proposal: {
  transactionId: string;
  document: DocumentKey;
}): "accepted" | "waiting" | "elsewhere" {
  const held = (state.ledger.invoiceMatches ?? {})[proposal.transactionId];
  if (held === undefined || held === "") return "waiting";
  // As the books' own assignments read it: a key, or a bare number older books hold.
  return invoiceAssignments().get(proposal.transactionId) === proposal.document ? "accepted" : "elsewhere";
}
