import assert from "node:assert/strict";
import test from "node:test";
import { computeBalanceSheet, depreciationSchedule, disposalAccountsNeeded, disposalJournals, proceedsFromDisposalJournals } from "../dist/index.js";

const account = (code, name, type) => ({ code, name, type, taxCode: "No GST", description: "" });

const CHART = [
  account("710", "Office Equipment", "Fixed Asset"),
  account("711", "Less Accumulated Depreciation on Office Equipment", "Fixed Asset"),
  account("730", "Roasting Equipment", "Fixed Asset"),
  account("731", "Less Accumulated Depreciation on Roasting Equipment", "Fixed Asset"),
];

const asset = (over = {}) => ({
  number: "FA-0036", name: "Roaster", type: "Roasting Equipment", status: "Disposed",
  purchased: "2023-04-01", depreciationFrom: "2023-04-01", cost: 1000000,
  rate: 20, method: "DV", averaging: "", disposed: "2025-09-01", ...over,
});

const txn = (date) => ({
  id: date, date, account: "090", amount: 1000, otherParty: "", particulars: "",
  code: "", reference: "", description: "", currency: "NZD", source: "bank",
});

const run = (over = {}) =>
  disposalJournals({
    assets: [asset()], proceeds: { "FA-0036": 400000 },
    transactions: [txn("2025-06-01")], chart: CHART, ...over,
  });

test("in a chart with no account for the outcome, a loss goes to its Other Income account, not to an account it does not hold", () => {
  // A chart from another system: nothing named for a gain or loss on sale, no
  // 300, 301 or 470, one Other Income account.
  const chart = [...CHART, account("4900", "Other Income", "Other Income")];
  const [journal] = run({ chart, proceeds: { "FA-0036": 100000 } });
  const codes = journal.lines.map((l) => l.accountCode);
  assert.ok(!codes.includes("470") && !codes.includes("300") && !codes.includes("301"), codes.join(" "));
  assert.ok(codes.includes("4900"), "the loss is on the profit and loss");
  assert.equal(journal.lines.reduce((s, l) => s + l.amount, 0), 0);

  // A chart that names them uses them.
  const named = [...CHART, account("4950", "Gain on sale of assets", "Other Income"), account("6890", "Loss on sale of assets", "Expense")];
  const [sold] = run({ chart: named, proceeds: { "FA-0036": 100000 } });
  assert.ok(sold.lines.some((l) => l.accountCode === "6890" && l.amount > 0), "a loss is a debit to the loss account");
});

test("nothing is posted for an asset whose proceeds are unknown", () => {
  // The register says it was sold; it does not say for how much. Scrapped for
  // nothing and sold for book value are different entries, and guessing
  // between them is guessing at a gain.
  assert.deepEqual(run({ proceeds: {} }), []);
  assert.deepEqual(run({ proceeds: { "FA-9999": 1 } }), [], "proceeds for a different asset");
});

test("an asset that cost nothing and went for nothing posts nothing", () => {
  // Xero keeps a gift at 0.00 and posts no disposal for it. A journal here
  // would be one line of zero, which is not a journal.
  assert.deepEqual(run({ assets: [asset({ cost: 0 })], proceeds: { "FA-0036": 0 } }), []);
});

test("no assets at all, nothing to post", () => {
  assert.deepEqual(run({ assets: [] }), []);
});

test("a disposal posts a balanced journal", () => {
  const [journal] = run();
  assert.ok(journal, "one disposal, one journal");
  assert.equal(journal.lines.reduce((s, l) => s + l.amount, 0), 0);
});

test("the asset and its contra are both the roasting ones, not the office ones", () => {
  // Office Equipment comes first in the chart and shares the word "equipment".
  // One wrong lookup here credits a class's depreciation to another's contra.
  const [journal] = run();
  const codes = journal.lines.map((l) => l.accountCode);
  assert.ok(codes.includes("730"), "the roasting asset account");
  assert.ok(codes.includes("731"), "and the roasting contra");
  assert.ok(!codes.includes("710"), "not the office asset account");
  assert.ok(!codes.includes("711"), "not the office contra");
});

test("in books with several entities, the sale goes to the asset's own entity's accounts", () => {
  // Codes there carry the entity's ending. A plain 470 or 300 is an account of
  // no type: the loss landed among current assets and missed IR10 box 59.
  const chart = [
    account("730KC", "Roasting Equipment", "Fixed Asset"),
    account("731KC", "Less Accumulated Depreciation on Roasting Equipment", "Fixed Asset"),
    account("300RL", "Depreciation Recovered", "Other Income"),
    account("300KC", "Depreciation Recovered", "Other Income"),
    account("301KC", "Capital Gain (Loss) on Disposal of Assets", "Other Income"),
    account("470RL", "Loss on sale of Fixed Assets", "Expense"),
    account("470KC", "Loss on sale of Fixed Assets", "Expense"),
  ];
  const [lost] = run({ chart, proceeds: { "FA-0036": 100000 } });
  const lostCodes = lost.lines.map((l) => l.accountCode);
  assert.ok(lostCodes.includes("470KC"), `the loss to 470KC: ${lostCodes.join(", ")}`);
  assert.ok(!lostCodes.includes("470") && !lostCodes.includes("470RL"));
  assert.ok(!lostCodes.includes("301KC"), "a capital gain account is not a loss account");

  const [gained] = run({ chart, proceeds: { "FA-0036": 1200000 } });
  const gainedCodes = gained.lines.map((l) => l.accountCode);
  assert.ok(gainedCodes.includes("300KC") && gainedCodes.includes("301KC"), gainedCodes.join(", "));
  assert.equal(gained.lines.reduce((s, l) => s + l.amount, 0), 0);
});

test("it is dated when the asset actually left", () => {
  const [journal] = run();
  assert.equal(journal.date, "2025-09-01");
});

test("an asset disposed outside the years traded is not posted", () => {
  // The transactions reach the 2026 year only. A disposal in 2030 belongs to a
  // year this ledger does not cover.
  const late = asset({ disposed: "2029-09-01" });
  assert.deepEqual(
    disposalJournals({
      assets: [late], proceeds: { "FA-0036": 1 },
      transactions: [txn("2025-06-01")], chart: CHART,
    }),
    [],
  );
});

test("a chart naming neither account still posts somewhere nameable", () => {
  const [journal] = run({ chart: [] });
  const codes = journal.lines.map((l) => l.accountCode);
  assert.ok(codes.includes("730") && codes.includes("731"), "the conventional pair");
});

const disposalJournal = (id, narration, lines) => ({
  id, date: "2025-09-01", narration, postedDate: null, postedBy: "",
  lines: lines.map(([accountCode, accountName, amount], line) => ({
    accountCode, accountName, description: "", amount, line,
  })),
});
const bookValue = () =>
  depreciationSchedule([asset()], { from: "2025-04-01", to: "2026-03-31" })
    .rows.find((r) => r.asset.number === "FA-0036").bookValueAtDisposal;
const worked = (journals) =>
  proceedsFromDisposalJournals({
    assets: [asset()], journals, transactions: [txn("2025-06-01")],
  }).get("FA-0036");
const NARRATION = "Disposal of asset FA-0036 on 1 Sep 2025";

test("proceeds are worked back from a disposal journal: book value, plus recovered, plus gain, less loss", () => {
  const gain = [disposalJournal("12", NARRATION, [
    ["300", "Depreciation Recovered", -10000],
    ["301", "Capital Gain (Loss) on Disposal of Assets", -5000],
  ])];
  assert.equal(worked(gain), bookValue() + 15000);
  const loss = [disposalJournal("12", NARRATION, [["470", "Loss on sale of Fixed Assets", 4392]])];
  assert.equal(worked(loss), bookValue() - 4392);
});

test("a disposal that was reversed is not read, though its own narration never says so", () => {
  // Only the reversal says "Reversed". The disposal it undid reads like any
  // other, and reading it gave 790.57 for a sale of 1,130.43 on real books.
  const journals = [
    disposalJournal("10", NARRATION, [["470", "Loss on sale of Fixed Assets", 26086]]),
    disposalJournal("11", `Reversed: ${NARRATION} - Reversal of ID 10`, [["470", "Loss on sale of Fixed Assets", -26086]]),
    disposalJournal("12", NARRATION, [["301", "Capital Gain (Loss) on Disposal of Assets", -26086]]),
  ];
  assert.equal(worked(journals), bookValue() + 26086);
});

test("an asset number inside a longer one is not taken for it", () => {
  const journals = [disposalJournal("12", "Disposal of asset FA-00361 on 1 Sep 2025", [["300", "Depreciation Recovered", -10000]])];
  assert.equal(worked(journals), undefined);
});

test("no disposal journal, no proceeds: nothing is guessed", () => {
  assert.equal(worked([]), undefined);
  assert.equal(
    worked([disposalJournal("5", "Depreciation of FA-0036 on 31 Aug 2025.", [["416", "Depreciation", 100]])]),
    undefined,
  );
});

// Xero's demo chart: 300 is Purchases, and there is no 301 or 470.
const DEMO = [
  ...CHART,
  account("200", "Sales", "Revenue"),
  account("260", "Other Revenue", "Revenue"),
  account("300", "Purchases", "Direct Costs"),
];

test("a loss on a chart with no account for it goes to a stand-in that is named to be added, never into current assets unseen", () => {
  const options = { assets: [asset()], proceeds: { "FA-0036": 100000 }, transactions: [txn("2025-06-01")], chart: DEMO };
  const [journal] = disposalJournals(options);
  const lost = journal.lines.find((l) => /loss on sale/i.test(l.accountName));
  assert.equal(lost.accountCode, "470");
  assert.deepEqual(disposalAccountsNeeded(options), [{ role: "loss", code: "470", name: "Loss on Sale of Fixed Assets", type: "Expense" }]);
  // Until it is added, the balance sheet names it rather than calling it an asset.
  const sheet = computeBalanceSheet({ asAt: "2026-03-31", chart: DEMO, journals: [journal], bankAccounts: [] });
  assert.deepEqual(sheet.notPlaced.map((l) => l.code), ["470"]);
  // Added at that code, it is an expense, and nothing more is needed.
  const added = [...DEMO, account("470", "Loss on Sale of Fixed Assets", "Expense")];
  assert.deepEqual(disposalAccountsNeeded({ ...options, chart: added }), []);
  const after = computeBalanceSheet({ asAt: "2026-03-31", chart: added, journals: disposalJournals({ ...options, chart: added }), bankAccounts: [] });
  assert.deepEqual(after.notPlaced, []);
  assert.equal(after.imbalance, 0);
});

test("depreciation recovered never goes to a 300 that is Purchases", () => {
  const [journal] = disposalJournals({ assets: [asset()], proceeds: { "FA-0036": 900000 }, transactions: [txn("2025-06-01")], chart: DEMO });
  const codes = journal.lines.map((l) => l.accountCode);
  assert.ok(!codes.includes("300"), codes.join(" "));
  assert.ok(codes.includes("302"), `the stand-in for depreciation recovered takes the next code free of 300 Purchases and the gain's 301: ${codes.join(" ")}`);
});

test("a second entity's Other Income account never takes this entity's loss", () => {
  // The demo with a second entity added: its one Other Income account is its own.
  const chart = [...DEMO, account("260DPH", "Other rental income", "Other Income")];
  const [journal] = disposalJournals({ assets: [asset()], proceeds: { "FA-0036": 100000 }, transactions: [txn("2025-06-01")], chart });
  const codes = journal.lines.map((l) => l.accountCode);
  assert.ok(!codes.includes("260DPH"), codes.join(" "));
  assert.ok(codes.includes("470"));
});

test("on a MYOB-numbered chart, the chart's own loss account takes the loss", () => {
  // 1-2730 and 6-1500 share no letters at the end: one entity. Read as ending
  // in "-2730" and "-1500", no account was ever the asset's own, and the loss
  // went to a stand-in coded 470-2730.
  const chart = [
    account("1-2730", "Roasting Equipment", "Fixed Asset"),
    account("1-2731", "Less Accumulated Depreciation on Roasting Equipment", "Fixed Asset"),
    account("6-1500", "Loss on Sale of Fixed Assets", "Expense"),
  ];
  const options = { assets: [asset()], proceeds: { "FA-0036": 100000 }, transactions: [txn("2025-06-01")], chart };
  const [journal] = disposalJournals(options);
  const lost = journal.lines.find((l) => /loss on sale/i.test(l.accountName));
  assert.equal(lost.accountCode, "6-1500");
  assert.deepEqual(disposalAccountsNeeded(options), []);
});

test("depreciation recovered never goes to the capital gain account, nor a capital gain to the recovered one", async () => {
  const { disposalOutcomeAccounts } = await import("../dist/index.js");
  const acct = (code, name, type) => ({ code, name, type, taxCode: "", description: "" });
  // Xero's demo chart: 300 is Purchases. Capital gain added, recovered not yet.
  const chart = [
    acct("300", "Purchases", "Direct Costs"),
    acct("301", "Capital Gain (Loss) on Disposal of Assets", "Other Income"),
    acct("710", "Office Equipment", "Fixed Asset"),
  ];
  const out = disposalOutcomeAccounts(chart, "710");
  assert.equal(out.gain.code, "301");
  assert.notEqual(out.recovered.code, "301");
  assert.notEqual(out.loss.code, "301");
  assert.ok(out.standIns.includes("recovered"));
  assert.ok(out.standIns.includes("loss"));
  // Once the recovered account is added, each has its own.
  const both = disposalOutcomeAccounts([...chart, acct("302", "Depreciation Recovered", "Other Income")], "710");
  assert.equal(both.recovered.code, "302");
  assert.equal(both.gain.code, "301");
});

test("a disposal in a year the bank lines have not reached yet is still posted", () => {
  // Bank file loaded to March; the roaster sold in December of the next year.
  // Looking only at the bank lines' years, the sale was saved and never posted.
  // The app names the years its books reach otherwise (invoices, depreciation).
  const assets = [asset({ disposed: "2026-12-05" })];
  assert.deepEqual(run({ assets, transactions: [txn("2026-03-20")] }), [], "bank lines alone: not reached");
  const journals = run({ assets, transactions: [txn("2026-03-20")], alsoYears: [2027] });
  assert.equal(journals.length, 1, "the year named is looked at too");
  assert.equal(journals[0].date, "2026-12-05");
  assert.equal(journals[0].lines.reduce((s, l) => s + l.amount, 0), 0);
});

test("the proceeds come out of the account the disposal names", () => {
  const chart = [...CHART, account("260", "Other Revenue", "Revenue")];
  const [journal] = run({ chart, assets: [asset({ proceedsAccountCode: "260" })] });
  const proceeds = journal.lines.find((l) => l.accountCode === "260");
  assert.ok(proceeds && proceeds.amount === 400000, "debited with the proceeds");
  assert.equal(journal.lines.reduce((s, l) => s + l.amount, 0), 0);
  // Not named, or not in the chart: the asset's own account, as before.
  const [plain] = run({ chart, assets: [asset({ proceedsAccountCode: "999" })] });
  assert.ok(plain.lines.some((l) => l.accountCode === "730" && l.amount === 400000));
});

test("depreciation to the day of disposal lowers the book value the sale is set against", () => {
  const [none] = run();
  const [toDate] = run({ assets: [asset({ depreciatedTo: "2025-09-01" })] });
  const contra = (j) => j.lines.find((l) => l.accountCode === "731")?.amount ?? 0;
  assert.ok(contra(toDate) > contra(none), "more depreciation cleared out of the contra");
  assert.equal(toDate.lines.reduce((s, l) => s + l.amount, 0), 0);
});
