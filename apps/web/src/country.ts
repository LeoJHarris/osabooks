import { NO_SALES_TAX, jurisdictionOf, minorUnits, salesTaxFraction, setBooksCurrency, setBooksDayFirst, setBooksTimeZone, setGstControlCode, setSalesTaxFraction } from "@nzosa/core";
import type { Jurisdiction } from "@nzosa/core";
import { state } from "./state.js";
import { addCountryReports } from "./daily/country-reports.js";
import { flagIcon } from "./flags.js";

/**
 * The country these books are kept in, for anything on screen that depends on
 * it. Books with no country set are New Zealand's (core's `jurisdictionOf`).
 */
export function booksCountry(): Jurisdiction {
  return jurisdictionOf(state.ledger.jurisdiction);
}

/**
 * Set what the books' country decides for the whole app, as they open: the
 * rate of GST (15% in New Zealand, 10% in Australia, none in the United
 * States). Called again whenever the country is changed.
 */
export function applyCountry(): void {
  const country = applyCountryRules();
  // Books of another country opened in the same page (a demo visitor
  // switching books) kept the first books' country reports: the NZ bakery
  // offered the US forms and none of its own (6 Dec 2026). The picker starts
  // again from the reports every country has.
  resetReportPicker();
  // The country's own reports, and its date order for bank files (12/03 is
  // 12 March in New Zealand and 3 December in the United States).
  addCountryReports(country.id);
  if (country.id !== "nz") dropNewZealandReports();
  const dayFirst = document.getElementById("day-first");
  if (dayFirst instanceof HTMLInputElement) dayFirst.checked = country.dayFirst;
  // The page's own words for the tax, in a country that does not call it GST.
  for (const el of document.querySelectorAll<HTMLElement>("[data-say-tax]")) {
    el.dataset["sayTaxNz"] ??= el.textContent ?? "";
    el.textContent = sayTax(el.dataset["sayTaxNz"]);
  }
  // The books' flag in the header, beside Donate a coffee.
  const flag = document.getElementById("books-flag");
  if (flag !== null) flag.replaceChildren(flagIcon(country.id, `Books kept in ${country.name}`));
}

/** What the country decides with no page to draw on: the rate of GST. */
export function applyCountryRules(): Jurisdiction {
  const country = booksCountry();
  // English, as written for the books' country: dates and words read the
  // way people there say them.
  if (typeof document !== "undefined") document.documentElement.lang = `en-${country.id.toUpperCase()}`;
  const tax = country.salesTax;
  setSalesTaxFraction(tax === null ? NO_SALES_TAX : tax.fraction);
  setBooksDayFirst(country.dayFirst);
  // The GST or VAT control account's code: Korea's chart keeps VAT payable
  // at 255, and its 820 is Repairs, which took the VAT on every sale.
  setGstControlCode(country.id === "kr" ? "255" : "820");
  // Amounts written with no currency named are in the books' own: won with
  // no decimals. Reconcile, the invoice editor and several reports showed
  // 5500000.00 in Korean books.
  setBooksCurrency(country.currency);
  // Today where the books are kept: the zone chosen on Settings, or the
  // country's own where it has only one.
  setBooksTimeZone(state.ledger.settings?.timeZone ?? countryTimeZone(country.id));
  return country;
}

/** The one time zone a country keeps, where it keeps one; undefined for the computer's. */
export function countryTimeZone(id: string): string | undefined {
  return id === "nz" ? "Pacific/Auckland" : id === "kr" ? "Asia/Seoul" : undefined;
}

/** The time zones offered for a country's books: the main ones it has. */
export function countryTimeZones(id: string): string[] {
  if (id === "nz") return ["Pacific/Auckland", "Pacific/Chatham"];
  if (id === "kr") return ["Asia/Seoul"];
  if (id === "au") return ["Australia/Sydney", "Australia/Melbourne", "Australia/Brisbane", "Australia/Adelaide", "Australia/Darwin", "Australia/Perth", "Australia/Hobart"];
  if (id === "us") return ["America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles", "America/Anchorage", "Pacific/Honolulu"];
  return [];
}

/** Whether these books are kept where there is no national sales tax, so no GST to show or choose. */
export function noSalesTax(): boolean {
  return salesTaxFraction().num === 0;
}

/** The standard rate of GST as a percentage: 15 in New Zealand, 10 in Australia, 0 where there is none. */
export function gstPercent(): number {
  const tax = booksCountry().salesTax;
  return tax === null ? 0 : Math.round(tax.rate * 100);
}

/**
 * A GST treatment's name as these books' country would say it. The names are
 * Xero New Zealand's ("15% GST on Income") and stay the stored key; only the
 * words on screen change, so Australian books read 10%.
 */
export function taxTypeLabel(name: string): string {
  const id = booksCountry().id;
  if (id === "nz") return name;
  // Australia's own words for the same treatments.
  if (id === "au") {
    if (/^zero.?rated/i.test(name)) return "GST-free";
    if (/exempt/i.test(name)) return "Input taxed";
  }
  if (noSalesTax() && /^no gst$/i.test(name.trim())) return "No tax";
  return sayTax(name.replace(/\b15%/, `${gstPercent()}%`));
}

/**
 * The name of the tax on sales where these books are kept: GST in New
 * Zealand and Australia, VAT in Korea, sales tax in the United States.
 */
export function taxWord(): string {
  const id = booksCountry().id;
  if (id === "nz" || id === "au") return "GST";
  return booksCountry().salesTax?.name ?? "sales tax";
}

/**
 * Words written for New Zealand, with "GST" said as these books' country
 * says it. New Zealand's and Australia's come back unchanged.
 */
export function sayTax(text: string): string {
  const word = taxWord();
  if (word === "GST") return text;
  const said = text
    .replace(/\bNo GST\b/g, word === "VAT" ? "No VAT" : "No tax")
    .replace(/\bGST registered\b/g, `registered for ${word}`)
    .replace(/\bGST\b/g, word);
  // "GST paid is part of the cost" starts a sentence; "sales tax paid" must too.
  return /^[A-Z]/.test(text) ? said.charAt(0).toUpperCase() + said.slice(1) : said;
}

/**
 * What an invoice or bill document needs to know of the country: no tax
 * column where there is no sales tax, and dates written the way its readers
 * write them. Nothing for New Zealand, whose document is the default.
 */
export function documentOptions(): {
  noTax?: boolean;
  dateStyle?: "dmy" | "mdy" | "ymd";
  lang?: string;
  taxIdLabel?: string;
  accent?: string;
} {
  const country = booksCountry();
  // The colour chosen on Settings, for headings and rules.
  const accent = state.ledger.settings?.documentAccent;
  const coloured = accent === undefined ? {} : { accent };
  if (country.id === "nz") return coloured;
  return {
    ...coloured,
    ...(noSalesTax() ? { noTax: true } : {}),
    dateStyle: country.id === "us" ? "mdy" : country.id === "kr" ? "ymd" : "dmy",
    lang: country.locale,
    // An Australian tax invoice carries the supplier's ABN.
    ...(country.id === "au" ? { taxIdLabel: "ABN" } : {}),
  };
}

/**
 * The invoice details asked for on each entity, as its country has them: the
 * tax number's name (none where there is no sales tax), and examples of an
 * address and of where to be paid.
 */
export function invoiceDetailWords(): { taxId: string | null; taxIdExample: string; address: string; payTo: string; note: string } {
  switch (booksCountry().id) {
    case "au":
      return {
        taxId: "ABN",
        taxIdExample: "51 824 753 556",
        address: "12 Example Street, Surry Hills NSW 2010",
        payTo: "BSB 062-000, account 1234 5678",
        note: "Tax invoices must show your ABN.",
      };
    case "us":
      return { taxId: null, taxIdExample: "", address: "12 Example Street, Springfield, IL 62701", payTo: "Routing 021000021, account 123456789", note: "" };
    case "nz":
      return {
        taxId: "GST number",
        taxIdExample: "123-456-789",
        address: "12 Example Street, Nelson 7010",
        payTo: "02-1234-0567890-000",
        note: "Invoices over $200 must show the GST number.",
      };
    default:
      return noSalesTax()
        ? { taxId: null, taxIdExample: "", address: "12 Example Street", payTo: "Bank and account number", note: "" }
        : { taxId: "Tax number", taxIdExample: "", address: "12 Example Street", payTo: "Bank and account number", note: "" };
  }
}

/** How numbers and dates are written: "en-NZ" for New Zealand. */
export function booksLocale(): string {
  return booksCountry().locale;
}

/** The currency an amount is in when nothing says otherwise: "NZD" for New Zealand. */
export function booksCurrency(): string {
  return booksCountry().currency;
}

/**
 * How many decimals money is shown with: 2 for New Zealand dollars, none for
 * won. Amounts are held in hundredths whatever the currency, so this is how
 * they are shown, never how they are stored.
 */
export function moneyPlaces(): number {
  return Math.min(2, minorUnits(booksCurrency()));
}

/**
 * An amount in hundredths as the books show money: "1,234.50", "-12.00".
 *
 * Never "-0.00". A negated zero (an owed figure of nothing, turned round) and
 * a small negative that rounds to nothing at the places shown both printed
 * with a minus sign, which reads as a figure that is there.
 */
export function booksMoney(cents: number): string {
  const places = moneyPlaces();
  const value = cents / 100;
  const shown = Math.round(Math.abs(value) * 10 ** places) === 0 ? 0 : value;
  return shown.toLocaleString(booksLocale(), { minimumFractionDigits: places, maximumFractionDigits: places });
}

/** An amount as reports show it, a negative in brackets: "1,234.50", "(12.00)". */
export function reportMoney(cents: number): string {
  const text = booksMoney(Math.abs(cents));
  return cents < 0 && text !== booksMoney(0) ? `(${text})` : text;
}

/**
 * An amount with the books' currency sign, for sentences and cards: "$1,234.50",
 * "-$12.00", "₩5,000". The sign is the currency's own, not always a dollar.
 */
export function signedMoney(cents: number): string {
  const text = booksMoney(Math.abs(cents));
  let symbol = "$";
  try {
    symbol =
      new Intl.NumberFormat(booksLocale(), { style: "currency", currency: booksCurrency(), currencyDisplay: "narrowSymbol" })
        .formatToParts(0)
        .find((part) => part.type === "currency")?.value ?? "$";
  } catch {
    // An unknown currency code: the dollar sign, as before.
  }
  return `${cents < 0 && text !== booksMoney(0) ? "-" : ""}${symbol}${text}`;
}

/**
 * New Zealand's returns out of the report list for books kept anywhere else.
 * Hiding them is not enough -- a hidden option is still in the list, and some
 * browsers have shown hidden options -- and they can never apply to these
 * books, so they are removed. New Zealand books never get here.
 */
/** The report picker as the page built it, before any books' country changed it. */
let pristinePicker: Node[] | null = null;
function resetReportPicker(): void {
  const select = document.getElementById("report-kind");
  if (!(select instanceof HTMLSelectElement)) return;
  if (pristinePicker === null) {
    pristinePicker = [...select.childNodes].map((node) => node.cloneNode(true));
    return;
  }
  const chosen = select.value;
  select.replaceChildren(...pristinePicker.map((node) => node.cloneNode(true)));
  // Kept where the books just opened still have that report.
  if ([...select.options].some((o) => o.value === chosen)) select.value = chosen;
}

const NEW_ZEALAND_REPORTS = ["gstreturn", "ir10", "rentals", "yearend", "ir3", "owner", "shareholders"];
function dropNewZealandReports(): void {
  const select = document.getElementById("report-kind");
  if (select === null) return;
  for (const value of NEW_ZEALAND_REPORTS) select.querySelector(`option[value="${value}"]`)?.remove();
  for (const group of select.querySelectorAll("optgroup")) if (group.children.length === 0) group.remove();
}
