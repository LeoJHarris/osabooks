import { booksKey } from "./onboarding-state.js";

/**
 * Xero's Account Transactions export, kept in this browser for Start here.
 *
 * Coded history reads the export for its coding and keeps only that. The step
 * that takes Xero's lines as an account's bank lines needs the bank side as
 * well, which asked for the same file a second time. So the export's text is
 * kept here when the coded history is loaded, per set of books, and the step
 * reads it from here. In this browser only, as Start here's own answers are:
 * no new part in the books and nothing on the server. In another browser the
 * step asks for the file, as it did before.
 *
 * Never part of the books: nothing here is posted, imported or shown on any
 * report. The step moves lines into the books only when asked to.
 */

export interface KeptExport {
  file: string;
  text: string;
}

const DB = "nzosa-xero-export";
const STORE = "exports";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function act<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = run(db.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => resolve(request.result as T);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

/** The exports kept for the books open now, oldest first. Empty when none, or storage is blocked. */
export async function keptExports(): Promise<KeptExport[]> {
  try {
    const held = await act<KeptExport[] | undefined>("readonly", (store) => store.get(booksKey()));
    return Array.isArray(held) ? held : [];
  } catch {
    return [];
  }
}

/**
 * Keep an export for the books open now. One of the same name replaces it:
 * the same file loaded again is the same export, and a year that came out as
 * several exports keeps each.
 */
export async function keepExport(kept: KeptExport): Promise<void> {
  try {
    const held = (await keptExports()).filter((k) => k.file !== kept.file);
    await act("readwrite", (store) => store.put([...held, kept], booksKey()));
  } catch {
    // A browser that blocks storage asks for the file in the step instead.
  }
}

/** Forget the exports kept for the books open now: the coded history was cleared. */
export async function forgetExports(): Promise<void> {
  try {
    await act("readwrite", (store) => store.delete(booksKey()));
  } catch {
    // Nothing to forget.
  }
}
