import assert from "node:assert/strict";
import test from "node:test";
import { ir3Return } from "../dist/index.js";

const box = (r, b) => r.boxes.find((x) => x.box === b);
const salary = {
  owner: "Ana Whitcombe", year: 2027, category: "salary", payer: "Kea Coffee Roasters",
  gross: 6_000_000, credits: 1_100_000,
};

test("a bright-line profit goes in box 22B, is residential income, and is taxed", () => {
  const without = ir3Return({ owner: "Ana Whitcombe", year: 2027, extras: [salary], rentals: [] });
  const r = ir3Return({ owner: "Ana Whitcombe", year: 2027, extras: [salary], rentals: [], brightLine: 2_500_000 });
  assert.equal(box(r, "22B").amount, 2_500_000);
  assert.equal(box(r, "22").text, "P");
  assert.equal(r.residential.totalIncome, 2_500_000);
  assert.equal(r.residential.netIncome, 2_500_000);
  assert.equal(r.taxableIncome, without.taxableIncome + 2_500_000);
  assert.ok(r.residualIncomeTax > without.residualIncomeTax);
});

test("residential deductions brought forward can be used against a bright-line profit", () => {
  const r = ir3Return({
    owner: "Ana Whitcombe", year: 2027, extras: [salary], rentals: [],
    brightLine: 2_500_000, residentialBroughtForward: 1_000_000,
  });
  assert.equal(r.residential.claimed, 1_000_000);
  assert.equal(r.residential.netIncome, 1_500_000);
});

test("a bright-line loss is kept out of box 22B and noted", () => {
  const r = ir3Return({ owner: "Ana Whitcombe", year: 2027, extras: [salary], rentals: [], brightLine: -400_000 });
  assert.equal(box(r, "22B").amount, 0);
  assert.equal(r.residential.totalIncome, 0);
  assert.match(r.notes.join(" "), /bright-line loss of \$4000\.00 is left out of box 22B/);
});
