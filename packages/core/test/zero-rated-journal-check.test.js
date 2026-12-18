import assert from "node:assert/strict";
import test from "node:test";
import { postTransaction, postInvoice, taxSummary, zeroRatedSide } from "../dist/posting.js";

// The Reports journal check (taxSummary) must agree with the GST return on
// zero-rated supplies: exports are Box 5 and Box 6, a zero-rated purchase is
// on no box. Zero-rated lines used to post with no taxBase, so the check left
// them out while the return, which falls back to the line, counted them.

const bank = (amount, extra = {}) => ({
  id: "t1", date: "2025-06-01", amount, currency: "NZD", account: "bank-01",
  serial: "", trn: "", particulars: "", code: "", reference: "",
  otherParty: "Overseas buyer", origin: "", type: "", batch: "", otherPartyAccount: "",
  ...extra,
});
const zero = (side) => ({ treatment: "zero-rated", side });

test("a zero-rated sale freezes its base and reaches Box 5 and Box 6", () => {
  const journal = postTransaction(bank(50000), [
    { amount: 50000, code: "200", classification: zero("sales") },
  ]);
  const sale = journal.lines.find((l) => l.accountCode === "200");
  assert.equal(sale.taxType, "ZERORATED");
  assert.equal(sale.taxBase, 50000, "the gross is frozen on the line (P8)");
  const summary = taxSummary([journal]);
  assert.equal(summary.box5, 50000);
  assert.equal(summary.box6, 50000);
  assert.equal(summary.box8, 0);
});

test("a zero-rated purchase is on no box", () => {
  const journal = postTransaction(bank(-30000), [
    { amount: -30000, code: "400", classification: zero("purchases") },
  ]);
  const summary = taxSummary([journal]);
  assert.deepEqual(
    [summary.box5, summary.box6, summary.box11, summary.box12],
    [0, 0, 0, 0],
  );
});

test("a zero-rated line posted before the base was frozen is still counted", () => {
  const journal = postTransaction(bank(50000), [
    { amount: 50000, code: "200", classification: zero("sales") },
  ]);
  const legacy = {
    ...journal,
    lines: journal.lines.map(({ taxBase, ...rest }) => (rest.taxType === "ZERORATED" ? rest : { taxBase, ...rest })),
  };
  assert.equal(legacy.lines.find((l) => l.accountCode === "200").taxBase, undefined);
  const summary = taxSummary([legacy]);
  assert.equal(summary.box5, 50000);
  assert.equal(summary.box6, 50000);
});

test("a zero-rated invoice line freezes its base and reaches Box 5 and Box 6", () => {
  const journal = postInvoice({
    number: "INV-EXP", kind: "sales", contact: "Overseas buyer", reference: "",
    issued: "2025-06-01", due: null, total: 50000, tax: 0, paid: 0,
    outstanding: 50000, currency: "NZD", status: "AUTHORISED",
    lines: [{ description: "Export", accountCode: "200", taxType: "Zero Rated", net: 50000, tax: 0, gross: 50000 }],
  });
  const sale = journal.lines.find((l) => l.accountCode === "200");
  assert.equal(sale.taxType, "ZERORATED");
  assert.equal(sale.taxBase, 50000);
  const summary = taxSummary([journal], { basis: "invoice" });
  assert.equal(summary.box5, 50000);
  assert.equal(summary.box6, 50000);
});

test("a refund on a zero-rated sale stays a sale by its account type", () => {
  assert.equal(zeroRatedSide(-1000, "REVENUE"), "sales");
  assert.equal(zeroRatedSide(-1000, "EXPENSE"), "purchases");
  assert.equal(zeroRatedSide(1000), "sales");
  assert.equal(zeroRatedSide(-1000), "purchases");
});
