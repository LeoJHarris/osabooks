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
