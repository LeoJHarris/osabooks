import { test } from "node:test";
import assert from "node:assert/strict";
import { redactForAi, redactPii } from "../dist/index.js";

test("redactPii masks all NZ IRD/GST formats including spaces, dots, en-dashes, punctuation and fullwidth digits", () => {
  const cases = [
    "49-091-850",
    "049-091-850",
    "123-456-789",
    "49 091 850",
    "123 456 789",
    "49.091.850",
    "123.456.789",
    "49\u2013091\u2013850",
    "123\u2014456\u2014789",
    "49091850",
    "049091850",
    "Ref.49-091-850",
    "IRD: 49-091-850.",
    "GST 49091850,",
    "\uFF14\uFF19-\uFF10\uFF19\uFF11-\uFF18\uFF15\uFF10",
  ];
  for (const sample of cases) {
    const out = redactPii(`Taxpayer ${sample} filed`);
    assert.match(out, /\[IRD number\]/, `expected IRD masked for: ${sample} -> ${out}`);
    assert.doesNotMatch(out, /49.?091.?850|123.?456.?789/, `raw digits leaked for: ${sample} -> ${out}`);
  }
});

test("redactPii masks bank account formats including dashes, spaces, dots, slashes and compact 15-16 digits", () => {
  const cases = [
    "01-0234-0123456-00",
    "01-0234-0123456-000",
    "01 0234 0123456 00",
    "01.0234.0123456.000",
    "01\u20130234\u20130123456\u201300",
    "01-0234-0123456/00",
    "010234012345600",
    "0102340123456000",
    "Acct010234012345600",
  ];
  for (const sample of cases) {
    const out = redactPii(`Pay to ${sample} today`);
    assert.match(out, /\[bank account\]/, `expected bank masked for: ${sample} -> ${out}`);
    assert.doesNotMatch(out, /0123456/, `raw bank digits leaked for: ${sample} -> ${out}`);
  }
});

test("redactPii masks email formats including apostrophes, percent, plus, subdomains and unicode", () => {
  const cases = [
    "alice@example.co.nz",
    "o'brien@example.com",
    "user%tag@example.org",
    "first+last@sub.domain.co.nz",
    "jos\u00e9@example.co.nz",
    "a.b_c-d@my-company.nz",
    "billing@x.io",
    "info\uFF20example.co.nz",
  ];
  for (const sample of cases) {
    const out = redactPii(`Contact: ${sample}.`);
    assert.match(out, /\[email\]/, `expected email masked for: ${sample} -> ${out}`);
    assert.doesNotMatch(out, /@/, `raw email leaked for: ${sample} -> ${out}`);
  }
});

test("redactPii masks NZ/AU/international phone numbers", () => {
  const cases = [
    "+64 21 123 4567",
    "+64 (0) 21-123-4567",
    "021 123 4567",
    "027-456-7890",
    "(03) 548 1234",
    "09 123 4567",
    "0800 123 456",
  ];
  for (const sample of cases) {
    const out = redactPii(`Call ${sample} now`);
    assert.match(out, /\[phone\]/, `expected phone masked for: ${sample} -> ${out}`);
  }
});

test("redactPii preserves normal accounting dates, dollar figures, and invoice numbers", () => {
  const input = "Invoice INV-0042 dated 2026-03-31 for $1,234.50 (account 429, total $12345678.50)";
  assert.equal(redactPii(input), input);
});

test("redactForAi redacts nested tool outputs while preserving id and app: links", () => {
  const payload = {
    shown: [
      {
        id: "12345678",
        payee: "Pay 49-091-850 alice@example.co.nz 01-0234-0123456-00",
        link: "app:tx:12345678",
      },
    ],
    openReconcile: "app:page:reconcile",
  };
  const redacted = redactForAi(payload);
  assert.equal(redacted.shown[0].id, "12345678");
  assert.equal(redacted.shown[0].link, "app:tx:12345678");
  assert.equal(redacted.openReconcile, "app:page:reconcile");
  assert.equal(redacted.shown[0].payee, "Pay [IRD number] [email] [bank account]");
});
