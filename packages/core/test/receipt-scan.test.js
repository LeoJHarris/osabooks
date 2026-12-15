import assert from "node:assert/strict";
import test from "node:test";
import {
  entertainmentChoicesFor,
  findReceiptBankMatches,
  parseReceiptExtraction,
  receiptExtractionPrompt,
} from "../dist/index.js";

test("parseReceiptExtraction handles fenced JSON and detects food/drink cues", () => {
  const raw = [
    "```json",
    JSON.stringify({
      supplier: "Mojo Coffee Roasters",
      date: "2026-06-18",
      total: "14.50",
      gst: "1.89",
      currency: "NZD",
      description: "2x flat white and muffin",
      suggestedAccountCode: "420",
      isFoodOrDrink: false,
    }),
    "```",
  ].join("\n");

  const parsed = parseReceiptExtraction(raw, "NZD", true);
  assert.ok(parsed);
  assert.equal(parsed.supplier, "Mojo Coffee Roasters");
  assert.equal(parsed.date, "2026-06-18");
  assert.equal(parsed.totalCents, 1450);
  assert.equal(parsed.gstCents, 189);
  assert.equal(parsed.isFoodOrDrink, true, "coffee cue should trigger food/drink prompt");
});

test("findReceiptBankMatches prefers supplier match and respects +/- 5 day window", () => {
  const receipt = {
    supplier: "PB Tech",
    date: "2026-06-18",
    totalCents: 19900,
    gstCents: 2596,
    currency: "NZD",
    description: "USB-C Dock",
    suggestedAccountCode: "400",
    isFoodOrDrink: false,
  };
  const baseTx = {
    currency: "NZD",
    serial: "",
    trn: "",
    particulars: "",
    code: "",
    reference: "",
    origin: "",
    type: "PUR",
    batch: "",
    otherPartyAccount: "",
    account: "bnz-card",
    occurrence: 1,
    extras: {},
    source: { importer: "bnz", file: "card.csv", line: 1 },
  };
  const matches = findReceiptBankMatches(receipt, [
    { ...baseTx, id: "tx-far", date: "2026-06-01", amount: -19900, otherParty: "PB Tech" },
    { ...baseTx, id: "tx-other", date: "2026-06-18", amount: -19900, otherParty: "Random Shop" },
    { ...baseTx, id: "tx-match", date: "2026-06-19", amount: -19900, otherParty: "PB TECH AUCKLAND" },
    { ...baseTx, id: "tx-in", date: "2026-06-18", amount: 19900, otherParty: "PB Tech Refund" },
  ]);

  assert.equal(matches.length, 2);
  assert.equal(matches[0].transaction.id, "tx-match");
  assert.equal(matches[0].nameMatched, true);
  assert.equal(matches[0].daysApart, 1);
});

test("entertainmentChoicesFor returns 100/50/0 for NZ and 100/0 for AU", () => {
  const nz = entertainmentChoicesFor("nz");
  assert.deepEqual(
    nz.map((c) => c.deductiblePercent),
    [100, 50, 0],
  );
  const au = entertainmentChoicesFor("au");
  assert.deepEqual(
    au.map((c) => c.deductiblePercent),
    [100, 0],
  );
  const prompt = receiptExtractionPrompt([{ code: "420", name: "Entertainment", type: "Expense", taxCode: "15% GST on Expenses" }], "nz");
  assert.match(prompt, /420 Entertainment/);
});
