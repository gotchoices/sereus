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
- **warm** → opened whatever this machine can reach. The catalog already holds the extension's tables, so the apply re-emits nothing and invents nothing.

A machine's catalog is warm from its first successful open onward, so this is a once-per-machine wait and not a standing requirement.

One handle per id per node. A second `openExtension` for an id the node already has open answers with the same handle, so two components of one app share it, and neither can close it under the other — there is no `close()`. `CadreNode.stop()` closes every handle, and so does the party withdrawing an extension's row (`extension:uninstalled`).

## Writes are always queued

Every commit on an extension's database is acknowledged out of its write queue, which promises exactly what [a strand's local acknowledgement promises](../strands/writes.md#what-a-local-acknowledgement-promises). Two things differ:

- **The mode cannot be turned off.** A write committed while this machine is alone could fork the collection, so the queue is entered at the end of the connect and nothing may leave it; the handle's `offline` controller has no `enter` or `exit`.
- **The gate is control membership.** A queued transaction is held while the control node's own reachability gate is closed, and also while the party has machines this one cannot reach — the same predicate the install and the first open are refused on. A party with no other machines passes it, so a founder on its own commits at once.

An app reads `handle.offline` for what is waiting, and `whenDrained()` for when it has gone. The node emits no per-transaction events for an extension: unlike a strand's, an extension's database is never closed and rebuilt underneath the app, so the handle outlives everything an app would subscribe for.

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

## Limits and accepted tradeoffs

- **Uninstalling does not erase, and re-installing resumes.** Optimystic cannot drop a collection, so the tombstone hides the extension rather than deleting its rows, and collection ids are fixed by schema and table name — so installing the same id again reaches the same rows. That is what a user who uninstalled by mistake needs, and a surprise for one who expected the data to be gone. Revisit when Optimystic can drop a collection.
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
