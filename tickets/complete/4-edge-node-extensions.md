description: A phone or browser app can now ask for its own private table set, proven against the two things apps asked for: a private note on an invitation, and a reading position that follows a person between their devices.
architecture: docs/schema-guide.md
files: packages/cadre-core/src/edge-node/edge-node.ts (the four methods, `requireRunningNode`, the `shutDown` comment), packages/cadre-core/src/edge-node/index.ts (why the extension types are not re-exported here), packages/cadre-core/src/index.ts (`EXTENSION_SCHEMA_VERSION_TAG`), packages/cadre-core/src/extension-manager.ts (`installing`, `installingVersion`, `whileInstalling`, `composeThenRecord`, `reconcileOpenExtensions`, the `openOnce` stop guard), packages/cadre-core/test/extension-manager.spec.ts (`approvingAfter`, the install-window case), packages/integration-tests/src/scenarios/extension-rows-converge.integration.ts (new), packages/cadre-core/README.md, docs/schema-guide.md, docs/architecture.md, docs/cadre/extensions.md, docs/contributing/topology-coverage.md, docs/api.md
----

# What landed

Fourth of five tickets for control database extensions. `cadre-node-extensions` built the machine-level API on `CadreNode`; this one puts it where a phone or browser app can reach it, and proves the whole mechanism over two real machines.

**The edge node surface.** Four methods on `EdgeNode` — `installExtension`, `openExtension`, `uninstallExtension`, `listExtensions` — each a pass-through to the `CadreNode` method of the same name. The install and the uninstall run through `inTurn`, because they write the party's control rows; the open and the list do not, so an app can list the party's extensions or re-open one while a join is waiting for a member. All four refuse while no node runs, in the same words as every other node-naming method there: the refusal is one `requireRunningNode`, so `onRunningNode` and the two direct callers cannot drift apart.

**No new platform hook, and no `SavedStart` field.** An extension journals into the key-value store of the `NodeStorage` the platform has already opened for the control scope, so every platform in the repository has one for free. `def` — the id, the schema text and the version that text declares — is a build artefact of the app, so nothing about an extension is saved with the start and the app opens after every start, the way it calls `addStrand`.

**The close ordering was checked, not assumed.** `EdgeNodeRuntime.shutDown` awaits `node.stop()`, whose cleanup closes every extension handle before the control database closes and before the `finally` closes the platform's stores — which matters because the journal lives in the store that line closes. A handle kept across a stop fails loudly: its `Database` is closed, so every statement throws.

**Three fixes in `ExtensionManager`, one from the implement pass and two from the review.** The implement pass found and fixed the first: `reconcileOpenExtensions` closed an install's own handle, because between the empty collections and the owner-signed row the party has no live row for the id, and the reconcile read that as consent withdrawn. The review closed the window the fix left and a resource leak beside it — both below.

**`EXTENSION_SCHEMA_VERSION_TAG` is re-exported from `@serfab/cadre-core`,** for the reason the extension id checks beside it already are: the schema text is written in the application, which holds this package and not `@serfab/quereus-plugin-sereus`, and a hand-typed tag name fails only at the connect.

**Docs.** `docs/schema-guide.md` — "Party-private app state" is rewritten (the store exists now) and its closed limit dropped; `docs/architecture.md` has an `### Extensions` subsection under the control network; `docs/cadre/extensions.md` gains "The calls an application makes" and two worked examples under "Give each row one writer"; `docs/contributing/topology-coverage.md` has the new scenario's row; `packages/cadre-core/README.md`'s API map has a row for the four calls.

Implemented by `ticket(implement): edge-node-extensions`.

# What it is proven by

`packages/integration-tests/src/scenarios/extension-rows-converge.integration.ts`, two tests over one party of two machines on file-backed storage (the composition refuses a volatile journal outright, so a memory-backed party cannot run extensions at all):

- **The invitation note** (gotchoices/sereus#24). Install on A with B connected, write a note keyed by an invitation token, drain, watch B observe the party's row, open on B for the first time, read the note back, and check that a second open on B answers with the same handle.
- **The reading position** (gotchoices/sereus#6). Install on A with B connected; stop B; wait until A reaches no sibling; insert a row keyed by strand id and A's own control peer id. The statement resolves — that is the local acknowledgement — and the transaction is queued and persisted, stays queued past the queue's re-check base, and then says it is waiting for the cohort. A is stopped with it still journaled, started again, and re-opens the extension (warm catalog, so no sibling needed); the connect's hydrate puts the transaction back. B returns, the two are dialed together, the transaction commits, and B reads the row.

Plus one case in `packages/cadre-core/test/extension-manager.spec.ts`: an install survives a reconcile that runs inside its own window, driven deterministically through the manager's own owner-signer dependency rather than raced for.

# Review findings

## Checked

The implement diff was read before the handoff summary: the four `EdgeNode` methods and the two helpers behind them, the `ExtensionManager` install/reconcile change, the new spec case and the new scenario in full, and every doc edit. Then, by reading and by running:

- **The two refusals an `EdgeNode` call makes.** `requireRunningNode` is reached by all four, and the two that do not run in turn are `async`, so a call before a start or after a stop rejects rather than throwing synchronously out of a method typed to return a promise.
- **Whether skipping `inTurn` for the open and the list is safe.** It is for the list. For the open it was not, and that is the leak below: `inTurn` had been the only thing serializing an open against a stop.
- **The close ordering the handoff claims.** `CadreNode.cleanup` nulls the manager, closes every handle, then closes the control database and stops the control node; `EdgeNodeRuntime.shutDown` closes the platform's stores only after that returns. The comment at the `finally` is accurate.
- **That nothing else is owed the new surface.** `EdgeNode.on` is generic over `CadreNodeEvents`, so an app already subscribes to `extension:uninstalled` with no change here; `docs/api.md` carries that event row and the error rows from the previous ticket. The one place that was owed something and did not get it was the package README's API map, fixed below.
- **The reconcile's own window, closely**, because the implement pass's fix and its comment claimed to close it "in both directions". It did not. See below.
- **Both tests, as code under review.** Neither restates the implementation and neither mocks anything this repository owns; the spec case is the reproduction of the bug the implement pass fixed, and the two scenario tests pin the two capabilities applications asked for. Nothing was cut and nothing was added.
- **Every doc claim against the code it describes,** including the files the change should have touched: `docs/cadre/node.md` (already carries its duty item from the previous ticket), `docs/concepts.md` (already carries the glossary entry), `packages/cadre-rn/README.md` (lists no per-call API, so owes nothing).

## Found and fixed in this pass

- **The reconcile still closed a finished install's handle.** The implement pass guarded the reconcile with a snapshot of the in-flight set taken before its read and a second check after it, which covers an install in flight at either end of the read — but not one that both claims and releases while the read is in flight, which is in the set at neither end. Such a read can miss the row (it began before the row was written) and then find no claim, so it closes a healthy extension's database under the app and reports it uninstalled. The claim now also bumps a counter, in one `whileInstalling` subroutine so a claim cannot be taken or dropped without counting it, and the reconcile abandons the round when the counter moved at all — the watch's backstop runs another. Narrow (the read has to outlast two commits) but not conditional: nothing about it waits on a future feature.
- **An open racing the node's own stop leaked a composition.** `openOnce` registered its entry with no regard for `closeAll`, which releases the handles it finds and nothing added after it. An open whose control read was in flight when the stop began resumes after `closeAll` has run, composes over a control node that is still up, and registers a queue timer and a transaction bridge that nothing will ever close. `openOnce` now refuses once the manager has stopped. **This reverses a decline recorded by the previous ticket's review** ("`ExtensionManager.stopped` guards only `reconcileOpenExtensions`... the only caller that could reach a stopped manager is a test holding one directly") on both grounds the rules allow: that reasoning missed the in-flight caller, which holds the manager across the null that was supposed to stop it; and the facts changed here, because `EdgeNode.openExtension` deliberately does not run in turn with `stop()`, so an app backgrounding itself reaches exactly this path.
- **The section comment misclassified the open.** It said the two calls that skip the turn "only read". A machine's first open applies the extension's schema to its own catalog, which can create collections — that is the whole reason that one open is refused while the machine is alone. The comment now says what the open can do and why the turn would not have prevented it either.
- **The new scenario reimplemented a harness helper.** Its `awaitPairCohort` polled `readCohort(...).length >= 2` through a raw `waitUntil`, which is what `waitForCohortOn` in `harness/control-cohort.ts` already does — and better: it validates the ask up front, and on a timeout reports the cohort it actually saw and the last probe error instead of a generic message. Now calls it. (`harness/node-fixtures.ts` carries the same raw loop in `bootConnectedPair`; left alone, as it is outside this change.)
- **The package README's API map had no row for extensions.** It promises a row per task an app does and links each to `docs/api.md`; the four calls are an app-facing task area and were missing. Added.

No test was added for any of the above. The two fixes are a race guard and a refusal on a stopped object, neither of which a test at this layer can schedule honestly; the misclassified comment and the README row are not behaviour. The spec case the implement pass wrote still covers the reconcile window it was written for — it drives the reconcile with the install in flight, which the in-flight claim still skips.

## Found and deliberately left

- **The scenario does not build on `bootConnectedPair` or `bootPair`, and no harness file was widened.** Re-derived the implement pass's reasoning and it holds: `bootPair`'s genesis-before-B ordering makes the install either refused or committed by a one-member cohort, and `bootConnectedPair` has the right ordering but exposes no keys, party id or storage seam — all three of which the restart arm and the file-backed journal need. Two existing scenarios (`strand-offline-waits-for-party-machine`, `control-offline-read-after-restart`) assemble their own party from the same harness pieces for the same reasons, so this is the suite's established shape rather than a shortcut. Left as a clean place for a later ticket to widen the pair fixtures, with three scenarios then sharing it.
- **The extension types are not re-exported from `@serfab/cadre-core/edge-node`,** although the implement ticket's own task list asked for it. Agreed with the implementer's reversal: `EdgeNode.finishStrandMove` returns a type that is likewise only on the root entry, every app already imports from both, and a second import path for one type invites two spellings of it. The comment at `edge-node/index.ts` says where they live and why.
- **No `cadre-client` wrapper** for the four calls. The decision and its revisit condition are written at `docs/cadre/extensions.md` — "The calls an application makes"; the reasoning (cadre-client does not wrap a strand's database either) checks out against `StrandInstance.database`.
- **Two items in `docs/api.md` now carry a claim with no reason,** because the new edge-node line was paid for by trimming them. That is a real cost and the document has one word left, so it is not fixable here: recorded as a fifth arm on `backlog/debt-cadre-node-doc-at-its-word-budget`, with the measurement and the proposed cut.
- **The scenario proves neither refusal, and asserts the queue's reason only after the hold.** Both re-checked and both correct as left: the refusals are the unit spec's, which drives the party's reachability directly instead of arranging it over a network, and the reason is genuinely not known at the instant the insert resolves, because the commit returns as soon as the transaction is queued.
- **The restart arm reconnects with a hand-dial,** so the scenario does not show two restarted machines finding each other unaided. Correctly stated in the file's own header and in the coverage map's "not covered" column; a restarted machine listens on a fresh port, so the address the party's rows carry for it is stale.
- **No reference-app user interface.** Parked by the implement pass as `backlog/feat-reference-apps-show-a-private-invitation-note`; this ticket ships the mechanism only.
- **No `.release-notes.pending.md` entry.** Checked and skipped for the reason the previous ticket's review gives: the feature is mid-sequence (`extension-move-between-cadres`, `node-extension-host`, `cadre-cli-loads-extensions` and `cadre-host-enables-extension-packages` are all still in `implement/`), so a note written now would be rewritten by whichever ticket finishes the feature.

## Tripwires

One parked, at `ExtensionManager.install` in `packages/cadre-core/src/extension-manager.ts`: **an id is not single-flight across the whole install.** Two concurrent installs of the same id each compose, and the second registration replaces the first, leaving that composition with nothing to close it. `EdgeNode` cannot reach it — its installs run in turn with one another, and the second then finds the row and opens instead — so this is conditional on a program holding `CadreNode` directly and installing one id from two places at once. The `NOTE:` says what to do if that turns up: make the claim the single-flight gate as well, rather than only the reconcile's guard.

The implement pass's own tripwires were re-read at their sites and still state their conditions correctly: the temp-directory removal retry in the new scenario, and the three from `cadre-node-extensions`.

## Tickets

None filed. The two defects were fixable in this pass, the single-flight install is conditional and parked as a tripwire, and the one finding that is neither — `docs/api.md` at its word budget — is the fifth instance of a class that already has a ticket, so it went there as an arm rather than as a new ticket of its own.

# Gates run on this tree

- `yarn lint` (ESLint plus `check:docs` over 77 Markdown files): clean, twice — before and after the review's edits.
- `yarn typecheck` (every workspace, plus the three coverage checks): clean, twice.
- `yarn workspace @serfab/cadre-core test`: **217 files, 2,870 passed / 1 skipped**, on the reviewed tree, including the six cases of `extension-manager.spec.ts`.
- The new scenario, on the reviewed tree after `yarn workspace @serfab/cadre-core build`: **1 of 1 green**, both tests (12 s and 18 s), and it left no directory behind in the OS temp area. The implement pass measured 6 of 6 on its own tree.
- Not run: the full `@serfab/integration-tests` suite, whose wall clock is well past what a ticket can hold, and `@serfab/quereus-plugin-sereus`, which neither pass touches.
- The sibling `../quereus` dist was stale for about ten minutes in the middle of this pass and again right after it, its owner editing `schema-differ.ts` and the catalog rendering; nothing was built there, and every run above was taken in the window when its owner had rebuilt it. A second scenario run was refused by the guard afterwards and was not forced.

No `tickets/.pre-existing-error.md` was written: nothing failed.
