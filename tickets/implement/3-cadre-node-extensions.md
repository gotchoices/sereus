description: Give a Sereus machine the calls to install, open and remove a party's private table set, with the safeguards that stop two machines that cannot reach each other from creating two conflicting copies of it.
prereq: extension-database-composition, control-extension-row
architecture: docs/cadre/control-replication.md
files: packages/cadre-core/src/extension-manager.ts (new), `assertExtensionId` (from ticket 1, in packages/quereus-plugin-sereus/src/extension-id.ts and re-exported from cadre-core's index; `connectToExtension` already calls it), packages/cadre-core/src/cadre-node.ts (`controlWriteCouldFork`, `hasReachableControlSibling`, `updateControlSiblingReachability`, `start`, `cleanup`, the new methods), packages/cadre-core/src/strand-party-machines.ts (`cohortGateWaitingForMachines`, the gate to model on), packages/cadre-core/src/control-database.ts (the ticket-2 writers, `watchTables`), packages/cadre-core/src/types.ts (`CadreNodeEvents`), packages/cadre-core/src/index.ts, docs/cadre/extensions.md (new), docs/cadre/control-replication.md, docs/cadre/control-convergence.md, docs/cadre/node.md
difficulty: hard
----

# Installing and opening an extension on a `CadreNode`

Third of five tickets for control database extensions. Ticket 1 built the composition, ticket 2 the control row. This ticket is the machine-level API over both, and the safeguards that make it safe to use: an install that refuses to run while it could fork, a first open that refuses for the same reason, and a write queue that waits for one of the party's own machines.

## The API on `CadreNode`

```ts
interface ExtensionDefinition {
	readonly id: string;
	readonly schemaVersion: number;
	/** `declare schema <id> { … }`, carrying the version tag on exactly one table. */
	readonly schema: string;
}

interface ExtensionHandle {
	readonly id: string;
	readonly schemaVersion: number;
	/** The app's handle. It writes `<id>.<Table>`. */
	readonly database: Database;
	/** The write queue: a strand's, minus the two methods that would leave it. */
	readonly offline: ExtensionOfflineController;
	/** An owner approval under the forced domain `Ext.<id>` — see below. */
	signOwner(action: string, fields: readonly string[]): Promise<ExtensionApproval>;
	/** The party's live owner keys, for an app verifying a stored approval. */
	ownerKeys(): Promise<ReadonlySet<string>>;
}
```

- `installExtension(def): Promise<ExtensionHandle>` — an owner node only. Writes nothing and creates nothing if the party already has a live row for the id, in which case it is `openExtension`.
- `openExtension(def): Promise<ExtensionHandle>` — refuses when the party has no live `Extension` row for the id.
- `uninstallExtension(id, options?: { discardQueued?: boolean }): Promise<void>`.
- `listExtensions(): Promise<readonly InstalledExtension[]>`.
- One handle per id per node: a second `openExtension` for an id this node already has open returns the same handle, and closing is the node's job, not the caller's. There is no `close()` on the handle, because two app components holding one id must not be able to close it under each other; `stop()` closes them all.

## What makes it safe

### Install refuses while it could fork

`installExtension` does three things in this order, and only after the refusal below:

1. commit the extension's empty collections (`ExtensionConnection.createEmptyCollections`), so every table, index and unique-enforcement tree exists from the start, for the reason docs/cadre/control-replication.md → "Every control table has a collection from genesis" gives;
2. write the owner-signed `Extension` row;
3. enter the queue and return the handle.

Collections before the row, because a machine that sees the row opens the extension, and a row without collections would send it to read blocks nobody has. The reverse order fails safe: collections with no row are not opened by anybody, and installing again finds them and commits nothing.

It refuses, **before any write**, when `controlWriteCouldFork()` — no sibling reachable and the party has other authorized members — with `ExtensionInstallRefusedError` and code `alone`. This is `addOwner`'s rule, for a sharper version of `addOwner`'s reason: two machines that each create the same empty collection while apart take it to the same revision with different content, and Optimystic cannot heal that (`blocked/forked-control-collection-sync-livelocks`). As with `addOwner`, the refusal is checked before the owner approves and the last connection can drop during it; log that case rather than trying to make the check transactional, and record it as a limit.

### A first open refuses for the same reason

A machine that is not the installer applies the extension's schema to **its own** catalog, exactly as every machine migrates its own control catalog. A cold apply runs `create table`, which touches the collection, so a machine that has never opened the extension and cannot reach a sibling could invent its own empty collection beside the installer's. So:

- **cold** (this machine's store holds no catalog for the extension's schema) **and** `controlWriteCouldFork()` → refuse with `ExtensionOpenRefusedError`, code `alone`. It is retryable: the caller tries again once a sibling is reachable, which `CadreNode.hasReachableControlSibling()` answers and the existing `control:connected` event is the coarse signal for;
- **warm** → open regardless. The catalog is already local, the diff is empty or additive, and nothing new is invented.

Say in the error message that this is a first open on this machine and that it needs one of the party's own machines reachable, because that is the one thing the caller can act on.

### The queue waits for the party's own machines

Register a `cohortReachability` gate with `connectToExtension`, modelled on `cohortGateWaitingForMachines` in `strand-party-machines.ts` but much simpler, because every authorized machine of the party holds the whole control database and there is no per-strand membership to read:

```
reachable(blockIds) = await node.cohortReachability.reachable(blockIds) && !(await controlWriteCouldFork())
```

The node's own gate stays in front, so Optimystic's "alone in this block's cluster" judgement still applies; `controlWriteCouldFork()` is what adds "and the party has machines this one cannot reach". A party with no other authorized members passes, so a founder on its own commits at once — that is already what `controlWriteCouldFork` answers.

`onChange` must fire when sibling reachability flips, or a queued write waits for the next recheck instead of draining. `CadreNode.updateControlSiblingReachability` is the place: it already reacts to the false→true edge by draining the control re-replication queue. Give the gate a listener there, and also on the membership refresh that changes `authorizedControlPeers` — the same two edges `hasReachableControlSibling` moves on.

### No owner key reaches an extension

`ExtensionHandle.signOwner(action, fields)` asks the node's owner signer for an approval over `digest('Ext.<id>', action, partyId, ...fields)`, with the domain tag built by cadre-core from the handle's own id and not taken from the caller. An approval minted this way can never verify as a `CadreControl` approval, because every control domain is `CadreControl.<Table>` or `Cadre.Enrollment` (`control-authorization.ts`). Build the message through the same `buildAuthorizationMessage` the control writers use, so the byte layout cannot drift; add an extension domain type beside `ControlDomain` rather than widening `ControlDomain` with a template literal, which would stop the compiler from catching a misspelled control domain.

It throws on a node with no owner signer. `ownerKeys()` is `ControlDatabase.getOwnerKeys`.

**State the limitation plainly in the doc.** An extension's own SQL cannot verify such an approval against the party's owner keys, because `CadreControl.OwnerKey` is in a different `Database` and an extension's schema cannot reach it. An extension that wants a tamper-evident record stores the signer and the signature on the row and the app verifies them in TypeScript against `ownerKeys()`. Given that an extension's checks run only on the writing machine anyway (below), this is a smaller gap than it looks, but it must not be left for an app author to discover.

### Uninstall

`uninstallExtension(id)` is the owner-signed tombstone from ticket 2, with the strand rules over the queue, because the app has already told its user those writes were saved:

- a queue holding transactions refuses the uninstall with an error naming them (`ExtensionQueueNotEmptyError`, carrying `transactionIds`), and nothing is written;
- `discardQueued: true` withdraws what can be withdrawn and goes on; Optimystic refuses to withdraw a transaction already sent or being sent, and those are named in one `console.warn` and left in the journal, as `unpublishStrand` leaves them;
- the discard runs before the control write, so an uninstall refused afterwards leaves them discarded. Same as a strand leave; say so rather than re-deriving it.

**The stored collections stay.** Optimystic has no way to drop a collection, so a tombstone hides the extension, it does not erase it, and because collection ids are fixed by schema and table name, re-installing the same id **resumes the same rows**. That is surprising enough that it belongs in the doc as a limit with a revisit condition, not only in a comment.

### Lifecycle

- Extensions are opened on demand, never during `start()`. The control start's storage operations are budgeted (`control-start-storage-op-budget.spec.ts`) and an extension must not enter that budget.
- A `watchTables(['CadreControl.Extension', 'CadreControl.Revocation'], …)` subscription, armed where `start()` arms the other control watches, closes an open handle whose row has been tombstoned and emits `extension:uninstalled` with the id. An extension whose row goes away must stop being writable through this node, because the party has withdrawn its consent.
- `cleanup()` closes every handle — releasing each queue before its transaction bridge and collection factory, which is `connectToExtension`'s `shutdown` — **before** it closes the control database and stops the control node, since the extension databases ride that node's repo and storage. Put it with the other teardown in `cleanup()`, not in `stop()`, for the reason that method's own comment gives.
- Hibernation does not apply: extensions ride the control database, which is never hibernated.

### Events

One new event, `extension:uninstalled`. Nothing else: unlike a strand's, an extension's `Database` is never closed and rebuilt, so the handle itself outlives everything an app would subscribe for, and the app reads `handle.offline` directly rather than through node events.

## Edge cases & interactions

- **An install while alone with other members** → refused. One test: it is the rule the whole design rests on.
- **A cold open while alone with other members** → refused; **a warm open while alone** → succeeds. One test covering both arms, because the difference between them is the subtle part.
- **A second `openExtension` for an open id** returns the same handle. By inspection of the map; no test.
- **`openExtension` for an id with no live row** → `ExtensionNotInstalledError`. By inspection.
- **An id that fails `assertExtensionId`** → refused by ticket 1's predicate, which has its own tests. Nothing here.
- **A queued extension write on a machine that is then removed from the party.** The queue keeps waiting and the write never lands: the remaining machines refuse a removed machine the control protocols, so its cluster is empty from then on. Nothing to build — a removed machine has nothing it can do with the write — but say it in the doc beside the statement that a removed machine keeps its copy of the rows.
- **A queued write whose extension is uninstalled before it is sent** is the uninstall refusal above.
- **An extension write queued across a stop.** It survives in the journal, which is the control scope's key-value store, and the next `openExtension` restores it during `hydrate`. Verified by a restart test in the integration scenario ticket 4 writes, not here.
- **A party above 16 machines** behaves exactly as the control database does: a machine outside a block's cluster learns of an extension write at its next read of the block (`CONTROL_REPLICATION_BREADTH`). Nothing to build; one line in the doc pointing at the control-replication limit rather than restating it.
- **Mixed extension versions in one party** — one machine opens version 2 while a sibling is still on version 1. Each machine runs its own catalog, and the version step had to pass the control schema's classifier, so the sibling reads rows written by the newer machine with null in each new column. By inspection: it is the control schema's own mechanism, reused. Say it in the doc, and point at docs/cadre/control-schema.md → "Mixed versions in one party" instead of repeating the argument.
- **An extension's checks catch bugs, not a hostile machine of one's own party.** Any authorized machine may write extension rows unsigned — the same boundary as reading the control database — and only the writing machine runs the schema's checks (`blocked/decide-whether-cluster-members-revalidate-writes`, which already records the interaction the other way round). This is the trust boundary the doc has to state outright.
- **The memory-storage embedder** gets ticket 1's named refusal, because there is no durable journal. Surfaces here as a failed `openExtension`; make sure the error reaches the caller intact rather than being wrapped into something generic.
- **`listExtensions` on a party founded before control schema version 6** can hit a read the cluster cannot answer, because the table has no collection there (ticket 2's edge case). Report it as a failed read; never as "none installed", which would make an app believe its own extension had been uninstalled.

## Docs

A new `docs/cadre/extensions.md`, linked from docs/README.md and from docs/cadre/control-replication.md and control-schema.md as a related document. It owns:

- **The model.** What an extension is, that it is one Quereus database per extension on the party's control network, and the three things keeping it out of `CadreControl`: its SQL cannot reach the control tables, it does not wait on the control write lock, and it stays out of the budgeted control start. A fork stays inside the extension's own collections.
- **Install, and why it refuses while alone.** Collections before the row, the owner signature, and the residual window.
- **A first open on each machine, and why it refuses while alone.** Warm opens do not.
- **Writes are always queued.** What a local acknowledgement promises, pointing at docs/strands/writes.md → "What a local acknowledgement promises" rather than restating it, and what is different here: the mode cannot be turned off, and the gate is control membership.
- **The trust boundary.** Any authorized machine may write; checks run on the writing machine only; what an owner-signed extension row can and cannot prove.
- **Versions.** The tag, one table carrying it, each machine migrating its own catalog, and the classifier an extension author runs over their own fixtures.
- **Guidance: give each row one writer.** A row keyed by the machine that writes it, or written only by the machine that created it. Then writes made by machines that were apart never conflict when they are sent. This is the single most useful thing an extension author can be told, so give it its own section, with the two consumer shapes as the examples.
- **Limits and accepted tradeoffs.** Uninstall does not erase and a re-install resumes; an extension's SQL cannot verify an owner approval; the install refusal is not transactional; a removed machine keeps its rows; a party founded before version 6 reads an empty `Extension` table over the network; above 16 machines, partial replication; the whole extension is carried in memory when an app moves cadres (ticket 5, cite it as a forward reference once that ticket's shape is settled, or leave it to ticket 5 to add).

Also: one paragraph in docs/cadre/node.md on what the node does with extensions (opened on demand, closed at stop, never hibernated), and one line in docs/cadre/control-convergence.md noting that an extension's writes do not use the alone-write queue at all because they are never committed alone.

## TODO

- Add `extension-manager.ts`: the per-id handle map, open and install, the version check, the uninstall queue rules, the shutdown order.
- Add the extension cohort gate, with its `onChange` wired to the sibling-reachability and membership edges in `cadre-node.ts`.
- Add the four `CadreNode` methods, their error types and the `extension:uninstalled` event; export everything new from the package index.
- Add the `Ext.<id>` signing seam through `buildAuthorizationMessage`, with its own domain type.
- Arm the `CadreControl.Extension` watch in `start()`; close handles in `cleanup()` before the control database and node go down.
- Specs, one per behaviour: the install refusal while alone; the cold-open refusal and the warm-open success; an install followed by a write and a read; an uninstall refused by a held queue and allowed with `discardQueued`; a tombstoned row closing an open handle.
- Write `docs/cadre/extensions.md` and the three cross-document edits; run `yarn check:docs` (part of `yarn lint`) for the word and link budgets.
- `yarn workspace @serfab/cadre-core test` and `yarn lint`.

## Corrections from ticket 2's review (2026-12-09)

- **The limits bullet above about a party founded before version 6 is now wrong.** `ControlDatabase.queryExtensions` does not read such a party's `Extension` table as empty — it returns `{ extensions, read }` and reports `read: 'failed'` when no machine could answer, precisely so a caller cannot confuse "nothing installed" with "could not tell". Write the limit as what it actually is: the party cannot list its extensions at all until one of its own machines is reachable, and nothing on that path may create the missing collection (`backlog/feat-strand-tables-added-by-a-later-schema-get-their-collection`). Anything built on top of this read has to branch on `read`.
- **Add the glossary term.** `docs/concepts.md` is the project's only glossary and has no entry for "extension", while `docs/cadre/control-schema.md` already names the `Extension` table. `docs/cadre/extensions.md` is the doc that introduces the concept, so add `docs/concepts.md` to this ticket's `files:` and define the term there rather than in the subsystem doc (AGENTS.md → "Docs" → Terms).
