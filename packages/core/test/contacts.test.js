import { test } from "node:test";
import assert from "node:assert/strict";
import { contactIdFor, contactOfDocument, documentContactName, linkDocumentsToContact, lookalikeContact, looseContactKey, paidTo } from "../dist/index.js";

test("a name that looks like another once punctuation and company words are set aside", () => {
  const held = [{ id: "a", name: "Kea Supplies, Ltd", kind: "vendor" }, { id: "b", name: "The Roastery Bar", kind: "customer" }];
  assert.equal(looseContactKey("Kea Supplies Limited"), "kea supplies");
  assert.equal(lookalikeContact(held, "Kea Supplies Limited")?.id, "a");
  assert.equal(lookalikeContact(held, "Roastery Bar (NZ)")?.id, "b");
  assert.equal(lookalikeContact(held, "Kea Supplies, Ltd"), undefined, "the very name is refused elsewhere, not warned about");
  assert.equal(lookalikeContact(held, "Kea Supplies Limited", "a"), undefined, "a contact is not like itself");
  assert.equal(lookalikeContact(held, "Kea Coffee"), undefined);
  assert.equal(lookalikeContact(held, "Ltd"), undefined);
});

test("a rename keeps documents with their contact by id, and leaves the name on them as issued", () => {
  const docs = [
    { number: "INV-1", contact: "Kea Supplies" },
    { number: "INV-2", contact: "kea  supplies" },
    { number: "INV-3", contact: "Tui Ltd" },
  ];
  const linked = linkDocumentsToContact(docs, { id: "c1" }, ["Kea Supplies", "Kea Supplies Limited"]);
  assert.deepEqual(linked.map((d) => d.contactId), ["c1", "c1", undefined]);
  assert.deepEqual(linked.map((d) => d.contact), ["Kea Supplies", "kea  supplies", "Tui Ltd"]);
  // Nothing to link: the same array back, so nothing is saved.
  assert.equal(linkDocumentsToContact(linked, { id: "c1" }, ["Kea Supplies"]), linked);

  const contacts = [{ id: "c1", name: "Kea Supplies Limited", kind: "vendor" }];
  assert.equal(documentContactName(contacts, linked[0]), "Kea Supplies Limited");
  assert.equal(contactOfDocument(contacts, linked[1])?.id, "c1");
  assert.equal(documentContactName(contacts, linked[2]), "Tui Ltd");
});

test("a document keeps its contact id while its name is unchanged, and finds it again by name", () => {
  const contacts = [{ id: "c1", name: "Kea Supplies Limited", kind: "vendor" }, { id: "c2", name: "Tui Ltd", kind: "customer" }];
  const before = { contact: "Kea Supplies", contactId: "c1" };
  assert.equal(contactIdFor(contacts, "Kea Supplies", before), "c1");
  assert.equal(contactIdFor(contacts, "Tui Ltd", before), "c2");
  assert.equal(contactIdFor(contacts, "Nobody", before), undefined);
  assert.equal(contactIdFor(contacts, ""), undefined);
});

test("what a renamed supplier was paid counts the bills linked to them", () => {
  const bills = [
    { kind: "purchase", number: "B1", contact: "Kea Supplies", contactId: "c1", paidOutside: [{ date: "2026-05-01", amount: 1000 }] },
    { kind: "purchase", number: "B2", contact: "Kea Supplies Limited", paidOutside: [{ date: "2026-06-01", amount: 500 }] },
  ];
  const paid = paidTo("Kea Supplies Limited", [], {}, bills, { from: "2026-04-01", to: "2027-03-31" }, "c1");
  assert.equal(paid.allTime, 1500);
});
