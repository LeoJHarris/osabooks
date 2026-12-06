import assert from "node:assert/strict";
import test from "node:test";
import { compareCodings, invoiceAssignments, namesInvoice } from "../dist/index.js";

// Invented customers and amounts, in the shapes Xero's exports give.
const txn = (id, date, amount, otherParty = "Sample Customer", reference = "") => ({
  id, date, account: "BNZ 01", amount, otherParty, particulars: "",
  code: "", reference, description: "", currency: "NZD", source: "bank",
});
const invoice = (number, total, issued, contact = "Sample Customer") => ({
  number, kind: "sales", contact, reference: "", issued, due: null, total, tax: 0,
  paid: total, outstanding: 0, currency: "NZD", status: "Paid",
  lines: [{ description: "", accountCode: "200", taxType: "", gross: total, tax: 0, net: total }],
});

test("a document already paid by an answer is not guessed to a second payment", () => {
  // A card payment accepted against INV-0201; a transfer of the same amount
  // the same day, for INV-0200, was guessed to INV-0201 too and it read as
  // paid twice while INV-0200 read as owing.
  const map = invoiceAssignments({
    invoices: [invoice("INV-0201", 85800, "2026-05-17"), invoice("INV-0200", 85800, "2026-05-17")],
    transactions: [txn("card", "2026-05-20", 85800), txn("transfer", "2026-05-18", 85800)],
    allocations: [
      { invoiceNumber: "INV-0201", date: "2026-05-18", amount: 85800, contact: "" },
      { invoiceNumber: "INV-0200", date: "2026-05-18", amount: 85800, contact: "" },
    ],
    accepted: { card: "sales:INV-0201" },
    splits: {},
  });
  assert.equal(map.get("card"), "sales:INV-0201");
  assert.equal(map.get("transfer"), "sales:INV-0200");
});

test("an answered line is not offered to another document's recorded payment", () => {
  // Two 150.00 receipts. The first is answered for INV-0302; the guess for
  // INV-0301's payment, recorded 13 days earlier, took it and left INV-0301
  // with nothing -- now it finds no payment and stays owing, as it should.
  const map = invoiceAssignments({
    invoices: [invoice("INV-0301", 15000, "2025-08-01"), invoice("INV-0302", 15000, "2025-08-20")],
    transactions: [txn("a", "2025-08-24", 15000)],
    allocations: [
      { invoiceNumber: "INV-0301", date: "2025-08-11", amount: 15000, contact: "" },
      { invoiceNumber: "INV-0302", date: "2025-08-24", amount: 15000, contact: "" },
    ],
    accepted: { a: "sales:INV-0302" },
    splits: {},
  });
  assert.deepEqual([...map], [["a", "sales:INV-0302"]]);
});

test("the answers alone, without guesses, when asked", () => {
  const options = {
    invoices: [invoice("INV-0401", 5000, "2025-01-01")],
    transactions: [txn("a", "2025-01-05", 5000)],
    accepted: {},
    splits: {},
  };
  assert.equal(invoiceAssignments(options).get("a"), "sales:INV-0401");
  assert.equal(invoiceAssignments({ ...options, guess: false }).size, 0);
});

test("an invoice number written with its prefix and without its zeros", () => {
  assert.equal(namesInvoice("James M Inv148", "INV-0148"), true);
  assert.equal(namesInvoice("inv 148", "INV-0148"), true);
  assert.equal(namesInvoice("INV#148", "INV-0148"), true);
  assert.equal(namesInvoice("Inv1480", "INV-0148"), false, "another number");
  assert.equal(namesInvoice("148 Main St", "INV-0148"), false, "no prefix, no zeros: not believed");
  assert.equal(namesInvoice("massee 0159", "INV-0159"), true, "as before");
});

const row = (date, amount, code, reference, contact, gstRate = "") => ({
  date, amount, code, label: code, source: "export.xlsx", account: "BNZ 01",
  gstRate, contact, description: "", reference,
});

test("a deposit that was an invoice payment and a sale keeps its parts, each payment with its invoice", () => {
  const rows = [
    row("2024-11-30", 2000, "200 Sales", "", "Photo Customer", "15% GST on Income"),
    row("2024-11-30", 22000, "610 Accounts Receivable", "INV-0113", "Course Customer"),
  ];
  const result = compareCodings([{ transaction: txn("d", "2024-11-30", 24000, "Photo Customer"), code: null }], rows);
  const theirs = [...result.agreed, ...result.differed, ...result.uncoded][0]?.theirs;
  assert.deepEqual(theirs?.settles, ["INV-0113"]);
  assert.deepEqual(
    theirs?.paidWith?.map((p) => [p.amount, p.invoice ?? p.label]),
    [[2000, "200 Sales"], [22000, "INV-0113"]],
  );
});

test("two invoices paid in one deposit: each part names its own", () => {
  const rows = [
    row("2025-08-11", 15000, "610 Accounts Receivable", "INV-0047", "Sample Customer"),
    row("2025-08-11", 4900, "610 Accounts Receivable", "INV-0050", "Sample Customer"),
  ];
  const result = compareCodings([{ transaction: txn("d", "2025-08-11", 19900), code: null }], rows);
  const theirs = [...result.agreed, ...result.differed, ...result.uncoded][0]?.theirs;
  assert.deepEqual(theirs?.settles, ["INV-0047", "INV-0050"]);
  assert.deepEqual(theirs?.paidWith?.map((p) => p.invoice), ["INV-0047", "INV-0050"]);
});
