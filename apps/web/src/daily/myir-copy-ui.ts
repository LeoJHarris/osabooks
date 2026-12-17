/**
 * "Copy for myIR" view: a box-by-box copy-and-paste checklist mirroring Inland
 * Revenue's myIR filing screens (GST101A, IR10, IR4 & Imputation Credit Account).
 *
 * - Copies plain numbers without `$` or commas (exact format myIR accepts:
 *   whole dollars for IR10, dollars-and-cents for GST101A / IR4).
 * - Auto-ticks each box as you copy it so you never lose your place tabbing
 *   between OsaBooks and myIR.
 * - Clearly separates boxes you type into myIR from boxes myIR calculates
 *   automatically (badged "Check in myIR" so you can cross-check totals).
 */
import { localToday, type Cents } from "@nzosa/core";
import { depreciationWaiting, yearEndWaiting } from "../books.js";
import { state } from "../state.js";
import { booksCheckNow } from "./books-check-ui.js";
import { problemsNow } from "./needs-attention.js";

export interface MyirCopyRow {
  /** Section heading as grouped in myIR (e.g. "Sales and Income", "Assets"). */
  section: string;
  /** Box number shown in myIR (e.g. "Box 5", "2", "12B"). */
  box: string;
  /** Plain-English label for the box. */
  label: string;
  /** Amount in integer cents. */
  amount: Cents;
  /** Optional non-numeric text (e.g. IR10 Box 1 "No"). */
  text?: string;
  /** True when myIR calculates this box automatically (show "Check in myIR" instead of Copy). */
  calculated?: boolean;
}

export interface MyirCopyOptions {
  title: string;
  subtitle?: string;
  /** Plain-English navigation hint in myIR (e.g. "In myIR: GST -> File return"). */
  whereInMyir?: string;
  /** Whole dollars (IR10) vs dollars-and-cents (GST101A / IR4). */
  wholeDollars?: boolean;
  /** Hide $0 enterable boxes by default (helpful on 60-box IR10 and 30-box IR4). */
  hideZeroByDefault?: boolean;
  rows: readonly MyirCopyRow[];
}

export function roundHalfAwayDollars(cents: number): number {
  const rounded = Math.sign(cents) * Math.round(Math.abs(cents) / 100);
  return rounded === 0 ? 0 : rounded;
}

export function plainCopyValue(row: MyirCopyRow, wholeDollars: boolean): string {
  if (row.text !== undefined) return row.text;
  if (wholeDollars) return String(roundHalfAwayDollars(row.amount));
  return (row.amount / 100).toFixed(2);
}

export function displayValue(row: MyirCopyRow, wholeDollars: boolean): string {
  if (row.text !== undefined) return row.text;
  if (wholeDollars) {
    const dollars = roundHalfAwayDollars(row.amount);
    const formatted = Math.abs(dollars).toLocaleString("en-NZ");
    return dollars < 0 ? `-$${formatted}` : `$${formatted}`;
  }
  const abs = Math.abs(row.amount) / 100;
  const formatted = abs.toLocaleString("en-NZ", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return row.amount < 0 ? `-$${formatted}` : `$${formatted}`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

/** Build a compact pre-filing readiness banner from live book checks. */
function buildReadinessStrip(): HTMLElement {
  const overrides = state.ledger.overrides ?? {};
  const matched = new Set(
    Object.keys(state.ledger.invoiceMatches ?? {}).map((k) => {
      const hash = k.indexOf("#");
      return hash === -1 ? k : k.slice(0, hash);
    }),
  );
  const transfers = state.ledger.transfers ?? {};
  const entityFilter = state.entityFilter;
  const banksMap = state.ledger.entities?.banks ?? {};
  const hasEntityBanks = entityFilter !== "" && Object.keys(banksMap).length > 0;
  let unconfirmed = 0;
  for (const tx of state.ledger.transactions) {
    if (hasEntityBanks) {
      const owners = banksMap[tx.account];
      if (owners !== undefined && owners.length > 0 && !owners.includes(entityFilter)) continue;
    }
    if (overrides[tx.id]?.confirmed !== true && !matched.has(tx.id) && !(tx.id in transfers)) {
      unconfirmed += 1;
    }
  }

  const glProblems = problemsNow().length;
  const sanityFindings = booksCheckNow().findings.length;
  const today = localToday();
  const dep = depreciationWaiting(today);
  const ye = yearEndWaiting(today);

  const checks: { ok: boolean; text: string }[] = [
    {
      ok: unconfirmed === 0,
      text: unconfirmed === 0 ? "All bank lines confirmed" : `${unconfirmed} bank line${unconfirmed === 1 ? "" : "s"} still unconfirmed`,
    },
    {
      ok: glProblems === 0,
      text: glProblems === 0 ? "No ledger problems" : `${glProblems} ledger problem${glProblems === 1 ? "" : "s"} need attention`,
    },
    {
      ok: sanityFindings === 0,
      text: sanityFindings === 0 ? "Books check clear" : `${sanityFindings} Books check item${sanityFindings === 1 ? "" : "s"} to look over`,
    },
    {
      ok: dep === null && ye === null,
      text:
        dep === null && ye === null
          ? "Depreciation & year-end up to date"
          : [
              dep !== null ? "Depreciation run waiting" : "",
              ye !== null ? `FY${ye.year} year-end adjustments waiting` : "",
            ]
              .filter(Boolean)
              .join(", "),
    },
  ];

  const warnings = checks.filter((c) => !c.ok);
  const wrap = document.createElement("details");
  wrap.className = "needs-attention";
  wrap.style.margin = "0.25rem 0 0.65rem";
  wrap.style.padding = "0.4rem 0.65rem";
  wrap.open = warnings.length > 0;

  const summary = document.createElement("summary");
  summary.style.cursor = "pointer";
  summary.textContent =
    warnings.length === 0
      ? "✓ Filing readiness: all 4 checks clear"
      : `Filing readiness: ${4 - warnings.length} of 4 clear (${warnings.length} to check before filing)`;
  wrap.append(summary);

  const ul = document.createElement("ul");
  ul.style.margin = "0.35rem 0 0.1rem";
  ul.style.paddingLeft = "1.1rem";
  for (const c of checks) {
    const li = document.createElement("li");
    li.textContent = `${c.ok ? "✓" : "⚠"} ${c.text}`;
    ul.append(li);
  }
  wrap.append(ul);
  return wrap;
}

/** Open the interactive Copy for myIR dialog. */
export function openMyirCopyView(options: MyirCopyOptions): void {
  const wholeDollars = options.wholeDollars === true;
  let hideZero = options.hideZeroByDefault === true;
  const checked = new Set<string>();

  const box = document.createElement("dialog");
  box.className = "ask-on-page payment-file-view myir-copy-view";
  box.style.maxWidth = "48rem";
  box.style.width = "min(94vw, 48rem)";

  const head = document.createElement("div");
  head.style.display = "flex";
  head.style.justifyContent = "space-between";
  head.style.alignItems = "baseline";
  head.style.gap = "0.75rem";
  head.style.flexWrap = "wrap";

  const heading = document.createElement("h3");
  heading.style.margin = "0";
  heading.textContent = `Copy for myIR — ${options.title}`;

  const progress = document.createElement("span");
  progress.className = "field-hint";
  head.append(heading, progress);
  box.append(head);

  if (options.subtitle || options.whereInMyir) {
    const sub = document.createElement("p");
    sub.className = "payment-file-said";
    sub.style.margin = "0.35rem 0 0.6rem";
    sub.textContent = [options.subtitle, options.whereInMyir].filter(Boolean).join(" · ");
    box.append(sub);
  }

  box.append(buildReadinessStrip());

  const controls = document.createElement("div");
  controls.style.display = "flex";
  controls.style.justifyContent = "space-between";
  controls.style.alignItems = "center";
  controls.style.gap = "0.75rem";
  controls.style.flexWrap = "wrap";
  controls.style.marginBottom = "0.65rem";

  const hideLabel = document.createElement("label");
  hideLabel.style.display = "inline-flex";
  hideLabel.style.alignItems = "center";
  hideLabel.style.gap = "0.35rem";
  const hideCheck = document.createElement("input");
  hideCheck.type = "checkbox";
  hideCheck.checked = hideZero;
  hideLabel.append(hideCheck, "Hide $0 boxes");

  const tip = document.createElement("span");
  tip.className = "field-hint";
  tip.textContent = wholeDollars
    ? "Copies whole dollars (no $ or commas). Boxes marked Check in myIR are calculated by IRD."
    : "Copies plain numbers (no $ or commas). Boxes marked Check in myIR are calculated by IRD.";

  controls.append(hideLabel, tip);
  box.append(controls);

  const scroll = document.createElement("div");
  scroll.style.maxHeight = "62vh";
  scroll.style.overflowY = "auto";
  scroll.style.paddingRight = "0.25rem";
  box.append(scroll);

  const rowKey = (r: MyirCopyRow, i: number): string => `${r.section}|${r.box}|${i}`;

  const updateProgress = (visibleEnterable: readonly string[]): void => {
    const done = visibleEnterable.filter((k) => checked.has(k)).length;
    progress.textContent =
      visibleEnterable.length === 0
        ? "No boxes to enter"
        : `${done} of ${visibleEnterable.length} boxes copied`;
  };

  const renderRows = (): void => {
    scroll.textContent = "";
    const sections: string[] = [];
    for (const r of options.rows) {
      if (!sections.includes(r.section)) sections.push(r.section);
    }

    const visibleEnterable: string[] = [];

    for (const section of sections) {
      const sectionRows = options.rows
        .map((r, i) => ({ r, key: rowKey(r, i) }))
        .filter(({ r }) => r.section === section)
        .filter(({ r }) => {
          if (!hideZero) return true;
          if (r.calculated === true) return true;
          if (r.text !== undefined) return true;
          return r.amount !== 0;
        });

      if (sectionRows.length === 0) continue;

      const h4 = document.createElement("h4");
      h4.style.margin = "0.75rem 0 0.35rem";
      h4.textContent = section;
      scroll.append(h4);

      const table = document.createElement("table");
      table.className = "report-table";
      table.style.width = "100%";
      const tbody = document.createElement("tbody");

      for (const { r, key } of sectionRows) {
        const isCalc = r.calculated === true;
        if (!isCalc) visibleEnterable.push(key);

        const tr = document.createElement("tr");
        if (isCalc) tr.classList.add("ir10-total");
        if (checked.has(key)) tr.style.opacity = "0.6";

        const tickTd = document.createElement("td");
        tickTd.style.width = "1.75rem";
        if (!isCalc) {
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked = checked.has(key);
          cb.setAttribute("aria-label", `Mark ${r.box} ${r.label} entered`);
          cb.addEventListener("change", () => {
            if (cb.checked) checked.add(key);
            else checked.delete(key);
            tr.style.opacity = cb.checked ? "0.6" : "";
            updateProgress(visibleEnterable);
          });
          tickTd.append(cb);
        }

        const boxTd = document.createElement("td");
        boxTd.className = "ir10-box";
        boxTd.style.whiteSpace = "nowrap";
        boxTd.textContent = r.box;

        const labelTd = document.createElement("td");
        labelTd.textContent = r.label;

        const amtTd = document.createElement("td");
        amtTd.className = "report-amount";
        amtTd.style.whiteSpace = "nowrap";
        amtTd.textContent = displayValue(r, wholeDollars);

        const actTd = document.createElement("td");
        actTd.style.textAlign = "right";
        actTd.style.whiteSpace = "nowrap";
        actTd.style.width = "7.5rem";

        if (isCalc) {
          const badge = document.createElement("span");
          badge.className = "field-hint";
          badge.textContent = "Check in myIR";
          actTd.append(badge);
        } else {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "small";
          btn.textContent = checked.has(key) ? "Copied ✓" : "Copy";
          btn.addEventListener("click", () => {
            const val = plainCopyValue(r, wholeDollars);
            void copyText(val).then((ok) => {
              if (!ok) return;
              checked.add(key);
              const cb = tickTd.querySelector<HTMLInputElement>("input[type=checkbox]");
              if (cb) cb.checked = true;
              tr.style.opacity = "0.6";
              btn.textContent = "Copied ✓";
              updateProgress(visibleEnterable);
            });
          });
          actTd.append(btn);
        }

        tr.append(tickTd, boxTd, labelTd, amtTd, actTd);
        tbody.append(tr);
      }

      table.append(tbody);
      scroll.append(table);
    }

    updateProgress(visibleEnterable);
  };

  hideCheck.addEventListener("change", () => {
    hideZero = hideCheck.checked;
    renderRows();
  });

  renderRows();

  const footer = document.createElement("div");
  footer.className = "ask-on-page-actions";
  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.textContent = "Clear ticks";
  resetBtn.addEventListener("click", () => {
    checked.clear();
    renderRows();
  });
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "primary";
  closeBtn.textContent = "Done";
  const finish = (): void => {
    box.close();
    box.remove();
  };
  closeBtn.addEventListener("click", finish);
  box.addEventListener("cancel", (e) => {
    e.preventDefault();
    finish();
  });
  footer.append(resetBtn, closeBtn);
  box.append(footer);

  document.body.append(box);
  box.showModal();
}
