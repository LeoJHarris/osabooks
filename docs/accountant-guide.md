# OsaBooks: A Guide for Accountants and Tax Practitioners

What this software does with client financial data, how its double-entry journal engine works, what it will and will not do, and how its figures can be verified for New Zealand Inland Revenue (IRD / Te Tari Taake) compliance. *(This guide covers New Zealand practice; see [international.md](international.md) for Australia, United States, and South Korea support.)*

Read this before relying on anything it produces.

---

## 1. What It Is — And the Rules of Engagement

OsaBooks takes raw bank exports and live bank feeds, reconciles invoices, bills, inventory, payroll, and fixed assets, and produces a balanced double-entry General Ledger, statutory GST returns, and annual financial summaries. It runs locally on your machine (desktop app or browser folder mode) or online via Supabase with role-based access control, two-factor authentication, and server-enforced lock dates.

**Operational scope:** OsaBooks is an accounting and post-transaction ledger covering quotes, purchase orders, invoicing, billing, bank reconciliation, payroll, fixed assets, and statutory report preparation. Outbound customer invoices are generated as HTML documents (sent via your mail client or cloud email), and tax returns are prepared as human-readable reports and schedules for review and lodgement.

### Can It Be Used to Prepare Accounts?

**It is your judgement alone; we suggest the safeguards below.** OsaBooks is built to be checked rather than trusted: every reported figure decomposes into the posted journal entries, bank lines, invoices, and human decisions behind it, and the trial balance proof in section 2 either balances to zero or names the journal that does not. Section 9 sets out how to validate it against a signed set of accounts before you rely on it.

**It must be used with caution and professional diligence.**

1. **No Developer Guarantees or Warranties:** OsaBooks is free software distributed under the GNU Affero General Public Licence, version 3 or later, with the additional terms in NOTICE. It is provided strictly *"as is"*, without warranty of any kind, express or implied. Neither the developers who wrote it nor anyone distributing it assume any liability or legal responsibility if a figure, tax classification, or return is incorrect. The compiling accountant, tax agent, or taxpayer remains entirely responsible for every figure filed with Inland Revenue.
2. **Not a Blind "Black Box":** The software is deliberately designed around **complete auditability and traceability**. It does not make opaque adjustments or hide unreviewed guesses. Every ledger figure decomposes into visible bank lines, source invoices, and explicit human decisions.
3. **Accountant in the Loop:** OsaBooks automates the mechanical heavy lifting of bank transaction coding, GST classification, invoice settlement matching, and asset depreciation calculations. What it does not replace are the professional judgements of a qualified accountant: year-end closing journals, opening equity reconciliations, tax provisions, shareholder loan benchmark interest adjustments, and compilation disclosures under Service Engagement Standard 2 (SES-2).

---

## 2. How the Double-Entry Journal Works

At the very heart of OsaBooks is a deterministic, balanced **double-entry journal posting engine**. Understanding how this engine functions is essential for any accountant reviewing its output.

### The Journal Entry Model

Unlike simple single-entry cashbooks that merely categorise bank inflows and outflows, every approved transaction in OsaBooks generates balanced double-entry journal lines:

$$\sum \text{Debits} = \sum \text{Credits}$$

Each journal line carries an Account Code, Account Name, Monetary Amount (tracked in integer cents to eliminate floating-point rounding discrepancies), and explicit GST Classification metadata.

#### Example A: Standard Expense with GST
When a $115.00 payment for advertising clears the bank account:

```text
Dr  400 Advertising Expenses       $100.00   [15% GST on Expenses — Input Tax]
Dr  820 GST Control Account         $15.00   [15% GST on Expenses — Claimable in Box 11 & 12]
Cr  Bank Account (BNZ Current)     $115.00   [Out of Scope — Gross Bank Settlement]
```

#### Example B: Invoiced Sale vs Bank Settlement (Avoiding Double-Counted Revenue)
In an accrual-aware accounting workflow, customer sales are invoiced before payment:

1. **When the Sales Invoice is Issued:**
   ```text
   Dr  610 Accounts Receivable        $1,150.00  [Debtor Asset Created]
   Cr  200 Sales Revenue              $1,000.00  [Output Tax Supply]
   Cr  820 GST Control Account          $150.00  [Output Tax — Box 5 & 8]
   ```
2. **When the Bank Receipt Clears:**
   When the customer pays $1,150.00 into the bank account, OsaBooks matches the payment to the outstanding invoice. The receipt does **not** credit Sales again (which would inflate revenue by 100%):
   ```text
   Dr  Bank Account (BNZ Current)     $1,150.00  [Cash Asset Inflow]
   Cr  610 Accounts Receivable        $1,150.00  [Debtor Asset Settled]
   ```

#### Example C: Inter-Bank Account Transfers
When funds move between the trading current account and the business credit card, single-entry systems often double-count income and expenditure or leave unreconciled balances in clearing accounts. 

OsaBooks pairs corresponding outflow and inflow legs across accounts owned by the same entity:
```text
Dr  BNZ Visa Card                  $1,260.65  [Liability Reduction / Card Inflow]
Cr  BNZ 01 Current Account         $1,260.65  [Cash Outflow]
```
Both legs are posted as **one single journal**, with no intermediate clearing account, and both sides marked strictly *Out of Scope* for GST.

#### Example D: Split Transactions (e.g. Stripe Payouts & Customs Border GST)
Real commercial transactions rarely fit single ledger categories. OsaBooks enforces that all split parts must sum to the bank statement line to the exact cent:

* **Stripe Card Payout:** A net bank deposit of $972.43 represents gross sales of $1,000.00 less Stripe processing fees of $27.57:
  ```text
  Dr  Bank Account                   $972.43  [Net Cash Deposited]
  Dr  506 Stripe Fees                  $27.57  [No GST / Exempt Expense]
  Cr  610 Accounts Receivable / 200  $1,000.00  [Gross Sales Settled, incl GST]
  ```
* **Customs Border GST:** A courier payment of $1,039.02 may represent $102.42 of freight (subject to 15% GST) and $936.60 of customs border GST paid on behalf of the importer. In OsaBooks, the $936.60 is tagged as `imports` (100% GST claimed directly in Box 13), while $102.42 is standard freight.

### Immutable General Ledger

OsaBooks maintains a persisted, append-only General Ledger (`posted` entries):

* **Sequential numbering:** Every posted journal receives a permanent, monotonic entry number (`JNL-0001`, `JNL-0002`, …).
* **Reversal-only corrections:** Once posted, an entry is never overwritten or deleted. Editing or un-confirming a posted transaction creates a dated reversing entry and (where applicable) a new replacement entry. Toggle **Show audit reversals** on the General Ledger report to inspect the full reversal trail.
* **Explicit posting runs:** Period-end depreciation, balance-date foreign-currency revaluation, and year-end close are posted explicitly by the user rather than computed silently.
* **Prospective settings:** Changes to GST registration, account types, or chart settings apply to future postings only; historical posted lines retain the tax treatment and account type they were posted with.
* **Enforced lock dates:** Lock dates block edits, reversals, and backdated postings on or before the lock date in both the client and the cloud database.

### Additional Operational Ledgers

* **Cash flow statement:** Derived directly from posted bank and cash ledger lines, separated into operating, investing, and financing activities.
* **Inventory and Cost of Goods Sold:** Perpetual inventory tracks stock quantities and weighted-average cost, posting COGS and inventory movements on approved sales invoices and stock adjustments.
* **Customer deposits and external settlements:** Customer overpayments can be held as a credit in **835 Customer deposits** and applied to future invoices. Invoices settled outside the bank feed can be marked `paidOutside` against an explicit settlement account.
* **Purchase orders, monthly budgets, and tracking:** Purchase orders convert cleanly into supplier bills; monthly budgets compare budget to actuals by account; line-level classes and jobs tag income and expenses across reports.
* **Payroll and Employee Portal:** NZ pay runs calculate PAYE, KiwiSaver, ACC, student loan, leave accruals, and termination leave payouts, posting balanced payroll journals. Employees access payslips, leave requests, and timesheets via the self-service portal (`/portal/`).

### The Trial Balance Proof

OsaBooks can run a full mathematical proof over every journal in the book. However many journals and lines a set of books holds, the aggregate is the same:

$$\text{Total Debits} - \text{Total Credits} = \$0.00$$

If any journal fails to balance to zero, OsaBooks flags the offending journal ID and blocks generation of financial reports until the discrepancy is resolved.

---

## 3. The Three Accounting Bases

One of the most common pitfalls in bookkeeping software is conflating cash movements with accrual financial statements. OsaBooks clearly separates three accounting bases:

| Feature | Cash Basis | Accrual (Own Postings) | Accrual (Imported General Ledger) |
| :--- | :--- | :--- | :--- |
| **Primary Source** | Bank statements | Bank + Invoices + Assets | External General Ledger export (e.g. Xero) |
| **Revenue Recognition** | When money hits the bank | When an approved sales invoice is issued (drafts, voided and deleted invoices are not posted) | When entered in GL |
| **Expenses Recognized** | When money leaves the bank | When bill is issued / paid | When entered in GL |
| **Depreciation** | Never | From Fixed Asset Register | From GL journals |
| **GST Returns** | **Used for Payments Basis (GST101A)** | Reconciles to Debtors/Creditors | Audit comparison |
| **Financial Statements** | Cash flow only | Profit and loss, balance sheet and IR10 from these postings | The same three reports read from the other system's journals, over the same opening balances, for comparison |

### Why Cash and Accrual Differ (And Why That Is Correct)

A cash P&L will almost never equal an accrual P&L. Taking round figures for illustration:
* **Invoiced sales (accrual):** $85,000
* **Cash banked in the year:** $79,700
* **Difference:** $5,300

This difference is not an error — it is the net movement in trade debtors across the balance date. Sales invoiced in March and paid in April belong to the year they were invoiced in, and to next year's bank statement. Expect the two figures to differ, and expect the difference to equal the movement in Accounts Receivable; if it does not, something is miscoded. OsaBooks’s dual-engine allows you to prepare GST returns on the cash/payments basis mandated by Inland Revenue while simultaneously tracking trade debtors and accrued revenue.

---

## 4. Chart of Accounts and New Zealand Tax Rules

OsaBooks reads the chart of accounts from the system the books come from, and places each account by its type rather than its number. The standard Xero New Zealand chart it is most often given looks like this:

* **200–299: Revenue** (200 Sales, 260 Other Revenue, 270 Interest Income)
* **300–399: Other income and cost of sales** (300 Depreciation Recovered, 301 Capital Gain on Disposal, 310 Cost of Goods Sold)
* **400–599: Expenses** (400 Advertising, 412 Consulting & Accounting, 416 Depreciation, 420 Entertainment, 424 Entertainment – Non deductible, 433 Insurance, 449 Motor Vehicle Expenses, 469 Rent, 470 Loss on Sale of Fixed Assets, 485 Subscriptions)
* **600–699: Current assets** (610 Accounts Receivable, 620 Prepayments)
* **700–799: Fixed assets** (710 Office Equipment, 720 Computer Equipment, 730 Plant or Equipment, 740 Motor Vehicles, each with its accumulated depreciation)
* **800–899: Current liabilities** (800 Accounts Payable, 820 GST, 825 PAYE Payable, 850 Suspense, 860 Rounding)
* **900–999: Non-current liabilities and equity** (900 Loan, 910 Loan from Director, 960 Retained Earnings, 970 Owner Funds Introduced, 980 Owner Drawings)

### GST Classification Engine (Te Tari Taake Rules)

The GST engine operates according to the Goods and Services Tax Act 1985:

1. **Standard Rated (15%):** Tax fraction of $3/23$ applied to tax-inclusive amounts. Claimed in Box 11 & 12 (Purchases) or returned in Box 5 & 8 (Sales).
2. **Zero-Rated (0%):** Exports, financial services where applicable. Reported in Box 5 and deducted in Box 6.
3. **Exempt / Out of Scope:** Bank fees, interest, drawings, director loans, inter-account transfers, and Inland Revenue tax settlements. Does not appear on the GST101A form. A transfer recorded between the entity's own accounts is out of scope before any rule is consulted, whatever its bank line says.
4. **Customs / Border GST Imports:** 100% of the line is tax (no $3/23$ fraction). Claimed in Box 13 as a credit adjustment.
5. **50% Non-Deductible Entertainment:** Under Subpart DD of the Income Tax Act 2007, business entertainment (meals, corporate events) is only 50% deductible for income tax, and the associated GST input tax on the non-deductible half must be adjusted. OsaBooks supports assigning a `deductiblePercent: 50` tag to entertainment expenses to maintain statutory compliance.
6. **Refunds:** A coded line sits on the side of the return its account is on. A supplier's refund reduces Box 11; a refund to a customer reduces Box 5. The GST is the same either way, but the boxes then agree with a return prepared in the accounting system.

---

## 5. Bank Feeds and Verification of Completeness

A major source of accounting error is missing transactions or duplicate imports. OsaBooks addresses this at two levels:

1. **Akahu Open Banking Integration:** Direct, read-only OAuth connection to New Zealand registered banks (ANZ, ASB, BNZ, Westpac, Kiwibank). Pulls transactions directly with end-to-end data integrity.
2. **Daily Balance Verification (`Bank import → Import bank balances`):** Compares the running balance of imported transactions against the bank’s official daily closing balances. If a transaction is missed or duplicated, OsaBooks flags the exact calendar day and exact dollar variance immediately.

---

## 6. The Decisioning Engine, Roles & Audit Controls

Automated accounting AI often fails when it guesses silently. OsaBooks adheres to a strict design principle: **only a human makes accounting commitments.**

* **Rules & AI Propose:** Learned rules, keyword matching, and optional AI / MCP connectors suggest probable account codes, splits, or draft journals. External AI apps connected through MCP are strictly **read-and-suggest only**: suggestions are written to a separate `suggested.json` sidecar (with source app provenance and OAuth redirect-host verification), never into the ledger, and are refused if they touch a locked period.
* **Humans Decide:** No coding, split, or journal becomes part of the posted General Ledger until a human explicitly confirms or posts it.
* **Immutable Bank Feed:** Raw statement data lives in `transactions.json` and is never altered. User decisions live in `decisions.json`, and committed accounting entries live in append-only `posted.json`.

### Roles & Delegation (Cloud Books)

| Role | Permitted Actions | Restrictions |
| :--- | :--- | :--- |
| **Owner** | Full ledger access, member management, time-bounded access (`access_until`), lock dates, and mandatory 2FA enforcement. | Must be authenticated with 2FA (`aal2`) to enable mandatory 2FA on the book. |
| **Accountant** | Full accounting, coding, journals, invoices/email dispatch, reports, and period-end work. | Cannot delete the book or manage owner-level membership/2FA settings. |
| **Bookkeeper** | Day-to-day coding, bank imports, reconciliation, invoices/bills, and email dispatch. | Bound by lock dates and cannot change owner-level security settings. |
| **Read-only** | View ledgers, reports, attachments, and dispatch history. | Cannot modify data, post entries, or send invoices. |
| **AI / MCP Agents** | Read books and write pending suggestions to `suggested.json`. | **Non-delegable commitment boundary:** cannot confirm codings, post journals, modify locked periods, or send invoices. |

### Local vs Cloud Security & Audit Controls

Practitioners should distinguish clearly between **local attribution** and **cloud-enforced authentication**:

| Control | Local / Folder Mode | Cloud Mode (Supabase) |
| :--- | :--- | :--- |
| **User authentication** | Not applicable (`events.json` `who` is self-declared attribution, not verified identity). | **Mandatory** (Supabase JWT; optional or owner-enforced TOTP 2FA `aal2`). |
| **Change history & `postedBy`** | Recorded in `events.json` with self-declared `who`; local JSON files can be edited outside the app. | **Mandatory** server-side `book_part_history` (`replaced_by = auth.uid()`), plus server-stamped `postedBy` on newly posted GL entries. |
| **GL immutability & lock dates** | Enforced by the application; rely on OS permissions, Git, or backups for disk-level integrity. | **Mandatory** Postgres trigger (`42501`) blocking edits/deletes on `posted` and locked-period changes. |
| **Invoice email dispatch log** | Handled by the user's own mail program (`mailto:`). | **Mandatory** append-only `invoice_dispatches` audit record (`sent_by`, server `sent_at`, recipient, SHA-256 content hash, idempotency key). |
| **Attachment integrity** | **Recorded** — SHA-256 digest stored on attachment metadata at upload time. | **Recorded** — SHA-256 digest stored on attachment metadata; files kept in private RLS-protected storage. |
| **Encryption at rest** | **User-managed** (plain JSON on disk / IndexedDB; protect with OS disk encryption such as BitLocker or FileVault). | **Mandatory** (TLS in transit, AES-256 at rest in Postgres/Storage, third-party API tokens encrypted in Supabase Vault). |

---

## 7. Meeting Inland Revenue (IRD) Requirements

From the perspective of an accountant, tax agent, or IRD auditor, software must satisfy specific statutory criteria under the Tax Administration Act 1994 (TAA):

### Record-Keeping (TAA Section 22)
Under section 22, taxpayers must keep sufficient records in English or Te Reo Māori to enable the Commissioner to ascertain readily their taxable income, allowable deductions, and GST liabilities, and retain them for at least 7 years.
* **Primary retention responsibility:** The taxpayer (not the software author or hosting provider) remains legally responsible for retaining books and source documents for the statutory 7-year period.
* **Portable, non-proprietary backups:** OsaBooks stores all data in standard JSON files. In both local and cloud modes, **Download a backup** exports a single portable JSON file containing the full ledger (including the immutable `posted` General Ledger), coding rules, rule archives, and event history — readable without vendor lock-in or a subscription. Local folders can also be archived or version-controlled with Git.
* **Independent verification:** Printed tax returns carry a cryptographic SHA-256 fingerprint (`returnFingerprint`) derived from the underlying figures so a filed copy can be verified against the books later; uploaded attachments record a SHA-256 digest at upload time; and cloud-emailed invoices are logged in the append-only `invoice_dispatches` table with sender, server timestamp, recipient, and payload SHA-256.

### GST Returns (GST101A)
Returns are built from the posted General Ledger for one-, two- or six-monthly periods, on either the **payments** or **invoice** basis. By default, returns include confirmed transactions only (with an optional preview toggle for unconfirmed bank lines):
* On the payments basis, a receipt settling an invoice is a taxable supply when it lands. The ledger posts it against receivables with the tax tag on the clearing line, so the return counts it and the GST account is not credited a second time.
* On the invoice basis, approved sales invoices and supplier bills are counted by document date, and cash settlements carry no duplicate tax impact.
* A bank line coded straight to Accounts Receivable or Payable clears that balance whole, carrying the same tag, and posts no GST line of its own: the invoice or bill booked the tax.
* A transfer recorded between the entity's own accounts is out of scope.
* A coded line sits on the side of the return its account is on, including zero-rated customer refunds (which reduce Box 5 and Box 6).

Filed returns can be loaded and compared period by period, as Box 8 less Box 12, with the lines behind each difference and a place to record an explanation against it.

### IR10 Financial Statements Summary
Every company income tax return (IR4) is filed with an IR10 or a full set of financial statements. OsaBooks produces the IR10 set out as the current form is filed — boxes 1 to 60, in whole dollars, totals in bold — from the same postings as the financial statements:
* **Income (boxes 2–11):** sales in box 2; interest, dividends and rental income in 7 to 9; other income, such as depreciation recovered, in 10. A capital gain on disposal is not income: it is reported in box 53 as an untaxed realised gain.
* **Expenses (12–25):** bad debts, depreciation, insurance (excluding ACC levies), interest, professional fees, rates, rent, repairs, research and development, associated persons' remuneration, wages and contractors in their own boxes; everything else in 24, including non-deductible entertainment and a loss on disposal.
* **Profit (26–29):** net profit before tax (27), tax adjustments (28 — non-deductible expenses added back) and current year taxable profit (29). Losses brought forward remain on the IR4.
* **Assets (30–43):** debtors, cash and deposits, other current assets, then fixed assets by class — vehicles (33), plant and machinery (34), furniture, land, buildings and so on — each net of its accumulated depreciation.
* **Liabilities (44–50):** provisions, creditors, current loans, other current liabilities and non-current liabilities. For a company, shareholder current accounts are a current liability (47).
* **Owners equity (51)** is total assets less total liabilities.

Each account is placed by its type and its name, not its number: "Accounting fees" is a professional fee and "Rent" is rent whatever code a chart gives them. Xero's standard numbering (`437` interest, `473` repairs and so on) is used only for an account with no name, so a chart numbered any other way still lands in the right boxes. Check the account names before relying on the form: an expense called "General" goes to other expenses (24), even if it is really rent.
* **Disclosures (52–60):** tax depreciation (taken to equal accounting depreciation), untaxed realised gains, additions and disposals from the asset register, dividends paid, drawings, current account year-end balances, and a tax-deductible loss on disposal.

Rounding follows a signed return. Each box is its accounts summed and rounded to the dollar; total income (11) and total expenses (25) are rounded from their exact figures, and other income (10) and other expenses (24) take the rounding that remains, so every total adds up. Laid beside an IR10 filed by a practitioner, all 60 boxes agreed, from both the ledger's own postings and the imported general ledger.

### Shareholder Current Accounts (Section HB 1 & FBT/Deemed Dividend Rules)
In owner-operated New Zealand companies, transactions between the company and its shareholders are heavily scrutinised by the IRD:
* If a shareholder current account becomes overdrawn (the shareholder owes the company money), the company has provided a low-interest or interest-free loan. The IRD prescribes an official **benchmark interest rate** each quarter. If interest is not charged at or above this prescribed rate, the shortfall is treated as a taxable dividend or subject to Fringe Benefit Tax (FBT).
* OsaBooks identifies the accounts that make up a shareholder's current account — a director's loan (`910`), funds introduced (`970`) and drawings (`980`), or accounts named that way — and, for a company, sets them out as one current liability on the balance sheet and in IR10 box 47, with drawings in box 57 and the year-end balance in box 58. They feed the Shareholder Current Account schedule required for pages 2 and 3 of the IR4 (boxes 40A–40E).

### Rental Properties and the IR3
A ledger can hold a household's affairs: rental properties, personal accounts and a business side by side. Each rental is an entity with a kind (residential or commercial), a GST registration and owners with shares, and its accounts are assigned to it.

* **GST follows the entity.** An account belonging to an entity marked not registered resolves to no GST ahead of any rule, chart tax code or saved answer, so a residential rental's rates or a household's power bill never reach a return. Its figures are reported including GST, because it cannot claim it; a registered commercial rental's are net.
* **Rental schedules** set each property out as a practitioner's rental summary does — income, expenses, net rental income, in whole dollars with the prior year — and then all rentals together as one statement of profit or loss. They are built from the same postings as the profit and loss, narrowed to the entity's accounts.
* **Expense headings** follow the IR3 schedules and are placed by account name: rates (water rates included), insurance, interest, agent's collection fees (property management included), repairs and maintenance, and other, which is itemised so a heading placed wrongly is visible.
* **Owner shares** are taken line by line and rounded to the cent, as a practitioner's schedule does, so each owner's headings add to their totals and the halves add to the whole.
* **Residential ring-fencing** is applied across the owner's residential properties as a portfolio: deductions claimed are what residential income can absorb, and the excess — with any brought forward from last year, entered by hand — is carried forward rather than set against other income. A commercial rental's net rent is box 23.
* **The IR3** is set out with the 2026 form's box numbers. Salary and PAYE, interest and RWT, dividends with RWT and imputation credits, and PIE income are entered by hand from the income summary and certificates; the rental figures come from the books. Tax is worked on whole dollars of taxable income at the rates in force from 31 July 2024; the ACC earner levy inside PAYE (1.67% for 2026) is taken out of the PAYE credit; the independent earner tax credit is $520, abating by 13 cents a dollar above $66,000 to nothing at $70,000, and is assumed available only until someone says otherwise. Residual income tax, the refund or tax to pay once provisional tax paid is entered, and next year's provisional tax on the standard option (residual income tax plus 5%, in whole dollars, in three instalments) follow.

What it does not do: bright-line sales, mixed-use assets, the main home exemption, depreciation of rental chattels outside the asset register, and income years whose tax rates it does not hold — for those it says so rather than working tax out on a guess. **Property manager statements.** An agent's deductions never reach a bank account, and their payouts fall in later months than the rent. The agent is treated as holding the owner's money: payments from the agent are coded to a property manager account (a current asset of the property, one per agent), and each statement is entered as rent and other income collected, fees and invoices paid out, paid to the owner, and the balance held at the start and end. A statement must reconcile — held at start plus collected, less paid out, less paid to the owner, equals held at end — before it posts. It posts as a journal dated the end of its period: income credited, expenses debited, the net to the property manager account. Each statement is then checked against the ledger: the account's balance at the period end should equal the balance the agent reports, and a difference equal to receipts banked within two weeks after the period is identified as timing. For a rental not registered for GST, fees are entered including GST; for a registered one, the GST on fees still needs a manual journal. Money the agent held when the ledger begins is best brought in with a journal at the prior balance date (the rent it came from belongs to that year), rather than an opening balance that would restart every account.

### Entity Types, Signatory Rules & Identifiers
OsaBooks models distinct legal structures and reflects legal personhood in its accounting:
* **Legal vs natural persons:** Transfers between entities owned by the same natural person post through equity/drawings, whereas transfers involving a separate legal person (company, trust, society, or charity) post through an inter-entity loan / current account.
* **Trusts (IR6):** Tracks settlors, trustees, and beneficiaries with stable internal IDs, beneficiary income allocations, and minor/corporate beneficiary rules.
* **Non-Profits, Charities & Incorporated Societies:** Supports XRB Tier 3 and Tier 4 reporting, two-signer committee statement approvals, and **IRD IR255 Donation Receipts** (validating mandatory charity/donee fields, preventing self-signing by a donor, and enforcing 7-year retention via void-never-delete with `COPY` / `REPLACEMENT` / `CANCELLED` markings).
* **Payroll & Payday Filing:** NZ pay runs calculate PAYE, KiwiSaver (including opt-out signing dates), ACC earner levy, student loan, Holidays Act leave accruals (OWP/AWE), and termination payouts, generating myIR Payday Filing CSV exports alongside balanced payroll journals.
* **Foreign Currency (FX):** Foreign-currency transactions and invoices retain their original currency and convert at transaction/document date, posting realised FX gains/losses on settlement and explicit balance-date FX revaluations on open debtors/creditors.
* **Identifier note for practitioners:** Customers and vendors carry stable internal IDs linked to invoices via `contactId` (so renaming a contact preserves linkage while keeping the issued invoice name frozen). Owners/shareholders and property manager statements are currently keyed by name, so renames in those areas should be handled deliberately.

---

## 8. Producing Annual Financial Statements (SES-2 Standard)

To prepare financial statements that can be signed by directors and submitted to banks and Inland Revenue, accounts must comply with the *Special Purpose Financial Reporting Framework for For-Profit Entities* (SPFR for FPEs), compiled under *Service Engagement Standard No. 2 (SES-2)*.

A full statutory financial report consists of eight essential parts:

1. **Compilation Report:** The practitioner’s report detailing scope, responsibilities, disclaimers, and lack of audit assurance under SES-2.
2. **Approval of Financial Report:** Formal resolution signed and dated by the Board of Directors under the Companies Act 1993.
3. **Statement of Profit or Loss:** Categorised into Trading Income, Cost of Sales, Gross Profit, Other Income, Operating Expenses, Non-Assessable Income, Non-Deductible Expenses, and Net Profit Before and After Tax.
4. **Balance Sheet (Statement of Financial Position):** Current Assets (Bank, Debtors, GST), Non-Current Assets (PPE), Current Liabilities (Creditors, GST, Shareholder Loans), Net Assets, and Equity.
5. **Statement of Changes in Equity:** Opening balance, Net Profit for the year, Dividends/Drawings, Closing Equity.
6. **Depreciation Schedule:** Line-by-line register of all fixed assets showing asset description, purchase date, cost, opening book value, additions, disposals (sale proceeds and gain/loss), depreciation rate, method (SL or DV), current year depreciation, and closing book value.
7. **Shareholder Current Accounts Schedule:** Detailed reconciliation for each shareholder: Opening balance, Funds Introduced, Share of Profit / Salaries, Drawings, and Closing balance.
8. **Notes to the Financial Statements:** Accounting policies adopted (measurement base, revenue recognition, accounts receivable valuation, depreciation rates, GST presentation).

### What OsaBooks Provides vs What the Accountant Supplies

| Statement / Schedule | OsaBooks Native Capability | What the Accountant / Practitioner Supplies |
| :--- | :--- | :--- |
| **Profit or Loss** | Complete from bank + invoices + assets, under trading income, cost of sales, gross profit, other income and operating expenses | Year-end non-cash adjustments (accruals, provisions) |
| **Depreciation Schedule** | Computed from Fixed Asset CSV | Review of depreciation rates & tax vs book methods |
| **Asset Disposals** | Depreciation recovered, capital gain or loss on sale, worked out from the proceeds — read from the previous system's disposal journal, or entered | Review of the proceeds and their tax treatment |
| **Balance Sheet** | Bank, debtors, creditors, GST, fixed assets, shareholder current accounts and retained earnings | Opening balances, tax provisions |
| **Equity Statement** | Current year net profit | Opening equity from prior year's signed accounts |
| **Shareholder Accounts** | Drawings & Funds Introduced movements | Opening balances, salary allocations, benchmark interest |
| **SES-2 Compilation Report** | Standard markdown/HTML export template | Professional sign-off, firm letterhead, client disclosures |

---

## 9. Validating It Against a Signed Set of Accounts

Do not take this guide's word for any of the above. The way to satisfy yourself is to run a year you already have signed accounts for, and see whether the figures come back. This is the recommended first use of the software on any client, and it takes an afternoon.

### What to load

* Every bank account for the year, from the bank's own export, plus the bank's daily balance export if it offers one.
* The chart of accounts.
* The coded history for the year, so the rules learn from work already done.
* Sales invoices and bills.
* The fixed asset register.
* The trial balance at the previous year end, for opening balances.
* The general ledger or journal report, for the year-end journals.
* The GST returns as filed.
* The IR10 as filed with the IR4.

### What to compare, and in what order

Work down this list. Each step depends on the one above it, so a difference found late is usually caused by something skipped early.

1. **Bank completeness first.** Every account's closing balance must agree with the bank's own figure. Until this holds, nothing below it means anything: a report built from an incomplete set of transactions can still balance perfectly and still be wrong.
2. **Trial balance proof.** Debits less credits across every journal must be zero.
3. **Balance sheet.** Compare against the signed statement of financial position, line by line. Differences here usually mean opening balances, not coding.
4. **Profit or loss, line by line.** Expect most lines to agree exactly and a handful not to. The exceptions are the interesting part.
5. **Depreciation**, against the signed depreciation schedule.
6. **Each GST period**, against the return as filed, recording an explanation for every difference.
7. **The IR10**, box by box, against the one filed with the IR4.

### Reading the differences

A line that does not agree is not necessarily a fault in the software, and this is where professional judgement is actually required. In practice differences fall into a few recognisable kinds:

* **A year-end journal that exists only in the accountant's working papers.** Reclassifications, provisions, and adjustments made outside the accounting system will not appear in bank data. These are entered as manual journals with a narration saying why.
* **Entries dated before the ledger opens.** A prior-year accrual reversed on the first day of the year is real, and no bank export contains it.
* **A receipt coded to revenue that should have settled an invoice.** This overstates income and leaves the debtor outstanding. It is the single most common coding error this software finds, and it is worth checking for specifically.
* **Rounding on a split.** Half of an odd amount is not a whole number of cents. The convention here is that the odd cent goes to the first part.
* **An invoice still in draft.** The accounting system does not post a draft, and neither does this. An invoice that appears on one side and not the other is usually one.
* **A payment paired with the wrong partner.** A customer's receipt paired as a transfer with a card purchase of the same amount removes two real transactions at once, and neither side of the difference looks like the cause.
* **Entries the other system holds that no bank export contains.** An unreconciled entry on a card, or a correction dated on the first day of the year for something that happened before it. Real in the accounting system, absent from the bank data, and entered here as a manual journal where they belong.
* **A reconciliation adjustment.** A cent written off to Rounding in the accounting system to make a statement line agree.
* **Timing across a GST period.** A card line dated by the bank on the last day of a month and by the accounting system on the first day of the next.
* **A genuine error in the signed accounts.** This does happen. Do not assume the signed figure is right merely because it was signed; establish which of the two is correct before adjusting anything.

### The standard to hold it to

A validation has passed when every difference is *explained*, not when every difference is zero. An unexplained agreement is worth less than an explained difference: the first may be luck, the second is understanding. Record the explanations — they are the working papers for the year, and they are what makes the following year quick.

---

## 10. Summary Checklist for Practitioners

When using OsaBooks to review client books or compile financial statements:

1. **Verify Bank Feed Completeness:** Run `Bank import → Import bank balances` to ensure zero missing or duplicated transactions.
2. **Review Uncoded & Guess Rates:** Ensure that 100% of transactions are confirmed decisions, with zero unreviewed guesses.
3. **Check Inter-Account Transfers:** Confirm that all inter-account sweep and credit card payments are paired as transfer journals, and that no line is both a transfer and coded to an account.
4. **Reconcile Invoices & Debtors:** Verify that customer receipts settle invoices rather than posting directly to revenue.
5. **Reconcile Fixed Assets & Disposals:** Check that capital gains, losses on disposal, and depreciation recovery have been recognised.
6. **Input Opening Balances:** Carry forward opening retained earnings, opening shareholder current accounts, and opening fixed asset values from last year's signed financial report.
7. **Review Tax Adjustments:** Apply the 50% non-deductible entertainment split and remove non-assessable capital gains before finalizing taxable income.
8. **Check for Draft Invoices:** Confirm that only approved invoices are in the figures.
9. **Explain Every GST Difference:** Load the filed returns and record an explanation for each period until nothing is left unexplained.
10. **Inspect Audit Reversals & Lock Dates:** Toggle **Show audit reversals** on the General Ledger report to review prior-period corrections, and verify period lock dates are set once returns are finalised.
11. **Archive a Full Backup:** Download a full JSON backup (which includes the immutable `posted` General Ledger, rules, and history) and retain it with source documents for the statutory 7-year period.

With these safeguards in place, OsaBooks provides an exceptionally rigorous, auditable, and transparent accounting platform for businesses and their professional advisors.
