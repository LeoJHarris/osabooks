/**
 * What in the books names an account. Pure, so it can be asked of any books:
 * the Entities page asks it for accounts nothing uses, and History before it
 * takes an added account back out.
 */
import { splitAccountLabel } from "@nzosa/core";
import type { Account, PostedJournal } from "@nzosa/core";
import type { RuleFileShape } from "./rules-ui.js";
import type { StoredLedger } from "./store.js";

/**
 * Every code, name and label named anywhere: postings, codings, splits,
 * rules, manual journals, documents and their payments outside the bank,
 * deposits, products, contacts, opening balances, budgets and payroll.
 */
export function usedAccountLabels(ledger: StoredLedger, rules: RuleFileShape | undefined, journals: readonly PostedJournal[]): Set<string> {
  const used = new Set<string>();
  const note = (text: string | undefined): void => {
    if (text === undefined || text.trim() === "") return;
    const { code, name } = splitAccountLabel(text);
    if (code !== "") used.add(code);
    used.add(name.trim().toLowerCase());
    used.add(text.trim());
  };
  for (const journal of journals) for (const line of journal.lines) note(line.accountCode);
  for (const o of Object.values(ledger.overrides ?? {})) note(o.code);
  for (const parts of Object.values(ledger.splits ?? {})) for (const p of parts) note(p.code);
  for (const r of rules?.rules ?? []) note(r.code);
  for (const r of rules?.defaults ?? []) note(r.code);
  for (const j of ledger.manualJournals ?? []) for (const l of j.lines) note(l.code);
  for (const i of ledger.invoices ?? []) {
    for (const l of i.lines) note(l.accountCode);
    // Money taken other than through the bank: a sales receipt's cash on hand.
    for (const p of i.paidOutside ?? []) note(p.accountCode);
  }
  for (const p of ledger.customerPrepayments ?? []) note(p.liabilityAccount);
  for (const i of ledger.items ?? []) note(i.accountCode);
  for (const c of ledger.contacts ?? []) note(c.defaultAccount);
  for (const key of Object.keys(ledger.openingBalances?.accounts ?? {})) note(key);
  for (const year of Object.values(ledger.budgets ?? {})) for (const key of Object.keys(year)) note(key);
  for (const code of Object.values(ledger.payroll?.accounts ?? {})) note(code);
  return used;
}

/** Whether the labels from usedAccountLabels name the account, by code or by name. */
export function accountNamedIn(used: ReadonlySet<string>, account: Account): boolean {
  const code = account.code.trim();
  return (code !== "" && used.has(code)) || used.has(account.name.trim().toLowerCase());
}
