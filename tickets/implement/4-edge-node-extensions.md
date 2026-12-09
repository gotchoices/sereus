description: Let a phone or browser app ask for its own private table set and prove it works for the two things apps asked for — a private note on an invitation, and a reading position that follows a person between their devices.
prereq: cadre-node-extensions
architecture: docs/schema-guide.md
files: packages/cadre-core/src/edge-node/edge-node.ts, packages/cadre-core/src/edge-node/index.ts, packages/cadre-core/src/edge-node/platform.ts (`EdgeNodeStorage`), packages/integration-tests/src/scenarios/extension-rows-converge.integration.ts (new), packages/integration-tests/src/harness/, docs/schema-guide.md ("Party-private app state", the limits list), docs/concepts.md, docs/architecture.md, docs/cadre/extensions.md, docs/contributing/topology-coverage.md
difficulty: medium
----

# An app asks the edge node for its extension

Fourth of five tickets for control database extensions. `cadre-node-extensions` built the machine-level API. This ticket puts it where an app can reach it, and proves the whole mechanism against the two things apps actually asked for.

## The edge node surface

Four methods on `EdgeNode`, each a thin pass-through to the `CadreNode` method of the same name:

```ts
installExtension(def: ExtensionDefinition): Promise<ExtensionHandle>;
openExtension(def: ExtensionDefinition): Promise<ExtensionHandle>;
uninstallExtension(id: string, options?: { discardQueued?: boolean }): Promise<void>;
listExtensions(): Promise<readonly InstalledExtension[]>;
```

- They name the node, so they throw while none runs, like every other node-naming method on `EdgeNode`.
- `installExtension` and `uninstallExtension` run through `inTurn`, because they write to the control database and create storage; `openExtension` and `listExtensions` do not need to.
- Nothing is saved with the start. An app calls `openExtension` after each start, the way it calls `addStrand`, and the definition lives in the app's own code. Do not add the definition to `SavedStart`: the schema text is a build artefact, and a saved copy would be a second, stale source for it.
- `stop()` closes the handles through `CadreNode.cleanup()`, which already runs before `EdgeNodeStorage.close()` flushes and closes each scope's storage. Check that ordering holds rather than assuming it, because the journal is in the control scope's store.

**The journal needs no new platform hook.** It is the `kv` of the `NodeStorage` the platform already opened for `controlStorageScope(partyId)` (`EdgeNodeStorage.nodeStorage`), so every platform in this repository has one for free. `EdgeNodeStorage.offlineJournal` is for strands and is not reused here — say why in a comment, or the next reader will try to route the extension journal through it and get a second store over the same handle, which docs/strands/writes.md → "Where queued transactions are saved" explains must not happen.

**No `@serfab/cadre-client` wrapper.** An extension handle is a Quereus `Database`, and cadre-client does not wrap a strand's database either — apps use `StrandInstance.database` directly. A wrapper would add a layer with nothing to do. Record the decision in `docs/cadre/extensions.md` so it is not re-litigated; revisit if a UI turns out to need cadre-client to own the lifetime.

## Prove it against the two app requests

One new integration scenario, `extension-rows-converge.integration.ts`, two tests — one per consumer shape, because they exercise different paths. Build them on the existing `bootPair` harness, the way `control-write-while-alone-convergence.integration.ts` does, with file-backed storage (the queue refuses a memory journal).

**The invitation note** (gotchoices/sereus#24): a table keyed by formation token with a free-text note, written on machine A and read on machine B after the two connect. The point of the test is that the row reaches the party's other machine and that the extension works at all across two real nodes — install on A, open on B once the row and collections have replicated, read the note. B's open is a cold open, so it must happen with A reachable; that ordering **is** part of what the test demonstrates.

**The read position** (gotchoices/sereus#6): a row per strand id, written on A while it is alone, then converging to B once a sibling is reachable. This is the one that proves the queue: assert that the write is acknowledged with no sibling connected and that nothing committed, then connect and assert the row arrives at B. The existing alone-write scenario is the model for how to establish "genuinely alone at write time" without scaffolding the behaviour under test.

Both tables follow the one-writer-per-row guidance from `docs/cadre/extensions.md`: the note is keyed by a token only the creating machine mints, the read position by strand id and the writing machine's control peer id. Say so in the scenario's header comment — the scenario is also the worked example an extension author will read.

A restart arm belongs in the read-position test: stop A with the transaction still queued, start it again, and assert the write still lands. That is the promise a local acknowledgement makes, and it is the cheapest place to hold it.

## Docs

- **docs/schema-guide.md → "Party-private app state"** is rewritten. It currently says "Sereus has no store that is private to one party and replicated across that party's devices" and tells apps to keep such a value in the strand database. Replace the advice: the store now exists, and the section should say what it is in two or three sentences, link to `docs/cadre/extensions.md`, and keep only what remains true of the strand-table arrangement — that a per-party key in a strand table hides the value from nobody, which is still worth saying for an app that has data there already. Keep the "No migration is defined" point and sharpen it: an app that kept this state in strand tables moves it itself.
- **docs/schema-guide.md limits:** drop "**There is no party-private replicated store.**" (it cites this ticket's own ticket chain, so it is the limit this work closes).
- **docs/concepts.md:** a glossary entry for **extension**, in the glossary's own form. One sentence, and the only place the term is defined.
- **docs/architecture.md:** one paragraph on where extensions sit — a party's own private tables on the control network, beside the control database, reaching the party's machines and no further.
- **docs/cadre/extensions.md:** a section on the app-facing API and the no-wrapper decision; the two consumer shapes as the worked examples, naming the scenario file only in the topology coverage map, never in prose.
- **docs/contributing/topology-coverage.md**, the one place scenario files are listed: add the new scenario, in the section its topology belongs to.

## Edge cases & interactions

- **An `openExtension` call before the node is running, or after a stop** throws, like every node-naming `EdgeNode` method. By inspection.
- **A cold open on B while A is unreachable** is refused by ticket 3's rule; the scenario's ordering is what shows the right sequence. No separate test here — ticket 3 tests the refusal.
- **An app restart with a handle still open.** The handle belongs to the stopped node and must not be reused. Make the stale handle fail loudly rather than silently writing to a closed database; by inspection of the close path.
- **Two apps in one cadre,** each with its own extension id, each installing its own. Nothing to build; one line in the doc.
- **The app's extension definition changes between releases** — the version step, which ticket 1's guard enforces. Nothing here beyond the doc pointer.
- **An app that holds this state in strand tables today** has no migration path. State it; do not build one.

## TODO

- Add the four methods to the `EdgeNode` interface and runtime, with the `inTurn` split above, and export the new types from `@serfab/cadre-core/edge-node`.
- Confirm the close ordering: handles closed before `EdgeNodeStorage.close()`.
- Write `extension-rows-converge.integration.ts` with the two tests and the restart arm.
- Rewrite docs/schema-guide.md → "Party-private app state", drop its closed limit, add the glossary term and the architecture paragraph, extend docs/cadre/extensions.md, and add the scenario to the coverage map.
- The reference-app UI for the invitation note is already parked as `backlog/feat-reference-apps-show-a-private-invitation-note`; this ticket proves the mechanism and ships no app UI.
- `yarn workspace @serfab/cadre-core test`, the new scenario, and `yarn lint`.
