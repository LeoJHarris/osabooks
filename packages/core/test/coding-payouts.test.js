import assert from "node:assert/strict";
import test from "node:test";
import { compareCodings } from "../dist/index.js";

// A Stripe payout as Xero records it: the invoice payment, the surcharge the
// customer paid to cover the fee, and the fee, each carrying the charge id.
// The bank sees one line, a week after the charge.
const bank = (id, date, amount) => ({
  id, date, amount, account: "BNZ 01", otherParty: "Stripe Payments TRF STRIPE", particulars: "",
  code: "", reference: "", description: "", currency: "NZD", source: "bank",
});
const row = (date, amount, code, reference, invoiceNumber, contact) => ({
  date, amount, code, label: code, source: "export.xlsx", account: "BNZ 01",
  gstRate: "", contact, description: "", reference, invoiceNumber,
});
const charge = (date, id, invoice, contact, paid, surcharge, fee) => [
  row(date, paid, "610 Accounts Receivable", id, "", contact),
  row(date, surcharge, "200 Sales", id, invoice, contact),
  row(date, fee, "506 Stripe Fees", id, invoice, "Stripe"),
];

test("a payout a week after its charge is paired on the charge id, as one split that settles the invoice", () => {
  const rows = charge("2024-10-07", "ch_3Q7085S4yCINmf4d", "INV-0107", "Louie Burger", 15000, 435, -447);
  const payout = bank("p1", "2024-10-14", 14988);
  // Without the payouts: seven days is past the window, and all three rows
  // were reported as not in the bank lines, beside the line they make up.
  const before = compareCodings([{ transaction: payout, code: null }], rows);
  assert.equal(before.unmatched.length, 3);

  const after = compareCodings([{ transaction: payout, code: null }], rows, {
    chargeGroups: new Map([["p1", ["ch_3Q7085S4yCINmf4d"]]]),
  });
  assert.equal(after.unmatched.length, 0);
  const theirs = after.uncoded[0]?.theirs;
  assert.equal(theirs?.payout, true);
  assert.equal(theirs?.parts?.length, 3, "kept as its parts, the receivable part included");
  assert.deepEqual(theirs?.settles, ["INV-0107"], "the invoice its fee names, not the charge id");
});

test("one transfer holding two charges made on different days is paired as one payout", () => {
  const rows = [
    ...charge("2024-12-15", "ch_AAAAAAAA", "INV-0015", "Luke", 80000, 2320, -2253),
    ...charge("2024-12-16", "ch_BBBBBBBB", "INV-0017", "Charlie Crosby", 80000, 2320, -3076),
  ];
  const payout = bank("p2", "2024-12-18", 159311);
  const result = compareCodings([{ transaction: payout, code: null }], rows, {
    chargeGroups: new Map([["p2", ["ch_AAAAAAAA", "ch_BBBBBBBB"]]]),
  });
  assert.equal(result.unmatched.length, 0);
  assert.deepEqual(result.uncoded[0]?.theirs?.settles, ["INV-0015", "INV-0017"]);
  assert.equal(result.uncoded[0]?.theirs?.parts?.length, 6);
});

test("rows that do not add up to the bank line are not forced into a payout", () => {
  const rows = charge("2024-10-07", "ch_CCCCCCCC", "INV-0200", "Someone", 15000, 435, -447);
  const result = compareCodings([{ transaction: bank("p3", "2024-10-14", 14000), code: null }], rows, {
    chargeGroups: new Map([["p3", ["ch_CCCCCCCC"]]]),
  });
  assert.notEqual(result.uncoded[0]?.theirs?.payout, true);
});
