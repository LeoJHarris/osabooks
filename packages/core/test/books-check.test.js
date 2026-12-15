import assert from "node:assert/strict";
import test from "node:test";
import { booksCheck } from "../dist/index.js";

const chart = [
  { code: "200", name: "Sales", type: "Revenue", taxCode: "15% GST on Income" },
  { code: "400", name: "Office Equipment", type: "Expense", taxCode: "15% GST on Expenses" },
  { code: "410", name: "Rent", type: "Expense", taxCode: "15% GST on Expenses" },
  { code: "429", name: "General Expenses", type: "Expense", taxCode: "15% GST on Expenses" },
  { code: "880", name: "Owner A Funds Introduced", type: "Equity", taxCode: "No GST" },
];

const makeTx = (overrides) => ({
  id: "tx-1",
  date: "2026-06-15",
  amount: -10000,
  currency: "NZD",
  serial: "",
  trn: "",
  particulars: "",
  code: "",
  reference: "",
  otherParty: "Supplier",
  origin: "",
  type: "BP",
  batch: "",
  otherPartyAccount: "",
  account: "bnz-cheque",
  occurrence: 1,
  extras: {},
  source: { importer: "bnz", file: "bnz.csv", line: 1 },
  ...overrides,
});

const makeJournal = (overrides) => ({
  transactionId: "tx-1",
  date: "2026-06-15",
  description: "Purchase",
  source: "bank",
  taxBasis: "both",
  lines: [
    { accountCode: "400", accountName: "Office Equipment", amount: 150_000, taxType: "INPUT2" },
    { accountCode: "bnz-cheque", accountName: "BNZ Cheque", amount: -150_000, taxType: "NONE" },
  ],
  ...overrides,
});

test("flags large non-recurring expense over NZ $1,000 low-value asset threshold, skips Rent", () => {
  const txLaptop = makeTx({ id: "tx-laptop", amount: -172_500, otherParty: "PB Tech" });
  const txRent = makeTx({ id: "tx-rent", amount: -250_000, otherParty: "Landlord Ltd" });
  const result = booksCheck({
    chart,
    transactions: [txLaptop, txRent],
    confirmedIds: new Set(["tx-laptop", "tx-rent"]),
    journals: [
      makeJournal({
        transactionId: "tx-laptop",
        lines: [
          { accountCode: "400", accountName: "Office Equipment", amount: 150_000, taxType: "INPUT2" },
          { accountCode: "bnz-cheque", accountName: "BNZ Cheque", amount: -150_000, taxType: "NONE" },
        ],
      }),
      makeJournal({
        transactionId: "tx-rent",
        lines: [
          { accountCode: "410", accountName: "Rent", amount: 250_000, taxType: "INPUT2" },
          { accountCode: "bnz-cheque", accountName: "BNZ Cheque", amount: -250_000, taxType: "NONE" },
        ],
      }),
    ],
    asAt: "2026-07-01",
    jurisdiction: "nz",
  });

  const finding = result.findings.find((f) => f.kind === "asset-as-expense");
  assert.ok(finding, "should flag laptop purchase over $1,000");
  assert.equal(finding.count, 1);
  assert.equal(finding.items[0].transactionId, "tx-laptop");
});

test("flags equal-and-opposite cross-account bank lines coded to P&L as possible transfers", () => {
  const out = makeTx({ id: "tx-out", date: "2026-06-10", amount: -200_000, account: "bnz-cheque", otherParty: "Savings" });
  const inn = makeTx({ id: "tx-in", date: "2026-06-11", amount: 200_000, account: "bnz-savings", otherParty: "Cheque" });
  const result = booksCheck({
    chart,
    transactions: [out, inn],
    confirmedIds: new Set(["tx-out", "tx-in"]),
    codedAccountByTxId: new Map([
      ["tx-out", "429"],
      ["tx-in", "200"],
    ]),
    journals: [],
    asAt: "2026-07-01",
  });

  const finding = result.findings.find((f) => f.kind === "transfer-as-pl");
  assert.ok(finding, "should flag transfer coded to P&L");
  assert.equal(finding.count, 1);
});

test("flags owner deposit coded to Revenue", () => {
  const deposit = makeTx({
    id: "tx-owner",
    date: "2026-06-12",
    amount: 500_000,
    otherParty: "Jane Smith",
    particulars: "Owner funds",
  });
  const result = booksCheck({
    chart,
    transactions: [deposit],
    confirmedIds: new Set(["tx-owner"]),
    codedAccountByTxId: new Map([["tx-owner", "200"]]),
    entities: {
      entities: [{ id: "e1", name: "Kea Co", owners: [{ name: "Jane Smith", share: 1 }] }],
      accounts: { "200": "e1" },
      banks: {},
    },
    journals: [],
    asAt: "2026-07-01",
  });

  const finding = result.findings.find((f) => f.kind === "owner-as-revenue");
  assert.ok(finding, "should flag owner deposit coded to Sales");
  assert.equal(finding.items[0].transactionId, "tx-owner");
});

test("flags large unconfirmed bank lines", () => {
  const big = makeTx({ id: "tx-big", amount: -120_000, otherParty: "Big Supplier" });
  const small = makeTx({ id: "tx-small", amount: -1_500, otherParty: "Coffee" });
  const result = booksCheck({
    chart,
    transactions: [big, small],
    confirmedIds: new Set(),
    journals: [],
    asAt: "2026-07-01",
  });

  const finding = result.findings.find((f) => f.kind === "large-unconfirmed");
  assert.ok(finding);
  assert.equal(finding.count, 1);
  assert.equal(finding.items[0].transactionId, "tx-big");
});

test("monitors NZ $60,000 GST registration threshold for unregistered trading entities", () => {
  const entities = {
    entities: [
      { id: "e-sole", name: "Kea Consulting", kind: "business", gstRegistered: false },
      { id: "e-reg", name: "Already Registered", kind: "business", gstRegistered: true },
    ],
    accounts: { "200": "e-sole" },
    banks: {},
  };
  const journals = [
    // $16,000 in the last 3 months -> projected $64,000/yr (over $60,000)
    makeJournal({
      transactionId: "tx-rev1",
      date: "2026-05-15",
      lines: [
        { accountCode: "bnz-cheque", accountName: "BNZ Cheque", amount: 1_600_000, taxType: "NONE" },
        { accountCode: "200", accountName: "Sales", amount: -1_600_000, taxType: "NONE" },
      ],
    }),
  ];
  const result = booksCheck({
    chart,
    transactions: [],
    confirmedIds: new Set(),
    entities,
    journals,
    asAt: "2026-07-01",
    jurisdiction: "nz",
  });

  assert.equal(result.gstThresholds.length, 1);
  assert.equal(result.gstThresholds[0].status, "over");
  assert.equal(result.gstThresholds[0].projected12Months, 6_400_000);
  const finding = result.findings.find((f) => f.kind === "gst-threshold");
  assert.ok(finding);
  assert.equal(finding.severity, "warn");
});
