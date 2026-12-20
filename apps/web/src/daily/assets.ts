import { redraw, showPage } from "../app.js";
import { accountsForEditing, addDisposalAccounts, assetProceedsInUse, bookYears, assetTypeAccounts, assetCostGapsSaid, assetCostsNotPosted, depreciationAsAt, depreciationPostedThrough, depreciationWaiting, depreciationWaitingSaid, postDepreciationRun, disposalAccountsMissing, importedAssetProceeds, reclassify, record, yearsChangedBy, yearsSaid } from "../books.js";
import { booksCountry, booksMoney, booksCurrency } from "../country.js";
import { combobox } from "../combobox.js";
import { $, state } from "../state.js";
import { booksReadOnly, save as saveLedger, savePart } from "../store.js";
import type { BookSettings, StoredLedger } from "../store.js";
import { amountCell, askOnPage, askTextOnPage, download, nameCell, note, tellOnPage, wideTable } from "../ui.js";
import {
  DEPRECIATION_METHODS,
  depreciationSchedule,
  disposalOf,
  fixedAssetProblems,
  fixedAssetTemplate,
  formatFixedAssets,
  fixedLifeYears,
  isNoDepreciation,
  nextAssetNumber,
  INVESTMENT_BOOST_FROM,
  isFullAtPurchase,
  lowValueLimit,
  parseAmount,
  localToday,
  canonicalType,
} from "@nzosa/core";
import type { Cents, FixedAsset, IsoDate } from "@nzosa/core";
import { loadAssets } from "../migrate/file-intake.js";
import { taxYearEnd, taxYearEndShort, taxYearOf, taxYearStart, depreciationRules } from "../tax-year.js";

/**
 * Fixed assets, their depreciation, and what happens when one is sold.
 *
 * An asset is not an expense. It is bought once and written down over years,
 * on rates Inland Revenue publishes, and the difference between expensing a
 * van and depreciating it is several thousand dollars of tax in the wrong
 * year.
 *
 * Selling one is the part that catches people: the difference between what is
 * received and what the asset is still carried at is a gain or a loss that has
 * to be posted, and it is not the same as the cash that arrived. The schedule
 * and the journals are computed in core; this is where they are shown and
 * where the proceeds are asked for.
 */

/**
 * The disposals, and the one figure that has to be supplied by hand.
 *
 * A fixed asset register carries the cost, the rate and the date something was
 * disposed of. It does not carry what it sold for, and without that a disposal
 * cannot be posted at all: the same asset scrapped for nothing and sold for
 * more than it cost differ by the whole of the profit.
 *
 * So this lists what left during a year, works out the book value it left at,
 * and takes the proceeds. It then shows the three figures that follow, because
 * they are the ones somebody would check against a set of accounts -- and
 * because seeing a capital gain appear tells you the sale beat the original
 * cost, which is worth noticing.
 */
function renderDisposals(body: HTMLElement): void {
  const assets = state.ledger.assets ?? [];
  const disposed = assets.filter((a) => a.disposed !== null);
  if (disposed.length === 0) return;

  const heading = document.createElement("h3");
  heading.textContent = `Disposals (${disposed.length})`;
  body.append(heading);

  const years = [...new Set(state.ledger.transactions.map((t) => taxYearOf(t.date)))];
  // Book value at disposal comes from the schedule for the year it went, since
  // that is where the convention lives: an asset disposed of during a year
  // takes no depreciation that year, and its book value goes to the disposal.
  const bookValues = new Map<string, Cents>();
  for (const year of years) {
    const schedule = depreciationSchedule(assets, {
      from: taxYearStart(year),
      to: taxYearEnd(year),
    }, depreciationRules());
    for (const row of schedule.rows) {
      if (row.disposedInPeriod) bookValues.set(row.asset.number, row.bookValueAtDisposal);
    }
  }

  // Entered by hand wins; the journal report's disposal journals fill the rest,
  // so a sale Xero has already posted needs nothing typed in.
  const entered = state.ledger.assetProceeds ?? {};
  const imported = importedAssetProceeds();
  const proceeds: Record<string, Cents> = { ...Object.fromEntries(imported), ...entered };
  const missing = disposed.filter((a) => proceeds[a.number] === undefined).length;
  if (missing > 0) {
    body.append(
      note(
        `${missing} of these have no sale proceeds recorded, so nothing is posted for them. ` +
          "Enter what each sold for, excluding GST.",
      ),
    );
  }

  // A sale's outcome needs an account to go to. Where the chart has none, it
  // is posted to a stand-in the balance sheet marks as not placed; said here,
  // with the accounts to add.
  const needed = disposalAccountsMissing();
  if (needed.length > 0) {
    const say = document.createElement("p");
    say.className = "needs-linking";
    say.textContent =
      `The chart has no account for ${needed.map((n) => (n.role === "loss" ? "a loss on sale" : n.role === "gain" ? "a capital gain" : "depreciation recovered")).join(", ")}, ` +
      `so the balance sheet shows ${needed.length === 1 ? "it" : "them"} as not placed. Add ${needed.map((n) => `${n.code} ${n.name} (${n.type})`).join("; ")}? `;
    const add = document.createElement("button");
    add.type = "button";
    add.textContent = needed.length === 1 ? "Add it" : "Add them";
    add.addEventListener("click", () => {
      void addDisposalAccounts().then(() => {
        reclassify();
        redraw("assets");
      });
    });
    say.append(add);
    body.append(say);
  }

  const read = disposed.filter(
    (a) => entered[a.number] === undefined && imported.has(a.number),
  ).length;
  if (read > 0) {
    body.append(
      note(
        `Proceeds for ${read} disposal${read === 1 ? " are" : "s are"} taken from the journal ` +
          "report. An amount entered by hand overrides it.",
      ),
    );
  }
  // A figure typed in that the journal disagrees with is most likely a typing
  // slip, and a slip here moves the gain by exactly as much.
  const disagree = disposed.filter(
    (a) =>
      entered[a.number] !== undefined &&
      imported.has(a.number) &&
      imported.get(a.number) !== entered[a.number],
  );
  if (disagree.length > 0) {
    body.append(
      note(
        "Entered by hand and different from the journal report: " +
          disagree
            .map(
              (a) =>
                `${a.number} ${booksMoney(entered[a.number] ?? 0)} entered, ` +
                `${booksMoney(imported.get(a.number) ?? 0)} in the journal`,
            )
            .join("; ") +
          '. Press "use" on the row to take the journal\'s figure.',
      ),
    );
  }

  const table = document.createElement("table");
  table.className = "report-table owner-table";
  const head = document.createElement("thead");
  head.innerHTML =
    "<tr><th>Asset</th><th>Disposed</th><th>Cost</th><th>Depreciation</th>" +
    "<th>Book value</th><th>Proceeds</th><th>Recovered</th><th>Capital gain</th>" +
    "<th>Loss</th><th></th></tr>";
  const tbody = document.createElement("tbody");

  for (const asset of [...disposed].sort((a, b) => (a.disposed ?? "").localeCompare(b.disposed ?? ""))) {
    const book = bookValues.get(asset.number);
    const sold = proceeds[asset.number];
    const tr = document.createElement("tr");
    tr.append(nameCell(`${asset.number} ${asset.name}`));
    tr.append(nameCell(asset.disposed ?? ""));
    tr.append(amountCell(booksMoney(asset.cost)));

    if (book === undefined) {
      // Disposed outside every year the transactions cover, so no schedule ran
      // for it. Saying so beats showing blanks that look like nil.
      tr.append(nameCell("before this ledger"));
      tr.append(nameCell(""));
      tr.append(nameCell(""));
      tr.append(nameCell(""));
      tr.append(nameCell(""));
      tr.append(nameCell(""));
      tr.append(nameCell(""));
      tbody.append(tr);
      continue;
    }

    tr.append(amountCell(booksMoney(asset.cost - book)));
    tr.append(amountCell(booksMoney(book)));

    if (sold === undefined) {
      const cell = document.createElement("td");
      cell.className = "report-amount";
      const ask = document.createElement("button");
      ask.type = "button";
      ask.className = "link-button";
      ask.textContent = "enter";
      ask.addEventListener("click", () => askProceeds(asset.number, asset.name, 0));
      cell.append(ask);
      tr.append(cell);
      tr.append(nameCell(""));
      tr.append(nameCell(""));
      tr.append(nameCell(""));
      tr.append(nameCell(""));
      tbody.append(tr);
      continue;
    }

    const d = disposalOf({
      cost: asset.cost,
      accumulatedDepreciation: asset.cost - book,
      proceeds: sold,
    });
    tr.append(amountCell(booksMoney(d.proceeds)));
    tr.append(amountCell(d.depreciationRecovered === 0 ? "" : booksMoney(d.depreciationRecovered)));
    tr.append(amountCell(d.capitalGain === 0 ? "" : booksMoney(d.capitalGain)));
    tr.append(amountCell(d.lossOnSale === 0 ? "" : booksMoney(d.lossOnSale)));

    const actions = document.createElement("td");
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "link-button";
    edit.textContent = "edit";
    edit.addEventListener("click", () => askProceeds(asset.number, asset.name, sold));
    actions.append(edit);
    const fromJournal = imported.get(asset.number);
    if (entered[asset.number] === undefined) {
      const from = document.createElement("span");
      from.textContent = " · from the journal report";
      actions.append(from);
    } else if (fromJournal !== undefined && fromJournal !== sold) {
      const use = document.createElement("button");
      use.type = "button";
      use.className = "link-button";
      use.textContent = `use ${booksMoney(fromJournal)}`;
      use.addEventListener("click", () => void saveProceeds(asset.number, fromJournal));
      actions.append(" · ", use);
    }
    tr.append(actions);
    tbody.append(tr);
  }

  table.append(head, tbody);
  body.append(wideTable(table));
  body.append(
    note(
      booksCountry().id === "au"
        ? "The balancing adjustment is the sale price less the book value: assessable income when " +
            "it is a gain, including any amount above what the asset cost, and a deduction when it " +
            "is a loss."
        : "Depreciation recovered is taxable income. A capital gain (above original cost) is not " +
            "taxable. A loss on sale is deductible.",
    ),
  );
}

async function askProceeds(number: string, name: string, current: Cents): Promise<void> {
  const amount = await askTextOnPage(
    `What did ${number} ${name} sell for, excluding GST?\n\n` +
      "Enter 0 if it was scrapped; the book value is then a loss on sale.",
    (current / 100).toFixed(2),
  );
  if (amount === null) return;
  const parsed = parseAmount(amount.trim(), booksCurrency());
  if (parsed === null) {
    await tellOnPage(`"${amount}" is not an amount.`);
    return;
  }
  void saveProceeds(number, Math.abs(parsed));
}

async function saveProceeds(number: string, cents: Cents): Promise<void> {
  const before = state.ledger.assetProceeds ?? {};
  const assetProceeds = { ...before, [number]: cents };
  state.ledger = { ...state.ledger, assetProceeds };
  state.persistent = await savePart(state.ledger);
  await record(
    "disposal",
    `${number} sold for ${(cents / 100).toFixed(2)}`,
    before[number] ?? null,
    cents,
    number,
  );
  reclassify();
  redraw("assets");
}

/** An asset being added or changed: what is typed, until it is saved. */
interface AssetDraft {
  /** The number of the asset being changed, or null for a new one. */
  replacing: string | null;
  number: string;
  name: string;
  type: string;
  purchased: string;
  depreciationFrom: string;
  cost: string;
  method: string;
  rate: string;
  /** New Zealand's Investment Boost, as Xero offers it: "" for no claim, "0.2" for 20%. */
  investmentBoost: string;
  /** Shown once an asset is being disposed of, or already has been. */
  disposing: boolean;
  disposed: string;
  proceeds: string;
  /** As Xero asks on disposal: no depreciation for the year it leaves, or all of it up to and including a date. */
  yearDepreciation: "none" | "to";
  depreciatedTo: string;
  /** The account the sale is credited to; empty for the asset's own account. */
  proceedsAccount: string;
}

let assetDraft: AssetDraft | null = null;

const today = (): IsoDate => localToday() as IsoDate;
const typed = (cents: Cents): string => (cents / 100).toFixed(2);

/**
 * Open the form for a new asset, filled in from what is already known.
 *
 * Called from the coding of a purchase: the date, the cost and the account it
 * was coded to are in front of the person already, and asking for them again
 * on another page is how assets go unrecorded.
 */
export function offerAsset(prefill: { name: string; type: string; purchased: IsoDate; cost: Cents }): void {
  assetDraft = {
    replacing: null,
    number: nextAssetNumber(state.ledger.assets ?? []),
    name: prefill.name,
    type: prefill.type,
    purchased: prefill.purchased,
    depreciationFrom: prefill.purchased,
    cost: typed(prefill.cost),
    method: "Diminishing Value",
    rate: "",
    investmentBoost: "",
    disposing: false,
    disposed: "",
    proceeds: "",
    yearDepreciation: "none",
    depreciatedTo: "",
    proceedsAccount: "",
  };
  showPage("assets");
}

function draftOf(asset: FixedAsset, disposing: boolean): AssetDraft {
  const proceeds = state.ledger.assetProceeds?.[asset.number];
  return {
    replacing: asset.number,
    number: asset.number,
    name: asset.name,
    type: asset.type,
    purchased: asset.purchased ?? "",
    depreciationFrom: asset.depreciationFrom ?? "",
    cost: typed(asset.cost),
    method: asset.method,
    rate: String(asset.rate),
    investmentBoost: (asset.investmentBoost ?? 0) > 0 ? String(asset.investmentBoost) : "",
    disposing: disposing || asset.disposed !== null,
    disposed: asset.disposed ?? (disposing ? today() : ""),
    proceeds: proceeds === undefined ? "" : typed(proceeds),
    yearDepreciation: asset.depreciatedTo === undefined ? "none" : "to",
    depreciatedTo: asset.depreciatedTo ?? asset.disposed ?? (disposing ? today() : ""),
    proceedsAccount: asset.proceedsAccountCode ?? "",
  };
}

/** The asset a draft would save, its sale proceeds, and what is still stopping it. */
function assetFromDraft(draft: AssetDraft): { asset: FixedAsset; proceeds: Cents | null; problems: string[] } {
  const problems: string[] = [];
  const amount = (text: string, what: string): Cents | null => {
    if (text.trim() === "") return null;
    const parsed = parseAmount(text.trim(), booksCurrency());
    if (parsed === null) problems.push(`${what}: that is not an amount`);
    return parsed;
  };
  const date = (text: string): IsoDate | null => (/^\d{4}-\d{2}-\d{2}$/.test(text) ? (text as IsoDate) : null);
  const writtenOff = isFullAtPurchase(draft.method);
  const none = isNoDepreciation(draft.method) || writtenOff;
  const rate = none ? 0 : Number(draft.rate.trim() === "" ? NaN : draft.rate.trim());
  const existing = (state.ledger.assets ?? []).find((a) => a.number === draft.replacing);
  const disposed = draft.disposing ? date(draft.disposed) : null;
  if (draft.disposing && disposed === null) problems.push("give the date it was disposed of");
  const depreciatedTo = disposed !== null && draft.yearDepreciation === "to" ? date(draft.depreciatedTo) : null;
  if (disposed !== null && draft.yearDepreciation === "to") {
    if (depreciatedTo === null) problems.push("give the date depreciation runs to");
    else if (depreciatedTo > disposed) problems.push("depreciation can run only up to the disposal date");
    else if (depreciatedTo < taxYearStart(taxYearOf(disposed))) problems.push("depreciation for the year must run to a date in the year it was disposed of");
  }
  const typedCost = parseAmount(draft.cost.trim(), booksCurrency());
  if (typedCost !== null && typedCost < 0) problems.push("purchase price: it must be more than 0");
  const asset: FixedAsset = {
    number: draft.number.trim(),
    name: draft.name.trim(),
    type: draft.type.trim(),
    status: disposed !== null ? "Disposed" : "Registered",
    purchased: date(draft.purchased),
    depreciationFrom: date(draft.depreciationFrom) ?? date(draft.purchased),
    cost: Math.abs(amount(draft.cost, "cost") ?? 0),
    rate: Number.isFinite(rate) ? rate : 0,
    method: draft.method,
    averaging: existing?.averaging || "Full Month",
    disposed,
    ...(depreciatedTo !== null ? { depreciatedTo } : {}),
    ...(disposed !== null && draft.proceedsAccount !== "" ? { proceedsAccountCode: draft.proceedsAccount } : {}),
    ...(Number(draft.investmentBoost) > 0 ? { investmentBoost: Number(draft.investmentBoost) } : {}),
  };
  if (asset.investmentBoost !== undefined) {
    const from = asset.depreciationFrom;
    if (from !== null && from < INVESTMENT_BOOST_FROM) {
      problems.push("Investment Boost is only for an asset first available for use on or after 22 May 2025");
    }
    if (none) problems.push("Investment Boost goes through depreciation: choose a depreciation method, or no claim");
  }
  // The low-value write-off is only for an asset costing no more than the
  // limit when it was acquired (excluding GST where registered).
  if (writtenOff && asset.purchased !== null && asset.cost > lowValueLimit(asset.purchased)) {
    problems.push(
      `a low-value asset is written off only if it cost $${(lowValueLimit(asset.purchased) / 100).toLocaleString("en-NZ")} or less when bought (excluding GST if registered); choose diminishing value or straight line`,
    );
  }
  // The type is how the asset finds its accounts. One that names none -- the
  // box said "No account matches" and the form "Ready to save." -- posted its
  // depreciation to an account of no type, among the current assets.
  const typed = asset.type.toLowerCase();
  if (typed !== "" && typed !== (existing?.type ?? "").trim().toLowerCase() && !assetTypes().some((t) => t.trim().toLowerCase() === typed)) {
    problems.push(`asset type: no fixed asset account is called "${asset.type}"; choose one from the list, or add the account on Entities & accounts`);
  }
  const proceeds = draft.disposing ? amount(draft.proceeds, "sale proceeds") : null;
  return {
    asset,
    proceeds: proceeds === null ? null : Math.abs(proceeds),
    problems: [...problems, ...fixedAssetProblems(asset, state.ledger.assets ?? [], draft.replacing ?? undefined)],
  };
}

/** The asset types to offer: those already in use, and the chart's fixed asset accounts. */
function assetTypes(): string[] {
  const fromRegister = (state.ledger.assets ?? []).map((a) => a.type).filter((t) => t.trim() !== "");
  const fromChart = accountsForEditing()
    .map((row) => row.account)
    .filter((a) => canonicalType(a.type) === "fixed asset" && !/accumulated/i.test(a.name))
    .map((a) => a.name);
  return [...new Set([...fromRegister, ...fromChart])].sort((a, b) => a.localeCompare(b));
}

/**
 * What saving will mean, said under the form: for a disposal, the book value,
 * depreciation recovered and any capital gain or loss; for a new asset, a
 * purchase date still to come or a cost low enough to expense instead.
 */
function assetNotes(asset: FixedAsset, proceeds: Cents | null, disposing: boolean): string {
  if (disposing && asset.disposed !== null) {
    const others = (state.ledger.assets ?? []).filter((a) => a.number !== asset.number);
    const year = taxYearOf(asset.disposed);
    const row = depreciationSchedule([...others, asset], { from: taxYearStart(year), to: taxYearEnd(year) }, depreciationRules())
      .rows.find((r) => r.asset.number === asset.number);
    if (row === undefined) return "";
    const book = row.bookValueAtDisposal;
    const sold = proceeds ?? 0;
    const thisYear = asset.depreciatedTo === undefined ? "" : ` Depreciation this year to ${asset.depreciatedTo} ${booksMoney(row.opening - book)}.`;
    const summary = ` Cost ${booksMoney(asset.cost)}, accumulated depreciation ${booksMoney(asset.cost - book)}.${thisYear}`;
    if (sold === 0) return `${summary} No proceeds: written off, a loss of ${booksMoney(book)} (its book value).`;
    const recovered = Math.max(0, Math.min(sold, asset.cost) - book);
    const gain = Math.max(0, sold - asset.cost);
    const loss = Math.max(0, book - sold);
    return (
      summary +
      ` Book value at disposal ${booksMoney(book)}.` +
      (recovered > 0 ? ` Depreciation recovered ${booksMoney(recovered)} (taxable).` : "") +
      (gain > 0 ? ` Capital gain ${booksMoney(gain)} (not taxable).` : "") +
      (loss > 0 ? ` Loss on sale ${booksMoney(loss)}.` : "")
    );
  }
  const notes: string[] = [];
  if (asset.purchased !== null && asset.purchased > localToday()) notes.push(`The purchase date, ${asset.purchased}, is still to come.`);
  if (booksCountry().id === "nz" && asset.cost > 0 && asset.cost < 100_000) {
    notes.push("Under $1,000, it can be claimed as an expense straight away instead of depreciated: code it to an expense account.");
  }
  return notes.length === 0 ? "" : ` ${notes.join(" ")}`;
}

function assetEditor(draft: AssetDraft): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "split-editor journal-editor";
  const title = document.createElement("h4");
  title.textContent = draft.replacing === null ? "Add an asset" : draft.disposing ? `Dispose of ${draft.replacing}` : `Change ${draft.replacing}`;
  wrap.append(title);

  const status = document.createElement("p");
  status.className = "split-balance";
  const save = document.createElement("button");
  save.type = "button";
  save.className = "primary";
  save.textContent = draft.replacing === null ? "Add asset" : "Save";

  const fields = document.createElement("div");
  fields.className = "agent-fields";
  const field = (label: string, control: HTMLElement, hint = ""): HTMLLabelElement => {
    const wrapper = document.createElement("label");
    wrapper.append(label, control);
    if (hint !== "") wrapper.title = hint;
    fields.append(wrapper);
    return wrapper;
  };
  const input = (value: string, set: (v: string) => void, type = "text", placeholder = ""): HTMLInputElement => {
    const element = document.createElement("input");
    element.type = type;
    element.value = value;
    element.placeholder = placeholder;
    element.addEventListener("input", () => {
      set(element.value);
      refresh();
    });
    return element;
  };
  const money = (value: string, set: (v: string) => void): HTMLInputElement => {
    const element = input(value, set, "text", "0.00");
    element.inputMode = "decimal";
    element.className = "split-amount";
    return element;
  };

  const au = booksCountry().id === "au";
  field("Asset name", input(draft.name, (v) => { draft.name = v; }, "text", "e.g. Delivery van"));
  field("Asset number", input(draft.number, (v) => { draft.number = v; }));
  // Where the type posts, and so whose asset it is: said as it is chosen,
  // since the type is what picks the accounts and the entity.
  const typeSaid = document.createElement("small");
  typeSaid.className = "field-hint";
  const sayType = (): void => {
    const type = draft.type.trim();
    if (type === "") {
      typeSaid.textContent = "";
      return;
    }
    const found = assetTypeAccounts(type);
    const whose = (state.ledger.entities?.entities ?? []).find((e) => e.id === found.entityId)?.name;
    const label = (a: { code: string; name: string } | undefined): string => (a === undefined ? "none found" : `${a.code} ${a.name}`.trim());
    typeSaid.textContent =
      (whose !== undefined && (state.ledger.entities?.entities.length ?? 0) > 1 ? `${whose}'s asset. ` : "") +
      `Cost in ${label(found.cost)}; depreciation to ${label(found.expense)} and ${label(found.contra)}.` +
      (found.cost === undefined ? " No fixed asset account matches this type: add one to the chart, or choose a type from the list." : "");
  };
  const typePicker = combobox(assetTypes(), draft.type === "" ? null : draft.type, "e.g. Motor Vehicles", () => {
    draft.type = typePicker.value;
    sayType();
    refresh();
  });
  // A new type can be typed as well as picked; the picker only commits a pick.
  typePicker.element.querySelector("input")?.addEventListener("input", (event) => {
    draft.type = (event.target as HTMLInputElement).value;
    sayType();
    refresh();
  });
  field(
    "Asset type",
    typePicker.element,
    "Assets are grouped by type on the schedule, and depreciation is posted to the fixed asset account whose name matches it best.",
  );
  typePicker.element.after(typeSaid);
  sayType();
  // The depreciation start follows the purchase date until it is set apart
  // from it: back-dating a purchase left the start at today, and the form
  // then said depreciation could not start before the asset was bought.
  let startFollows = draft.depreciationFrom === "" || draft.depreciationFrom === draft.purchased || draft.depreciationFrom === localToday();
  const startInput = input(draft.depreciationFrom, (v) => {
    draft.depreciationFrom = v;
    startFollows = v === draft.purchased;
  }, "date");
  field("Purchase date", input(draft.purchased, (v) => {
    draft.purchased = v;
    if (startFollows) {
      draft.depreciationFrom = v;
      startInput.value = v;
    }
  }, "date"));
  field(
    "Purchase price",
    money(draft.cost, (v) => { draft.cost = v; }),
    "What it cost, excluding GST if the books are registered for GST.",
  );
  field("Depreciation start date", startInput);
  const method = document.createElement("select");
  const country = booksCountry().id;
  // A method for one country's books (US real property) is offered there only,
  // or where an asset already uses it.
  for (const option of DEPRECIATION_METHODS.filter(
    (o) => o.country === undefined || o.country === country || o.value.toLowerCase() === draft.method.toLowerCase(),
  )) {
    const element = document.createElement("option");
    element.value = option.value;
    // Australia calls straight line prime cost.
    element.textContent = au && /straight/i.test(option.label) ? "Prime cost (straight line)" : option.label;
    element.selected = option.value.toLowerCase() === draft.method.toLowerCase();
    method.append(element);
  }
  const rate = input(draft.rate, (v) => { draft.rate = v; }, "text", "e.g. 30");
  rate.inputMode = "decimal";
  // In Australia the rate comes from the asset's effective life: 200% of it
  // for diminishing value, 100% for prime cost.
  const life = input("", () => undefined, "text", "e.g. 5");
  life.inputMode = "decimal";
  const fromLife = (): void => {
    const years = Number(life.value);
    if (!Number.isFinite(years) || years <= 0) return;
    const share = /straight/i.test(method.value) ? 100 : 200;
    draft.rate = String(Math.round((share / years) * 100) / 100);
    rate.value = draft.rate;
    refresh();
  };
  life.addEventListener("input", fromLife);
  method.addEventListener("change", () => {
    draft.method = method.value;
    if (au && life.value.trim() !== "") fromLife();
    refresh();
  });
  field("Depreciation method", method);
  if (au) {
    field(
      "Effective life, years",
      life,
      "From the ATO's effective life tables, or your own estimate. It sets the rate: 200% of it for diminishing value, 100% for prime cost.",
    );
  }
  field(
    "Rate, % a year",
    rate,
    booksCountry().id === "nz"
      ? "Inland Revenue's rate for this kind of asset, for the method chosen. Its depreciation rate finder gives both."
      : au
        ? "Worked out from the effective life, or typed. A small business writing an asset under $20,000 off straight away (the instant asset write-off) codes it to an expense instead of adding it here."
        : "The rate for this kind of asset, for the method chosen.",
  );

  // New Zealand's Investment Boost, as Xero offers it on the asset. Shown for
  // New Zealand books, and wherever an asset already has it.
  if (booksCountry().id === "nz" || draft.investmentBoost !== "") {
    const boost = document.createElement("select");
    for (const [value, caption] of [["", "No claim"], ["0.2", "20%"]] as const) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = caption;
      option.selected = draft.investmentBoost === value;
      boost.append(option);
    }
    boost.addEventListener("change", () => {
      draft.investmentBoost = boost.value;
      refresh();
    });
    field(
      "Investment Boost",
      boost,
      "20% of the cost deducted in the year a new asset (or one new to New Zealand) is first used, from 22 May 2025; " +
        "the rest is depreciated as usual. Not for land or residential buildings. It goes through depreciation, as in Xero.",
    );
  }

  if (draft.disposing) {
    // Read-only while disposing: changing the cost or the rate here would
    // change depreciation already worked out for past years.
    for (const control of fields.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")) {
      control.disabled = true;
    }
    field("Disposal date", input(draft.disposed, (v) => { draft.disposed = v; }, "date"));
    field(
      "Sale proceeds",
      money(draft.proceeds, (v) => { draft.proceeds = v; }),
      "What it sold for, excluding GST. Nothing if it was scrapped.",
    );
    // As Xero asks: the year it leaves takes no depreciation, or all of it up
    // to and including a chosen day.
    const yearChoice = document.createElement("select");
    yearChoice.setAttribute("aria-label", "Depreciation for this financial year");
    for (const [value, label] of [["none", "No depreciation"], ["to", "All depreciation up to and including"]] as const) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      option.selected = draft.yearDepreciation === value;
      yearChoice.append(option);
    }
    const toInput = input(draft.depreciatedTo, (v) => { draft.depreciatedTo = v; }, "date");
    toInput.setAttribute("aria-label", "Depreciation up to and including");
    const toField = field("Depreciation up to and including", toInput, "The last day depreciation is charged for, in the year it was disposed of.");
    const showTo = (): void => { toField.hidden = draft.yearDepreciation !== "to"; };
    yearChoice.addEventListener("change", () => {
      draft.yearDepreciation = yearChoice.value === "to" ? "to" : "none";
      if (draft.yearDepreciation === "to" && draft.depreciatedTo === "") {
        draft.depreciatedTo = draft.disposed;
        toInput.value = draft.disposed;
      }
      showTo();
      refresh();
    });
    toField.before(field(
      "Depreciation for this financial year",
      yearChoice,
      "No depreciation: the year it leaves takes none, and any already posted that year comes off. All depreciation: it is charged up to the day chosen.",
    ));
    showTo();
    const account = document.createElement("select");
    account.setAttribute("aria-label", "Sale proceeds account");
    const own = document.createElement("option");
    own.value = "";
    own.textContent = "The asset's own account";
    account.append(own);
    for (const a of [...state.chart].filter((a) => a.code.trim() !== "").sort((x, y) => x.code.localeCompare(y.code))) {
      const option = document.createElement("option");
      option.value = a.code;
      option.textContent = `${a.code} ${a.name}`;
      option.selected = a.code === draft.proceedsAccount;
      account.append(option);
    }
    account.addEventListener("change", () => {
      draft.proceedsAccount = account.value;
      refresh();
    });
    field("Sale proceeds account", account, "The account the sale money went to, which the disposal clears: the asset's own account by default, where a sale's bank line is usually coded, or a bank or clearing account.");
  }
  wrap.append(fields);

  save.addEventListener("click", async () => {
    const { asset, proceeds, problems } = assetFromDraft(draft);
    if (problems.length > 0) return;
    const replacing = draft.replacing;
    save.disabled = true;
    try {
      const saved = await saveAsset(asset, replacing, proceeds);
      if (saved) assetDraft = null;
    } finally {
      save.disabled = false;
    }
  });
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Cancel";
  cancel.addEventListener("click", () => {
    assetDraft = null;
    redraw("assets");
  });
  const buttons = document.createElement("div");
  buttons.className = "page-actions";
  buttons.append(save, cancel);
  wrap.append(status, buttons);

  function refresh(): void {
    const none = isNoDepreciation(draft.method) || isFullAtPurchase(draft.method);
    // A fixed life sets the rate: 100 divided by the years, not typed.
    const years = fixedLifeYears(draft.method);
    if (years !== undefined) {
      draft.rate = String(Math.round((100 / years) * 1000) / 1000);
      rate.value = draft.rate;
    }
    rate.disabled = none || draft.disposing || years !== undefined;
    if (none) rate.value = "";
    const { asset, proceeds, problems } = assetFromDraft(draft);
    status.textContent = problems.length === 0 ? `Ready to save.${assetNotes(asset, proceeds, draft.disposing)}` : `Still to do: ${problems.join("; ")}.`;
    status.className = problems.length === 0 ? "split-balance ok" : "split-balance off";
    save.disabled = problems.length > 0;
  }
  refresh();
  return wrap;
}

async function saveAsset(asset: FixedAsset, replacing: string | null, proceeds: Cents | null): Promise<boolean> {
  const before = state.ledger.assets ?? [];
  const assets =
    replacing === null ? [...before, asset] : before.map((a) => (a.number === replacing ? asset : a));

  // Proceeds are kept by asset number, so a renumbered asset takes them along.
  const proceedsBefore = state.ledger.assetProceeds ?? {};
  const assetProceeds = { ...proceedsBefore };
  if (replacing !== null && replacing !== asset.number && assetProceeds[replacing] !== undefined) {
    assetProceeds[asset.number] = assetProceeds[replacing] as Cents;
    delete assetProceeds[replacing];
  }
  if (asset.disposed === null) delete assetProceeds[asset.number];
  else if (proceeds !== null) assetProceeds[asset.number] = proceeds;

  const next = { ...state.ledger, assets, assetProceeds };
  if (!(await pastYearsAgreed(next, "depreciation and any sale are worked out from the register for every year they reach"))) return false;
  state.ledger = next;
  state.persistent = await savePart(state.ledger, "assets");
  const what =
    replacing === null
      ? `${asset.number} ${asset.name} added, ${booksMoney(asset.cost)}`
      : asset.disposed !== null
        ? `${asset.number} ${asset.name} disposed of on ${asset.disposed}`
        : `${asset.number} ${asset.name} changed`;
  await record("assets", what, before, assets);
  if (JSON.stringify(proceedsBefore) !== JSON.stringify(assetProceeds)) {
    await record("disposal", `${asset.number} sale proceeds`, proceedsBefore, assetProceeds, "proceeds");
  }
  reclassify();
  redraw("assets");
  // A disposal saved with no word left the user looking at books that had
  // not changed. Said what was posted, and what waits for the depreciation run.
  const wasDisposed = before.find((a) => a.number === (replacing ?? asset.number))?.disposed ?? null;
  if (asset.disposed !== null && asset.disposed !== wasDisposed) {
    const sold = assetProceedsInUse()[asset.number];
    const waiting = depreciationWaiting(depreciationAsAt(localToday() as IsoDate));
    const said =
      sold === undefined
        ? `${asset.number} is recorded as disposed of on ${asset.disposed}. Nothing is posted until what it sold for is entered (0 if it was scrapped).`
        : Object.values(state.ledger.posted?.entries ?? {}).some((e) => e.sourceRef === `disposal:${asset.number}`)
          ? `${asset.number}'s sale on ${asset.disposed} is posted, with the gain or loss on the profit and loss.`
          : `${asset.number} is recorded as disposed of on ${asset.disposed}, and not posted yet: the sale posts when the books reach that date's financial year.`;
    if (waiting === null) {
      await tellOnPage(said);
      return true;
    }
    // As Xero posts the year's depreciation with the disposal: asked here, so
    // it is still the person's click that posts it (Principle P5).
    const post = await askOnPage(
      `${said}\n\nDepreciation waiting to post, this disposal's included: ${depreciationWaitingSaid(waiting, booksMoney)}. Post it now?`,
      "Post depreciation",
      "Later",
    );
    if (!post) return true;
    const gaps = assetCostsNotPosted(today());
    if (gaps.length > 0 && !(await askOnPage(costGapQuestion(gaps), "Post anyway", "Cancel"))) return true;
    try {
      const res = await postDepreciationRun(depreciationAsAt(today()));
      redraw("assets");
      await tellOnPage(
        `Posted ${res.posted} depreciation journal${res.posted === 1 ? "" : "s"}.` +
          (res.locked > 0 ? ` ${res.locked} left out: their period is locked.` : ""),
      );
    } catch (error) {
      await tellOnPage(`Depreciation not posted: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return true;
}

/**
 * Asked before a change reaches years already past. True when it reaches none,
 * or the person agrees.
 */
async function pastYearsAgreed(next: StoredLedger, why: string): Promise<boolean> {
  const thisYear = taxYearOf(localToday());
  const past = yearsChangedBy(next).filter((year) => year < thisYear);
  if (past.length === 0) return true;
  return askOnPage(`This changes the figures for ${yearsSaid(past)}, not only this year: ${why}. Save it?`);
}

async function removeAsset(asset: FixedAsset): Promise<void> {
  const before = state.ledger.assets ?? [];
  const assets = before.filter((a) => a.number !== asset.number);
  const reach = yearsChangedBy({ ...state.ledger, assets }).filter((year) => year < taxYearOf(localToday()));
  if (
    !await askOnPage(
      `Remove ${asset.number} ${asset.name} from the register?\n\n` +
        "Remove is for an asset entered by mistake. If it was sold or scrapped, use Dispose instead, so the sale is recorded.\n\n" +
        "Depreciation already posted for it stays in the ledger until you next post depreciation, which reverses it" +
        (reach.length > 0 ? `; that changes the figures for ${yearsSaid(reach)}.` : "."),
    )
  ) {
    return;
  }
  // Its sale proceeds go with it. Left behind, they would sit under a number no
  // asset holds -- and be picked up by the next asset given that number.
  const proceedsBefore = state.ledger.assetProceeds ?? {};
  const assetProceeds = { ...proceedsBefore };
  delete assetProceeds[asset.number];
  state.ledger = { ...state.ledger, assets, assetProceeds };
  state.persistent = await savePart(state.ledger, "assets");
  if (proceedsBefore[asset.number] !== undefined) {
    await record("disposal", `${asset.number} sale proceeds removed with it`, proceedsBefore, assetProceeds, "proceeds");
  }
  await record("assets", `${asset.number} ${asset.name} removed`, before, assets);
  reclassify();
  redraw("assets");
}

export function renderAssetsPage(): void {
  const body = $("assets-body");
  body.textContent = "";
  const assets = state.ledger.assets ?? [];
  // The register first; loading one from a file folded below it, open only
  // while there is no register yet. On a phone it filled the first screen.
  const loader = document.getElementById("assets-load");
  if (loader instanceof HTMLDetailsElement) loader.open = assets.length === 0;

  const actions = document.createElement("div");
  actions.className = "page-actions";
  const add = document.createElement("button");
  add.type = "button";
  add.className = "primary";
  add.textContent = "Add asset";
  add.disabled = assetDraft !== null;
  add.addEventListener("click", () => {
    assetDraft = {
      replacing: null,
      number: nextAssetNumber(assets),
      name: "",
      type: "",
      purchased: today(),
      depreciationFrom: today(),
      cost: "",
      method: "Diminishing Value",
      rate: "",
      investmentBoost: "",
      disposing: false,
      disposed: "",
      proceeds: "",
      yearDepreciation: "none",
      depreciatedTo: "",
      proceedsAccount: "",
    };
    redraw("assets");
  });
  const template = document.createElement("button");
  template.type = "button";
  template.textContent = "Download template";
  template.title = "The columns a register is loaded from, with one example asset, to fill in on a sheet.";
  template.addEventListener("click", () =>
    download(fixedAssetTemplate(), "fixed-asset-register-template.csv", "text/csv"),
  );
  const exportButton = document.createElement("button");
  exportButton.type = "button";
  exportButton.textContent = "Export register";
  exportButton.disabled = assets.length === 0;
  exportButton.addEventListener("click", () =>
    download(formatFixedAssets(assets), "fixed-asset-register.csv", "text/csv"),
  );
  actions.append(add, template, exportButton);
  // Immutable-ledger books post depreciation when asked (Principle P5): the
  // button is always here, so it is found before it is needed, and says how
  // far depreciation is posted when there is nothing to post.
  const waiting = state.ledger.posted?.migratedAt === undefined ? null : depreciationWaiting(depreciationAsAt(today()));
  if (state.ledger.posted?.migratedAt !== undefined && (assets.length > 0 || waiting !== null)) {
    const post = document.createElement("button");
    post.type = "button";
    post.id = "post-depreciation";
    if (waiting !== null) {
      post.className = "primary";
      post.textContent = `Post depreciation to ${waiting.through}`;
    } else {
      const through = depreciationPostedThrough();
      post.disabled = true;
      post.textContent = through === undefined ? "No depreciation due yet" : `Depreciation posted to ${through}`;
      post.title = "Nothing to post: the depreciation worked out so far is in the books.";
    }
    post.addEventListener("click", () => {
      void (async () => {
        post.disabled = true;
        const gaps = assetCostsNotPosted(today());
        if (gaps.length > 0 && !(await askOnPage(costGapQuestion(gaps), "Post anyway", "Cancel"))) {
          post.disabled = false;
          return;
        }
        let said: string;
        try {
          const res = await postDepreciationRun(depreciationAsAt(today()));
          said =
            `Posted ${res.posted} depreciation journal${res.posted === 1 ? "" : "s"}.` +
            (res.locked > 0 ? ` ${res.locked} left out: their period is locked. Move the lock date first to post ${res.locked === 1 ? "it" : "them"}.` : "");
        } catch (error) {
          said = `Depreciation not posted: ${error instanceof Error ? error.message : String(error)}`;
        }
        redraw("assets");
        await tellOnPage(said);
      })();
    });
    actions.append(post, depreciationToChoice());
  }
  body.append(actions);
  if (assetDraft !== null) body.append(assetEditor(assetDraft));

  if (assets.length === 0) {
    body.append(
      note(
        "No assets yet. Add them to calculate depreciation and gains or losses on sale, or " +
          "fill in the template and load it above.",
      ),
    );
    return;
  }

  // In the immutable ledger, depreciation is in the books once posted
  // (Principle P5): said here, where people look for it.
  if (waiting !== null) {
    const due = document.createElement("div");
    due.className = "payout-banner";
    due.textContent =
      `Not posted yet: ${depreciationWaitingSaid(waiting, booksMoney)}. Until it is, ` +
      "the reports leave it out. Post it with the button above.";
    body.append(due);
  }
  const costGaps = state.ledger.posted?.migratedAt === undefined ? [] : assetCostsNotPosted(today());
  if (costGaps.length > 0) {
    const gap = document.createElement("div");
    gap.className = "payout-banner";
    gap.textContent =
      "The register holds assets whose cost is not in the posted ledger, so the balance sheet shows " +
      "depreciation on assets it does not hold:\n" +
      assetCostGapsSaid(costGaps, booksMoney) +
      "\nPost each purchase first: code its bank line to the asset account and confirm it on Reconcile, " +
      "or add it to the opening balances if it was bought before the books start.";
    gap.style.whiteSpace = "pre-line";
    body.append(gap);
  }

  // This year's figures beside each asset: the latest year the books reach,
  // as the Reports page reckons it, and any year depreciation is posted into.
  // Bank lines alone left the register a year behind while invoices, journals
  // and eight months of depreciation were already in the next.
  const through = depreciationPostedThrough();
  const years = [...bookYears(), ...(through !== undefined ? [taxYearOf(through)] : [])];
  const year = years.length > 0 ? Math.max(...years) : taxYearOf(today());
  const schedule = depreciationSchedule(assets, { from: taxYearStart(year), to: taxYearEnd(year) }, depreciationRules());
  const rowOf = new Map(schedule.rows.map((row) => [row.asset.number, row]));

  const total = assets.reduce((sum, a) => sum + a.cost, 0);
  body.append(
    note(
      `${assets.length} asset${assets.length === 1 ? "" : "s"}, ${booksMoney(total)} at cost. ` +
        `Depreciation and book value are for FY${year}; the full schedule is on the Reports page.`,
    ),
  );

  const table = document.createElement("table");
  table.className = "report-table owner-table";
  const head = document.createElement("thead");
  head.innerHTML =
    "<tr><th>Number</th><th>Asset</th><th>Type</th><th>Purchased</th><th>Cost</th>" +
    `<th>Method</th><th>Depreciation FY${year}</th><th>Book value ${taxYearEndShort(year)}</th>` +
    "<th>Status</th><th></th></tr>";
  const tbody = document.createElement("tbody");

  for (const asset of [...assets].sort((a, b) => (a.purchased ?? "").localeCompare(b.purchased ?? ""))) {
    const row = rowOf.get(asset.number);
    const tr = document.createElement("tr");
    tr.append(nameCell(asset.number));
    tr.append(nameCell(asset.name));
    tr.append(nameCell(asset.type));
    tr.append(nameCell(asset.purchased ?? ""));
    tr.append(amountCell(booksMoney(asset.cost)));
    tr.append(nameCell(isNoDepreciation(asset.method) ? "None" : isFullAtPurchase(asset.method) ? "Written off" : fixedLifeYears(asset.method) !== undefined ? `${fixedLifeYears(asset.method)} yrs SL, mid-month` : `${asset.rate}% ${/dim|dv/i.test(asset.method) ? "DV" : "SL"}`));
    tr.append(amountCell(row === undefined ? "" : booksMoney(row.depreciation)));
    tr.append(amountCell(row === undefined ? "" : booksMoney(row.closing)));
    tr.append(nameCell(asset.disposed !== null ? `Disposed ${asset.disposed}` : asset.status || "Registered"));

    const cell = document.createElement("td");
    const button = (text: string, act: () => void): HTMLButtonElement => {
      const element = document.createElement("button");
      element.type = "button";
      element.className = "link-button";
      element.textContent = text;
      element.disabled = assetDraft !== null;
      element.addEventListener("click", act);
      return element;
    };
    cell.append(
      button("edit", () => {
        assetDraft = draftOf(asset, false);
        redraw("assets");
      }),
    );
    if (asset.disposed === null) {
      cell.append(
        " · ",
        button("dispose", () => {
          assetDraft = draftOf(asset, true);
          redraw("assets");
        }),
      );
    }
    cell.append(" · ", button("remove", () => void removeAsset(asset)));
    tr.append(cell);
    tbody.append(tr);
  }
  table.append(head, tbody);
  body.append(wideTable(table));

  renderDisposals(body);
}

/** Loading a fixed-asset schedule. */
export function wireAssets(): void {

  $("assets-pick2").addEventListener("click", () => $<HTMLInputElement>("assets-input").click());
  $<HTMLInputElement>("assets-input").addEventListener("change", (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (file) void loadAssets(file);
    (e.target as HTMLInputElement).value = "";
  });
}

/** The question asked before posting depreciation on assets whose cost is not posted. */
export function costGapQuestion(gaps: Parameters<typeof assetCostGapsSaid>[0]): string {
  return (
    "Some assets on the register have no cost in the posted ledger:\n\n" +
    assetCostGapsSaid(gaps, booksMoney) +
    "\n\nPosting depreciation on them puts accumulated depreciation on the balance sheet with no asset beside it. " +
    "Post the purchases first, or post the depreciation anyway?"
  );
}

/**
 * How far depreciation is posted, kept with the books: month by month to the
 * latest month end, or once a year to the end of the last financial year, as
 * an accountant posting it at the year end in Xero does. The year in progress
 * is then left for the reports' estimate.
 */
function depreciationToChoice(): HTMLElement {
  const label = document.createElement("label");
  label.className = "depreciation-to";
  label.append("Post to ");
  const pick = document.createElement("select");
  const lastYearEnd = taxYearEnd(taxYearOf(today()) - 1);
  for (const [value, text] of [
    ["", "the latest month end"],
    ["yearEnd", `the end of the last financial year (${lastYearEnd})`],
  ] as const) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = text;
    pick.append(option);
  }
  pick.value = state.ledger.settings?.depreciationTo ?? "";
  pick.disabled = booksReadOnly();
  pick.addEventListener("change", () => {
    void (async () => {
      const before = state.ledger.settings ?? {};
      const settings: BookSettings = { ...before };
      if (pick.value === "yearEnd") settings.depreciationTo = "yearEnd";
      else delete settings.depreciationTo;
      state.ledger = { ...state.ledger, settings };
      state.persistent = await saveLedger(state.ledger);
      await record(
        "settings",
        pick.value === "yearEnd" ? "Depreciation posted to the end of the last financial year" : "Depreciation posted to the latest month end",
        before,
        settings,
      );
      redraw("assets");
    })();
  });
  label.append(pick);
  return label;
}
