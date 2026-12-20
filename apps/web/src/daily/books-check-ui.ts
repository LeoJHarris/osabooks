/**
 * Plain-English "Books check" panel — everyday owner coding sanity checks and
 * GST registration threshold monitor, powered by `booksCheck` in `@nzosa/core`.
 *
 * Shown on the home/Actions screen and on Reports beside `needsAttentionSection`.
 * Strictly read-only: every flagged line links straight to Reconcile for the
 * user to inspect or adjust themselves.
 */
import { booksCheck, localToday, type BooksCheckResult } from "@nzosa/core";
import { showPage } from "../app.js";
import { postedJournals } from "../books.js";
import { booksCountry, booksMoney, sayTax } from "../country.js";
import { state } from "../state.js";
import { showOneLine } from "./reconcile-page.js";
import { subTypesToConfirm } from "./subtype-review.js";

let cached: {
  ledger: unknown;
  chart: unknown;
  rules: unknown;
  entityFilter: string;
  result: BooksCheckResult;
} | null = null;

function bankLineOf(key: string): string {
  const hash = key.indexOf("#");
  return hash === -1 ? key : key.slice(0, hash);
}

/** Run `booksCheck` once per change to the books or entity filter. */
export function booksCheckNow(): BooksCheckResult {
  if (
    cached !== null &&
    cached.ledger === state.ledger &&
    cached.chart === state.chart &&
    cached.rules === state.rules &&
    cached.entityFilter === state.entityFilter
  ) {
    return cached.result;
  }

  let result: BooksCheckResult = { findings: [], gstThresholds: [] };
  try {
    const overrides = state.ledger.overrides ?? {};
    const matchedBases = new Set(
      Object.keys(state.ledger.invoiceMatches ?? {}).map((k) => bankLineOf(k)),
    );
    const transfers = state.ledger.transfers ?? {};
    const confirmedIds = new Set<string>();
    const codedAccountByTxId = new Map<string, string>();

    for (const tx of state.ledger.transactions) {
      const ov = overrides[tx.id];
      if (ov?.confirmed === true || matchedBases.has(tx.id) || tx.id in transfers) {
        confirmedIds.add(tx.id);
      }
      if (ov?.code !== undefined && ov.code.trim() !== "") {
        codedAccountByTxId.set(tx.id, ov.code.trim());
      }
    }

    result = booksCheck({
      chart: state.chart,
      journals: postedJournals(),
      transactions: state.ledger.transactions,
      confirmedIds,
      codedAccountByTxId,
      ...(state.ledger.entities !== undefined ? { entities: state.ledger.entities } : {}),
      ...(state.entityFilter !== "" ? { entityId: state.entityFilter } : {}),
      asAt: localToday(),
      jurisdiction: booksCountry().id,
    });
  } catch (error) {
    console.error("books check:", error);
    return { findings: [], gstThresholds: [] };
  }

  cached = {
    ledger: state.ledger,
    chart: state.chart,
    rules: state.rules,
    entityFilter: state.entityFilter,
    result,
  };
  return result;
}

/**
 * Render the Books Check section, or null when there are no transactions yet
 * or nothing to flag.
 */
export function booksCheckSection(): HTMLElement | null {
  if (state.ledger.transactions.length === 0) return null;
  const { findings, gstThresholds } = booksCheckNow();
  const subTypes = subTypesToConfirm();
  const count = findings.length + (subTypes > 0 ? 1 : 0);
  if (count === 0) return null;

  const box = document.createElement("details");
  box.className = "needs-attention books-check";
  box.open = count <= 2;

  const summary = document.createElement("summary");
  summary.textContent =
    count === 1
      ? "Books check: 1 thing worth checking"
      : `Books check: ${count} things worth checking`;
  box.append(summary);

  const list = document.createElement("ul");
  if (subTypes > 0) {
    const li = document.createElement("li");
    li.style.marginBottom = "0.65rem";
    const title = document.createElement("strong");
    title.textContent = subTypes === 1 ? "1 account's sub-type is not confirmed" : `${subTypes} accounts' sub-types are not confirmed`;
    const detail = document.createElement("div");
    detail.className = "field-hint";
    detail.style.margin = "0.15rem 0 0.35rem";
    detail.textContent =
      "Each is suggested from the account's code and name. Until confirmed, the Cash Flow places these accounts by type alone, " +
      "so depreciation, loans and transfers in transit can land in the wrong section.";
    const go = document.createElement("button");
    go.type = "button";
    go.className = "link-button";
    go.textContent = "Confirm sub-types →";
    go.addEventListener("click", () => showPage("entities"));
    li.append(title, detail, go);
    list.append(li);
  }
  for (const finding of findings) {
    const li = document.createElement("li");
    li.style.marginBottom = "0.65rem";

    const title = document.createElement("strong");
    title.textContent = finding.title;
    const detail = document.createElement("div");
    detail.className = "field-hint";
    detail.style.margin = "0.15rem 0 0.35rem";
    detail.textContent = sayTax(finding.detail);
    li.append(title, detail);

    if (finding.kind === "gst-threshold" && finding.entityId !== undefined) {
      const gst = gstThresholds.find((g) => g.entityId === finding.entityId);
      if (gst !== undefined) {
        const meter = document.createElement("div");
        meter.style.display = "flex";
        meter.style.alignItems = "center";
        meter.style.gap = "0.5rem";
        meter.style.flexWrap = "wrap";
        meter.style.marginBottom = "0.25rem";

        const prog = document.createElement("progress");
        prog.max = 100;
        prog.value = Math.min(100, gst.percent);
        prog.style.width = "10rem";

        const label = document.createElement("span");
        label.className = "field-hint";
        label.textContent = `${gst.percent}% of ${booksMoney(gst.threshold)}`;

        const go = document.createElement("button");
        go.type = "button";
        go.className = "link-button";
        go.textContent = "Update GST registration →";
        go.addEventListener("click", () => showPage("entities"));

        meter.append(prog, label, go);
        li.append(meter);
      }
    }

    if (finding.items.length > 0) {
      const sub = document.createElement("ul");
      sub.style.margin = "0.2rem 0 0";
      sub.style.paddingLeft = "1.1rem";
      for (const item of finding.items) {
        const row = document.createElement("li");
        row.style.marginBottom = "0.2rem";
        const text = `${item.date} · ${booksMoney(item.amount)} · ${item.description}${item.accountCode ? ` (${item.accountCode}${item.accountName ? ` ${item.accountName}` : ""})` : ""}`;
        if (item.transactionId !== undefined) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "link-button";
          btn.textContent = text;
          btn.addEventListener("click", () => showOneLine(item.transactionId!));
          row.append(btn);
        } else {
          row.textContent = text;
        }
        sub.append(row);
      }
      if (finding.count > finding.items.length) {
        const more = document.createElement("li");
        more.className = "field-hint";
        more.textContent = `… and ${finding.count - finding.items.length} more`;
        sub.append(more);
      }
      li.append(sub);
    }

    list.append(li);
  }

  box.append(list);
  return box;
}
