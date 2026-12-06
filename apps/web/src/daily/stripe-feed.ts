import { addTransactions } from "./bank-import.js";
import { autoLinkBankRows, setLedgerAccount } from "./entities.js";
import { stripeFeedsPossible } from "./stripe-ui.js";
import { state } from "../state.js";
import { callFunction } from "../cloud.js";
import { askOnPage, note } from "../ui.js";
import { chosenStartDate } from "../migrate/onboarding-state.js";
import { booksCountry, booksCurrency, booksLocale, countryTimeZone } from "../country.js";
import { bookSettings } from "../book-settings.js";
import { backendKind, booksReadOnly, openCloudBookId, save as saveLedger } from "../store.js";
import type { BookSettings } from "../store.js";
import { record } from "../books.js";
import { canonicalType, fromStripe, onOrAfter, stripePayoutDeposits } from "@nzosa/core";
import type { IsoDate, StripeBalanceRow } from "@nzosa/core";

/**
 * Stripe accounts as accounts of their own, filled from Stripe.
 *
 * A business can have several: one Xero made for invoice payments, another
 * behind a web shop whose sales Xero only ever saw as the payout. Each is
 * connected with a key made in that Stripe account, kept in the server's
 * vault -- or, for books in a folder, by the app's own server on this
 * computer -- and never shown again. Its lines come in as Wise's do -- from the
 * books' start, or a later day chosen -- through the same import as any bank
 * line: each payment gross, Stripe's fee a line of its own, each payout a
 * line that pairs with the bank's deposit as a transfer.
 *
 * A payout reaching the bank from a Stripe account that is not connected is
 * still split as Xero recorded it, from Xero's export (applyPayoutsFromXero).
 */

interface Feed {
  id: string;
  account: string;
  name: string;
  currency: string;
  from: string;
  lastFetch: string;
  key: string;
  live: boolean;
}

/** Whether the keys are on this computer, with the app's own server, rather than online. */
function keptHere(): boolean {
  return backendKind() === "folder";
}

/**
 * Ask the hosted `stripe` function, or for books in a folder the app's own
 * server: the same actions and the same answers either way.
 */
async function call<T>(action: string, extra: Record<string, unknown> = {}): Promise<T> {
  if (!keptHere()) return callFunction<T>("stripe", { action, book: openCloudBookId(), ...extra });
  const response = await fetch("/api/stripe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, ...extra }),
  });
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(body.error ?? `the app said ${response.status}`);
  return body as T;
}

function booksStart(): IsoDate | undefined {
  return (chosenStartDate() ?? state.ledger.openingBalances?.asAt) as IsoDate | undefined;
}

/** The account in these books a Stripe account's lines are on. */
export function stripeFeedAccountId(feed: Pick<Feed, "account" | "currency">): string {
  return `stripe-${feed.currency.toUpperCase()}-${feed.account}`;
}

function feedLabel(feed: Pick<Feed, "name" | "currency">): string {
  return `Stripe ${feed.currency.toUpperCase()}${feed.name ? ` (${feed.name})` : ""}`;
}

function button(label: string, action: () => void, primary = false): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  if (primary) b.className = "primary";
  b.addEventListener("click", action);
  return b;
}

/** Each drawing counted, as Wise's: only the latest draws. */
let drawing = 0;
/** What the last fetch said, per account, kept for the next drawing. */
const lastSaid = new Map<string, string>();

export async function renderStripeFeeds(): Promise<void> {
  const mine = ++drawing;
  const body = document.getElementById("stripe-feed-body");
  if (body === null) return;
  if (!stripeFeedsPossible()) {
    body.textContent = "";
    body.append(note("Stripe accounts need books kept online, or the app running on your own computer, where their keys can be kept."));
    return;
  }
  const answer = await call<{ feeds: Feed[] }>("feeds").catch((error: Error) => error);
  if (mine !== drawing) return;
  body.textContent = "";
  if (answer instanceof Error) {
    body.append(note(answer.message));
    return;
  }
  if (answer.feeds.length > 0) body.append(fetchOnOpenChoice());
  for (const feed of answer.feeds) body.append(feedBlock(feed));
  body.append(connectForm(answer.feeds.length > 0));
}

function feedBlock(feed: Feed): HTMLElement {
  const box = document.createElement("div");
  box.className = "stripe-feed";
  const head = document.createElement("p");
  head.className = "page-hint";
  const strong = document.createElement("strong");
  strong.textContent = feedLabel(feed);
  head.append(
    strong,
    ` · ${feed.account.startsWith("acct_") ? `account …${feed.account.slice(-6)} · ` : ""}key ${feed.key}${feed.live ? "" : " (test mode)"}` +
      (feed.lastFetch ? ` · last fetched ${new Date(feed.lastFetch).toLocaleString(booksLocale())}` : ""),
  );
  box.append(head, chartChoice(feed));
  const said = document.createElement("p");
  said.className = "feed-said";
  said.textContent = lastSaid.get(feed.id) ?? "";

  const own = feed.currency.toUpperCase() === booksCurrency();
  if (!own) box.append(note(`This Stripe account is kept in ${feed.currency}: only ${booksCurrency()} accounts can be brought in for now.`));

  const fromLabel = document.createElement("label");
  fromLabel.className = "field-hint";
  const from = document.createElement("input");
  from.type = "date";
  from.value = feed.from || booksStart() || "";
  from.addEventListener("change", () => {
    void call("feed-set", { feed: feed.id, from: from.value }).catch((error: Error) => {
      said.textContent = error.message;
    });
  });
  fromLabel.append("From ", from, " (the books’ start, or the day this Stripe account became the business’s)");

  const fetchIt = button(
    "Fetch",
    () => void fetchFeed(feed, (from.value || undefined) as IsoDate | undefined, said, fetchIt, false),
    true,
  );
  fetchIt.disabled = !own || booksReadOnly();
  const forget = button("Disconnect", async () => {
    if (!await askOnPage(`Forget the key for ${feedLabel(feed)}? The lines already brought in stay.`)) return;
    void call("feed-forget", { feed: feed.id }).then(() => renderStripeFeeds()).catch((error: Error) => {
      said.textContent = error.message;
    });
  });
  box.append(fromLabel, fetchIt, forget, said);
  return box;
}

function connectForm(another: boolean): HTMLElement {
  const wrap = document.createElement("details");
  wrap.className = "stripe-feed-connect";
  wrap.open = !another;
  const summary = document.createElement("summary");
  summary.textContent = another ? "Connect another Stripe account" : "Connect a Stripe account";
  wrap.append(summary);
  wrap.append(
    note(
      "In that Stripe account: Developers → API keys → Create restricted key, with Read on " +
        "Balance, Balance transaction sources, Charges and Payouts (the rest None). Paste it here. " +
        (keptHere()
          ? "It is kept by this app on this computer, in a file only your user account can read, never shown again, and never put in the books. "
          : "It is kept encrypted in the server's vault, never shown again, and never put in the books. ") +
        "Connect each Stripe account the business has: the one Xero set up for invoices, and any behind a shop.",
    ),
  );
  const input = document.createElement("input");
  input.type = "password";
  input.placeholder = "rk_live_… or sk_live_…";
  input.autocomplete = "off";
  const said = document.createElement("p");
  said.className = "feed-said";
  const connect = button(
    "Connect",
    () => {
      said.textContent = "Checking the key with Stripe…";
      void call<{ id: string; currency: string }>("feed-connect", { key: input.value.trim() })
        .then((connected) => {
          justConnected = String(connected.id ?? "");
          input.value = "";
          void renderStripeFeeds();
        })
        .catch((error: Error) => {
          said.textContent = error.message;
        });
    },
    true,
  );
  wrap.append(input, connect, said);
  return wrap;
}

/** Bring one Stripe account's lines in, from the day chosen but never before the books start. */
async function bringIn(
  feed: Feed,
  fromDay: IsoDate | undefined,
  restore: boolean,
  file: string,
): Promise<{ added: number; skipped: number; otherCurrency: number; more: boolean; start: IsoDate | undefined; splitBefore: number }> {
  const booksFrom = booksStart();
  const start = fromDay !== undefined && (booksFrom === undefined || fromDay > booksFrom) ? fromDay : booksFrom;
  // A day early: Stripe's days are UTC, and New Zealand's start before them.
  const ask = start ? new Date(Date.parse(`${start}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) : "";
  const { rows, more } = await call<{ rows: StripeBalanceRow[]; more: boolean }>("feed-fetch", { feed: feed.id, start: ask });
  const tz = bookSettings().timeZone ?? countryTimeZone(booksCountry().id);
  const read = fromStripe(rows, {
    account: stripeFeedAccountId(feed),
    label: feedLabel(feed),
    currency: feed.currency,
    ...(tz ? { timeZone: tz } : {}),
  });
  const kept = onOrAfter(read.transactions, start);
  const before = state.ledger.transactions.length;
  const result = await addTransactions(kept, { importer: "stripe-api", file, problems: [] }, { restoreRemoved: restore });
  await autoLinkBankRows();
  // Deposits split from Xero's export before this account was connected: now
  // a transfer from it, whose sale is on the Stripe account as well.
  const splits = state.ledger.splits ?? {};
  const splitBefore = [...stripePayoutDeposits(state.ledger.transactions).keys()].filter((id) => splits[id] !== undefined).length;
  return {
    splitBefore,
    added: state.ledger.transactions.length - before,
    skipped: result.skippedAsRemoved,
    otherCurrency: read.otherCurrency,
    more,
    start,
  };
}

async function fetchFeed(
  feed: Feed,
  fromDay: IsoDate | undefined,
  said: HTMLElement,
  fetchButton: HTMLButtonElement,
  restore: boolean,
): Promise<void> {
  fetchButton.disabled = true;
  said.textContent = "Fetching from Stripe…";
  try {
    const { added, skipped, otherCurrency, more, start, splitBefore } = await bringIn(feed, fromDay, restore, feedLabel(feed));
    said.textContent =
      `${added} new line${added === 1 ? "" : "s"} from ${feedLabel(feed)}. Review them on this page, and code them on Reconcile.` +
      (otherCurrency > 0 ? ` ${otherCurrency} in another currency not brought in.` : "") +
      (splitBefore > 0
        ? ` ${splitBefore} bank deposit${splitBefore === 1 ? " is" : "s are"} this account's payouts but ${splitBefore === 1 ? "was" : "were"} split from Xero's export before: on Reconcile, take the split off and accept it as a transfer from Stripe, or the sale counts twice.`
        : "") +
      (more ? " Stripe had more than one fetch can bring: the oldest are not in yet; choose a later From day, or ask for help." : "");
    lastSaid.set(feed.id, said.textContent);
    if (skipped > 0) {
      said.append(
        ` ${skipped} line${skipped === 1 ? " was" : "s were"} not brought in: ` +
          `${skipped === 1 ? "it was" : "they were"} removed from these books earlier. `,
      );
      const back = button("Bring them back", async () => {
        if (!await askOnPage(`Bring back the ${skipped} Stripe line${skipped === 1 ? "" : "s"} removed earlier${start ? `, from ${start} on` : ""}?`)) return;
        void fetchFeed(feed, fromDay, said, fetchButton, true);
      });
      said.append(back);
    }
  } catch (error) {
    said.textContent = (error as Error).message;
  } finally {
    fetchButton.disabled = booksReadOnly();
  }
}

/**
 * New lines from every connected Stripe account as the books open, as Wise's
 * are: on unless turned off on the Stripe section, and only for an account
 * fetched by hand once, from the day chosen. Quiet on failure.
 */
export async function autoFetchFromStripe(): Promise<number> {
  if (!stripeFeedsPossible() || bookSettings().stripeFetchOnOpen === false || booksReadOnly()) return 0;
  try {
    const { feeds } = await call<{ feeds: Feed[] }>("feeds");
    let added = 0;
    for (const feed of feeds) {
      if (feed.currency.toUpperCase() !== booksCurrency()) continue;
      // Not before somebody has fetched it once on purpose, from the day they chose.
      if (feed.lastFetch === "") continue;
      // From a week before the last fetch: what came in then is there already.
      const since = new Date(Date.parse(feed.lastFetch) - 7 * 86_400_000).toISOString().slice(0, 10);
      const from = feed.from !== "" && feed.from > since ? feed.from : since;
      added += (await bringIn(feed, from as IsoDate, false, `${feedLabel(feed)}, on opening`)).added;
    }
    return added;
  } catch (error) {
    lastSaid.set("", (error as Error).message);
    return 0;
  }
}

/** The tick for fetching on opening, kept in the books' settings, as Wise's. */
function fetchOnOpenChoice(): HTMLElement {
  const label = document.createElement("label");
  label.className = "feed-auto";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = bookSettings().stripeFetchOnOpen !== false;
  box.disabled = booksReadOnly();
  box.addEventListener("change", async () => {
    const before = state.ledger.settings ?? {};
    const settings: BookSettings = { ...before };
    // On is the usual, so only "off" is written down.
    if (box.checked) delete settings.stripeFetchOnOpen;
    else settings.stripeFetchOnOpen = false;
    state.ledger = { ...state.ledger, settings };
    state.persistent = await saveLedger(state.ledger);
    await record("settings", box.checked ? "Stripe: fetch when the books open" : "Stripe: do not fetch when the books open", before, settings);
  });
  label.append(box, " Fetch new transactions when OsaBooks opens");
  return label;
}

/**
 * Which bank row on the chart this Stripe account is. Two Stripe accounts of
 * one business carry the same name in Stripe, so a match by name cannot tell
 * them apart; the person can, by what is in each.
 */
function chartChoice(feed: Feed): HTMLElement {
  const id = stripeFeedAccountId(feed);
  const wrap = document.createElement("div");
  wrap.className = "stripe-feed-link";
  const label = document.createElement("label");
  label.className = "field-hint";
  const pick = document.createElement("select");
  const rows = state.chart.filter((a) => canonicalType(a.type) === "bank");
  const none = document.createElement("option");
  none.value = "";
  none.textContent = "Not linked yet";
  pick.append(none);
  for (const [i, row] of rows.entries()) {
    const linked = (row.ledgerAccount ?? "").trim();
    // A row linked to another account is not offered: it is that account.
    if (linked !== "" && linked !== id) continue;
    const option = document.createElement("option");
    option.value = String(i);
    option.textContent = `${row.code ? `${row.code} ` : ""}${row.name}`;
    option.selected = linked === id;
    pick.append(option);
  }
  pick.disabled = booksReadOnly();
  pick.addEventListener("change", async () => {
    const was = rows.find((a) => (a.ledgerAccount ?? "").trim() === id);
    if (was !== undefined) await setLedgerAccount(was, "");
    const row = pick.value === "" ? undefined : rows[Number(pick.value)];
    if (row !== undefined) await setLedgerAccount(row, id);
    void renderStripeFeeds();
  });
  label.append("On your chart: ", pick);
  wrap.append(label);
  // Asked as the account is connected, not found out later: unlinked, its
  // lines are on an account with no name the other system knows, Coding
  // reconciliation cannot compare them, and it reads as a second account
  // beside the chart's own row.
  const linked = rows.some((a) => (a.ledgerAccount ?? "").trim() === id);
  if (!linked && pick.options.length > 1) {
    wrap.classList.add("unlinked");
    wrap.prepend(
      note(
        "Which account on your chart is this Stripe account? Choose it here, before fetching: " +
          "with two Stripe accounts, their names in Stripe are often the same, and only you can say which is which " +
          `(this one is account …${feed.account.slice(-6)}).`,
      ),
    );
    if (feed.id === justConnected) {
      justConnected = "";
      setTimeout(() => {
        wrap.scrollIntoView({ block: "center" });
        pick.focus();
      }, 0);
    }
  }
  return wrap;
}

/** The Stripe account just connected, whose chart row is asked for at once. */
let justConnected = "";
