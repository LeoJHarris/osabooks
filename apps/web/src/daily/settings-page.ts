import { accountEntityKey, cleanLogo, DEFAULT_ENTITY_NAME, emptyEntityModel, isOperatingExpenseType, LOGO_MAX_BYTES } from "@nzosa/core";
import type { Account } from "@nzosa/core";
import { redraw, showPage } from "../app.js";
import { assetTypeAccounts, record, saveEntities } from "../books.js";
import { applyCountryRules, booksCountry, countryTimeZone, countryTimeZones } from "../country.js";
import { moduleOn } from "../modules.js";
import type { ModuleId } from "../modules.js";
import { $, state } from "../state.js";
import { save as saveLedger } from "../store.js";
import type { BookSettings } from "../store.js";
import { note } from "../ui.js";
import { cloudConfigured } from "../cloud-config.js";
import { remindersPanel } from "./reminders-ui.js";
import { twoFactorOffered } from "./two-factor-ui.js";
import { renderLockDates } from "./lock-dates.js";
import { numberPadSettings } from "../number-pad.js";
import { stripeSettings } from "./stripe-ui.js";

/**
 * Settings: every setting these books have, in one place, grouped as an
 * accountant would look for them. Most live on the page they belong to; this
 * opens that page. The few with no other home are set here.
 */

type Where = { page: string; label: string; module?: ModuleId };
type Row = { name: string; what: string; where?: Where[]; status?: "here" | "missing" | "elsewhere" };

export { bookSettings } from "../book-settings.js";
import { bookSettings, DEFAULT_INVOICE_DUE_DAYS } from "../book-settings.js";

let selectedLogoEntityId: string | null = null;

async function saveSettings(next: BookSettings, what: string): Promise<void> {
  const before = bookSettings();
  state.ledger = { ...state.ledger, settings: next };
  state.persistent = await saveLedger(state.ledger);
  await record("settings", what, before, next);
  // The time zone is taken up at once: today is where the books are kept.
  applyCountryRules();
  redraw("settings");
}

/** Set the reports' basis to the one chosen here, as the books open. */
export function applyReportDefaults(): void {
  const basis = bookSettings().reportBasis;
  const select = document.getElementById("report-basis");
  if (basis !== undefined && select instanceof HTMLSelectElement) select.value = basis;
}

function groups(): { title: string; rows: Row[] }[] {
  const country = booksCountry();
  const nz = country.id === "nz";
  const tax = country.salesTax?.name ?? "sales tax";
  return [
    {
      title: "General",
      rows: [
        {
          name: "Organisation details",
          what: `Each entity's name and legal name, ${nz ? "GST number, NZBN" : "tax number"}, address, phone, email, website, bank account for payments, and logo, as invoices show them.`,
          where: [{ page: "entities", label: "Entities & accounts" }],
        },
        {
          name: "Country and year end",
          what: `Kept in ${country.id === "us" ? "the " : ""}${country.name}: year to ${country.yearEnd.endDay}/${country.yearEnd.endMonth}, ${country.currency}. The country decides the tax year and the returns.`,
          where: [{ page: "setup", label: "Initial set-up" }],
        },
        {
          name: "Where the books are kept",
          what: "In this browser, in a folder on this computer, online on this site, or online in a Supabase project of your own. Moved, backed up and restored from the Books page.",
          where: [{ page: "books", label: "Books" }],
        },
        {
          name: "Users",
          what: "Online books can be shared: invite an accountant to them. Books kept in this browser are yours alone.",
          where: [{ page: "books", label: "Books" }],
        },
        ...(cloudConfigured() && twoFactorOffered()
          ? [{
              name: "Two-factor sign-in",
              what: "A code from an authenticator app when you sign in on a new computer or browser. Set up for your account, and required for everybody in books you own, on the Books page.",
              where: [{ page: "books", label: "Books" }],
            }]
          : []),
        {
          name: "Bank feeds",
          what: `${nz ? "The bank feed (Akahu), Wise and Stripe" : "Wise and Stripe"} bring transactions in, and can fetch new ones each time OsaBooks opens. Bank files are loaded on the same page.`,
          where: [{ page: "import", label: "Bank import" }],
        },
        {
          name: "AI",
          what: "Your own AI key or provider, and what AI does here: suggestions on Reconcile, Ask AI and the accounts check. Or these books added to your AI app, such as Claude or ChatGPT (MCP).",
          where: [
            { page: "aisetup", label: "AI set-up" },
            { page: "connector", label: "Add books to your AI app (MCP)" },
          ],
        },
        {
          name: "Email settings",
          what: "What the invoice, statement and reminder emails say. Online books can send branded invoice and payment reminder emails directly with your business logo, or you can send from your own email program.",
          where: [{ page: "contacts", label: "Customers & vendors", module: "contacts" }],
        },
        {
          name: "Number pad",
          what: "Keyboard number-pad entry preferences for coding and transaction entry.",
          status: "here",
        },
        ...(nz
          ? [{
              name: "Non-profit & donation receipts",
              what: "Donee status, Charities Services registration number, receipt signatory, and annual reporting tier.",
              where: [
                { page: "entities", label: "Entities & accounts" },
                { page: "donations", label: "Donation receipts", module: "nonprofit" as ModuleId },
                { page: "society", label: "Which report?", module: "nonprofit" as ModuleId },
              ],
            }]
          : []),
        { name: "Modules", what: "Which parts of the app these books use.", where: [{ page: "apps", label: "Modules" }] },
      ],
    },
    {
      title: "Sales and purchases",
      rows: [
        { name: "Default due dates", what: "When a new invoice or bill falls due, and how long a quote stays open, unless you change it.", status: "here" },
        {
          name: "Numbering",
          what: "Each new invoice or bill takes the next number of its series. Left as they are, invoices run INV-0001 on and bills BILL-0001 on. Quotes and credit notes follow the invoices.",
          status: "here",
        },
        {
          name: "Logo and invoice look",
          what: "Your business logo and document accent colour, shown on invoices, quotes, statements, payment reminders, payslips, donation receipts, and outgoing emails.",
          status: "here",
          where: [{ page: "entities", label: "Entities & accounts" }],
        },
        {
          name: "Reminders",
          what: "Payment reminders to customers with invoices past due, on the days overdue chosen here. Statements, one-off reminders and late fees are on Customers & vendors.",
          status: "here",
          where: [{ page: "contacts", label: "Customers & vendors", module: "contacts" }],
        },
        {
          name: "Online payments",
          what: "Connect Stripe to give invoices a card payment link and import Stripe payouts automatically. Books without Stripe show the bank account to pay into. PayPal is not offered.",
          status: "here",
          where: [{ page: "invoices", label: "Invoices", module: "business" }],
        },
        {
          name: "Products & services",
          what: "Default item prices, income/expense accounts, and stock tracking.",
          where: [{ page: "items", label: "Products & services", module: "items" }],
        },
        {
          name: "Paying bills",
          what: "A bank payment file for the bills due, to load into internet banking.",
          where: [{ page: "bills", label: "Bills", module: "business" }],
        },
      ],
    },
    {
      title: "Reporting",
      rows: [
        {
          name: "Reports' basis",
          what: country.salesTax === null
            ? "Which basis the profit and loss, the balance sheet and the other reports open on: accrual, as invoices and bills are raised, or cash, as money moves."
            : `Which basis the profit and loss, the balance sheet and the other reports open on: accrual, as invoices and bills are raised, or cash, as money moves. ` +
              `It does not change the ${tax === "VAT" ? "VAT" : "GST"} returns: each entity's ${tax === "VAT" ? "VAT" : "GST"} has its own basis on Entities & accounts` +
              (country.id === "kr"
                ? " (in Korea always on the invoice)."
                : `, so ${tax === "VAT" ? "VAT" : "GST"} can be on the ${nz ? "payments" : "cash"} basis while the accounts are on accrual, as is usual.`),
          status: "here",
          where: country.salesTax === null ? [] : [{ page: "entities", label: "Entities & accounts" }],
        },
        {
          name: "Display",
          what: "How the profit and loss, the balance sheet and the trial balance are set out.",
          status: "here",
        },
        {
          name: "Budgets",
          what: "Monthly budgets for each income and expense account, compared beside actuals.",
          where: [{ page: "budgets", label: "Budgets", module: "budgets" }],
        },
      ],
    },
    {
      title: "Accounting",
      rows: [
        {
          name: "Chart of accounts",
          what: "The accounts, each with its type, sub-type, tax treatment and entity.",
          where: [{ page: "entities", label: "Entities & accounts" }],
        },
        {
          name: "Lock dates",
          what: "Lock the books up to a date, so filed periods stay as they were filed. For online books, anything changed in a locked period anyway is listed here for the owner and the accountant.",
          status: "here",
        },
        {
          name: "Opening balances",
          what: "The position on the day these books start.",
          where: [{ page: "opening", label: "Opening balances" }],
        },
        {
          name: "Currencies",
          what: "Other currencies, their rates, and the gains and losses accounts.",
          where: [{ page: "currencies", label: "Currencies", module: "currencies" }],
        },
        {
          name: "Tracking",
          what: "Classes and jobs, to cut the profit and loss another way.",
          where: [{ page: "classes", label: "Classes", module: "classes" }, { page: "jobs", label: "Jobs", module: "jobs" }],
        },
        {
          name: "Fixed asset types",
          what: "An asset's type is its fixed asset account. Each type's depreciation goes to the account chosen here; left as it is, to the Depreciation account of the asset's own entity. The rate and method are set on each asset.",
          status: "here",
          where: [{ page: "assets", label: "Fixed assets", module: "assets" }],
        },
        {
          name: "Rules",
          what: "How bank lines are coded, and how money between entities is recorded.",
          where: [{ page: "rules", label: "Rules" }],
        },
        {
          name: "Time zone",
          what: "Where today is for these books: the date new invoices, pay runs and entries start on, and the year in progress.",
          status: "here",
        },
        {
          name: "History and Undo",
          what: "Every change made to these books, with the option to undo recent changes.",
          where: [{ page: "history", label: "History and Undo" }],
        },
        {
          name: "Backup and exporting",
          what: "A backup of everything, wherever the books are kept, and restoring from one; and the reports as CSV or Excel.",
          where: [{ page: "books", label: "Books" }, { page: "reports", label: "Reports" }],
        },
      ],
    },
    {
      title: "Tax",
      rows: [
        {
          name: `${tax === "VAT" ? "VAT" : tax === "GST" ? "GST" : "Sales tax"} registration`,
          what: country.salesTax === null
            ? "Sales tax rates are set for each place you collect it, on the sales tax report."
            : `Each entity's registration, how often it files, and${country.id === "au" ? " cash or accruals" : nz ? " the payments or invoice basis, and a provisional tax ratio where paid with the GST return (GST103)" : " its basis"}. The rate is the country's: ${Math.round(country.salesTax.rate * 100)}%.`,
          where: country.salesTax === null
            ? [{ page: "reports", label: "Reports" }]
            : [{ page: "entities", label: "Entities & accounts" }],
        },
        ...(country.id === "au"
          ? [{
              name: "PAYG instalments and other taxes",
              what: "PAYG withholding comes from payroll, and PAYG instalments are on the BAS. Fuel tax credits, FBT and wine or luxury car tax are not.",
              status: "missing" as const,
            }]
          : []),
      ],
    },
    {
      title: "Payroll",
      rows: [
        {
          name: "Payroll settings",
          what: nz
            ? "The employer's IRD number and size (how soon each payday is filed), the accounts pay runs post to, each employee's pay frequency, pay items, leave and public holidays."
            : country.id === "us"
              ? "The employer's state and unemployment rate, each employee's W-4, pay frequency and local income tax rate, or a payroll service's register."
              : "The accounts pay runs post to, each employee's pay frequency, pay items and leave.",
          where: country.id === "au"
            ? [{ page: "aupayroll", label: "Payroll", module: "aupayroll" }]
            : country.id === "us"
              ? [{ page: "uspayroll", label: "Payroll", module: "uspayroll" }]
              : [{ page: "payroll", label: "Payroll", module: "payroll" }],
        },
      ],
    },
    {
      title: "Other",
      rows: [
        { name: "Expense claims", what: "Claims brought in from another system are kept; making new ones, with their own users and mileage rates, is not offered.", status: "missing" },
        { name: "Link to another system", what: "A web address for each contact in another system, such as a CRM, with {name} where the contact's name goes. Each contact then has an Open elsewhere link.", status: "here" },
        { name: "Staff cost rates", what: "Time is kept and invoiced at a rate; what an hour costs is not kept.", status: "missing" },
      ],
    },
  ];
}

function settingSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** Every active setting on the Settings page, for the top-left Ctrl+K search. */
export function settingsItems(): { id: string; name: string; group: string; what: string }[] {
  const out: { id: string; name: string; group: string; what: string }[] = [];
  for (const group of groups()) {
    for (const row of group.rows) {
      if (row.status === "missing") continue;
      out.push({ id: settingSlug(row.name), name: row.name, group: group.title, what: row.what });
    }
  }
  return out;
}

let settingsQuery = "";

/** Open Settings and jump straight to one setting row by its slug id. */
export function openSetting(id: string): void {
  settingsQuery = "";
  showPage("settings");
  setTimeout(() => {
    const row = document.querySelector<HTMLElement>(`#settings-body [data-setting-id="${id}"]`);
    if (row === null) return;
    row.scrollIntoView({ block: "center" });
    row.classList.add("row-found");
    setTimeout(() => row.classList.remove("row-found"), 2500);
  }, 150);
}

function rowFor(row: Row, groupTitle: string): HTMLElement {
  const item = document.createElement("div");
  item.className = "settings-row";
  item.dataset["settingId"] = settingSlug(row.name);
  item.dataset["settingSearch"] = `${groupTitle} ${row.name} ${row.what}`.toLowerCase();
  const text = document.createElement("div");
  const name = document.createElement("strong");
  name.textContent = row.name;
  const what = document.createElement("p");
  what.className = "settings-what";
  what.textContent = row.what;
  text.append(name, what);
  item.append(text);
  const go = document.createElement("div");
  go.className = "settings-go";
  if (row.status === "missing") {
    const chip = document.createElement("span");
    chip.className = "settings-chip";
    chip.textContent = "Not in OsaBooks yet";
    go.append(chip);
  }
  for (const where of row.where ?? []) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "small";
    button.textContent = where.label;
    if (where.module !== undefined && !moduleOn(where.module)) button.title = `Turns on with the ${where.label} module.`;
    button.addEventListener("click", () => showPage(where.page));
    go.append(button);
  }
  item.append(go);
  return item;
}

/** The settings set on this page: due dates, and the reports' basis. */
function hereControls(name: string): HTMLElement | null {
  const settings = bookSettings();
  if (name === "Default due dates") {
    const box = document.createElement("div");
    box.className = "settings-controls";
    for (const [key, label] of [["invoiceDueDays", "Invoices due"], ["billDueDays", "Bills due"]] as const) {
      const wrap = document.createElement("label");
      wrap.textContent = `${label} `;
      const days = document.createElement("input");
      days.type = "number";
      days.min = "0";
      days.max = "365";
      days.className = "payroll-tiny-input";
      // Invoices fall due a week after their date unless the books say otherwise.
      days.placeholder = key === "invoiceDueDays" ? String(DEFAULT_INVOICE_DUE_DAYS) : "—";
      days.value = settings[key] === undefined ? "" : String(settings[key]);
      days.addEventListener("change", () => {
        const n = days.value.trim() === "" ? undefined : Math.max(0, Math.min(365, Math.round(Number(days.value))));
        const next: BookSettings = { ...bookSettings() };
        if (n === undefined || Number.isNaN(n)) delete next[key];
        else next[key] = n;
        const unset = key === "invoiceDueDays" ? `${label} ${DEFAULT_INVOICE_DUE_DAYS} days after the date (the default)` : `${label}: no default`;
        void saveSettings(next, n === undefined ? unset : `${label} ${n} days after the date`);
      });
      wrap.append(days, " days after the date");
      box.append(wrap);
    }
    const quote = document.createElement("label");
    quote.textContent = "Quotes valid for ";
    const quoteDays = document.createElement("input");
    quoteDays.type = "number";
    quoteDays.min = "0";
    quoteDays.max = "365";
    quoteDays.className = "payroll-tiny-input";
    quoteDays.placeholder = "—";
    quoteDays.value = settings.quoteDays === undefined ? "" : String(settings.quoteDays);
    quoteDays.addEventListener("change", () => {
      const n = quoteDays.value.trim() === "" ? undefined : Math.max(0, Math.min(365, Math.round(Number(quoteDays.value))));
      const next: BookSettings = { ...bookSettings() };
      if (n === undefined || Number.isNaN(n)) delete next.quoteDays;
      else next.quoteDays = n;
      void saveSettings(next, n === undefined ? "Quotes: no valid-until date" : `Quotes valid for ${n} days`);
    });
    quote.append(quoteDays, " days");
    box.append(quote);
    box.append(note(`Left empty, a new invoice falls due ${DEFAULT_INVOICE_DUE_DAYS} days after its date, and a new bill has no due date until you give it one.`));
    return box;
  }
  if (name === "Numbering") {
    const box = document.createElement("div");
    box.className = "settings-controls";
    for (const [prefixKey, nextKey, label, usual] of [
      ["invoicePrefix", "invoiceNext", "Invoices", "INV-"],
      ["billPrefix", "billNext", "Bills", "BILL-"],
    ] as const) {
      const wrap = document.createElement("label");
      wrap.textContent = `${label} `;
      const prefix = document.createElement("input");
      prefix.type = "text";
      prefix.className = "payroll-tiny-input";
      prefix.placeholder = usual;
      prefix.maxLength = 12;
      prefix.value = settings[prefixKey] ?? "";
      prefix.setAttribute("aria-label", `${label}: prefix`);
      const next = document.createElement("input");
      next.type = "number";
      next.min = "1";
      next.className = "payroll-tiny-input";
      next.placeholder = "next";
      next.value = settings[nextKey] === undefined ? "" : String(settings[nextKey]);
      next.setAttribute("aria-label", `${label}: next number`);
      const keep = (): void => {
        const text = prefix.value.trim();
        if (text !== "" && !/^[A-Za-z-]+$/.test(text)) {
          prefix.setCustomValidity("Letters and dashes only, as in INV-");
          prefix.reportValidity();
          return;
        }
        prefix.setCustomValidity("");
        const n = next.value.trim() === "" ? undefined : Math.max(1, Math.round(Number(next.value)));
        const updated: BookSettings = { ...bookSettings() };
        if (text === "") delete updated[prefixKey];
        else updated[prefixKey] = text;
        if (n === undefined || Number.isNaN(n)) delete updated[nextKey];
        else updated[nextKey] = n;
        void saveSettings(updated, `${label} numbered ${text || usual}${n === undefined ? "" : ` from ${n}`}`);
      };
      prefix.addEventListener("change", keep);
      next.addEventListener("change", keep);
      wrap.append(prefix, " starting at ", next);
      box.append(wrap);
    }
    box.append(note("A number already used is never given again: the next is after the highest of the series, or the number set here if that is higher."));
    return box;
  }
  if (name === "Reminders") return remindersPanel();
  if (name === "Lock dates") {
    const box = document.createElement("div");
    box.id = "settings-locks";
    box.className = "setup-locks";
    return box;
  }
  if (name === "Number pad") {
    return numberPadSettings();
  }
  if (name === "Online payments") {
    return stripeSettings();
  }
  if (name === "Logo and invoice look") {
    const box = document.createElement("div");
    box.className = "settings-controls";
    box.style.flexDirection = "column";
    box.style.alignItems = "flex-start";
    box.style.gap = "0.75rem";

    // Business logo upload / preview / change / remove.
    const entities = (state.ledger.entities ?? emptyEntityModel()).entities;
    const defaultEntity = entities.find((e) => e.kind !== "personal") ?? entities[0];
    const entity = defaultEntity !== undefined
      ? (entities.find((e) => e.id === selectedLogoEntityId) ?? defaultEntity)
      : undefined;
    const chosenId = entity?.id ?? "ent-1";

    const logoSection = document.createElement("div");
    logoSection.style.display = "flex";
    logoSection.style.flexDirection = "column";
    logoSection.style.gap = "0.4rem";

    if (entities.length > 1) {
      const pickLabel = document.createElement("label");
      pickLabel.textContent = "Logo for ";
      const pick = document.createElement("select");
      for (const e of entities) {
        const opt = document.createElement("option");
        opt.value = e.id;
        opt.textContent = e.name;
        opt.selected = e.id === chosenId;
        pick.append(opt);
      }
      pick.addEventListener("change", () => {
        selectedLogoEntityId = pick.value;
        redraw("settings");
      });
      pickLabel.append(pick);
      logoSection.append(pickLabel);
    }

    const logoPick = document.createElement("input");
    logoPick.type = "file";
    logoPick.accept = "image/png,image/jpeg,image/webp,image/gif";
    logoPick.hidden = true;
    const logoSay = document.createElement("small");
    logoSay.className = "hint";
    logoSay.textContent = "PNG, JPEG, WebP or GIF, up to 1 MB.";

    const saveLogo = (value: string | null): void => {
      const live = state.ledger.entities ?? emptyEntityModel();
      const nextEntities = live.entities.some((e) => e.id === chosenId)
        ? live.entities.map((e) => {
            if (e.id !== chosenId) return e;
            const { logo: _drop, ...rest } = e;
            return value === null ? rest : { ...rest, logo: value };
          })
        : value === null
          ? live.entities
          : [...live.entities, { id: chosenId, name: DEFAULT_ENTITY_NAME, kind: "business" as const, logo: value }];
      void saveEntities({ ...live, entities: nextEntities }).then(() => redraw("settings"));
    };

    logoPick.addEventListener("change", () => {
      const file = logoPick.files?.[0];
      if (file === undefined) return;
      if (file.size > LOGO_MAX_BYTES) {
        logoSay.textContent = "That image is over 1 MB. Choose a smaller one.";
        logoPick.value = "";
        return;
      }
      const reader = new FileReader();
      reader.addEventListener("load", () => {
        const clean = cleanLogo(typeof reader.result === "string" ? reader.result : "");
        if (clean === null) {
          logoSay.textContent = "That file is not a PNG, JPEG, WebP or GIF image.";
          return;
        }
        saveLogo(clean);
      });
      reader.readAsDataURL(file);
    });

    const validLogo = entity?.logo !== undefined ? cleanLogo(entity.logo) : null;
    const btnRow = document.createElement("div");
    btnRow.style.display = "flex";
    btnRow.style.gap = "0.5rem";
    btnRow.style.alignItems = "center";

    if (validLogo !== null) {
      const preview = document.createElement("img");
      preview.src = validLogo;
      preview.alt = `${entity?.name ?? "Business"} logo`;
      preview.style.maxHeight = "3.5rem";
      preview.style.maxWidth = "12rem";
      preview.style.width = "auto";
      preview.style.height = "auto";
      preview.style.objectFit = "contain";
      preview.style.alignSelf = "flex-start";
      preview.style.display = "block";
      const change = document.createElement("button");
      change.type = "button";
      change.className = "small";
      change.textContent = "Change logo";
      change.addEventListener("click", () => logoPick.click());
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "small";
      remove.textContent = "Remove logo";
      remove.addEventListener("click", () => saveLogo(null));
      btnRow.append(change, remove, logoPick);
      logoSection.append(preview, btnRow, logoSay);
    } else {
      const upload = document.createElement("button");
      upload.type = "button";
      upload.className = "small";
      upload.textContent = "Upload business logo";
      upload.addEventListener("click", () => logoPick.click());
      btnRow.append(upload, logoPick);
      logoSection.append(btnRow, logoSay);
    }
    box.append(logoSection);

    const colourRow = document.createElement("div");
    colourRow.style.display = "flex";
    colourRow.style.gap = "0.5rem";
    colourRow.style.alignItems = "center";
    const wrap = document.createElement("label");
    wrap.textContent = "Colour of headings and rules ";
    const colour = document.createElement("input");
    colour.type = "color";
    colour.value = settings.documentAccent ?? "#1f4e79";
    colour.addEventListener("change", () => {
      const updated: BookSettings = { ...bookSettings() };
      if (colour.value.toLowerCase() === "#1f4e79") delete updated.documentAccent;
      else updated.documentAccent = colour.value;
      void saveSettings(updated, `Documents in ${colour.value}`);
    });
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "small";
    reset.textContent = "The usual blue";
    reset.hidden = settings.documentAccent === undefined;
    reset.addEventListener("click", () => {
      const updated: BookSettings = { ...bookSettings() };
      delete updated.documentAccent;
      void saveSettings(updated, "Documents in the usual blue");
    });
    wrap.append(colour);
    colourRow.append(wrap, reset);
    box.append(colourRow);
    return box;
  }
  if (name === "Time zone") {
    const box = document.createElement("div");
    box.className = "settings-controls";
    const id = booksCountry().id;
    const usual = countryTimeZone(id);
    const pick = document.createElement("select");
    pick.setAttribute("aria-label", "Time zone");
    const first = document.createElement("option");
    first.value = "";
    first.textContent = usual === undefined ? "This computer's" : `${usual.replace(/_/g, " ")} (the country's)`;
    pick.append(first);
    for (const zone of countryTimeZones(id).filter((z) => z !== usual)) {
      const option = document.createElement("option");
      option.value = zone;
      option.textContent = zone.replace(/_/g, " ");
      pick.append(option);
    }
    pick.value = settings.timeZone ?? "";
    pick.addEventListener("change", () => {
      const updated: BookSettings = { ...bookSettings() };
      if (pick.value === "") delete updated.timeZone;
      else updated.timeZone = pick.value;
      void saveSettings(updated, `Time zone: ${pick.value === "" ? first.textContent : pick.value}`);
    });
    box.append(pick);
    return box;
  }
  if (name === "Fixed asset types") {
    const box = document.createElement("div");
    box.className = "settings-controls settings-stack";
    // The register's own types, and the chart's fixed asset accounts that no
    // register type already posts to: "Motor Vehicle" on the register and
    // "Motor Vehicle >1K" in the chart are one kind of asset, not two.
    const registerTypes = [...new Set((state.ledger.assets ?? []).map((a) => a.type.trim()).filter((t) => t !== ""))];
    const covered = new Set(registerTypes.map((t) => assetTypeAccounts(t).cost?.code).filter((c): c is string => c !== undefined));
    const types = [
      ...new Set([
        ...registerTypes,
        ...state.chart
          .filter((a) => /fixed asset/i.test(a.type) && a.detailType !== "accumulated_depreciation" && !/accumulated/i.test(a.name) && !covered.has(a.code))
          .map((a) => a.name.trim()),
      ]),
    ].filter((t) => t !== "").sort((a, b) => a.localeCompare(b));
    const expenses = state.chart
      .filter((a) => isOperatingExpenseType(a.type) && a.code.trim() !== "")
      .sort((a, b) => Number(b.detailType === "depreciation_expense" || /depreciation/i.test(b.name)) - Number(a.detailType === "depreciation_expense" || /depreciation/i.test(a.name)) || a.code.localeCompare(b.code));
    if (types.length === 0) {
      box.append(note("No asset types yet: they come from the fixed asset accounts in the chart."));
      return box;
    }
    for (const type of types) {
      const wrap = document.createElement("label");
      wrap.textContent = `${type} `;
      const pick = document.createElement("select");
      const usual = document.createElement("option");
      usual.value = "";
      usual.textContent = "The entity's Depreciation account";
      pick.append(usual);
      // The asset's own entity only, depreciation accounts first: every
      // expense in every entity was offered, salaries and income tax among them.
      const model = state.ledger.entities ?? emptyEntityModel();
      const owner = assetTypeAccounts(type).entityId;
      const chosenCode = settings.assetExpense?.[type] ?? "";
      const offered = expenses.filter((a) => {
        if (a.code === chosenCode) return true;
        const whose = model.accounts[accountEntityKey(a)];
        return owner === undefined || whose === undefined || whose === owner;
      });
      const groupsOf: [string, Account[]][] = [
        ["Depreciation accounts", offered.filter((a) => a.detailType === "depreciation_expense" || /depreciation/i.test(a.name))],
        ["Other expense accounts", offered.filter((a) => a.detailType !== "depreciation_expense" && !/depreciation/i.test(a.name))],
      ];
      for (const [label, list] of groupsOf) {
        if (list.length === 0) continue;
        const group = document.createElement("optgroup");
        group.label = label;
        for (const a of list) {
          const option = document.createElement("option");
          option.value = a.code;
          option.textContent = `${a.code} ${a.name}`;
          group.append(option);
        }
        pick.append(group);
      }
      pick.value = settings.assetExpense?.[type] ?? "";
      pick.addEventListener("change", () => {
        const chosen = { ...(bookSettings().assetExpense ?? {}) };
        if (pick.value === "") delete chosen[type];
        else chosen[type] = pick.value;
        const updated: BookSettings = { ...bookSettings(), assetExpense: chosen };
        if (Object.keys(chosen).length === 0) delete updated.assetExpense;
        void saveSettings(updated, `${type}: depreciation to ${pick.value === "" ? "the entity's Depreciation account" : pick.value}`);
      });
      wrap.append(pick);
      box.append(wrap);
    }
    return box;
  }
  if (name === "Link to another system") {
    const box = document.createElement("div");
    box.className = "settings-controls";
    const link = document.createElement("input");
    link.type = "url";
    link.placeholder = "https://crm.example.com/search?q={name}";
    link.size = 44;
    link.value = settings.contactLink ?? "";
    link.addEventListener("change", () => {
      const text = link.value.trim();
      if (text !== "" && !/^https:\/\//.test(text)) {
        link.setCustomValidity("A web address starting https://");
        link.reportValidity();
        return;
      }
      link.setCustomValidity("");
      const updated: BookSettings = { ...bookSettings() };
      if (text === "") delete updated.contactLink;
      else updated.contactLink = text;
      void saveSettings(updated, text === "" ? "No link for contacts" : "Contacts link to another system");
    });
    box.append(link);
    return box;
  }
  if (name === "Display") {
    const box = document.createElement("div");
    box.className = "settings-controls";
    for (const [key, label] of [
      ["hideCodes", "Leave account codes off"],
      ["wholeUnits", "Round to whole amounts"],
      ["showEmpty", "List accounts with nothing in them"],
    ] as const) {
      const wrap = document.createElement("label");
      wrap.className = "checkbox";
      const tick = document.createElement("input");
      tick.type = "checkbox";
      tick.checked = settings[key] === true;
      tick.addEventListener("change", () => {
        const updated: BookSettings = { ...bookSettings() };
        if (tick.checked) updated[key] = true;
        else delete updated[key];
        void saveSettings(updated, `${label}: ${tick.checked ? "on" : "off"}`);
      });
      wrap.append(tick, ` ${label}`);
      box.append(wrap);
    }
    return box;
  }
  if (name === "Reports' basis") {
    const box = document.createElement("div");
    box.className = "settings-controls";
    const pick = document.createElement("select");
    pick.setAttribute("aria-label", "Reports' basis");
    for (const [value, label] of [["posted", "Accrual (our postings)"], ["cash", "Cash (bank data)"]] as const) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      option.selected = (settings.reportBasis ?? "posted") === value;
      pick.append(option);
    }
    pick.addEventListener("change", () => {
      const basis = pick.value === "cash" ? "cash" : "posted";
      void saveSettings({ ...bookSettings(), reportBasis: basis }, `Reports open on the ${basis === "cash" ? "cash" : "accrual"} basis`);
      applyReportDefaults();
    });
    box.append(pick);
    return box;
  }
  return null;
}

export function renderSettings(): void {
  const body = $("settings-body");
  body.textContent = "";

  // Helpful banner pointing users to Modules for showing/hiding features and pages.
  const modulesBanner = document.createElement("div");
  modulesBanner.className = "modules-box";
  modulesBanner.style.display = "flex";
  modulesBanner.style.alignItems = "center";
  modulesBanner.style.justifyContent = "space-between";
  modulesBanner.style.gap = "0.75rem";
  modulesBanner.style.flexWrap = "wrap";
  modulesBanner.style.marginBottom = "1rem";
  modulesBanner.style.padding = "0.65rem 0.9rem";
  const bannerText = document.createElement("span");
  bannerText.textContent = "To show or hide features and pages in the menu, see ";
  const bannerLink = document.createElement("button");
  bannerLink.type = "button";
  bannerLink.className = "link-button";
  bannerLink.style.fontWeight = "600";
  bannerLink.textContent = "Modules";
  bannerLink.addEventListener("click", () => showPage("apps"));
  bannerText.append(bannerLink, ".");
  modulesBanner.append(bannerText);
  body.append(modulesBanner);

  // Search box at the top of Settings to filter settings options live without
  // redrawing the DOM or losing focus while typing.
  const searchBar = document.createElement("div");
  searchBar.className = "settings-search";
  searchBar.style.marginBottom = "1rem";
  const searchInput = document.createElement("input");
  searchInput.id = "settings-search";
  searchInput.type = "search";
  searchInput.placeholder = "Search settings…";
  searchInput.setAttribute("aria-label", "Search settings");
  searchInput.value = settingsQuery;
  searchInput.style.width = "min(26rem, 100%)";
  searchBar.append(searchInput);
  body.append(searchBar);

  const emptyNote = note("");
  emptyNote.hidden = true;
  body.append(emptyNote);

  // What OsaBooks does not offer yet, under its own heading at the end, so it
  // is not read as settings that do nothing.
  const missing = groups().flatMap((group) => group.rows.filter((row) => row.status === "missing"));
  const shownGroups = groups()
    .map((group) => ({ ...group, rows: group.rows.filter((row) => row.status !== "missing") }))
    .filter((group) => group.rows.length > 0);
  if (missing.length > 0) shownGroups.push({ title: "Not offered yet", rows: missing });
  const sections: { section: HTMLElement; items: HTMLElement[] }[] = [];
  for (const group of shownGroups) {
    const section = document.createElement("section");
    section.className = "modules-box settings-group";
    const heading = document.createElement("h3");
    heading.textContent = group.title;
    section.append(heading);
    const items: HTMLElement[] = [];
    for (const row of group.rows) {
      const item = rowFor(row, group.title);
      const controls = row.status === "here" ? hereControls(row.name) : null;
      if (controls !== null) item.querySelector("div")?.append(controls);
      section.append(item);
      items.push(item);
    }
    body.append(section);
    sections.push({ section, items });
  }

  const applyFilter = (): void => {
    settingsQuery = searchInput.value;
    const words = settingsQuery.trim().toLowerCase().split(/\s+/).filter((w) => w !== "");
    let matched = 0;
    for (const { section, items } of sections) {
      let visibleInSection = 0;
      for (const item of items) {
        const hay = item.dataset["settingSearch"] ?? "";
        const show = words.length === 0 || words.every((w) => hay.includes(w));
        item.hidden = !show;
        if (show) visibleInSection += 1;
      }
      section.hidden = visibleInSection === 0;
      matched += visibleInSection;
    }
    emptyNote.hidden = matched > 0 || words.length === 0;
    if (!emptyNote.hidden) emptyNote.textContent = `No settings match "${settingsQuery.trim()}".`;
  };
  searchInput.addEventListener("input", applyFilter);
  if (settingsQuery.trim() !== "") applyFilter();

  // Drawn into its place once it is on the page.
  renderLockDates();
}
