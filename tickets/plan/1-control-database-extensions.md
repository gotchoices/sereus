description: Let an app, or an add-on package run by a party's always-on machines, keep its own private tables that replicate to the party's own machines and to nobody else, so things like a read position or a private note on an invitation follow a person across their devices.
architecture: docs/cadre/control-replication.md
files: packages/cadre-core/src/control-database.ts (`initialize` ~1456: plugin registration, default vtab, hydrate), packages/cadre-core/src/cadre-node.ts (`hasReachableControlSibling`, `controlWriteCouldFork`, `addOwner`'s `alone` refusal), packages/cadre-core/src/strand-party-machines.ts (how a strand composes `cohortReachability` for its offline queue), packages/cadre-core/src/control-schema-version.ts (`classifyControlSchemaChange`), packages/cadre-core/src/control-schema.ts + schemas/control.qsql (new `Extension` table, version bump), packages/cadre-core/src/peer-join-backfill.ts, packages/cadre-core/src/strand-move.ts (NOTE at the pending-join step of `adoptStrandBundle`), packages/cadre-core/src/edge-node/, packages/quereus-plugin-sereus/src/compose-strand.ts (offline queue composition to copy from), docs/cadre/control-schema.md, docs/cadre/control-convergence.md, docs/schema-guide.md ("Party-private app state"), docs/concepts.md
----
# Control database extensions

## Who asked, and what was decided

- **gotchoices/sereus#6:** per-user state that follows a party across its own machines and stays invisible to the rest of a strand: read position, drafts, preferences. Today an app must put it in the strand, where every member can read it, or keep it on one device.
- **gotchoices/sereus#24:** a private free-text note on each of the app's own formation invitations ("for Bob"), seen on the user's other machines and never by Bob.
- **The notifier** (a later, separate package, not in this ticket): an always-on machine keeps a per-device registration and a record of the notices it sent.

Maintainer direction, in order:

- 2026-09-30: no key/value store unless the layer is truly blind to the data. The app declares relational tables.
- 2026-10-01: embed the app's database in the control network rather than standing up a second party-private network.
- 2026-12-08: build it as **control database extensions**, as a general mechanism, with the shape below. The earlier decision ticket (`decide-party-private-labels-and-app-state`) and the request ticket (`feat-party-private-app-state`) are folded into this one.

An **extension** is a named, versioned set of tables that one party has installed. It is used by an app on a device (the edge node) or by a package an always-on node loads (`always-on-nodes-load-extensions`). Sereus stores and replicates its tables and never reads them.

## The decided shape

1. **One Quereus `Database` per extension**, with the extension's tables declared in a schema named after it. They are stored as Optimystic collections on the party's control network (`control-<partyId>`), so they reach exactly the machines the control database reaches. They are not inside the `CadreControl` `Database`, which keeps three things apart:
   - extension SQL cannot reach `CadreControl` tables, and does not wait on their write lock;
   - extension tables stay out of the control start, whose storage operations are budgeted (`control-start-storage-op-budget.spec.ts`), because an extension is opened when it is used;
   - a fork stays in the extension's own collections.
2. **Offline mode on.** Writes are acknowledged once journaled on the writing machine, and do not commit while the party has other authorized members and none is reachable. Build this from the Optimystic offline queue, with a `cohortReachability` gate from control membership, as strands do. The reason: the main users write while alone, such as a phone with no connection or an always-on machine while the phone sleeps. Two machines that write one control-network collection while apart fork it, and Optimystic cannot heal a fork (`forked-control-collection-sync-livelocks`).
3. **Install is an owner-signed `Extension` row in `CadreControl`** (a new control schema version). It names the extension's id and the schema version installed. It gives the party's consent, a list a UI can show, and removal by tombstone. The owner node that installs it also creates the extension's empty collections. As with `addOwner`, it refuses while it is alone and the party has other members, so no two machines create the same collection. Other machines open an extension only once its row and collections exist.
4. **Each extension has its own schema version.** The step from one version to the next must pass the control schema's rules (`classifyControlSchemaChange`, docs/cadre/control-schema.md → "What a new version may change"), because a party's machines update one at a time.
5. **No owner key is handed to an extension.** If an extension needs an owner-signed row, cadre-core signs a digest whose domain tag it forces to `Ext.<id>`, so that approval can never verify as a `CadreControl` approval.
6. **Trust boundary:** any authorized machine of the party may write extension rows unsigned, the same boundary as reading the control database. Document it. Checks run only on the writing node, because cluster members do not re-run them (`decide-whether-cluster-members-revalidate-writes`). So an extension's constraints catch bugs, not a hostile machine of one's own party.

Guidance for extension authors, to document: **give each row one writer**, a row keyed by the machine that writes it or written only by the machine that created it. Then journaled writes from machines that were apart never conflict when they are sent.

## Prove the foundation first

Before writing implement tickets, check on the real stack (not mocks) that:

- a second Quereus `Database` with its own Optimystic plugin instance can share the control node's libp2p node, coordinated repo, key network and storage (docs/cadre/control-replication.md → "One key network per node"; `registerLibp2pNode` for the same network name on a second collection factory);
- the offline queue works on a control-network database, including the write that creates a table's first collection;
- the control network's block catch-up carries extension blocks to a machine that connects later (it pushes every block in the store, which should include them), and the alone-write drain needs nothing new because the queue holds those writes;
- a machine that has never opened an extension (a cadre-host node with no idea it exists) still stores its blocks and approves its commits, so a phone's data stays available while it sleeps.

If any of these fails, stop and route to `blocked/` with what was found. The fallback is a separate party-private network, option A in the folded decision ticket, which costs a second network and cohort per party.

## Consumers to prove it against

Build against the two app requests, not the notifier:

- an invitation note: a table keyed by formation token, written on one device and read on another;
- a per-app read position: a row per strand, written on a phone that is offline and seen on the always-on machine afterwards.

The app gets its handle from the edge node, for example `EdgeNode.openExtension(...)` or the equivalent on `CadreNode`. The plan decides the exact API and whether `@serfab/cadre-client` wraps it.

## Edge cases & interactions

- **Moving an app into another cadre** (docs/cadre/apps.md → "Moving the app's strands"; NOTE in `strand-move.ts` at the pending-join step of `adoptStrandBundle`): extension rows must move with the app. Only the app knows which rows belong to which strand, so the simplest rule may be to move the app's extension database whole. Decide and implement it.
- **Machine removal:** a removed machine keeps its copy of extension rows, as it keeps the control database. State this.
- **Uninstall:** what happens to stored collections after the `Extension` row's tombstone, and whether reinstalling resumes or starts empty.
- **Recreating a control store** loses extension data with everything else (docs/cadre/control-schema.md → "Recreating a control store"). Say so there.
- **Mixed versions:** one machine opens extension version 2 while a sibling is still on version 1, the case the control schema's version rules exist for.
- **An extension write queued on a machine that is then removed, or whose extension is uninstalled,** before the queue sends it.
- **A party above 16 machines** behaves as the control database does (`CONTROL_REPLICATION_BREADTH`).
- **Edge node stop and hibernation:** queued extension writes survive a stop through the journal, and the journal location is per platform, as for strands (docs/strands/writes.md → "Where queued transactions are saved").
- **If cluster members later re-validate writes**, a machine without the extension's schema could no longer approve its writes. Note that interaction in `decide-whether-cluster-members-revalidate-writes`.

## Docs

- A new `docs/cadre/extensions.md`: the model, install, trust boundary, versions, the one-writer-per-row guidance, and limits.
- `docs/cadre/control-schema.md`: the `Extension` table.
- `docs/schema-guide.md` → "Party-private app state": replace the interim advice, and drop the limit that cites `feat-party-private-app-state`.
- `docs/concepts.md`: the glossary term.
- `docs/architecture.md`: one paragraph.
- Update the source NOTE in `strand-move.ts` that names the old decision ticket.
