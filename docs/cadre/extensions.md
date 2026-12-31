# Control database extensions

An **extension** is a named, versioned set of tables one party installs for itself. Its tables are stored on the party's control network, so they reach exactly the machines the control database reaches and nobody outside the party ever sees them. This document describes what an extension is, the two steps that are refused while a machine is alone and why, how writes are acknowledged, what the party's owner signature over an extension can and cannot prove, and how to shape an extension's tables so that machines which were apart never conflict. It is for anyone writing an extension, and for maintainers of `ExtensionManager` and `connectToExtension`.

Related: [the control schema](control-schema.md) · [control database replication](control-replication.md) · [how a party's machines converge](control-convergence.md) · [writing to a strand](../strands/writes.md)

## What an extension is

One extension is one Quereus `Database`, with its own `declare schema <id> { … }`, whose tables are Optimystic collections on the party's control network. The extension id is the schema name, so an app writes `notes.Note`. A strand is shared between parties; an extension is not shared with anyone.

Three things keep an extension out of the control database proper, and all three matter:

- **Its SQL cannot reach the control tables.** Both databases store their table records in the one catalog the network keeps, so the extension's catalog load finds the `CadreControl` tables too; the composition drops them from the extension's catalog before any statement can run. An extension therefore cannot write a control row, which would go round the control database's write lock and through the extension's own write queue.
- **It does not wait on the control write lock.** `ControlDatabase` serializes its own local writes; an extension's commits are independent of them.
- **It stays out of the control start.** Extensions are opened on demand and never during `CadreNode.start`, whose storage work is budgeted.

A fork — two machines taking one collection to the same revision with different content, which nothing can heal — stays inside the extension's own collections. That is the reason for the refusals below, and the reason an extension never writes while it is alone.

## The calls an application makes

The four calls are on `CadreNode`, and on `EdgeNode` under the same names for an app that runs its node through `createEdgeNode` — where each throws while no node is running, as every other call there that names the node does:

- `installExtension(def)`, once, from an owner machine. An id the party already has a live row for is opened instead, so an app that cannot tell whether this party has the extension may always call this one.
- `openExtension(def)`, after every start, the way an app calls `addStrand`. Nothing about an extension is saved with the start: `def` is the id, the schema text and the version that text declares (the tag `EXTENSION_SCHEMA_VERSION_TAG` on one of its tables, see [Versions](#versions)), and all three are build artefacts of the application. A copy saved on the device would be a second, stale source for them.
- `uninstallExtension(id, options?)`, from an owner machine, and `listExtensions()` from any machine.

A handle belongs to the node that opened it. An app that stops and starts its node drops the handles it held and opens again: a write on a handle whose node has stopped throws rather than reaching anything.

Two applications sharing one cadre each install their own extension under their own id, and neither sees the other's tables; nothing has to be arranged for that beyond choosing distinct ids.

**There is deliberately no `@serfab/cadre-client` wrapper.** A handle's `database` is a Quereus `Database`, and cadre-client does not wrap a strand's database either — an app uses `StrandInstance.database` directly — so a wrapper here would be a layer with nothing to do, and a second place for the extension's lifetime to be described. Revisit if a user interface turns out to need cadre-client to own that lifetime rather than the node.

## Install, and why it refuses while alone

`CadreNode.installExtension` is an owner machine's call. In order:

1. commit an empty collection for every table the extension declares, and for every index and unique-enforcement tree of those tables, for the reason [every control table has a collection from genesis](control-replication.md#every-control-table-has-a-collection-from-genesis) gives;
2. write the owner-signed `CadreControl.Extension` row, which is the party's record of its consent;
3. return the handle.

Collections before the row, because a machine that sees the row opens the extension, and a row whose collections nobody committed would send that machine to read blocks that do not exist. The reverse order fails safe: collections with no row are opened by nobody, and installing again finds them and commits nothing.

Before any of it, the install is refused with `ExtensionInstallRefusedError` and code `alone` when this machine can reach none of the party's other machines and the party has others. Two machines that each create the same empty collection while apart take it to the same revision with different content, and no re-issue heals that. It is the rule [`addOwner` applies](control-convergence.md#owner-key-changes-are-refused-while-alone), for a sharper version of the same reason. A party with no other machines cannot fork, so a founder on its own installs at once.

An id the party already has a live row for is not installed twice: the call is an open instead, so an app that cannot tell may always call `installExtension`.

## A first open on each machine, and why it refuses while alone

A machine that is not the installer applies the extension's schema to **its own** catalog, exactly as [every machine migrates its own control catalog](control-schema.md#every-machine-migrates-its-own-catalog). A cold apply — one against a catalog with no record of the extension's tables — runs `create table`, which invents the same collections the installer created. So:

- **cold, and this machine can reach none of the party's others** → refused with `ExtensionOpenRefusedError` and code `alone`. Retryable: try again once `CadreNode.hasReachableControlSibling()` answers true, for which the `control:connected` event is the coarse signal.
- **warm** → opened whatever this machine can reach, unless the extension declares a materialized view whose source rows are not all on this machine ([limits](#limits-and-accepted-tradeoffs)). The catalog already holds the extension's tables, so the apply invents no collection. It creates the extension's views and assertions again, which commits nothing ([what a new version may change](control-schema.md#what-a-new-version-may-change)).

A machine's catalog is warm from its first successful open onward, so this is a once-per-machine wait and not a standing requirement.

One handle per id per node. A second `openExtension` for an id the node already has open answers with the same handle, so two components of one app share it, and neither can close it under the other — there is no `close()`. `CadreNode.stop()` closes every handle, and so does the party withdrawing an extension's row (`extension:uninstalled`).

## Writes are always queued

Every commit on an extension's database is acknowledged out of its write queue, which promises exactly what [a strand's local acknowledgement promises](../strands/writes.md#what-a-local-acknowledgement-promises). Two things differ:

- **The mode cannot be turned off.** A write committed while this machine is alone could fork the collection, so the queue is entered at the end of the connect and nothing may leave it; the handle's `offline` controller has no `enter` or `exit`.
- **The gate is control membership.** A queued transaction is held while the control node's own reachability gate is closed, and also while the party has other machines and this one reaches none of them — the same predicate the install and the first open are refused on. A party with no other machines passes it, so a founder on its own commits at once.

An app reads `handle.offline` for what is waiting, and `whenDrained()` for when it has gone. Whether what this device wrote has reached the party's other machines, across restarts and before the extension is opened again, is its `extension-writes` action ([Extension writes](action-progress.md#extension-writes)). The node emits no per-transaction events for an extension: unlike a strand's, an extension's database is never closed and rebuilt underneath the app, so the handle outlives everything an app would subscribe for.

## The trust boundary

- **Any authorized machine of the party may write an extension's rows, unsigned.** This is the same boundary as reading the control database: a machine the party has admitted is trusted with the party's own data. An extension's schema checks are not a defence against a machine of one's own party.
- **An extension's checks run only on the writing machine.** Cluster members do not re-validate a write against the schema (ticket `decide-whether-cluster-members-revalidate-writes`), so a schema check catches a bug in the app, not a hostile machine.
- **An owner signature is available, and an extension's SQL cannot verify it.** `ExtensionHandle.signOwner(action, fields)` returns an owner approval over `digest('Ext.<id>', action, partyId, …fields)`, with the domain built from the handle's own id. Every control domain is `CadreControl.<Table>` or `Cadre.Enrollment`, so such an approval can never satisfy a control rule. But `CadreControl.OwnerKey` is in a different database, which an extension's schema cannot reach, so the check has to be made in TypeScript: store the signer and the signature on the row and verify them against `ExtensionHandle.ownerKeys()`. Given the two points above, this is a smaller gap than it looks — but an app author should not have to discover it.

## Versions

An extension declares its version as the tag `sereus.extensionSchemaVersion` on exactly one of its tables, and passes the same number to the open. The rules are the control schema's, reused: what a new version may change, and what it may not, is [what a new version may change](control-schema.md#what-a-new-version-may-change); an author runs the same classifier over consecutive versions of their own schema as the edit-time check, as [changing the schema](control-schema.md#changing-the-schema) describes.

Each machine migrates its own catalog, so one party can run two versions of an extension at once. The newer machine's rows read on the older machine with null in each new column, and the older machine's rows read on the newer one the same way, for the reason [mixed versions in one party](control-schema.md#mixed-versions-in-one-party) gives in full. A machine that already holds a newer version's catalog refuses to open the extension at the older one.

## Give each row one writer

This is the single most useful thing to know when designing an extension's tables. The party's machines write while they are apart, and their writes are sent when they meet. Two machines that wrote **different rows** never conflict; two that wrote the **same row** produce a conflict one of them has to resolve.

So key each row by the machine that writes it, or write a row only on the machine that created it. Two shapes cover most of what an extension is for:

- **Per-machine state** — a setting, a position, a last-seen marker. Key the row by the writing machine's peer id, and let every machine read all of them. Nothing is ever written by two machines, so nothing ever conflicts.
- **An append-only record** — a log, an inbox, a list of things that happened. Give each row an id the writing machine mints (its peer id and a nonce, or `StampId()`), and never update a row after the machine that created it has written it. Readers order by a column the writers assert.

What to avoid: a single row several machines update, such as one counter row or one "current state" row. A shared counter becomes a per-machine count the readers sum; a shared state row becomes one row per machine, with the readers deciding which is current.

Two examples, the two things applications asked this store for:

- **A private label on an invitation.** One table keyed by the invitation's own token, holding the note and the machine that wrote it. Only the machine that minted the invitation has its token, so only that machine ever writes that row; every machine of the party reads all of them, and the person invited sees none of it. The append-only shape, with a key the writer already holds rather than one it has to mint.
- **A reading position.** One table keyed by the strand id and the writing machine's control peer id, holding how far through that strand the machine has read. Two machines reading the same strand write two rows and never one. A party that wants a single answer takes the furthest of them at read time — a decision the reader makes, instead of a row two machines overwrite. The per-machine shape, with the strand id added because the state is per strand as well as per machine.

## Uninstalling

`CadreNode.uninstallExtension` writes the owner-signed tombstone over the `Extension` row. Every machine of the party then stops opening the extension, and a machine with it open closes the handle and reports `extension:uninstalled`.

The queue rules are a strand leave's, for the same reason — the app has already told its user those writes were saved. A queue holding transactions refuses the uninstall with `ExtensionQueueNotEmptyError`, naming them, and nothing is written. With `discardQueued`, the transactions that can be withdrawn are withdrawn and the uninstall goes on; Optimystic refuses to withdraw one already sent or being sent, and those are named in one warning and left in the journal. The discard runs before the control write, so an uninstall refused afterwards leaves them discarded.

## Packages an operator loads on a machine

Everything above is an application opening an extension it ships. A machine that is always on can also run **extension packages**: modules chosen by whoever runs that machine, which the node starts against a host interface and which work on the party's extension tables with no application open. A notifier watching for data that arrives, a service answering requests from the party's phones — work that needs a machine that is awake.

Two decisions stay apart, and that separation is what the rest of this section is built on:

- **Loading a package is the operator's decision.** Only the person running the machine can add one. cadre-core resolves no module itself: the program embedding the node hands it already-imported objects through `CadreNodeConfig.extensions`, which keeps module loading out of the cross-platform core and leaves the interface usable by a program that bundles its packages at build time.
- **Acting for the party is the party's decision.** A loaded package runs only while the party holds a live `Extension` row for the extension id it claims. With no row it is *idle*: never started, no database, no protocols. The node never writes that row itself, not even when it holds an owner key, so an operator cannot grant their own package access to the party's data. An owner installs the extension from their app, as [the calls an application makes](#the-calls-an-application-makes) describes.

`CadreNode.extensionStatus()` reports what each configured package is doing: `active`, `idle` with what it is waiting for, or `failed` with how it failed.

### Naming the packages in a machine's configuration

Which packages a machine runs is a setting in its configuration file — for `cadre start`, the `extensions` key ([the cadre-cli README](../../packages/cadre-cli/README.md#extension-packages) says where that file lives and what else is in it). On a machine whose nodes cadre-host manages, that file is generated for each node at every spawn, so the list is set in cadre-host's own settings instead ([Extension packages](../hosting/cadre-host.md#extension-packages)) and an edit of a generated file is lost at the node's next start.

```yaml
extensions:
  - module: "@example/sereus-notifier"
    options:
      server: "https://ntfy.sh"
      topic: "home-5f2a"
  - module: "/opt/sereus/my-extension/index.js"
```

Each entry names one `module` and may carry `options`, a mapping the package itself owns, `strandAccess`, the strands it may claim ([strand access](#strand-access)), and `extensionAccess`, the other extensions it may open ([extension access](#extension-access)). To cadre-cli, absent or empty means no packages. cadre-host fills an absent list with a default of its own, the notifier, when it writes a node's configuration ([Extension packages](../hosting/cadre-host.md#extension-packages)). The list is configuration, read fresh on every start: nothing about a package is persisted with it.

**Where a module is found.** A relative or absolute `module` resolves against the configuration file's own directory, so a path means what the person reading the file thinks it means rather than depending on which directory the node was started in. A package NAME is left to Node, which resolves it from the location of the program doing the loading — so the package has to be installed where that program can see it, which on a server means beside the cadre-cli it runs.

**What stops the start.** Five things are configuration errors, and each fails the start naming the module rather than leaving a machine running without what the operator asked for: a module that does not resolve or throws while being imported; one that does not export the host interface; one built for another version of that interface, which is refused with both numbers; one declaring an extension id that is not a usable one; and two entries claiming one extension id, since nothing can tell which the operator meant. Every such problem in the file is reported at once, as the file's own problems are.

**Settings are checked twice, because only one pass can run before the import.** The configuration validator checks each entry's SHAPE with the rest of the file — `module` present and not blank, `options` a mapping. Then, once a module is imported, a package that exports a `checkOptions` checker has its own settings checked against it, and a problem is reported at `extensions[<n>].options.<key>` naming the configuration file exactly as the first pass does. A package with no checker takes its settings unchecked, which is its author's choice.

**There is deliberately no environment variable for the key.** A variable would be the only way a container could ask for a package, and a container cannot have one: the module has to be in the image. Offering it would accept a setting that resolves to nothing on exactly the deployment that needs it — which is also why a provider-hosted node runs no packages at all.

**Where to read what each package is doing.** `cadre start` answers `CadreNode.extensionStatus()` as `node.extensions` in `GET /status` on its health port: one entry per configured package, `active`, `idle` with what it is waiting for, or `failed` with how it failed. That endpoint is the only place it is reported — `cadre status` summarises a node without it, and there is no metric either, because "how many packages are active" is not a number worth graphing over time.

### A module runs with the machine's own trust

A package runs in the node's own process and can reach anything that process can. An operator who loads one is trusting its author with the machine, which is the same trust as installing any other software on a server. That is why loading is the operator's decision and nobody else's.

What the host interface bounds is narrower: what a package can do with the **party's** data. Each bound is structural rather than a convention.

- **No owner signature.** The context has no owner signer and no `signOwner`, so a package cannot mint an approval under `Ext.<id>`. Such an approval would be the package acting as the person, and loading a package is not the party's choice to let it sign. It can read the owner keys (`ownerKeys()`), so it can check an approval an owner's device stored on one of its rows, as an app does ([the trust boundary](#the-trust-boundary)).
- **No control tables.** The extension `Database` cannot see them at all, exactly as an app's handle cannot ([what an extension is](#what-an-extension-is)).
- **No node, and no strands the operator did not grant.** The context never carries the `CadreNode`. It carries a way to reach strands only when the operator granted the package the strands of named apps ([strand access](#strand-access)). Without that, the arrival signal below reports a strand id, not a way to read that strand.
- **No libp2p node.** Serving a protocol is the only network surface, and the node builds the protocol id itself.

A package's `start` may be called more than once in one process — the party withdrawing and re-installing the row stops and starts it, and a node replaced when an unclaimed machine is claimed starts the same module against a fresh context. A module must therefore tolerate start, stop, start, and keep its per-run state on the context rather than in a module-level variable.

### When a package starts and stops

One pass decides, per configured package: a live row and not running → open the extension, build the context, call `start`; a live row and already running → nothing; no row → idle, saying the party has not installed it.

The pass runs when the party's `Extension` rows change, when a control sibling becomes reachable (a first open on this machine is refused while it can reach none of the party's others, and that refusal is retryable), and on a backstop timer held only while some package is still waiting. The first pass is scheduled after `CadreNode.start()` has resolved, so no package's work falls inside the control start, and a node with no packages configured does nothing at all.

Stopping goes the other way, and the order is the point: the package's protocols are unregistered, so no new request reaches it; the context's `signal` is aborted; `stop()` is awaited under a five-second bound, logged and abandoned if it overruns; and only then is the handle put down. A `stop()` whose database had already closed would silently lose whatever the package was flushing.

**A package that misbehaves is disabled alone.** A throw from `start`, from `stop` or from an arrival listener disables that one package, is logged, and shows as `failed` in the status. It never stops the node and never fails `CadreNode.start()`. A package that could not be loaded at all is a different matter: that is a configuration error, and the program that loads modules fails the start naming the module, rather than running a machine the operator did not ask for.

### The arrival signal

A package can subscribe to arrivals: data another machine wrote landing on a strand this machine stores. Each report carries the strand id, the app id where this node knows it, and the time. It promises what the `strand:activity-detected` node event promises ([strand writes and schema](../api.md#strand-writes-and-schema)) — arrivals close together are folded into one report, and a strand this machine holds no blocks of produces none at all. A package that only wakes on arrivals therefore does nothing on a machine that stores no strand blocks, which is worth knowing before running a notifier on an announce-only node.

### Node-local keys and a package's own protocol

**A node-local slot.** Each package gets a small key-value store that is node-local and never replicated — a cursor, a last-seen marker. It lives in the control scope's own store under a prefix per extension id, so two packages cannot read or overwrite each other's keys, and listing with an empty prefix returns the calling package's keys and nothing else. Anything the party's machines should share goes in the extension's tables instead; this store is lost with the machine.

**The machine's peer id.** The context names the machine the package runs on by its control peer id, the id its `CadrePeer` row carries, so a package can key its per-machine rows by an id the party's other machines can check, and that lasts as long as the machine.

**One request/response protocol per name.** A package serves `/sereus/ext/<extension id>/<name>`, where `name` is one lowercase segment and a three-part version such as `notify/1.0.0`. The node builds the whole id, so a package cannot name a protocol outside its own extension or collide with a core one. Only authorized members of the party may open a stream on it ([the classes](control-security.md#the-classes)), and the package sees request bytes in and reply bytes out, never a stream. A handler that throws is logged and resets that one stream; the package stays active, because one malformed request from one member is not a reason to stop serving the party.

Everything else is as it is for an application's handle: writes are queued on the same gate, a party above the control replication breadth replicates partially, and two machines can run different versions of one extension — see [writes are always queued](#writes-are-always-queued) and [versions](#versions).

### The party's other machines

**Which machines it can reach.** `siblings()` lists the party's machines this one can reach now, by control peer id: connected, identified as serving the party's control database, and authorized members. `onSiblingsChanged` tells a package each time a machine joins or leaves that list. A package uses it to skip work it would otherwise wait on a machine that is down for.

**Calling the same package there.** `call(peerId, name, request)` sends one request to the same extension's protocol on one of those machines and returns its reply. The call goes over the connection the machines already hold and never dials, and it is refused for any peer not in `siblings()`, so a package cannot reach a relay or another peer the node is connected to for its own reasons. It fails when that machine does not run the package or does not answer in time.

**How long a call waits.** Two round trips at the node's declared link round trip by default ([deadlines](../network/deadlines.md)). That leaves the other side's handler no time of its own, so a package whose handler works before answering passes a longer `timeoutMs`.

### Strand access

A package that runs an app's work on the party's data needs that app's strands, which a context does not carry by default. The operator grants it per package: `strandAccess: true` for every app's strands, or a list of app ids (`SAppConfig.id`). A package can then read and write the party's data in those strands, which is why the grant is the operator's, like the load. A package without one has no `strands` on its context.

**A storage replica has no app tables, so a package claims the strand first.** An always-on machine runs a party's strands as storage replicas: their blocks and the `Strand` schema, no `App` tables ([strand filtering](node.md#strand-filtering)). `strands.claim(strandId, sApp)` gives a running strand the app's signed schema in place, as an app's `addStrand` does, and resolves once the strand is writable. `strands.database(strandId)` then returns its `Database`, woken first if it hibernates. The package asks for it at each use, because hibernation and every rebuild replace it.

**Where the schema comes from is the package's.** It must be the strand's own app, signed by that app's author, and it meets the same version check as any member's ([every member on the same schema version](../strands/app-schema.md#every-member-on-the-same-schema-version)). A claim with an older version is refused with `AppSchemaOutdatedError` and leaves the replica as it was.

**A newer schema returns the strand to a storage replica.** When another member records a higher schema version, an app's claim stops the strand until the app is updated ([a running member stops](../strands/app-schema.md#a-running-member-stops)). A package's claim on a machine that hosts storage replicas instead hands the strand back to the strand watcher, which relaunches it as a replica, so the party keeps that machine's copy. The package claims it again with the newer schema when it has one.

A claim lasts as long as the process. After a restart the machine runs the strand as a replica again until the package claims it.

### Extension access

An app's work on a machine can also need the app's own extension, such as per-party state the app keeps in the control database rather than in a strand. The operator grants it per package as for strands: `extensionAccess: true` for every extension, or a list of extension ids. A package without one has no `extensions` on its context.

**The package brings the definition.** An extension's schema text is the app's and is replicated nowhere, so a machine that never ran the app has none. `extensions.open(definition)` opens the extension with the definition the package supplies, applying the schema to this machine's catalog on the first open, as any machine's first open does. The party must have installed the extension; its writes are queued as any extension's are, as this machine.

**A newer version replaces an older one open here.** A machine that holds a newer version's catalog refuses to open an older one, so an open at an older version returns the newer handle, whose catalog adds to the older one's. An open at a newer version closes the older handle and opens again, which ends the `Database` every holder on this machine had. It is refused, leaving the older handle open, while this machine holds queued writes to the extension (a schema change cannot be applied under rows that have not reached the party yet; try again once they do), and when a loaded package runs as that extension.

## Limits and accepted tradeoffs

- **Uninstalling does not erase, and re-installing resumes.** Optimystic cannot drop a collection, so the tombstone hides the extension rather than deleting its rows, and collection ids are fixed by schema and table name — so installing the same id again reaches the same rows. That is what a user who uninstalled by mistake needs, and a surprise for one who expected the data to be gone. Revisit when Optimystic can drop a collection.
- **A materialized view is not stored.** Optimystic cannot hold one, so each machine keeps its rows in memory and rebuilds them from the source tables at every open. A large source table makes each open slower. Revisit when Optimystic can host one.
- **A materialized view can keep an extension from opening.** Building its rows reads every source row it needs, so the open fails while one of those blocks is neither on this machine nor on one it can reach. Without the view the extension opens and only the read of the missing row fails. The open can be tried again once another machine is reachable. Use a plain view where the extension has to open on a machine that is alone. Revisit if an extension needs both.
- **A materialized view can lag behind other machines' writes.** It is rebuilt after a change to a source table reaches this machine. Reading the view does not read the source tables, so a change that arrives without a storage event shows only once something reads the source table. Revisit if an app shows a stale one.
- **The edit-time check refuses a changed or removed materialized view,** as `alter table … set maintained` or `drop table`. No store sees either statement, because its catalog never lists the view, so such a version still opens on every machine. Revisit if an extension needs that check to pass.
- **The isolation is one-way.** The control database's own catalog load finds an installed extension's tables the same way, and they are left there: `apply schema CadreControl` is scoped, and nothing in cadre-core reads an extension's tables through the control database. The narrowing is done on the extension's side, which is the handle an application holds.
- **An extension's SQL cannot verify an owner approval.** It is verified in TypeScript against `ownerKeys()`, as [the trust boundary](#the-trust-boundary) describes. Closing it would mean giving an extension's schema a read of `CadreControl.OwnerKey`, which is the isolation the design rests on.
- **The install refusal is not transactional.** It is checked before the owner is asked to approve the row, and the last connection can drop while the user approves. Such an install is logged and its row is left to the re-issue drain. Making it transactional would mean re-checking inside the write and rolling back, which has not been worth it; revisit if an installed extension is ever traced to a forked collection.
- **A party cannot list its extensions while no machine of it is reachable, if it was founded before control schema version 6.** Nothing holds the `Extension` table's collection until an owner installs something, so the first read asks the cluster to prove the block absent. `listExtensions` then throws `ExtensionsUnreadableError` rather than answering with an empty list, which an app would read as "nothing installed". Nothing on that path may create the missing collection — doing so while alone is the fork the install refusal avoids (ticket `feat-strand-tables-added-by-a-later-schema-get-their-collection`).
- **A machine removed from the party keeps its copy of an extension's rows,** as it keeps its copy of the control database — deleting the cadre's data is the embedder's ([the removed machine learns of it](removing-machines.md#the-removed-machine-learns-of-it)). A write it had queued is never sent: the remaining machines refuse it the control protocols, so its cluster is empty from then on.
- **An uninstall only sees the queue of an extension this machine has open.** Transactions left in the journal by an extension this run never opened are not checked, and stay there with nothing that will send them — a later open is refused, because the row has gone.
- **Above 16 machines a party replicates its control database partially,** so a machine outside a block's cluster learns of an extension write at its next read of the block. This is the control database's own limit, not a separate one ([limits and accepted tradeoffs](control-replication.md#limits-and-accepted-tradeoffs)).
- **Moving an app between cadres copies an extension's rows, and not all extensions can be copied.** An extension no process has open, one declaring a `blobref` column, one with a table that has no primary key or that declares a mutation context, and one whose rows do not fit in memory are each reported and left in the party the app leaves ([the app's extensions move as rows](apps.md#the-apps-extensions-move-as-rows)). The party the app left is not deleted while it holds any of them.
- **A move carries a queued write as an ordinary row, and not its pending send.** The write was already readable in the party being left, so it is read and copied like any other; the journal entry that would have sent it to that party's other machines goes with that party's storage. A transaction those machines would have refused is therefore copied in anyway.
- **Recreating a control store deletes every extension's rows with it,** because an extension shares the control storage scope ([recreating a control store](control-schema.md#recreating-a-control-store)).
- **A party whose only machine is a headless server cannot install an extension at all.** The `Extension` row comes from a person's app, and a node never writes it — the separation [packages an operator loads on a machine](#packages-an-operator-loads-on-a-machine) rests on. So a package loaded on such a machine stays idle with nothing that can change it (ticket `feat-cli-installs-an-extension-row`).
- **An arrival report names no writer.** The storage change feed it is built on carries no identity, so a package cannot tell which party, machine or person wrote what landed; one that needs to know reads the arriving rows itself (ticket `report-change-event-carries-no-writer-identity`).
- **A package that threw stays disabled until the node restarts.** It is not retried by the backstop: a package that threw on start will throw again, and a retry loop would fill the log. Restarting the node is the operator's remedy; nothing the party does — withdrawing the extension and installing it again included — retries a package that threw.
- **A request a package is still answering is cut off only when the node's libp2p stops.** Unregistering a protocol does not abort a stream already dispatched to it, so a package being stopped can still be inside one handler. Tracking them would need a registry of live streams, which has not been worth it; revisit if a package is ever found writing after its `stop()` returned.
- **An application's node cannot load a package.** The interface lives in cadre-core so that one package could run both on a server and inside an app, but only a node built from `CadreNodeConfig` takes the modules; an app would need `EdgeNode` to pass statically imported ones through (ticket `feat-apps-bundle-extension-packages`). Nothing in this repository needs it yet, and the first real consumer should shape it.
