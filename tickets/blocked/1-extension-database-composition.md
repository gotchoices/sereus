description: Build the plumbing that lets a party keep its own private set of tables on the machines it already owns, as a second database riding the connection those machines already share, so later work can hand that store to an app.
architecture: docs/cadre/control-replication.md
files: packages/cadre-core/src/extension-id.ts (new), packages/quereus-plugin-sereus/src/compose-strand.ts (the composition to copy from), packages/quereus-plugin-sereus/src/compose-extension.ts (new), packages/quereus-plugin-sereus/src/types.ts, packages/quereus-plugin-sereus/src/index.ts, packages/quereus-plugin-sereus/src/empty-collections.ts, packages/cadre-core/src/control-schema-version.ts (generalize), packages/cadre-core/src/control-schema.ts, packages/cadre-core/test/control-db-node-helpers.ts, packages/cadre-core/test/control-start-storage-op-budget.spec.ts (the posture a probe copies)
difficulty: hard
----

# Blocked: the probe that gates this ticket cannot be run on this machine

**Blocked category:** a dependency outside this repo. **Unblocks when:** `../quereus` has a `dist` newer than its `src`, so that a vitest suite in this repository can start — tracked as arm A of `blocked/optimystic-sibling-checkout-behind-declared-range`, which also carries the Quereus 6 adoption question and a second arm that keeps `cadre-core` from typechecking.

This ticket opens with "Run the probe first, and stop if it fails", because the plan could not run it and everything below rests on reading the sibling's code instead. The probe still cannot be run, for the same reason and more of it. Nothing of this ticket was implemented; the design below is unchanged and is where the work resumes.

## What was checked, so the next agent does not re-derive it

Verified at sereus HEAD `0ceca81c` with a clean working tree, 2026-12-08:

- **Every vitest suite in this repository refuses to start.** The stale-build guard runs from each suite's `globalSetup` and reports `@quereus/quereus: dist is stale — src was edited after the last build`. Confirmed in `@serfab/cadre-core` (`test/control-schema-versions.spec.ts`) and `@serfab/quereus-plugin-sereus` (`test/write-errors.spec.ts`). So the probe cannot run, `control-schema-versions.spec.ts` cannot prove the guard split changed no behaviour, and the composition spec this ticket asks for could not be executed either.
- **Why the guard is right to refuse.** `../quereus` is clean on `main` at `796a4de9d` ("chore: release v6.1.0"), its `src` mtimes are 2026-12-08 23:15 and the newest file anywhere in its `dist` is 2026-12-01 11:05. `tickets/rules/sibling-repos.md` forbids building it from here.
- **A second, separate problem rules out even a typecheck-only pass.** `yarn workspace @serfab/cadre-core typecheck` already fails at HEAD, before any edit: `src/link-budget.ts(205,37): error TS2724: '"@optimystic/db-p2p"' has no exported member named 'Libp2pConnectionTimeouts'. Did you mean 'Libp2pConnectionLimits'?` That is arm B of the sibling ticket, not this ticket's work.
- **`yarn lint` is green** (eslint plus `yarn check:docs`).
- **Quereus 6.1.0 is a major version this repository has not adopted.** Six packages declare `@quereus/quereus` `^5.7.1`, and `node scripts/check-dep-ranges.mjs` reports all six as excluding the linked version. This matters to this ticket specifically: `compose-extension.ts` is new code against the Quereus `Database` surface (`declare schema`, `apply schema`, `registerFunction`, `setDefaultVtabArgs`, catalog hydration), so writing it before that major is either adopted or backed out invites rework on exactly the API it is built from.

## Why nothing was implemented rather than part of it

Three pieces were weighed and all three come back to the same answer.

The composition itself (`compose-extension.ts`) is what the probe gates. The probe's one genuinely open question — does the offline queue work on a control-network database — and its refusal condition ("if the probe shows the second database cannot share the control node, route to `blocked/`, category (b)") decide whether this file exists in this shape at all or is replaced by the separate party-private network fallback. Writing it first is the waste the gate exists to prevent.

The schema-version guard split is a pure cadre-core refactor that the probe cannot affect, but this ticket says of it: "The classifier itself must not change behaviour. `control-schema-versions.spec.ts` is what proves that; run it." That spec cannot run, and the code it guards is the migration gate that decides whether a warm control store may be written to. An unverifiable refactor of that is not worth landing for the sake of landing something.

`assertExtensionId` is genuinely independent of both — an extension id has to be a safe schema name, collection-id segment and journal label under either network design. It is also about sixty lines of predicate with no consumer until `compose-extension.ts` exists, and no suite can run its table of rejection cases. Landing it alone would make the board report progress on a ticket that is in fact stopped. If you would rather have it in the tree now, say so and it is a short pass.

## Resuming

Do not move this back to `implement/` until `blocked/optimystic-sibling-checkout-behind-declared-range` is settled: the first thing an implement pass does here is run a vitest suite, and that is what currently refuses. There is deliberately no `prereq:` field saying so, because this ticket carries sequence 1 and that blocker is unnumbered, which the runner rejects as a sequence conflict; the dependency is stated here instead.

Then run the probe exactly as specified below, first. If it passes, the design below is unchanged and the TODO list at the bottom is the order of work. If it fails, this ticket stays in `blocked/` and gains the separate-network fallback as a proposal, as the probe section already instructs.


# An extension database on the control network (the design, unchanged)

First of five tickets for control database extensions. An **extension** is a named, versioned set of tables that one party has installed: its own Quereus `Database`, with its tables stored as Optimystic collections on the party's control network (`control-<partyId>`), so they reach exactly the machines the control database reaches and nobody else. Sereus stores and replicates those tables and never reads them. The whole model, and the decisions behind it, are in the plan this ticket came from; `docs/cadre/extensions.md` is written in ticket `cadre-node-extensions`, not here.

This ticket builds only the composition: one function that turns a bare Quereus `Database` into an extension database over a control node that already exists, and the schema-version guard it needs. No `CadreNode` surface, no `CadreControl.Extension` row, no app-facing API — those are the next three tickets.

## Run the probe first, and stop if it fails

The plan could **not** run this check: the sibling `@quereus/quereus` checkout's `dist` was stale (its newest source edit was 2026-12-09 06:15, its newest built file 2026-12-01), which means another project's agent is editing it, and `tickets/rules/sibling-repos.md` forbids building a sibling from here. Everything below rests on reading the code instead, so run the probe before writing any of it.

Write it as a throwaway spec in `packages/cadre-core/test/`, in the posture `control-db-node-helpers.ts` already sets up (`createControlNode` plus `fileNodeStorage` over a temp directory — **not** `memoryNodeStorage`, see the journal note below), and delete it when you have the answers. It must:

- bring up a `ControlDatabase` over a `createControlNode(partyId, storage)` node and found the party (`ensureOwnerKey`);
- build a **second** `Database`; register the crypto plugin with `registerPlugin`; call `optimysticPlugin(db, { default_transactor: 'network', default_key_network: 'libp2p', default_network_name: 'control-<partyId>', enable_cache: true, cost_profile: 'localDisk', offline: { journal, journalLabel: 'ext-notes', allowSoloCommit: false } })`; register its `vtables` and `functions` by hand the way `ControlDatabase.initialize` does; call `registerPartyIdFunction`; call `collectionFactory.registerLibp2pNode('control-<partyId>', node, coordinatedRepo)`; set the default vtab name and args; `hydrate`; declare and apply a two-column schema named `notes`; `createEmptyCollections(db, txnBridge, ['notes'])`; insert and read a row;
- print the collection ids from `txnBridge.getCollectionRegistry().keys()` for both databases, and confirm the control database still answers a read afterwards.

What the probe is deciding, and what the plan already established by reading:

| Question | What reading says | What the probe must confirm |
|---|---|---|
| Can a second plugin instance share the node, repo, key network and storage? | Every `CollectionFactory` field is per-instance (no statics), upstream documents one factory per Quereus `Database` registration, and `registerLibp2pNode` keys its map `${networkName}:0` inside that instance. Process-wide state is only the `blobref` type registration and the holder-counted raw-storage read-cache lease. | That it works end to end, and that neither database's reads break the other's. |
| Do the two databases' collection ids collide? | A collection id carries the schema name as a path segment (`default/cadrecontrol/CadrePeer`), so only an extension named `cadrecontrol` could collide. | The exact id shape, so the reserved-name list below is right. |
| Does the offline queue work on a control-network database? | The queue is plugin-level and network-agnostic. | **This is the one genuinely open question.** Confirm a write is journaled and acknowledged with no sibling, and that it commits once one is reachable. |
| Can a queued write create a table's first collection? | Unknown. | Answer it, but the design does not depend on it: collection genesis happens at install with a sibling reachable, before the queue matters (see below). |

**If the probe shows the second database cannot share the control node, stop and route this ticket to `blocked/`**, category (b), with what you found. The fallback is a separate party-private Optimystic network per party, which costs a second network name, a second libp2p node and a second cohort on every machine — state that as the alternative and let the maintainer choose.

Two things the plan settled by reading and does **not** need a probe for:

- **The control network's block catch-up carries extension blocks.** `peer-join-backfill.ts` enumerates `storage.listBlockIds()` over the one raw store the control scope opened, with no collection, schema or database filter, and the extension's blocks land in that same store. Its per-peer authorization gate is about who the peer is, not what the block is.
- **A machine that never opened the extension still stores the blocks and approves the commits.** It serves `control-<partyId>`, its cluster-member check is per peer, and nothing supplies Optimystic's SQL validator today (`blocked/decide-whether-cluster-members-revalidate-writes`), so no machine re-runs an extension's schema checks.

## What to build

### `connectToExtension`, in `@serfab/quereus-plugin-sereus`

A new `compose-extension.ts` beside `compose-strand.ts`, exported from the package index. It is where all knowledge of the Optimystic plugin's option names lives, as `composeStrand` is for strands; cadre-core calls it and never reaches for `optimysticPlugin` itself.

```ts
export interface ExtensionConnectionOptions {
	/** The extension id. Must already have passed `assertExtensionId`. */
	readonly extensionId: string;
	/** The control network name the extension's collections live on: `control-<partyId>`. */
	readonly networkName: string;
	/** The party id, registered as the SQL function `party_id()` on the extension database. */
	readonly partyId: string;
	/** The control node, and its coordinated repo. Both required: an extension never builds a node. */
	readonly libp2pNode: Libp2p;
	readonly coordinatedRepo: IRepo;
	/** The extension's `declare schema <extensionId> { … }` text, and the version it declares. */
	readonly schema: string;
	readonly schemaVersion: number;
	/** The control scope's own key-value store. Required — an extension never runs a memory queue. */
	readonly journal: IKVStore;
	/** The gate the queue asks in place of the node's own (see `cadre-node-extensions`). */
	readonly cohortReachability?: ICohortReachability;
}

export interface ExtensionConnection {
	readonly database: Database;
	readonly offline: StrandOfflineController;
	/** Commit an empty collection for every table, index and unique-enforcement tree. Install only. */
	createEmptyCollections(): Promise<number>;
	shutdown(): Promise<void>;
}
```

Composition order, mirroring `composeStrand` step for step, with the differences called out:

- register the crypto plugin, so an extension schema can call `digest` and `verify`;
- call `optimysticPlugin` with `default_network_name` set to the **control** network name, `cost_profile: 'localDisk'` (every member holds every control block, the same reason `ControlDatabase` sets it), `enable_cache: true`, and the `offline` block below. Set no `storageFactory`: the node already has its storage, and the extension must use the same one or its blocks land where the catch-up cannot see them. Set no `default_port` and no per-table `port`, for the reason `compose-strand.ts` gives — the `${networkName}:0` key has to match what `registerLibp2pNode` wrote, or a second libp2p node is built over the same storage;
- `registerPartyIdFunction`'s equivalent — register `party_id()` on the extension database, so an extension schema's checks can bind the party the way the control schema's do. Export the registration from cadre-core or duplicate the three lines here; do not let two definitions of the function drift;
- register the caller's `cohortReachability` under the key `` `network:libp2p` `` **before** `hydrate`, as `composeStrand` does, or the `network` transactor binds the node's own gate first;
- `registerLibp2pNode(networkName, libp2pNode, coordinatedRepo)`, then `setDefaultVtabName('optimystic')` and `setDefaultVtabArgs({ networkName, transactor: 'network', keyNetwork: 'libp2p' })`;
- `hydrate`, then the version guard (below), then `declare schema` and `apply schema` from `options.schema`;
- **enter the queue last.** The schema apply and `createEmptyCollections` must reach the network, exactly as a strand's founder bootstrap runs before `applyOfflineMode()`. Enter offline mode at the end of the connect and never leave it.

**The queue is always on and has no mode switch.** `allowSoloCommit` stays `false`. This is the whole reason the design is safe: two machines that write one control-network collection while apart fork it, and Optimystic cannot heal a fork (`blocked/forked-control-collection-sync-livelocks`), so an extension write made while alone must be journaled rather than committed. A mode switch would be a way to turn that protection off, so there is not one.

**The journal is the control scope's own key-value store,** the `kv` of the one `NodeStorage` opened for `controlStorageScope(partyId)` — never a second store over the same handle, for the reason docs/strands/writes.md → "Where queued transactions are saved" gives. The label is `ext-<extensionId>`, which satisfies the plugin's `/^[a-z0-9_-]+$/` and needs none of `strandJournalLabel`'s escaping because the id charset below has no underscore or dot. The plugin refuses a `MemoryKVStore` journal, so an embedder on memory storage cannot run extensions: throw a named error saying so rather than falling back to a memory queue, because an acknowledgement a process exit loses breaks the promise a local commit makes.

### The extension id

`assertExtensionId(id)` in cadre-core, exported, modelled on `assertStrandScopeKey`: `/^[a-z][a-z0-9]{1,30}$/`, and not one of the reserved names `cadrecontrol`, `strand`, `app`, `main`, `temp`, `default`, `committed`, `optimystic`, `sereus`, `ext` (compared case-insensitively). The id becomes a Quereus schema name, a segment of every one of the extension's collection ids and part of a journal label, so it is validated in TypeScript at every seam that turns it into one of those — the same rule, for the same reason, as a strand id. The schema name **is** the id, so an app writes `notes.Note`; `cadrecontrol` is reserved because that is what keeps an extension's collection ids clear of the control database's.

### Generalize the schema-version guard

`control-schema-version.ts` already holds exactly the check an extension needs, pinned to one schema name and one tag. Split it so both callers share the machinery and neither gets a copy:

- a schema-neutral module (`schema-version-guard.ts`) exporting `classifySchemaChange(statement, catalog, schemaName)`, `pendingSchemaChanges(db, schemaName)`, `declaredSchemaVersion(db, schemaName, tag)`, `storedSchemaVersion(db, schemaName, versionTable, tag)` and a `refuseIncompatibleStore` taking `{ schemaName, versionTag, baselineVersion, versionTable }`;
- `control-schema-version.ts` keeps `ControlStoreIncompatibleError`, `refuseIncompatibleControlStore` and every word of its reasoning, and calls the neutral module. Its three refusal reasons, their messages and the `storageScope` on the error are control-specific and stay there;
- an extension arm with its own error (`ExtensionStoreIncompatibleError`, the same three `reason` values) and baseline version 1.

The classifier itself must not change behaviour. `control-schema-versions.spec.ts` is what proves that; run it.

**Where an extension's version lives.** The same place the control schema's does: a table tag in the declaration, which the apply persists to the store, so each machine's own catalog records what that machine runs. Nothing replicated carries it — that is deliberate, and it is what lets a machine on an older release keep working while a sibling updates (docs/cadre/control-schema.md → "Mixed versions in one party"). The tag is `sereus.extensionSchemaVersion`. Require **exactly one** of the extension's declared tables to carry it, and require its value to equal `options.schemaVersion`; refuse zero tables carrying it, more than one, or a mismatch, each with its own message. That rule replaces making the author name a version table.

The edit-time half of the control schema's protection — `control-schema-versions.spec.ts` diffing consecutive fixtures — is the extension author's to run, because cadre-core cannot see an app's fixtures. Exporting `classifySchemaChange` is what makes that possible; say so in the doc ticket, and do not try to enforce it here.

## Edge cases & interactions

- **An extension id that is a reserved name, the wrong charset, or too long** — refused by `assertExtensionId` at the connect, with a test per rejection class on the predicate (one test over a table of cases, not one per case).
- **A schema text that declares a schema with a different name than the id,** or declares more than one schema. Refuse; verified by a test, because an app supplies this text and getting it wrong is the likely mistake.
- **A declaration carrying the version tag on no table, two tables, or with the wrong number.** Refuse; one test over the three.
- **A cold store (nothing declared yet) and a warm store (the catalog hydrated).** The cold path applies everything; the warm path diffs. Verified by the two paths in the composition spec.
- **A store a newer release migrated** — the `newer-release` reason, by inspection of the shared guard, which `control-schema-versions.spec.ts` already covers for the control arm.
- **A memory-backed journal** — refused with a named error. By inspection of the throw; no test, because the plugin's own refusal is what makes it true.
- **Two `connectToExtension` calls for the same id on one node.** This ticket's function builds whatever it is asked for; single-instance-per-id is `cadre-node-extensions`' job. Note it in the function's doc comment so the next ticket does not assume this layer guards it.
- **`shutdown` order** — release the offline queue before the transaction bridge, then the collection factory's `dispose` (not `shutdown`: the node is injected and belongs to the control node, so this layer must never stop it). The strand composition's `releaseOptimysticPlugin` is the model; copy its order and its reason.
- **An extension write while the control database holds its write lock.** They are separate `Database` handles, so neither waits on the other — which is one of the reasons the extension is not inside `CadreControl`. Assert nothing; the probe's "control database still answers" step is the evidence.
- **Knip** may call `connectToExtension` unused until `cadre-node-extensions` lands. The composition spec is its consumer; the dead-code gate is not red-gating today (`backlog/debt-dead-code-cleanup-and-knip-gate`).

## TODO

- Write and run the probe above, in `packages/cadre-core/test/`, file-backed. Record the collection id shape and the offline-queue answer in the handoff, then delete the probe.
- Route to `blocked/` if the probe fails, with the separate-network fallback stated.
- Add `assertExtensionId` (and `isValidExtensionId`, `InvalidExtensionIdError`) to cadre-core, beside `storage-scope.ts`'s strand equivalents or in a new `extension-id.ts`.
- Split `control-schema-version.ts` into the schema-neutral guard plus the control and extension arms; keep every existing comment with the rule it explains.
- Add `compose-extension.ts` with `connectToExtension`, and export it and its types from the package index.
- Write the composition spec: cold connect, warm reconnect, a refused schema text, a refused id, a write and read, and the two databases side by side.
- Run `yarn workspace @serfab/cadre-core vitest run test/control-schema-versions.spec.ts` and the full package test for both touched packages, plus `yarn lint`.
