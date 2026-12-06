import type { IsoDate } from "./dates.js";
import type { Transaction } from "./types.js";

/**
 * Xero's lines for a bank account, taken as its bank lines.
 *
 * Coming over from Xero, the bank's own lines are imported and Xero's coding
 * is lined up against them: that is what shows Xero had everything the bank
 * did. Some accounts have no bank file at all -- a credit card, an account
 * since closed -- and for some the bank file starts later than the books do.
 * There Xero's record of the account has to stand in for the statement, as
 * Xero's Account Transactions report read by the `xero-bank` importer.
 *
 * Never both for the same days: Xero's lines are taken only before the first
 * bank line the account holds from anywhere else, so a day is either Xero's
 * or the bank's and nothing is counted twice. An account with no bank lines
 * takes all of Xero's. Lines already taken from Xero are left to the import's
 * own duplicate check, which knows them by their content.
 */
export interface XeroAccountPlan {
  /** The account as Xero names it. */
  xeroName: string;
  /** The bank account here its lines go to. */
  account: string;
  /** Every line Xero has for it, in the file. */
  inFile: number;
  /** The first and last of them. */
  first: IsoDate | "";
  last: IsoDate | "";
  /** The first bank line here from anything but Xero, if any: Xero's lines stop the day before. */
  bankFrom: IsoDate | "";
  /** The lines that would be taken. */
  take: Transaction[];
  /** Lines already taken from Xero for this account. */
  alreadyFromXero: number;
}

export function planXeroAsBank(options: {
  /** Lines read from the export by the `xero-bank` importer. */
  fileLines: readonly Transaction[];
  /** The lines the books hold now. */
  held: readonly Transaction[];
  /** The account here a Xero account's lines belong to; the importer's own id where there is none. */
  accountFor: (xeroName: string, importerAccount: string) => string;
  /** The day the books start: nothing before it is taken. */
  booksStart?: IsoDate;
}): XeroAccountPlan[] {
  const { fileLines, held, accountFor, booksStart } = options;
  const byName = new Map<string, Transaction[]>();
  for (const line of fileLines) {
    const name = String(line.extras?.["accountLabel"] ?? line.account);
    byName.set(name, [...(byName.get(name) ?? []), line]);
  }
  const plans: XeroAccountPlan[] = [];
  for (const [xeroName, lines] of byName) {
    const account = accountFor(xeroName, lines[0]?.account ?? "");
    const onAccount = held.filter((t) => t.account === account);
    const bankDates = onAccount
      .filter((t) => t.source.importer !== "xero-bank")
      .map((t) => t.date)
      .sort();
    const bankFrom = bankDates[0] ?? "";
    const dates = lines.map((l) => l.date).sort();
    const take = lines
      .filter((l) => (bankFrom === "" || l.date < bankFrom) && (booksStart === undefined || l.date >= booksStart))
      .map((l) => (l.account === account ? l : { ...l, account }));
    plans.push({
      xeroName,
      account,
      inFile: lines.length,
      first: dates[0] ?? "",
      last: dates[dates.length - 1] ?? "",
      bankFrom,
      take,
      alreadyFromXero: onAccount.filter((t) => t.source.importer === "xero-bank").length,
    });
  }
  return plans.sort((a, b) => a.xeroName.localeCompare(b.xeroName));
}
