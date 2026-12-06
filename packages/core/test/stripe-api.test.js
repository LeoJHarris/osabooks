import assert from "node:assert/strict";
import test from "node:test";
import { dedupeKey, fromStripe, matchPayoutTransfers, stripeInvoiceOf, stripePayoutDeposits } from "../dist/index.js";

// Invented balance transactions in the shape the `stripe` function passes on.
// 2026-11-03 09:00 NZDT is 2026-11-02T20:00Z: the day is New Zealand's.
const at = (iso) => Math.floor(Date.parse(iso) / 1000);
const ROWS = [
  {
    id: "txn_1", type: "charge", amount: 13377, fee: 384, currency: "nzd", created: at("2026-11-02T20:00:00Z"),
    description: "Invoice INV-0107",
    source: { id: "ch_1", object: "charge", paymentIntent: "pi_1", name: "Dorothy Kea", email: "", invoice: "" },
  },
  {
    id: "txn_2", type: "charge", amount: 24520, fee: 680, currency: "nzd", created: at("2026-11-04T01:00:00Z"),
    description: "Order 5521",
    source: { id: "ch_2", object: "charge", paymentIntent: "pi_2", name: "", email: "mary@example.test", invoice: "" },
  },
  {
    id: "txn_3", type: "payout", amount: -36833, fee: 0, currency: "nzd", created: at("2026-11-05T00:00:00Z"),
    description: "STRIPE PAYOUT",
    source: { id: "po_1", object: "payout", arrivalDate: at("2026-11-07T00:00:00Z") },
  },
  {
    id: "txn_4", type: "charge", amount: 5000, fee: 175, currency: "usd", created: at("2026-11-04T01:00:00Z"),
    source: { id: "ch_3", object: "charge" },
  },
];

test("each payment comes in gross with Stripe's fee as its own line, and the payout dated as it reaches the bank", () => {
  const { transactions, otherCurrency } = fromStripe(ROWS, { account: "stripe-NZD-acct_1", label: "Stripe NZD", currency: "NZD" });
  assert.equal(otherCurrency, 1, "the US dollar charge is left out and counted");
  assert.deepEqual(
    transactions.map((t) => [t.date, t.amount, t.otherParty, t.extras.stripeKind]),
    [
      ["2026-11-03", 13377, "Dorothy Kea", "charge"],
      ["2026-11-03", -384, "Stripe", "fee"],
      ["2026-11-04", 24520, "mary@example.test", "charge"],
      ["2026-11-04", -680, "Stripe", "fee"],
      ["2026-11-07", -36833, "Stripe payout", "payout"],
    ],
  );
  const sum = transactions.reduce((s, t) => s + t.amount, 0);
  assert.equal(sum, 0, "the account empties with the payout");
  assert.equal(transactions[0].extras.invoice, "INV-0107");
  assert.equal(transactions[0].extras.stripePayment, "pi_1");
  assert.equal(transactions[0].extras.accountLabel, "Stripe NZD");
});

test("two charges alike in every way but Stripe's id stay two lines", () => {
  const twin = (id) => ({ ...ROWS[1], id, source: { ...ROWS[1].source, id: "ch_same" } });
  const { transactions } = fromStripe([twin("txn_a"), twin("txn_b")], { account: "s", currency: "NZD" });
  const keys = new Set(transactions.map((t) => dedupeKey(t)));
  assert.equal(keys.size, 4, "two charges and two fees, each its own line");
  // Fetched again, the same lines: the same keys.
  const again = fromStripe([twin("txn_a"), twin("txn_b")], { account: "s", currency: "NZD" }).transactions;
  assert.deepEqual(again.map((t) => dedupeKey(t)).sort(), [...keys].sort());
});

test("an invoice number from the payment's metadata, else from its description", () => {
  assert.equal(stripeInvoiceOf({ ...ROWS[1], source: { invoice: "INV-0201" } }), "INV-0201");
  assert.equal(stripeInvoiceOf(ROWS[0]), "INV-0107");
  assert.equal(stripeInvoiceOf(ROWS[1]), "");
});

const bankLine = (id, date, amount) => ({
  id, date, amount, currency: "NZD", account: "BNZ 01", serial: "", trn: "", particulars: "", code: "",
  reference: "", otherParty: "STRIPE", origin: "", type: "", batch: "", otherPartyAccount: "", occurrence: 1,
  source: { importer: "akahu", file: "feed", line: 1 },
});

test("the bank's deposit of a connected account's payout is found, and is not split from Xero's export", () => {
  const stripe = fromStripe(ROWS, { account: "stripe-NZD-acct_1", currency: "NZD" }).transactions.map((t, i) => ({ ...t, id: `s${i}` }));
  const deposit = bankLine("b1", "2026-11-08", 36833);
  const other = bankLine("b2", "2026-11-08", 14988);
  const all = [...stripe, deposit, other];
  const paired = stripePayoutDeposits(all);
  assert.equal(paired.get("b1"), "s4");
  assert.equal(paired.has("b2"), false);

  // Xero's export describes both payouts; only the one from a Stripe account
  // not connected is still split.
  const payout = (reference, net) => ({ reference, date: "2026-11-07", net, gross: net, fee: 0, parts: [], invoices: [] });
  const matched = matchPayoutTransfers({ payouts: [payout("ch_x", 36833), payout("ch_y", 14988)], transactions: all });
  assert.deepEqual(matched.map((m) => m.transaction.id), ["b2"]);
});

test("a deposit too far from the payout, or of another amount, is not a Stripe transfer", () => {
  const stripe = fromStripe(ROWS, { account: "s", currency: "NZD" }).transactions.map((t, i) => ({ ...t, id: `s${i}` }));
  assert.equal(stripePayoutDeposits([...stripe, bankLine("late", "2026-11-20", 36833)]).size, 0);
  assert.equal(stripePayoutDeposits([...stripe, bankLine("odd", "2026-11-07", 36834)]).size, 0);
});
