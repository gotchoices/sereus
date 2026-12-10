description: A machine can now install, open and remove a party's own private set of tables, with the safeguards that stop two machines which cannot reach each other from creating two conflicting copies of them.
prereq: extension-database-composition, control-extension-row
architecture: docs/cadre/control-replication.md
files: packages/cadre-core/src/extension-manager.ts (new), packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/control-authorization.ts, packages/cadre-core/src/control-database.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/quereus-plugin-sereus/src/compose-extension.ts, packages/quereus-plugin-sereus/src/types.ts, packages/cadre-core/test/extension-manager.spec.ts (new), docs/cadre/extensions.md (new), docs/concepts.md, docs/README.md, docs/cadre/node.md, docs/cadre/control-replication.md, docs/cadre/control-schema.md, docs/cadre/control-convergence.md
difficulty: hard
----

# What landed

`CadreNode` has four methods over control database extensions, and `ExtensionManager` (`packages/cadre-core/src/extension-manager.ts`) holds the rules behind them. An extension is a party's own named, versioned set of tables, stored as Optimystic collections on its control network: ticket 1 built the composition, ticket 2 the owner-signed `CadreControl.Extension` row, and this ticket is the machine-level API over both plus the safeguards that make it safe to call.

- `installExtension(def)` — owner machine only. Commits the empty collections, then writes the row, then returns the handle. An id the party already has a live row for is opened instead, so a repeat install writes and creates nothing.
- `openExtension(def)` — refused when the party has no live row (`ExtensionNotInstalledError`); one handle per id per node, and a second call for an open id answers with the same handle.
- `uninstallExtension(id, { discardQueued? })` — the owner-signed tombstone, with a strand leave's queue rules over it.
- `listExtensions()` — the live rows, or a throw when the read reached no answer at all.
- One new event, `extension:uninstalled`.

The handle (`ExtensionHandle`) carries the `Database`, the write queue, `signOwner(action, fields)` and `ownerKeys()`. There is no `close()`: two components of one app may hold one id, and `stop()` closes them all.

## The three safeguards

**An install refuses while it could fork.** Checked before any write, with `ExtensionInstallRefusedError` code `alone`, on `CadreNode.controlWriteCouldFork()` — `addOwner`'s rule for a sharper version of `addOwner`'s reason.

**A first open on each machine refuses for the same reason.** A cold apply runs `create table`, which invents the collections the installer already created. Coldness is answered where it is actually knowable: `connectToExtension` gained `refuseColdApply`, a hook called after the catalog hydrate and before `apply schema`, and only when this machine's catalog holds no table of this extension. The manager's hook throws `ExtensionOpenRefusedError` (or the install one) when a control write could fork. A warm open is never asked and opens whatever the machine can reach.

**The queue waits for the party's own machines.** `extensionCohortGate` composes the control node's own gate with `controlWriteCouldFork()`, registered through `ExtensionConnectionOptions.cohortReachability`. Its `onChange` is poked from `CadreNode.updateControlSiblingReachability` on both directions of the sibling-reachability edge, and from `refreshAuthorizedControlPeers` when the party gains or loses its last other authorized member — the only membership change the fork predicate can turn on.

## The signing seam

`ExtensionHandle.signOwner` mints an approval over `digest('Ext.<id>', action, partyId, …fields)`. `control-authorization.ts` gained `ExtensionDomain`, `extensionDomain` and `extensionAuthorizationFields` beside `ControlDomain` rather than widening it; `control-database.ts` gained `buildExtensionApprovalMessage`, and all three message builders now go through one `digestAuthorizationFields`, so the byte layout has a single definition.

## One thing this ticket changed that the ticket did not ask for, and why

The ticket's doc requirements say an extension's "SQL cannot reach the control tables". **As ticket 1 shipped, that was false**, and finding out why is also what gave this ticket its coldness signal. The Optimystic plugin keeps ONE catalog tree per network (`tree://optimystic/schema`) and `hydrateCatalog` lists every table in it, across schemas — so an extension's hydrate over a party's control network put the whole `CadreControl` schema into the extension's `Database`. An app could then have written a control row through the extension's handle, outside the control database's write lock and through the extension's own always-on queue.

`connectToExtension` now drops every hydrated schema but its own (`narrowCatalogToExtension`), which both closes that and makes the remaining table count the exact answer to "is this apply cold". The new spec asserts the closure (`select … from CadreControl.OwnerKey` on an extension's database rejects). **Reviewer: this is the change to look at hardest** — see "What to look at hardest" below.

# Use cases, for testing and validation

1. **A founder installs an extension on its own.** `installExtension` with a party of one: no refusal (nothing to fork against), the collections are committed, the row is written, and a write on the handle drains at once. `listExtensions` then names it.
2. **A second machine of the party opens it.** The row replicates; the second machine's first `openExtension` applies the schema to its own catalog. With a sibling reachable it succeeds; with none it is refused `alone` and the app retries on `control:connected`. This is the arm no spec here can reach — it needs two nodes, and it belongs to ticket 4's integration scenario.
3. **A write made while the party's machines are unreachable.** The commit resolves out of the queue, `handle.offline.entries()` names it, and it is sent when a machine of the party becomes reachable — the gate's `onChange` is what makes that immediate rather than a wait for the next recheck. Ticket 4 owns the two-machine proof.
4. **An uninstall with unsent writes.** Refused, naming the transactions; allowed with `discardQueued`, which withdraws what can be withdrawn and warns about the rest. The handle is closed and `extension:uninstalled` is emitted either way the row goes.
5. **An extension whose row another machine tombstoned.** The `Extension`/`Revocation` watch runs the diff, closes the handle and emits the event.
6. **An app asking for an owner approval.** `handle.signOwner('publish note', [noteId])` prompts the node's owner backend once, and the app verifies the stored pair against `handle.ownerKeys()` in TypeScript — an extension's SQL cannot.
7. **A memory-storage embedder.** `openExtension` fails with ticket 1's `ExtensionJournalNotDurableError` (a `MemoryKVStore` journal) or, with no `CadreNodeConfig.storage` at all, `ExtensionStorageUnavailableError`. Both reach the caller unwrapped.

# Tests

One new file, `packages/cadre-core/test/extension-manager.spec.ts`, five cases. It drives a real control node, a real control database and real file-backed storage; `controlWriteCouldFork` is injected, because it is `CadreNode`'s predicate, tested where it lives (`addOwner`'s refusal), and this layer's whole contract is what it does with the answer.

- **"refuses while this machine can reach none of the party's other machines, and writes nothing"** — the install refusal, its code, that no row was written, and that the same install succeeds once the predicate flips. The rule the whole design rests on.
- **"records the party's consent, gives the tables their collections, and hands back a writable database"** — install, write, drain, read back, `listExtensions`, that `CadreControl.OwnerKey` is NOT reachable from the extension's database, that the control database still answers over the same node, and that a repeat install returns the same handle rather than writing a second row.
- **"refuses the first open on this machine while it is alone, and allows a later one"** — both arms in one case, because the difference between them is the subtle part. The cold state is built by recording the row through `ControlDatabase.insertExtension` without applying the schema here, which is exactly the state another machine's install leaves. Then: refused while alone, allowed once not, and a fresh manager over the same storage opens it while alone and re-emits nothing (`diff schema` empty).
- **"refuses while the write queue holds transactions, and discards them when told to"** — the queue refusal with its `transactionIds`, that nothing was written or discarded, then the `discardQueued` arm through to the closed handle and the event.
- **"closes an open handle whose row the party has tombstoned elsewhere"** — `reconcileOpenExtensions`' diff, driven by a tombstone written straight to the control database.

No test was written for: the watch registration, the `CadreNode` method wrappers, the one-handle-per-id map (asserted as part of case 2 above, since a repeat install goes through it), the extension id rule (ticket 1's), or the `Ext.` domain's disjointness from the control domains (two string literal sets, which a type already keeps apart).

# What to look at hardest

- **`narrowCatalogToExtension`, and its one priced consequence.** The hydrate registers one Optimystic connection with the `Database`, named after the first table it hydrated, which may be a schema this then drops; the extension's own first touch then registers a second rather than adopting it. Upstream's note on `OptimysticVirtualTableConnection.commit` prices what an extra registered connection adds to every commit — **this was not measured here**, only reasoned about from that note, and the comment at the site says so. If it matters, the measurement is a warm extension commit with and without the narrowing.
- **Whether the control database should be narrowed too.** The leak runs both ways: `ControlDatabase`'s own hydrate now finds an installed extension's tables and leaves them in its catalog. Judged harmless (`apply schema CadreControl` is scoped, every empty-collection step names its schemas, nothing in cadre-core reads an extension's tables through the control database) and recorded as an accepted-tradeoff `NOTE:` at `loadSchema` plus a limits item in the new doc. A reviewer may disagree about where that line goes.
- **The install's residual window.** `controlWriteCouldFork` is checked before `createEmptyCollections` AND again inside the connect's cold-apply hook, so the window before the collections are committed is small; the window before the ROW is written still spans the owner approval, and an install that commits it alone is only logged. Recorded as a limit, following `addOwner`.
- **The gate's membership edge.** It fires only when the party crosses between "has other authorized members" and "has none", which is precisely what `controlWriteCouldFork` reads today. If that predicate ever widens, this edge has to widen with it, and nothing couples them.
- **`uninstall` only checks the queue of an extension open on this machine.** Transactions left in the journal by an extension this run never opened are not seen, and a later open is refused because the row has gone — so they stay in the journal with nothing that will send them. Recorded as a limit. The alternative (opening the extension to reach its journal) would make an uninstall refusable for an unrelated reason.
- **A failed install closes the handle it had opened.** If another caller concurrently opened the same id, it is closed under them. Contrived (installing and opening one id at once) and the comment says what the choice is.

# Tripwires parked

- `compose-extension.ts`, at the apply: an extension's `apply schema` writes into the SAME catalog collection as the control database's own. No overlap today — the control apply runs inside bring-up, before any extension can be opened — but a control schema migration on a node with an extension open could conflict on that collection.
- `compose-extension.ts`, at `narrowCatalogToExtension`: the extra registered connection above.
- `control-database.ts`, at `loadSchema`: the accepted tradeoff for the reverse leak, with its revisit condition (an unqualified statement over that catalog, or the extra records showing up in the control start's storage-op budget).
- `tickets/backlog/debt-cadre-node-doc-at-its-word-budget.md` gained a measured arm: `docs/cadre/node.md` is at **5,997** of 6,000 words. The paragraph this ticket owed it was written at 62 words, failed the gate at 6,042, and landed as a 19-word duty-list item; the two facts that did not fit (an extension is kept out of the budgeted control start; a first open is refused while the machine is alone) are stated in `docs/cadre/extensions.md` instead. Three words of headroom remain.

# Docs

New `docs/cadre/extensions.md`: the model and the three things keeping an extension out of `CadreControl`; install and why it refuses while alone; a first open on each machine; writes are always queued, pointing at `docs/strands/writes.md` for what a local acknowledgement promises; the trust boundary; versions, pointing at the control schema's own rules; **"Give each row one writer"** with the two consumer shapes; uninstalling; and ten limits and accepted tradeoffs.

Also: the glossary term in `docs/concepts.md`; the index entry in `docs/README.md`; a related-document link from `control-replication.md` and `control-schema.md`; one paragraph in `control-convergence.md` saying an extension's writes do not use the alone-write queue at all; and the duty-list item in `node.md`.

The ticket's own limits bullet about a party founded before control schema version 6 was written as ticket 2's review corrected it: the party cannot list its extensions at all until one of its own machines is reachable, `listExtensions` throws `ExtensionsUnreadableError` rather than answering empty, and nothing on that path may create the missing collection.

# Validation — read this before trusting the numbers

- `yarn workspace @serfab/cadre-core typecheck` — clean (covers `src/` and `test/`).
- `yarn workspace @serfab/quereus-plugin-sereus exec tsc --noEmit` — clean. Both packages build.
- `yarn lint` — clean, including `check:docs` over 77 Markdown files.
- `yarn workspace @serfab/cadre-core vitest run test/extension-manager.spec.ts` — **5 passed**, run at 19:49 against a freshly built `@quereus/quereus`.

**The test suites could not be re-run after that.** `../quereus`'s `dist` went stale minutes later (`packages/quereus/src/util/comparison.ts` touched at 19:57 with no later dist write), and the stale-build guard has refused every run since; per `tickets/rules/sibling-repos.md` it was not built from here. So:

- The five cases above passed, but **three behaviour-neutral refactors landed after that run and have only been typechecked**: `OpenExtension` lost a redundant `database` field (the handle now closes `connection.database`), `open` and `install` were factored onto a shared `openInstalled` so a repeat install costs one control read instead of two, and the `install`/`uninstall` paths gained the `onUninstalled` report on a closed handle.
- **The full `@serfab/cadre-core` suite and the `@serfab/quereus-plugin-sereus` suite were not run at all on this tree.** The plugin suite is the one that matters most of the two: `compose-extension.ts` changed, and `test/extension-database.spec.ts` (ticket 1's five cases, in cadre-core) exercises the connect this ticket altered — in particular its warm-reconnect case, which now hydrates and then narrows.
- No `tickets/.pre-existing-error.md` was written: nothing failed. A blocked suite is not a failing test.

**First thing for the review pass: re-check sibling freshness, then run `yarn workspace @serfab/cadre-core test` and `yarn workspace @serfab/quereus-plugin-sereus test` in full.** If `../quereus` is still stale, the review is blocked on the sibling's build and should say so rather than guessing.
