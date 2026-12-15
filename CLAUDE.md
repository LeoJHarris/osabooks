# OsaBooks Development Rules

Every code change touching ledger posting, transactions, invoices, bills, payroll, fixed assets, inventory, FX, tax returns, storage, locks, or AI/MCP MUST uphold the 12 Fundamental Principles in `docs/accounting-principles.md` (also mirrored in `.agent/rules/accounting-principles.md`):

1. **P1 (Double-Entry):** Integer `Cents` only; every posted entry has ≥ 2 lines summing to exactly `0`; Balance Sheet `imbalance === 0`; ISO `YYYY-MM-DD` dates.
2. **P2 (Immutable GL):** Financial events commit sequentially numbered `LedgerEntry` records into `posted.entries`. Never mutate or delete an existing `posted.entries[id]` or `posted.reversals[id]`.
3. **P3 (Reversal-Only Corrections):** Never edit, void, or undo a posted entry in place. Always use `reverseEntries()` / `reverseAndRepost()` (expanding `groupId` atomically) so every correction leaves an audit trail in the GL.
4. **P4 (Future-Only Settings):** Changing rules, chart, payroll accounts, asset rates, FX rates, item COGS accounts, or entity shares must NEVER retroactively shift already-posted entries. Exception, as Xero: an account's type is read from the current chart by every report, for all dates including locked periods, after a warning; posted entries are not touched. Do not introduce fuzzy account-matching heuristics on read.
5. **P5 (Explicit Posting):** Drafts/unconfirmed lines may preview live, but nothing enters `posted` without an explicit user action. Calendar time (`localToday()`) must never silently mutate posted GL balances.
6. **P6 (Lock-Date Sovereignty):** Year and GST locks (including `claimIn` and preventing unconfirmation of locked lines) must be enforced on both client and server (`42501`). Never swallow `LockedChange` or `ReadOnlyChange` in `.catch()`/`.then()`, and never record History events when a save is refused.
7. **P7 (Sub-Ledger Tie-Out):** AR, AP, Bank, Inventory, Fixed Assets, Payroll, GST, and Inter-Entity sub-ledgers must reconcile to GL control accounts to the exact cent. Every `paidOutside` settlement must post an explicit balancing leg.
8. **P8 (Tax Determinism):** Freeze `taxType`, `taxBase`, `taxBasis`, and `claimIn` on posted lines. Never silently assume unconfirmed lines are taxable on a filed GST return.
9. **P9 (Multi-Entity & FX):** Freeze `entityId` per line; commit inter-entity companions under the same `groupId`. Freeze FX rates at posting time (never silently pass through 1:1 when rates are missing); revalue foreign bank accounts AND open foreign AR/AP at balance date.
10. **P10 (Non-Destructive Imports):** Never mutate raw imported bank transactions in place; never silently drop ambiguous duplicates.
11. **P11 (Human-in-the-Loop AI/MCP):** AI and MCP tools may only read or stage suggestions (`suggested.json`); never auto-post to `posted`.
12. **P12 (Attribution, RBAC & Portability):** Record `postedAt`/`postedBy`; use explicit Postgres role lists without implicit widening; preserve zero-dependency JSON portability and 0¢ parity.

## Verification

Always run `npm test` (which executes `packages/core/test/accounting-principles.test.js`) before finishing any change.

## Releases

A go-live (the owner's go-ahead, given for each change) means **all six places** below. Anything left out is named in the report to the owner, never skipped quietly. **Every rollout includes Pro** (places 2, 3 and 5, and the filing service in 6) unless the owner says it is just local: never ask whether Pro is included. Each go-live ends with `node tools/release-check.mjs`, its output shown to the owner; anything it calls BEHIND is either done or explained.

1. **osabooks.app and demo.osabooks.app**: `git push -q origin main && gh workflow run deploy.yml --ref main -f target=both`, then `gh run watch <id> --exit-status`.
2. **direct.osabooks.app** (OsaBooks Direct; the same deploy also serves the older pro.osabooks.app): in `osabooks-pro`, `git fetch -q upstream && git merge -q --no-edit upstream/main && npm run build -w @nzosa/core && npm test`, then `git push -q origin` and `powershell -ExecutionPolicy Bypass -File pro/web/deploy.ps1`.
3. **The owner's local copy** (`osabooks-pro`, port 3210, started with `OsaBooks.cmd`): the merge in step 2 updates the page, which rebuilds itself. If server code changed (`apps/web/server.js`, `packages/core`, and the rest of `SERVER` in the check), restart it with `Stop OsaBooks.cmd` then `OsaBooks.cmd`. Fixes built but not yet live can be merged here from the local open checkout (`git fetch <open checkout> main`) so the owner can see them first.
4. **OsaBooks for Windows**: `gh workflow run desktop-installer.yml -f tag=vYYYY.MM.DD` (a second that day `-2`). It makes a draft release; publish it only with the owner's go-ahead (`gh release edit <tag> --draft=false`). Installed copies update from the published release.
5. **OsaBooks Pro for Windows**: built and signed on the owner's computer, published to `hidicker/osabooks-pro-releases`: the steps in `pro/README.md`, "Releases and updates". Never without its `.sig`.
6. **Server functions, the filing service and database migrations**: only those that changed, each with the owner's approval (`deploy-functions.yml`; migrations by hand). The check lists functions changed since the last deploy. It cannot see migrations: say which were applied. The filing service (filing.osabooks.app, on filing-1) is redeployed whenever `pro/filing` or `packages/core` changed: in `osabooks-pro` after the merge in step 2, `npm run build` then `bash pro/filing/deploy.sh`, which ends by printing the commit it is running. The check reads that commit from the service's `/health` answer and says BEHIND when Pro has changed `pro/filing` or `packages/core/src` since.

A Windows release is needed only when app code changed (`apps/web`, `packages/core`, `packages/mcp`, `desktop`), which is nearly every release. If the owner says to leave the Windows programs for a batch, say so in the report, and the check keeps showing them BEHIND until they are done.
