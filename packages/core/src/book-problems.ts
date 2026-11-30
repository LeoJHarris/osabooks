/**
 * What is wrong with a set of books, worked out from the books themselves.
 *
 * Every place the app falls back -- a control account at 610 because the chart
 * has none, a type no report knows, a tax code nothing reads -- ends in the
 * ledger as one of a few facts: a posting to a code the chart does not hold, an
 * account with no type a report can place, a tax code taken as standard-rated
 * without anything saying so, a journal that does not add to nothing. Looking
 * for those facts finds every such fallback, whichever page made it and
 * whether or not anybody thought to warn about it there.
 *
 * Each problem has a stable key, so the same one is recognised from one
 * reading to the next: told once, followed until it is gone.
 */
import { isKnownType } from "./account-types.js";
import { looksLikeChartCode } from "./balance-sheet.js";
import { disposalStandInType } from "./disposal-journals.js";
import { unreadTaxCodesIn, type Account } from "./chart.js";
import type { PostedJournal } from "./posting.js";

export type BookProblemKind =
  /** Posted to a code the chart does not hold. */
  | "missing-account"
  /** An account whose type no report places, with postings. */
  | "unknown-type"
  /** An account with no type at all, with postings. */
  | "no-type"
  /** A tax code nothing reads: the account is taken as standard-rated. */
  | "unread-tax-code"
  /** A journal whose lines do not add to nothing. */
  | "unbalanced-journal";

export interface BookProblem {
  /** Stable from one reading to the next: the kind and what it is about. */
  key: string;
  kind: BookProblemKind;
  /** The account code, the tax code, or the journal's id. */
  code: string;
  /** The account's name (as posted, for one missing from the chart), or the type or tax code. */
  name: string;
  /** What posted it: the journals' sources ("invoice", "bill", "disposal" ...). */
  sources: string[];
  /** How many lines, accounts or journals. */
  count: number;
  /** The accounts it touches, by code and name, at most ten. */
  accounts: string[];
  /** Cents involved, summed as debit positive: the closing figure for a missing account. */
  amount: number;
  /** The first and last dates involved, where there are dates. */
  from?: string;
  to?: string;
  /** In plain words, for the person keeping the books. */
  said: string;
  /**
   * For a missing account, the type it is known to be, where the app put it
   * there as a stand-in (a sale's loss, gain or depreciation recovered).
   */
  type?: string;
}

export interface BookProblemsOptions {
  chart: readonly Account[];
  journals: readonly PostedJournal[];
  /** Bank accounts' own ids, which postings carry in place of a chart code. */
  bankAccounts?: ReadonlySet<string> | readonly string[];
}

const MAX_ACCOUNTS = 10;

/** Everything wrong with the books, most serious first. Empty when nothing is. */
export function bookProblems(options: BookProblemsOptions): BookProblem[] {
  const banks = new Set<string>(options.bankAccounts === undefined ? [] : [...options.bankAccounts]);
  const byCode = new Map(options.chart.map((a) => [a.code.trim(), a]));
  const out: BookProblem[] = [];

  // Postings, gathered per code: to codes the chart lacks, and to accounts it
  // holds whose type places nowhere.
  interface Gathered { name: string; sources: Set<string>; count: number; amount: number; from: string; to: string }
  const posted = new Map<string, Gathered>();
  const unbalanced: { id: string; source: string; date: string; off: number; accounts: string[] }[] = [];
  for (const journal of options.journals) {
    let sum = 0;
    for (const line of journal.lines) {
      sum += line.amount;
      if (line.amount === 0) continue;
      const code = line.accountCode.trim();
      const had = posted.get(code) ?? { name: line.accountName, sources: new Set<string>(), count: 0, amount: 0, from: journal.date, to: journal.date };
      had.sources.add(journal.source);
      had.count += 1;
      had.amount += line.amount;
      if (journal.date < had.from) had.from = journal.date;
      if (journal.date > had.to) had.to = journal.date;
      posted.set(code, had);
    }
    if (sum !== 0) {
      unbalanced.push({
        id: journal.transactionId,
        source: journal.source,
        date: journal.date,
        off: sum,
        accounts: journal.lines.map((l) => `${l.accountCode.trim()} ${l.accountName}`.trim()),
      });
    }
  }

  for (const [code, had] of [...posted].sort(([a], [b]) => a.localeCompare(b))) {
    const account = byCode.get(code);
    if (account === undefined) {
      // A bank line carries the bank account's id, and depreciation on an asset
      // type with no contra account is posted by name: neither is missing.
      if (banks.has(code) || /accumulated depreciation/i.test(code) || !looksLikeChartCode(code)) continue;
      const knownType = had.sources.has("disposal") ? disposalStandInType(had.name) : undefined;
      out.push({
        ...(knownType === undefined ? {} : { type: knownType }),
        key: `missing-account:${code}`,
        kind: "missing-account",
        code,
        name: had.name,
        sources: [...had.sources].sort(),
        count: had.count,
        accounts: [`${code} ${had.name}`.trim()],
        amount: had.amount,
        from: had.from,
        to: had.to,
        said:
          `${had.count} ${had.count === 1 ? "line was" : "lines were"} posted to ${code} ${had.name}, which is not in the chart ` +
          `(from ${[...had.sources].sort().join(", ")}). Until it is added, or the postings moved to the right account, ` +
          "the balance sheet shows it as not placed.",
      });
      continue;
    }
    const type = account.type.trim();
    if (type === "") {
      out.push({
        key: `no-type:${code}`,
        kind: "no-type",
        code,
        name: account.name,
        sources: [...had.sources].sort(),
        count: had.count,
        accounts: [`${code} ${account.name}`],
        amount: had.amount,
        from: had.from,
        to: had.to,
        said: `${code} ${account.name} has no type, so no report can place it. Set its type on Entities & accounts.`,
      });
    }
  }

  // Unknown types, one problem per type, with the accounts that carry it.
  const unknown = new Map<string, Account[]>();
  for (const account of options.chart) {
    const type = account.type.trim();
    if (type === "" || isKnownType(type) || account.inactive === true) continue;
    const list = unknown.get(type.toLowerCase()) ?? [];
    list.push(account);
    unknown.set(type.toLowerCase(), list);
  }
  for (const accounts of unknown.values()) {
    const type = accounts[0]!.type.trim();
    const used = accounts.filter((a) => posted.has(a.code.trim()));
    out.push({
      key: `unknown-type:${type.toLowerCase()}`,
      kind: "unknown-type",
      code: type,
      name: type,
      sources: [...new Set(used.flatMap((a) => [...(posted.get(a.code.trim())?.sources ?? [])]))].sort(),
      count: accounts.length,
      accounts: accounts.slice(0, MAX_ACCOUNTS).map((a) => `${a.code.trim()} ${a.name}`.trim()),
      amount: used.reduce((s, a) => s + (posted.get(a.code.trim())?.amount ?? 0), 0),
      said:
        `The type "${type}" is not one any report knows. ${accounts.length === 1 ? "Its account is" : `Its ${accounts.length} accounts are`} ` +
        "left out of the profit and marked not placed on the balance sheet until a type is chosen on Entities & accounts.",
    });
  }

  // Tax codes nothing reads.
  const active = options.chart.filter((a) => a.inactive !== true);
  for (const taxCode of unreadTaxCodesIn(active)) {
    const accounts = active.filter((a) => a.taxCode.trim().toLowerCase() === taxCode.toLowerCase());
    out.push({
      key: `unread-tax-code:${taxCode.toLowerCase()}`,
      kind: "unread-tax-code",
      code: taxCode,
      name: taxCode,
      sources: [],
      count: accounts.length,
      accounts: accounts.slice(0, MAX_ACCOUNTS).map((a) => `${a.code.trim()} ${a.name}`.trim()),
      amount: 0,
      said:
        `The tax code "${taxCode}" does not say how GST is treated, so ${accounts.length === 1 ? "its account is" : `its ${accounts.length} accounts are`} ` +
        "taken as standard-rated. Set the tax code on Entities & accounts.",
    });
  }

  // Journals that do not balance, as one problem: there should never be any.
  if (unbalanced.length > 0) {
    const dates = unbalanced.map((u) => u.date).sort();
    out.push({
      key: "unbalanced-journal",
      kind: "unbalanced-journal",
      code: unbalanced[0]!.id,
      name: "Journals that do not balance",
      sources: [...new Set(unbalanced.map((u) => u.source))].sort(),
      count: unbalanced.length,
      accounts: [...new Set(unbalanced.flatMap((u) => u.accounts))].slice(0, MAX_ACCOUNTS),
      amount: unbalanced.reduce((s, u) => s + u.off, 0),
      ...(dates[0] !== undefined ? { from: dates[0] } : {}),
      ...(dates.at(-1) !== undefined ? { to: dates.at(-1)! } : {}),
      said:
        `${unbalanced.length} ${unbalanced.length === 1 ? "journal does" : "journals do"} not add to nothing, so the books cannot balance. ` +
        "This is a fault in OsaBooks, not in anything you entered.",
    });
  }

  const order: Record<BookProblemKind, number> = {
    "unbalanced-journal": 0,
    "missing-account": 1,
    "no-type": 2,
    "unknown-type": 3,
    "unread-tax-code": 4,
  };
  return out.sort((a, b) => order[a.kind] - order[b.kind] || a.key.localeCompare(b.key));
}

/**
 * A short fingerprint of the problems, for telling whether they changed since
 * they were last sent: what each is, its name, its count and the accounts it
 * touches -- not amounts, so ordinary bookkeeping on an account already
 * listed does not send them again, but a rename does.
 */
export function bookProblemsFingerprint(problems: readonly BookProblem[]): string {
  return problems.map((p) => `${p.key}=${p.count}:${p.name}:${p.accounts.join(",")}`).join("|");
}

