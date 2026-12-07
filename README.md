# OsaBooks

Free, open-source bookkeeping and tax for businesses, rental properties and personal books, in Australia, New Zealand, the United States and South Korea. Bank files in; a coded double-entry ledger, GST returns, income tax figures and financial reports out.

**[Home page](https://osabooks.app/home/)** · **[Try the demo](https://demo.osabooks.app/)** (sample books in your browser, nothing to install)

Help keep this project moving and free: [![Donate a coffee](https://img.shields.io/badge/Donate-a%20coffee-orange?logo=stripe)](https://buy.stripe.com/28EaEX2sY2Ar7vy49pd7q00)

Point it at your bank exports and, if you have them, the exports from Xero or QuickBooks. It codes transactions from your own past decisions rather than from keywords you type, matches receipts to the invoices they settle, and keeps a ledger that has to balance — so a mistake shows up as a figure that does not add up, rather than as a report that quietly reads wrong.

**Your books, where you choose to keep them.** On your own computer, they are files in a folder you can back up and read without this software, and nothing from them leaves the computer unless you connect a bank feed or an AI. Or online, on your own Supabase project, to work on from any device and share with a bookkeeper or accountant ([how](docs/self-hosting.md)).

**AI is optional.** Without it, OsaBooks codes from your rules and your own past decisions. With it, it can suggest codes for the lines nothing recognises, check a finished year against the [OpenAccountants](https://github.com/openaccountants/openaccountants) guides, and connect to Claude, ChatGPT or another AI app through an MCP connector, so the AI can read your books and suggest entries. Whatever it suggests waits in OsaBooks until you accept it.

## Running it

**On Windows, the easy way:** download [OsaBooks-Setup.exe](https://github.com/hidicker/osabooks/releases/latest/download/OsaBooks-Setup.exe) from the [latest release](https://github.com/hidicker/osabooks/releases/latest) and double-click it. No Node.js needed; OsaBooks opens in a window of its own and keeps your books in a folder called `OsaBooks` in your user folder, and it keeps itself up to date from the releases here. It is not signed yet, so Windows asks you to choose **More info**, then **Run anyway**. How it is built is in [`desktop/`](desktop/README.md). Otherwise:

1. **Install Node.js** — [nodejs.org](https://nodejs.org/), choose the **LTS** build, and accept every default.
2. **Download & Run**:
   - Click the green **Code** button at the top of this GitHub page, select **Download ZIP**, and extract it anywhere on your computer.
   - Double-click **`OsaBooks.cmd`** (Windows) or **`OsaBooks.command`** (Mac).
   - It will install what it needs the first time, then automatically open the app in your browser.
   - To stop it, double-click **`Stop OsaBooks`** in the same folder.

> **Mac users:** On macOS the first double-click may say it is from an unidentified developer. Right-click the file, choose **Open**, then click **Open** again.

### For developers / terminal

```bash
npm install && npm run build
```

```bash
npm run dev --workspace @nzosa/web
```

An app with nothing in it opens on **Start here**, which lists what is needed, in the order it is needed, and says what each optional file adds.

New books use an **Immutable General Ledger** (`JNL-0001`), where confirmed transactions, invoices, bills, pay runs and adjustments commit as sequentially numbered entries and corrections post as audit reversals. Core features include multi-entity accounting, GST/BAS/VAT returns (confirmed lines only by default, with an optional unconfirmed preview), invoicing and emailing, customer deposits and overpayment credits, purchase orders, perpetual inventory and stock adjustments, fixed assets and depreciation runs, NZ/AU/US payroll with an Employee Self-Service Payroll Portal (`/portal/`) and NZ termination leave payouts, monthly budgets, GL cash flow, line-level classes and jobs, copying online books, and `Ctrl+K` / Settings search.

Started either of those ways, your books are files in a folder you can back up and read without this software. Opened as a plain web page with no server behind it, they live in that browser instead — fine for trying it out, wrong for anything you depend on. The [guide for owners](docs/user-guide.md) explains the difference in plain terms; section 19 of the [developer guide](docs/developer-guide.md) explains the mechanism.

## Ask an AI about your books (optional)

`packages/mcp` is a small [MCP](https://modelcontextprotocol.io) server. It lets an AI client on the same machine, such as Claude Desktop or Claude Code, search your transactions and check how much of your coding is done, without the books going anywhere except to the AI you chose to ask. It has no network listener, it never writes to the books, and it can see the one folder you point it at.

```bash
npm install && npm run build
node packages/mcp/dist/server.js --books "/path/to/your/books"
```

For Claude Desktop there is a one-file extension: run `npm run build:mcpb`, then open `packages/mcp/osabooks.mcpb` in Claude Desktop (Settings, Extensions) and choose your books folder when it asks.

Or, by hand, in Claude Desktop's config, add it as a server with that command and arguments. `--entities a,b` limits it to some of the entities in the books, and `--max-rows` caps how many rows one answer can hold.

Be clear about what that means: whatever the AI asks for is sent to the company running it, including payee names and bank references. The tools return figures without free text wherever they can, and mark the text they do return as data. A model that runs on your own machine keeps all of it local. The read-only tools are `list_entities`, `search_transactions`, `search_invoices`, `get_unreconciled_transactions`, `get_coding_progress`, `check_daily_balances` and `list_accounts`.

### Let it suggest (optional)

Started with `--suggest` (in the Claude Desktop extension, the "Let Claude suggest" setting), it can also suggest: `suggest_codes` for uncoded lines, `suggest_split`, `suggest_journal`, `show_in_app` to bring up a page in OsaBooks where it is open, and `list_suggestions`. Each suggestion is checked against the books first (a real line, a real account, a split that adds up, a journal that balances, nothing in a locked period) and kept in `suggested.json` beside the books, never in them. OsaBooks picks them up while it is open: codes show on Reconcile as suggestions to tick, and splits and journals wait under Actions required, opening in the split or journal editor filled in for you to save or decline. Nothing reaches the books until you do.

Books kept online connect the same way through a remote connector: the AI page shows each set of books' address, which Claude (web, desktop or phone), ChatGPT and other apps add as a custom connector, signing in to OsaBooks and allowing it. The connector can read and suggest, nothing else.

## Documentation

| | |
|---|---|
| [Guide for owners](docs/user-guide.md) | What it does, how to set it up, and where your data actually lives. No accounting background assumed |
| [Guide for accountants](docs/accountant-guide.md) | The posting model, the three accounting bases, IRD compliance, and how to validate it against a signed set of accounts |
| [Guide for developers](docs/developer-guide.md) | Architecture, invariants, money and date rules, the formats it reads, deduplication, deployment, and the traps |
| [Hosting it online yourself](docs/self-hosting.md) | Books online on your own Supabase project and web host, step by step, for a person on their own or working with their own AI assistant |
| [Coming next](docs/coming-next.md) | Features still to be built |

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/hidicker/osabooks)

## Status

In use on real books. Import, coding, GST, invoices, fixed assets, reporting and return preparation are built and tested. A full year has been reconciled against a practitioner's signed accounts: the profit and loss, balance sheet and IR10 agree with the filed figures to the dollar, and every GST return difference is explained. Rental properties and personal books are handled the same way: each property its own entity with its owners and GST registration, rental schedules as a practitioner sets them out, and each owner's IR3 from the same books.

Every figure is meant to be checkable, and the guides say how to check it. Do that before relying on it.

## Licence

Copyright (C) 2026 hidicker.

OsaBooks is free software under the GNU Affero General Public Licence, version 3 or later
([LICENSE](LICENSE)), with the additional terms in [NOTICE](NOTICE). You may run, study,
share and change it. If you change it and let other people use your version, including
over a network, you have to offer them its source too, keep the attribution
"OsaBooks, by hidicker" with its link to the [OsaBooks home page](https://osabooks.app/home/),
and call your version something other than OsaBooks. Provided as is, without warranty of any
kind. You remain responsible for what you file.

OsaBooks is free, and donations keep it going: [donate a coffee](https://buy.stripe.com/28EaEX2sY2Ar7vy49pd7q00).
If you pass it on or build on it, please leave the donate button in place. Donations are
voluntary and buy no extra rights.
