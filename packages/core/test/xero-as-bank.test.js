import assert from "node:assert/strict";
import test from "node:test";
import { importFile, planXeroAsBank } from "../dist/index.js";

// Xero's Account Transactions report for every account. Invented figures.
const HEAD = [
  "Account Transactions,,,,,,,,,,",
  "Kowhai Trading Limited,,,,,,,,,,",
  "For the period 1 April 2025 to 31 March 2026,,,,,,,,,,",
  "Date,Description,Contact,Source,Reference,Debit,Credit,Gross,Related Account,Account Code,Account,Account Type",
];
const row = (date, contact, debit, credit, account, type = "Bank") =>
  [date, contact, contact, "Spend Money", "", debit, credit, debit - credit, "429 - General Expenses", "", account, type].join(",");
const text = [
  ...HEAD,
  row("2025-04-10", "Rimu Supplies", 0, 20, "Trading Account"),
  row("2025-05-10", "Totara Cafe", 0, 30, "Trading Account"),
  row("2025-06-10", "Kauri Fuel", 0, 40, "Trading Account"),
  row("2025-04-12", "Harbour Books", 0, 55, "Platinum Card"),
  row("2025-03-30", "Before the books", 0, 9, "Platinum Card"),
  // The other side of a payment, on an expense: never a bank line.
  [
    "2025-04-12", "Harbour Books", "Harbour Books", "Spend Money", "", 55, 0, 55, "Platinum Card", "429", "General Expenses", "Expense",
  ].join(","),
].join("\n");
const fileLines = importFile(text, { file: "xero.csv", importer: "xero-bank" }).transactions;

const bankLine = (date, amount) => ({
  id: `b${date}`, occurrence: 1, date, amount, currency: "NZD", serial: "", trn: "", particulars: "", code: "",
  reference: "", otherParty: "", origin: "", type: "", batch: "", otherPartyAccount: "", account: "02-1234-0056789-00",
  source: { importer: "bnz-account", file: "bank.csv", line: 2 },
});

const plan = (held) =>
  planXeroAsBank({
    fileLines,
    held,
    accountFor: (name, own) => (name === "Trading Account" ? "02-1234-0056789-00" : own),
    booksStart: "2025-04-01",
  });

test("an account with no bank file takes all of Xero's lines from the books' start", () => {
  const card = plan([]).find((p) => p.xeroName === "Platinum Card");
  assert.equal(card.account, "platinum-card", "Xero's own name for it, as the import gives it");
  assert.deepEqual(card.take.map((t) => [t.date, t.amount]), [["2025-04-12", -5500]], "not the line before the books start");
  assert.equal(card.bankFrom, "");
});

test("an account whose bank file starts later takes Xero's lines only before it", () => {
  const trading = plan([bankLine("2025-05-10", -3000), bankLine("2025-06-10", -4000)]).find((p) => p.xeroName === "Trading Account");
  assert.equal(trading.bankFrom, "2025-05-10");
  assert.deepEqual(trading.take.map((t) => t.date), ["2025-04-10"], "the days the bank covers are the bank's");
  assert.ok(trading.take.every((t) => t.account === "02-1234-0056789-00"), "put on the bank account here");
});

test("an account the bank file covers from the start takes nothing", () => {
  const trading = plan([bankLine("2025-04-01", -100)]).find((p) => p.xeroName === "Trading Account");
  assert.equal(trading.take.length, 0);
});

test("lines already taken from Xero do not move where the bank starts", () => {
  const taken = { ...bankLine("2025-04-10", -2000), source: { importer: "xero-bank", file: "xero.csv", line: 5 } };
  const trading = plan([taken, bankLine("2025-05-10", -3000)]).find((p) => p.xeroName === "Trading Account");
  assert.equal(trading.bankFrom, "2025-05-10");
  assert.equal(trading.alreadyFromXero, 1);
});

// Stripe: OsaBooks dates a line in the books' time zone, Xero's Stripe feed a
// day earlier. Invented figures and ids.
const stripeText = [
  ...HEAD,
  [ "2025-04-03", "Stripe", "Stripe", "Spend Money", "", 0, 4, -4, "506 - Stripe Fees", "", "Stripe NZD", "Bank" ].join(","),
  [ "2025-04-03", "Aroha Smith", "Aroha Smith", "Receive Money", "", 150, 0, 150, "200 - Sales", "", "Stripe NZD", "Bank" ].join(","),
  [ "2025-04-08", "Bank Transfer from Stripe NZD", "", "Bank Transfer", "po_1AbCdEfGhIjKlMnO", 0, 146, -146, "Trading", "", "Stripe NZD", "Bank" ].join(","),
  [ "2025-04-02", "Wiremu Jones", "Wiremu Jones", "Receive Money", "", 80, 0, 80, "200 - Sales", "", "Stripe NZD", "Bank" ].join(","),
  [ "2025-04-02", "Hemi Brown", "Hemi Brown", "Receive Money", "", 60, 0, 60, "200 - Sales", "", "Stripe NZD", "Bank" ].join(","),
].join("\n");
const stripeFile = importFile(stripeText, { file: "xero.csv", importer: "xero-bank" }).transactions;
const stripeLine = (date, amount, otherParty, reference, extras) => ({
  ...bankLine(date, amount), id: `s${date}${amount}`, account: "stripe-nzd-here", otherParty, reference, extras,
  source: { importer: "stripe-api", file: "Stripe", line: 1 },
});
const stripeHeld = [
  stripeLine("2025-04-04", 15000, "Aroha Smith", "ch_1AaaaaaaaaaaaA", { stripeTxn: "txn_1Saleaaaaaaaa", stripeKind: "charge" }),
  stripeLine("2025-04-04", -400, "Stripe", "ch_1AaaaaaaaaaaaA", { stripeTxn: "txn_1Saleaaaaaaaa", stripeKind: "fee", stripeFeeOf: "txn_1Saleaaaaaaaa" }),
  stripeLine("2025-04-09", -14600, "Stripe payout", "po_1AbCdEfGhIjKlMnO", { stripeTxn: "txn_1Payoutaaaaaa", stripeKind: "payout" }),
  // Same amount, another customer: not the same sale.
  stripeLine("2025-04-04", 8000, "Someone Else", "ch_1BbbbbbbbbbbbB", { stripeTxn: "txn_1Otheraaaaaaa", stripeKind: "charge" }),
];
const stripePlan = (held) =>
  planXeroAsBank({ fileLines: stripeFile, held, accountFor: () => "stripe-nzd-here", booksStart: "2025-04-01" })[0];

test("Stripe lines a day apart are found by id, then customer and amount, then the fee on a matched sale", () => {
  // The bank's first day is 4 Apr: Xero's 3 Apr sale and fee are before it,
  // but they are the 4 Apr lines, a day apart.
  const p = stripePlan(stripeHeld);
  assert.equal(p.bankFrom, "2025-04-04");
  assert.deepEqual(
    p.alreadyHere.map((m) => [m.line.otherParty, m.why]).sort(),
    [["Aroha Smith", "same customer and amount"], ["Stripe", "fee on a matched sale"]],
  );
  assert.deepEqual(
    p.take.map((t) => t.otherParty).sort(),
    ["Hemi Brown", "Wiremu Jones"],
    "an amount alone is not a match, and what is not found is still taken",
  );
});

test("a Stripe payout before the cut-off is found by its payout id", () => {
  const late = stripeHeld.filter((t) => t.reference.startsWith("po_")); // the account's lines start at the payout
  const p = stripePlan(late);
  assert.equal(p.bankFrom, "2025-04-09");
  assert.deepEqual(p.alreadyHere.map((m) => m.why), ["same Stripe id"]);
  assert.equal(p.take.length, 4, "the sales, fee and the rest are taken: nothing matches them");
});

test("Xero's day is never later than OsaBooks' for a match", () => {
  const p = stripePlan([stripeLine("2025-04-02", 15000, "Aroha Smith", "ch_1AaaaaaaaaaaaA", { stripeTxn: "txn_1X", stripeKind: "charge" })]);
  // The bank starts 2 Apr, so Xero's 3 Apr sale is after the cut-off anyway; nothing before it is Aroha's.
  assert.equal(p.alreadyHere.length, 0);
});
