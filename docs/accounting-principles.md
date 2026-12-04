# Fundamental Principles of OsaBooks

> **Purpose:** Non-negotiable accounting, audit, and data-integrity invariants that every feature, refactor, migration, and pull request in OsaBooks must uphold.
>
> **Automated enforcement:**
> - **Coding rule:** [`.agent/rules/accounting-principles.md`](../.agent/rules/accounting-principles.md)
> - **Executable CI tests:** [`packages/core/test/accounting-principles.test.js`](../packages/core/test/accounting-principles.test.js)

---

## P1. Strict Double-Entry & Zero-Sum Balance
- Every posted General Ledger entry MUST have at least 2 lines, integer minor-unit `Cents` (never floating-point dollars), and `sum(lines.map(l => l.amount)) === 0`.
- Every Balance Sheet MUST satisfy `Net Assets − Total Equity === 0` (explicitly asserted, never hidden).
- Dates are timezone-free ISO strings (`YYYY-MM-DD`); bank feed timestamps convert explicitly using the book's configured timezone.

## P2. Immutable, Sequentially Numbered General Ledger (`JNL-0001`)
- Every financial event that affects financial statements or tax returns is committed to the persisted General Ledger (`posted` part) with a monotonic sequence number (`seq`), stable `id`, `postedAt` timestamp, `postedBy` actor, `sourceRef`, and frozen line attributes (`accountCode`, optional `accountId`, `accountType`, `entityId`, `amount`, `taxType`, `taxBase`).
- Once written, a `LedgerEntry` is **byte-for-byte immutable forever** — never edited in place, never deleted — enforced in both `@nzosa/core` and the Postgres database trigger (`42501`).

## P3. Reversal-Only Corrections (No Silent Erasure)
- There is **no** way to edit, void, or undo a posted GL entry without leaving an auditable record in the GL itself.
- Editing, voiding, or undoing a posted entry in an **unlocked** period appends an exact mirror reversing entry (`amount = -orig.amount`, `taxBase = -orig.taxBase`, `reversesId = orig.id`) and records an append-only pointer in `reversals[orig.id] = rev.id` (plus a new replacement entry if edited).
- Multi-entry events (e.g., an invoice + its perpetual COGS + its inter-entity companion) share a `groupId` and reverse **atomically**.
- Same-date `(original, reversal)` pairs are hidden in standard views by default and always inspectable via a *"Show audit reversals"* toggle. Cross-date reversals (prior-period adjustments) are always visible.

## P4. Settings Affect the Future Only
- Changing rules, chart account names/types, GST registration, payroll account mappings, fixed asset rates/methods/disposal accounts, FX rates, item inventory/COGS accounts, or entity ownership shares **never** retroactively alters already-posted GL entries.
- **Exception, account type (as Xero):** an account's type decides only where reports place it, so reports read the chart's *current* type for every date, past and future, locked periods included. The person is warned of exactly that before the change. The posted entries themselves are not touched, and the `accountType` frozen on each line is kept (it is used only for an account no longer in the chart). GST returns are unaffected: they are worked out from each line's frozen tax treatment, and returns marked as filed keep their figures.
- No fuzzy name-matching heuristics (such as `bestAccountMatch()`) may decide historical postings on read; accounts are chosen explicitly and frozen at posting time.
- Applying a setting change to past unlocked periods requires an explicit, user-confirmed **Reverse & Re-post** action with a full audit trail.

## P5. Explicit Posting Boundaries (No Silent Calendar Drift)
- **Draft / Unconfirmed** items (uncoded bank lines, Draft invoices/bills, Draft pay runs, preview depreciation/FX) may preview live using current rules and settings, clearly marked as provisional.
- Nothing enters the General Ledger without an explicit posting action (**Confirm**, **Approve**, **Post Pay Run**, **Run Depreciation**, **Run FX Revaluation**, **Post Stock Count**, **Post Year-End Adjustments**).
- The passage of calendar time (`localToday()`) MUST NEVER silently mutate posted GL balances.

## P6. Lock-Date Sovereignty (Client + Server)
- Once a **Year Lock** or **GST Lock** is set, no new posting, reversal, rule edit, or unconfirmation (including via `History → Undo`) may alter any figure, GST box, or confirmed status on or before the lock date.
- Lock enforcement MUST be identical on client and server (`42501`), MUST NEVER be swallowed by fire-and-forget UI handlers, and MUST NEVER write spurious History events when refused.
- Fixing a mistake inside a locked period happens **only** via an explicit prior-period adjustment dated in an open period (or an audited, owner/accountant-only lock-date move).

## P7. Sub-Ledger-to-GL Tie-Out
- Every sub-ledger — Accounts Receivable, Accounts Payable, Bank balances, Perpetual Inventory (`onHand` × moving average cost), Fixed Asset Register (cost & accumulated depreciation), Payroll pay runs, GST control (`820`), and Inter-Entity loans/equity — MUST tie to its GL control account to the exact cent.
- Off-bank settlements (`paidOutside`) MUST always post against an explicit balancing account (Bank, Clearing, Owner Funds, or Bad Debts) — never marking an invoice "paid" without a balancing GL leg.

## P8. Tax & Statutory Determinism
- Every posted line freezes its `taxType`, `taxBase`, `taxBasis`, and optional `claimIn` at posting time so filed returns never drift.
- Unconfirmed/uncoded bank lines are **never** silently assumed taxable on a filed GST/BAS return (returns default to posted/confirmed entries only, with a clear count of excluded unconfirmed lines and an optional preview toggle).
- Statutory calculations (NZ PAYE, KiwiSaver truncation, Holidays Act OWP/AWE, Determination E12, IR3/4/6/7/9/10, AU BAS/Payday Super, US Pub 15-T) are versioned by tax year and verified against official authority examples.

## P9. Multi-Entity & Multi-Currency Integrity
- Every posted line belongs to exactly one frozen `entityId`. Any entry crossing entity boundaries atomically commits its companion inter-entity (`loan` or `equity`) entry under the same `groupId`.
- Foreign-currency transactions freeze their exchange rate at posting time. Missing FX rates MUST warn/block posting rather than silently passing foreign amounts through 1:1 as book currency.
- Balance-date FX revaluation covers **all** monetary foreign-currency balances: foreign bank accounts, open foreign AR, and open foreign AP.

## P10. Non-Destructive Bank Imports & Independent Verification
- Raw imported bank statement lines are immutable source evidence — never edited in place.
- Deduplication never silently deletes ambiguous repeats (`review` queue + `legitimateDuplicates`).
- Bank completeness is independently verifiable against closing statement balances / daily balance witnesses, and transfers straddling balance dates are handled without misstating bank balances or Financing cash flows.

## P11. Human-in-the-Loop Automation (AI & MCP)
- AI models and external MCP clients are strictly read-only or stage-only (`suggested.json` sidecar).
- No AI suggestion, rule inference, or external agent may auto-commit entries to `posted` without explicit human confirmation.

## P12. Verifiable Attribution, Least-Privilege RBAC & Portability
- Every GL entry and History event records who performed it and when, synced across collaborators.
- Role permissions (`owner`, `accountant`, `bookkeeper`, `readonly`) and 2FA (`aal2`) are enforced in Postgres RLS with **explicit** role lists (no implicit role widening).
- Books remain zero-dependency, offline-capable, human-inspectable JSON parts with 0¢-verified backup/restore and migration parity.

---

## PR Review Checklist
Before merging any accounting or storage change, verify:
- [ ] All new/changed postings commit balanced integer-cent `LedgerEntry` records (`P1`, `P2`)
- [ ] No in-place mutation or deletion of posted entries — corrections use `reverseEntries` / `reverseAndRepost` (`P3`)
- [ ] Changing settings/chart/rates/rules does not retroactively alter posted balances (`P4`, `P5`); an account *type* change moves the account in every report, after a warning, as P4's exception says
- [ ] Lock dates reject writes on both client and server without swallowing errors (`P6`)
- [ ] `npm test` (including `accounting-principles.test.js`) passes with 0 failures
