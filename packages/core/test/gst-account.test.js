import assert from "node:assert/strict";
import test from "node:test";
import { gstAccountReconciliation } from "../dist/index.js";

// Two two-monthly periods. GST collected and paid posts to the control
// account (credits owed, debits claimed); the first return is paid in the
// second period, and Inland Revenue's account assesses and records it.
const options = {
  returns: [
    { periodEnd: "2025-05-31", box15: 100000 },
    { periodEnd: "2025-07-31", box15: 80000 },
  ],
  postings: [
    { date: "2025-04-15", amount: -130000 }, // GST on sales
    { date: "2025-05-10", amount: 30000 }, // GST on purchases
    { date: "2025-06-28", amount: 100000 }, // paid the first return
    { date: "2025-07-05", amount: -80000 },
  ],
  payments: [{ date: "2025-06-28", amount: 100000 }],
  ird: [
    { date: "2025-06-28", amount: 100000 }, // assessment
    { date: "2025-06-28", amount: -100000 }, // payment
  ],
};

test("the GST account agrees with the returns less what was paid", () => {
  const [may, july] = gstAccountReconciliation(options);
  assert.equal(may.booksOwe, 100000);
  assert.equal(may.shouldOwe, 100000);
  assert.equal(may.booksDifference, 0);
  assert.equal(july.returnsToDate, 180000);
  assert.equal(july.paidToDate, 100000);
  assert.equal(july.booksOwe, 80000);
  assert.equal(july.booksDifference, 0);
});

test("Inland Revenue's balance is set beside the books' at each period end", () => {
  const [may, july] = gstAccountReconciliation(options);
  // At 31 May the first return is not assessed yet, so Inland Revenue shows nothing owing.
  assert.equal(may.irOwe, 0);
  assert.equal(may.irDifference, -100000);
  // At 31 July it is assessed and paid; the second is not yet assessed.
  assert.equal(july.irOwe, 0);
});

test("a posting to the GST account that is neither GST nor a payment shows as a difference", () => {
  const [, july] = gstAccountReconciliation({ ...options, payments: [] });
  assert.equal(july.shouldOwe, 180000);
  assert.equal(july.booksDifference, -100000);
});

test("a refund period takes away from what is owing, once Box 15 is signed", async () => {
  const { signedBox15 } = await import("../dist/index.js");
  assert.equal(signedBox15({ box15: 2369, outcome: "refund" }), -2369);
  assert.equal(signedBox15({ box15: 167765, outcome: "pay" }), 167765);
  assert.equal(signedBox15({ box15: 0, outcome: "nil" }), 0);
  // The first period is paid; the second is a refund, received after it ends.
  const [may, july] = gstAccountReconciliation({
    returns: [
      { periodEnd: "2025-05-31", box15: signedBox15({ box15: 167765, outcome: "pay" }) },
      { periodEnd: "2025-07-31", box15: signedBox15({ box15: 2369, outcome: "refund" }) },
    ],
    postings: [
      { date: "2025-05-31", amount: -167765 },
      { date: "2025-06-30", amount: 167765 },
      { date: "2025-07-31", amount: 2369 },
    ],
    payments: [{ date: "2025-06-30", amount: 167765 }],
  });
  assert.equal(may.booksDifference, 0);
  assert.equal(july.returnsToDate, 165396);
  assert.equal(july.shouldOwe, -2369);
  assert.equal(july.booksOwe, -2369);
  assert.equal(july.booksDifference, 0);
});

test("payments basis: GST in an invoice still unpaid at a period end is not a difference", () => {
  // INV raised 28 Nov for 1,150.00 incl. 150.00 GST, unpaid at 30 Nov: the
  // GST account holds the 150.00, the Oct-Nov return does not count it.
  const rows = gstAccountReconciliation({
    returns: [{ periodEnd: "2026-11-30", box15: 84780 }],
    postings: [
      { date: "2026-11-10", amount: -84780 }, // GST counted in the return
      { date: "2026-11-28", amount: -15000 }, // the unpaid invoice's GST
    ],
    payments: [],
    unpaidAt: (end) => (end >= "2026-11-28" ? 15000 : 0),
  });
  assert.equal(rows[0].booksOwe, 99780);
  assert.equal(rows[0].unpaidGst, 15000);
  assert.equal(rows[0].booksDifference, 0);
  // Without it (the invoice basis) the same postings are a difference.
  const [plain] = gstAccountReconciliation({ returns: [{ periodEnd: "2026-11-30", box15: 84780 }], postings: [{ date: "2026-11-10", amount: -84780 }, { date: "2026-11-28", amount: -15000 }], payments: [] });
  assert.equal(plain.unpaidGst, 0);
  assert.equal(plain.booksDifference, 15000);
});
