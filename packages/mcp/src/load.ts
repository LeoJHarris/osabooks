import { codingEngine, knownCodes } from "@nzosa/core";
import type {
  Account,
  BalanceSection,
  CodingEngine,
  EntityModel,
  Invoice,
  LockDates,
  Overrides,
  RuleSet,
  SuggestionDone,
  Transaction,
} from "@nzosa/core";
import type { BookFile, BookSource } from "./source.js";
import type { HeldAttachment, HeldJournal, PostedEntryHeld } from "./ledger-tools.js";

/**
 * A folder of books, read once and kept until a file in it changes.
 *
 * The app writes each part as `{ version, data }`. Only what the tools need is
 * taken, and nothing is written back.
 */
export interface Books {
  name: string;
  transactions: Transaction[];
  invoices: Invoice[];
  entities: EntityModel;
  chart: Account[];
  engine: CodingEngine | null;
  dailyBalances: BalanceSection[];
  /** Every account a line can be coded to, as the books name them: "Motor Vehicle Expenses - 449". */
  labels: string[];
  /** Lines with a split already. */
  split: ReadonlySet<string>;
  locks: LockDates | undefined;
  /** What the app has done with each suggestion, by suggestion key. */
  suggestionsDone: Record<string, SuggestionDone>;
  /** manual journals, attachment records, opening balances and posted entries, read only. */
  manualJournals: HeldJournal[];
  attachments: HeldAttachment[];
  openingBalances: { asAt?: string; accounts?: Record<string, number> } | undefined;
  posted: PostedEntryHeld[];
  /** The posted part as stored, for the core GST return. */
  postedPart: { migratedAt?: string; entries: Record<string, PostedEntryHeld>; reversals: Record<string, string> };
}

type Rules = NonNullable<Parameters<typeof codingEngine>[0]["rules"]>;

export class BookShelf {
  private cached: { stamp: string; books: Books } | undefined;

  constructor(readonly sandbox: BookSource) {}

  get(): Books {
    const stamp = this.sandbox.stamp();
    if (this.cached?.stamp === stamp) return this.cached.books;
    const books = this.read();
    this.cached = { stamp, books };
    return books;
  }

  private part(name: BookFile): unknown {
    const text = this.sandbox.read(name);
    if (text === undefined) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`${name} is not valid JSON: ${(error as Error).message}`);
    }
    const held = (parsed as { data?: unknown } | null)?.data;
    return held ?? parsed;
  }

  private read(): Books {
    const meta = (this.part("ledger.json") ?? {}) as { name?: string };
    const transactions = asArray<Transaction>(this.part("transactions.json"));
    const invoices = asArray<Invoice>(this.part("invoices.json"));
    const decisions = (this.part("decisions.json") ?? {}) as Record<string, unknown>;
    const entities = (this.part("entities.json") ?? { entities: [], accounts: {}, banks: {} }) as EntityModel;
    const chart = asArray<Account>(this.part("chart.json"));
    const rules = rulesFrom(this.part("rules.json"));
    const postedPart = (this.part("posted.json") ?? {}) as { entries?: Record<string, PostedEntryHeld> | PostedEntryHeld[] };
    const postedEntries = Array.isArray(postedPart.entries) ? postedPart.entries : Object.values(postedPart.entries ?? {});

    const engine = codingEngine({
      transactions,
      splits: (decisions["splits"] ?? {}) as never,
      overrides: (decisions["overrides"] ?? {}) as never,
      ...(rules ? { rules } : {}),
    });

    return {
      name: meta.name ?? "OsaBooks",
      transactions,
      invoices,
      entities,
      chart,
      engine,
      dailyBalances: asArray<BalanceSection>(decisions["dailyBalances"]),
      labels: knownCodes(rules as RuleSet | undefined, (decisions["overrides"] ?? {}) as Overrides, chart),
      split: new Set(Object.keys((decisions["splits"] ?? {}) as Record<string, unknown>)),
      locks: decisions["lockDates"] as LockDates | undefined,
      suggestionsDone: (decisions["suggestionsHandled"] ?? {}) as Record<string, SuggestionDone>,
      manualJournals: asArray<HeldJournal>(decisions["manualJournals"]),
      attachments: asArray<HeldAttachment>(decisions["attachments"]),
      openingBalances: decisions["openingBalances"] as Books["openingBalances"],
      posted: postedEntries,
      postedPart: {
        ...(postedPart as object),
        entries: Array.isArray(postedPart.entries)
          ? Object.fromEntries(postedPart.entries.map((e) => [e.id, e]))
          : (postedPart.entries ?? {}),
        reversals: ((postedPart as { reversals?: Record<string, string> }).reversals ?? {}),
      },
    };
  }
}

/**
 * The rule set inside a rules file.
 *
 * A file written by hand is the set itself; the one the app writes wraps it with
 * where it came from. Both are read, as the app reads them.
 */
function rulesFrom(held: unknown): Rules | undefined {
  if (held === null || typeof held !== "object" || Object.keys(held).length === 0) return undefined;
  const file = held as Record<string, unknown>;
  return (Array.isArray(file["rules"]) ? file : file["rules"]) as Rules | undefined;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}
