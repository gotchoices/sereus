description: A phone or browser app can now ask for its own private table set, and it is proven against the two things apps asked for — a private note on an invitation, and a reading position that follows a person between their devices.
architecture: docs/schema-guide.md
files: packages/cadre-core/src/edge-node/edge-node.ts (the four methods, `requireRunningNode`, the `shutDown` comment), packages/cadre-core/src/edge-node/index.ts (why the extension types are not re-exported here), packages/cadre-core/src/index.ts (`EXTENSION_SCHEMA_VERSION_TAG`), packages/cadre-core/src/extension-manager.ts (`installing`, `composeThenRecord`, `reconcileOpenExtensions`), packages/cadre-core/test/extension-manager.spec.ts (`approvingAfter`, the install-window case), packages/integration-tests/src/scenarios/extension-rows-converge.integration.ts (new), docs/schema-guide.md, docs/architecture.md, docs/cadre/extensions.md, docs/contributing/topology-coverage.md, docs/api.md
difficulty: medium
----

# What landed

Fourth of five tickets for control database extensions. `cadre-node-extensions` built the machine-level API; this puts it where an app can reach it and proves the whole mechanism over two real nodes.

**The edge node surface.** Four methods on `EdgeNode`, each a thin pass-through to the `CadreNode` method of the same name. `installExtension` and `uninstallExtension` run through `inTurn`, because they write to the control database and create storage; `openExtension` and `listExtensions` do not, so an app can list or re-open while a join is waiting for a member. All four refuse while no node runs, in the same words as every other node-naming method — the refusal was extracted into `requireRunningNode` so `onRunningNode` and the two direct callers cannot drift, and the two direct callers are `async`, so the throw is a rejection rather than a synchronous throw out of a method that returns a promise.

**No new platform hook, and no `SavedStart` field.** An extension journals into the `kv` of the `NodeStorage` the platform already opened for `controlStorageScope(partyId)`. The section comment in `edge-node.ts` says why `EdgeNodeStorage.offlineJournal` must not be routed there (a second key-value store over one handle cannot see the first's unflushed writes).

**The close ordering was checked, not assumed.** `EdgeNodeRuntime.shutDown` awaits `node.stop()`, whose `cleanup()` closes every extension handle before the control database closes and before the `finally` calls `EdgeNodeStorage.close()`. A comment at that `finally` records it, because the journal lives in the store that line closes. A handle whose node has stopped fails loudly: its `Database` is closed, so every statement throws Quereus's `MisuseError`.

**One bug fixed in `ExtensionManager`, found by this ticket's scenario.** `reconcileOpenExtensions` closed an install's **own** handle. Between the empty collections and the owner-signed row the party has no live row for the id, and the reconcile — driven by the node's `Extension` watch and by that watch's periodic backstop — read that as consent withdrawn. The install then failed with `MisuseError: Database is closed` from inside `createEmptyCollections`, naming nothing useful. `install` now claims the id in a set before the handle is registered and releases it after the row is written; the reconcile skips an id claimed either before its read or after it, which closes the window in both directions. Reachable in production without a short reconcile: any `Extension` or `Revocation` change landing during an install drives the same watch.

**`EXTENSION_SCHEMA_VERSION_TAG` is now re-exported from `@serfab/cadre-core`,** for the reason the extension id checks beside it already are: the schema text is written in the application, which holds this package and not `@serfab/quereus-plugin-sereus`, and a hand-typed tag name fails only at the connect.

**Docs.** `docs/schema-guide.md` → "Party-private app state" is rewritten (the store exists; the strand-table arrangement keeps only what is still true of it, and the no-migration point is sharpened to say the app moves its own rows), and its now-closed limit is dropped. `docs/architecture.md` has an `### Extensions` subsection under the control network. `docs/cadre/extensions.md` gains "The calls an application makes" (the four calls, the handle's lifetime, two apps in one cadre, and the no-`cadre-client`-wrapper decision with its revisit condition) and two worked examples under "Give each row one writer". `docs/contributing/topology-coverage.md` has the new scenario's row. `docs/concepts.md` already had the **extension** glossary entry — `cadre-node-extensions` added it, so nothing was needed.

# How to exercise it

## The new scenario

```
yarn workspace @serfab/integration-tests exec vitest run extension-rows-converge
```

Two tests over one party of two machines on file-backed storage (the composition refuses a `MemoryKVStore` journal outright, so a memory-backed party cannot run extensions at all).

**The invitation note** (gotchoices/sereus#24). Install on A with B connected, write a note keyed by an invitation token, wait for the queue to drain, watch B observe the party's `Extension` row, open on B for the first time, read the note back, and check that a second `openExtension` on B answers with the same handle.

**The reading position** (gotchoices/sereus#6). Install on A with B connected; stop B; wait until `A.hasReachableControlSibling()` is false; insert a row keyed by strand id and A's own control peer id. The statement resolves — that is the local acknowledgement — and the transaction is `queued` and `persisted`, stays queued past the queue's re-check base, and then says `waitingFor: 'cohort'`. A is stopped with it still journaled, started again, and re-opens the extension (warm catalog, so no sibling needed); the connect's hydrate puts the transaction back. B returns, the two are dialed together, the transaction commits, and B reads the row.

## Things to try by hand

- `openExtension` before a start and after a stop, on an `EdgeNode`: both reject with "The edge node is not running; start it first".
- A handle kept across `EdgeNode.stop()`: any statement on it throws `MisuseError: Database is closed`. That is the intended failure, and the uninstall case in `extension-manager.spec.ts` already asserts the same thing after a tombstone.
- An install on a party whose reconcile backstop is short (`reconcileMs: 2_000` in the harness, `network.controlCohort.reconcileMs` in a config): before the fix above this failed every time.

# Gaps and judgement calls — read these first

- **The scenario does not build on `bootPair`, which the implement ticket asked for.** `bootPair`'s genesis-before-B ordering makes the install either refused (B is vouched and A is alone, so `controlWriteCouldFork` is true) or committed by a one-member cohort and therefore not reliably readable on B. `bootConnectedPair` has the right ordering but exposes no keys, party id or storage seam, and the restart arm and the file-backed journal both need all three. So the file carries its own `withParty`, assembled from harness pieces — `controlNodeConfig`, `makeOwnOwner`, `admitMember`, `connectControlNodes`, `readCohort`, `captureRawStorage` with `fileNodeStorage` — which is the shape `strand-offline-waits-for-party-machine.integration.ts` and `control-offline-read-after-restart.integration.ts` both take, for the same reasons. **No harness file was changed.** A reviewer who would rather see the pair fixtures widened (a storage option on the opts, keys and party id on the return) has a clean place to do it, and three scenarios that would then share it.
- **The extension types are NOT re-exported from `@serfab/cadre-core/edge-node`,** although the implement ticket's TODO said to export them there. `EdgeNode.finishStrandMove` returns `StrandMoveReport` and that type is likewise only on the root entry; every app already imports from both entries; and a second import path for one type invites two spellings of it. `edge-node/index.ts` carries a comment saying where they live and why. One line to reverse if the reviewer disagrees.
- **`docs/api.md` was 10 words from its 6,000-word budget.** The new edge-node line was paid for by tightening two clauses in the Extensions section that stated mechanism `docs/cadre/extensions.md` owns ("gives the extension's tables their collections", "applies the schema to its own catalog") — both bullets already link there. If that trade is wrong, the answer is a split of api.md, not a larger budget.
- **The scenario proves neither refusal.** An install while alone and a machine's first open while alone are `extension-manager.spec.ts`'s, which drives `controlWriteCouldFork` directly instead of arranging reachability over a network. In a two-machine harness the cold-open refusal is also awkward to reach honestly: it is gated on the opening machine believing the party has machines it cannot reach, which needs that machine's trusted-owner anchor populated and its sibling cut.
- **`waitingFor` is asserted only after the hold, not at the insert.** The commit resolves as soon as the transaction is queued, which is before the drain has asked the gate anything, so the reason is `undefined` at that instant. Found by running it, not reasoned out.
- **The restart arm reconnects with a hand-dial.** A restarted machine listens on a fresh port, so the address the party's rows carry for it is stale, and its self-republish while alone is local-only. So this scenario does not show two restarted machines finding each other on their own — the dial only forms the cohort, and the drain after it is the behaviour under test.
- **Both machines pin the party's owner key, and that is load-bearing on the one that restarts.** The trusted-owner anchor is `MemoryTrustedOwnerStore` here, so a restarted machine that pinned nothing comes back authorizing nobody; `controlWriteCouldFork` then answers false, the queue gate stands open, and the held write commits alone — the second test's premise evaporates silently rather than failing. The scenario header states this.
- **Adjacent to a known-fragile class.** `tickets/.pre-existing-known.md` lists `control-write-while-alone-convergence.integration.ts` as blocked under `control-db-cross-node-convergence-halted` (a block committed by a one-member cohort is not reliably readable on a machine that joined after it). Every row this scenario asserts is deliberately committed with both machines in the cohort, so it should stay off that path — the install waits for B, and the write-while-alone is held by the queue rather than committed. 6 of 6 whole-file runs green here, but anyone re-measuring should know the class exists.
- **No reference-app UI.** Parked as `backlog/feat-reference-apps-show-a-private-invitation-note`; this ticket ships the mechanism only.
- **No `.release-notes.pending.md` entry,** on the same reasoning `cadre-node-extensions`'s review recorded: the feature is mid-sequence (`extension-move-between-cadres`, `node-extension-host`, `cadre-cli-loads-extensions` and `cadre-host-enables-extension-packages` are all still in `implement/`), so a note written now would be rewritten by whichever ticket finishes the feature.

# Tests added

- `packages/cadre-core/test/extension-manager.spec.ts` → **"survives a reconcile that runs inside its own window, before the row is written"**: the reproduction of the bug above. Deterministic rather than raced — the reconcile is driven through the manager's own owner-signer dep, which `install` asks for in exactly that window. Confirmed red before the fix (`MisuseError: Database is closed` at the insert) and green after. The fixture gained one optional `ownerSigner` argument on `Party.manager()` and one `approvingAfter` helper.
- `packages/integration-tests/src/scenarios/extension-rows-converge.integration.ts` → the two tests described above: that an extension's rows cross a party's machines at all, and that the always-on queue holds a write made alone, keeps it across a restart, and lands it when a sibling returns.

No test was added for the four `EdgeNode` methods. They are pass-throughs whose only logic is the `inTurn` split and the running-node refusal, both of which the types and the one shared `requireRunningNode` already pin; the scenario above exercises the same four calls on `CadreNode`.

# Gates run on this tree

- `yarn lint` (ESLint plus `check:docs` over 77 Markdown files): clean.
- `yarn typecheck` (every workspace, plus the three coverage checks): clean.
- `yarn workspace @serfab/cadre-core test`: **217 files, 2,870 passed / 1 skipped.**
- The new scenario: **6 of 6 whole-file runs green**, and it leaves no directory behind in the OS temp area (the removal retries, because a background task can outlive `stop()` and `close()` by a few hundred milliseconds — a `NOTE:` at the site points at the same observation in `strand-offline-waits-for-party-machine`).

Not run: the full `@serfab/integration-tests` suite, whose wall clock is well past what a ticket can hold, and `@serfab/quereus-plugin-sereus`, which this ticket does not touch. Mid-run the sibling `../quereus` dist went stale (its owner was editing `constraint-extractor.ts`); nothing was built there, and both suites above were run once its owner had rebuilt it. No `tickets/.pre-existing-error.md` was written: nothing failed that was not this ticket's own to fix.
