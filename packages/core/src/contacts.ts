/**
 * Customers and vendors: who the books deal with.
 *
 * An invoice has always carried its contact as a line of text, which is all a
 * bank line or a report needs. A person keeping books for a business wants
 * more of them: an address to send to, a phone number, the terms, and -- in
 * the United States -- whether a vendor's W-9 is on file and whether they are
 * to be sent a 1099. These are those records. Nothing is posted from them:
 * they are looked up by name, so a document that names no record is as good
 * as it ever was.
 */

export type ContactKind = "customer" | "vendor" | "both";

export interface Contact {
  /** Stable, so an edit or a delete finds the same one. */
  id: string;
  /** As documents name them, `Freeman Sporting Goods:55 Twin Lane` included. */
  name: string;
  kind: ContactKind;
  company?: string;
  email?: string;
  phone?: string;
  /** As one block of text, line breaks kept. */
  address?: string;
  /** Payment terms in words: "Net 30". */
  terms?: string;
  /** The tax identifier they gave: an EIN or SSN on a W-9, an IRD or GST number. */
  taxId?: string;
  /** A signed W-9 is on file (United States). */
  w9?: boolean;
  /** To be sent a 1099-NEC when paid over the threshold. */
  is1099?: boolean;
  /** A customer charged no sales tax: a reseller or an exempt organisation (United States). */
  taxExempt?: boolean;
  /** For a customer: the most they should owe at once, in cents. A warning, not a refusal. */
  creditLimit?: number;
  /** For a vendor: the chart code their bills are usually coded to. */
  defaultAccount?: string;
  /** For a vendor: the bank account they are paid into (NZ account number, or BSB and account). */
  bankAccount?: string;
  notes?: string;
  /** Left off lists and pickers when false; never deleted, so history keeps its name. */
  active?: boolean;
  /** Never sent a payment reminder by itself, whatever the books' settings. */
  noReminders?: boolean;
  /** Where it was read from, when it was read from another system. */
  source?: string;
}

/** A name compared without case, spacing or stray punctuation. */
export function contactKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[\s]+/g, " ")
    .replace(/[“”"']/g, "")
    .trim();
}

/**
 * Mask US Social Security Numbers (XXX-XX-XXXX) down to the last four digits
 * so raw SSNs are never kept in plain-text contact records. Leaves EINs
 * (XX-XXXXXXX), NZ IRD/GST numbers (123-456-789), ABNs, and other business
 * tax numbers untouched. Set `maskBareNineDigits` only in US-country entry
 * where a bare 9-digit number is an unhyphenated SSN rather than an NZ IRD.
 */
export function maskSsnTaxId(raw: string, options?: { maskBareNineDigits?: boolean }): string {
  const trimmed = raw.trim();
  const hyphenated = /^(\d{3})[-\s](\d{2})[-\s](\d{4})$/.exec(trimmed);
  if (hyphenated) return `***-**-${hyphenated[3]}`;
  if (options?.maskBareNineDigits === true) {
    const bare = /^\d{5}(\d{4})$/.exec(trimmed);
    if (bare) return `***-**-${bare[1]}`;
  }
  return trimmed;
}

/** `Freeman Sporting Goods:55 Twin Lane` is a job of `Freeman Sporting Goods`. */
export function parentName(name: string): string | null {
  const at = name.indexOf(":");
  return at > 0 ? name.slice(0, at).trim() : null;
}

function idFor(name: string, taken: ReadonlySet<string>): string {
  const base =
    contactKey(name)
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "contact";
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  return id;
}

/** The kind two sightings of the same name come to. */
function joined(a: ContactKind, b: ContactKind): ContactKind {
  return a === b ? a : "both";
}

/**
 * Bring contacts in, by name. One already held keeps what it has and takes
 * what the incoming one adds, so an address typed here is not lost to a later
 * import that has none.
 */
export function mergeContacts(held: readonly Contact[], incoming: readonly Omit<Contact, "id">[]): Contact[] {
  const out = held.map((c) => ({ ...c }));
  const byKey = new Map(out.map((c) => [contactKey(c.name), c]));
  const ids = new Set(out.map((c) => c.id));
  for (const one of incoming) {
    const key = contactKey(one.name);
    if (key === "") continue;
    const there = byKey.get(key);
    if (there !== undefined) {
      there.kind = joined(there.kind, one.kind);
      for (const field of ["company", "email", "phone", "address", "terms", "taxId", "notes", "source", "bankAccount"] as const) {
        const value = one[field];
        if ((there[field] ?? "") === "" && value !== undefined && value !== "") there[field] = value;
      }
      if (there.w9 === undefined && one.w9 !== undefined) there.w9 = one.w9;
      if (there.is1099 === undefined && one.is1099 !== undefined) there.is1099 = one.is1099;
      continue;
    }
    const made: Contact = { ...one, id: idFor(one.name, ids) };
    ids.add(made.id);
    out.push(made);
    byKey.set(key, made);
  }
  return out;
}

/**
 * The customers and vendors that imported invoices and bills name, with the
 * email the document carried: a customer for a sale, a vendor for a bill, both
 * where somebody is each. Ready for mergeContacts, which keeps whatever a
 * record already holds.
 */
export function contactsFromDocuments(
  documents: readonly { contact: string; kind: "sales" | "purchase"; email?: string }[],
  source: string,
): Omit<Contact, "id">[] {
  const byKey = new Map<string, Omit<Contact, "id">>();
  for (const document of documents) {
    const name = document.contact.trim();
    const key = contactKey(name);
    if (key === "") continue;
    const kind: ContactKind = document.kind === "purchase" ? "vendor" : "customer";
    const there = byKey.get(key);
    if (there === undefined) {
      byKey.set(key, { name, kind, source, ...(document.email ? { email: document.email } : {}) });
      continue;
    }
    there.kind = joined(there.kind, kind);
    if ((there.email ?? "") === "" && document.email) there.email = document.email;
  }
  return [...byKey.values()];
}

/** The record for a name on a document, or the one for its parent customer. */
export function findContact(contacts: readonly Contact[], name: string): Contact | undefined {
  const key = contactKey(name);
  const exact = contacts.find((c) => contactKey(c.name) === key);
  if (exact !== undefined) return exact;
  const parent = parentName(name);
  return parent === null ? undefined : contacts.find((c) => contactKey(c.name) === contactKey(parent));
}

/**
 * The record a document belongs to: by its contact id where it has one, so a
 * renamed contact keeps its documents, and otherwise by the name on it.
 */
export function contactOfDocument(
  contacts: readonly Contact[],
  document: { contact: string; contactId?: string },
): Contact | undefined {
  if (document.contactId !== undefined) {
    const linked = contacts.find((c) => c.id === document.contactId);
    if (linked !== undefined) return linked;
  }
  return findContact(contacts, document.contact);
}

/**
 * The name to group a document under: its contact's name as it is now, or the
 * name written on it when it is linked to no record. For balances, statements
 * and reports -- never for posting, which keeps the name as issued.
 */
export function documentContactName(contacts: readonly Contact[], document: { contact: string; contactId?: string }): string {
  if (document.contactId === undefined) return document.contact;
  return contacts.find((c) => c.id === document.contactId)?.name ?? document.contact;
}

/**
 * Documents linked to a contact by id: each with no link yet whose name is
 * one of `names` (the contact's name before and after a change) gets the
 * contact's id. The name written on a document is never changed, so nothing
 * posted from it changes. Returns the same array when nothing was linked.
 */
export function linkDocumentsToContact<T extends { contact: string; contactId?: string }>(
  documents: readonly T[],
  contact: Pick<Contact, "id">,
  names: readonly string[],
): T[] {
  const keys = new Set(names.map(contactKey).filter((k) => k !== ""));
  let changed = false;
  const out = documents.map((d) => {
    if (d.contactId !== undefined || !keys.has(contactKey(d.contact))) return d;
    changed = true;
    return { ...d, contactId: contact.id };
  });
  return changed ? out : (documents as T[]);
}

/**
 * The contact id a document saved with `contact` written on it should carry:
 * the one it had while the name is unchanged, otherwise the record that name
 * finds, if exactly one does.
 */
export function contactIdFor(
  contacts: readonly Contact[],
  contact: string,
  before?: { contact: string; contactId?: string },
): string | undefined {
  if (before?.contactId !== undefined && contactKey(before.contact) === contactKey(contact)) return before.contactId;
  const key = contactKey(contact);
  if (key === "") return undefined;
  const found = contacts.filter((c) => contactKey(c.name) === key);
  return found.length === 1 ? found[0]!.id : undefined;
}

/**
 * A name reduced to what tells it apart: no punctuation, and none of the words
 * every company carries -- Ltd, Limited, Pty, Inc, Co, The, NZ. "Kea Supplies
 * Ltd" and "Kea Supplies, Limited" come to the same.
 */
export function looseContactKey(name: string): string {
  return contactKey(name)
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .filter((word) => word !== "" && !/^(ltd|limited|pty|inc|incorporated|co|company|corp|corporation|llc|the|nz|new zealand)$/.test(word))
    .join(" ");
}

/**
 * Another contact a new name looks like, where it is the same once the
 * punctuation and company words are set aside: worth asking about before
 * a second card for one supplier is made. Not the name itself, which is
 * refused outright elsewhere.
 */
export function lookalikeContact(contacts: readonly Contact[], name: string, except?: string): Contact | undefined {
  const loose = looseContactKey(name);
  if (loose === "") return undefined;
  return contacts.find((c) => c.id !== except && contactKey(c.name) !== contactKey(name) && looseContactKey(c.name) === loose);
}
