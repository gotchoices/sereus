description: A machine can see that new data arrived in a shared database it stores, but not who wrote it, so when it wakes the party's phones it cannot say whether the change came from one of the party's own machines or from someone else. Fixing that properly needs a change in a separate project.
architecture: docs/strands/hibernation.md#server-fan-out
files:
  - ../optimystic/packages/db-core/src/transactor/change-notifier.ts (`CollectionChangeEvent`, the type that would carry the mark)
  - ../optimystic/packages/db-p2p/src/storage/storage-repo.ts (`emitCollectionChanges`, `commitInGroup`, `saveReplica`, the three emit sites)
  - ../optimystic/packages/db-core/src/network/i-repo.ts (`MessageOptions.localWriter`, the mark that already exists)
  - packages/cadre-core/src/strand-activity-detector.ts (the consumer, once `strand-activity-detector` lands)
  - packages/cadre-core/src/strand-local-write.ts (the workaround this would replace)
  - docs/strands/hibernation.md
difficulty: easy
----

# Human action: ask Optimystic to say, on a change event, whether this machine wrote the change

**Blocked because: the change is entirely inside `../optimystic`, which `tickets/rules/sibling-repos.md` forbids agents here from editing, building or filing in.** It unblocks the moment somebody carries this request to that project's board and a release carries the field. Nothing in Sereus has to change for the request to be filed, and nothing in Sereus is waiting on it to work — `strand-activity-detector` ships a workaround.

## In plain terms

Sereus is building a feature where a party's always-on machine notices by itself that someone has written to a shared database it stores, and wakes the party's sleeping phones so they pick the change up. The machine learns that new data arrived from its own storage layer, which belongs to a separate project, Optimystic.

What the storage layer reports is complete enough to say *that* something arrived and *which* database it arrived in. It does not say *who* wrote it. So the machine cannot tell three cases apart: a write it made itself, a write by another machine of the same party, and a write by a different party it shares the database with. That matters because the point of waking a phone is to tell it about somebody else's change, and because a planned notifier should alert a person only when an outside party writes.

## What was checked, so the request is accurate

Every candidate for a writer identity was followed to its source and ruled out:

- The event's action id is `tx:<base64url>`, derived from the transaction's stamp, its statements, its reads, a clock value and the write's conflict class. It names the write, not the writer.
- The event's `tailId` field separates a consensus commit from a pushed copy. It does not separate a local write from a remote one: a machine in the commit's cohort applies another machine's commit through the same commit path and gets a `tailId` too.
- The commit report Optimystic's Quereus plugin hands to Sereus after each local commit carries the SQL transaction's stamp (`stamp:<base64url>`), a different string from the action id, so the two cannot be matched. It also arrives after the event.
- The field `lane` on a write is its conflict classification, not an identity.
- Optimystic **already has the mark that is wanted**: `MessageOptions.localWriter`, set by a transactor only on a request it hands to storage in its own process, and never sent over the network. Today it reaches the pending record's run stamp and is not carried onto the emitted change event.

## What is being asked for

The smallest useful change: carry the existing in-process mark onto the change event. Concretely, an optional boolean on `CollectionChangeEvent` — something like `locallyWritten?: true` — set at `StorageRepo`'s commit emit site when the commit request arrived with `MessageOptions.localWriter`, and absent at the other two emit sites (a pushed replica and a read-driven promotion), which by definition were not written here.

That is additive, needs no new plumbing (the flag is already on the options object the commit path receives), and is a hint rather than a correctness input — a subscriber that ignores it behaves exactly as today.

### The larger version, and why it is not what is being asked

Telling *which other* machine wrote a change would need the writer's identity to travel with the commit and be exposed to subscribers. That is a much bigger ask, it has privacy consequences across parties, and Sereus does not need it for this feature: knowing "not me" is enough to stop a machine waking phones for its own writes. The party-vs-other-party question can be answered later, from membership records, once the writer's identity exists. Ask for the small version; mention the larger one as the direction.

## What Sereus does meanwhile

`strand-activity-detector` marks the one function through which cadre-core makes all of its own strand writes (`execStrandTransaction` in `strand-membership-writer.ts`) and ignores an arrival that landed while such a write was in flight. It works, and it is complete for cadre-core's own writes, but it is coarse: a genuine remote arrival that lands inside the brief window of one of this machine's own membership writes is attributed to the write and dropped. With the field above, the detector would match per event instead and that window would close.

## If nothing is done

The feature still works. Phones still get woken when another machine writes. Two things stay true: the rare dropped wake described above, and the inability to say which party wrote — so a future notifier cannot limit itself to outside parties without another source for that fact. Both are recorded as limits in `docs/strands/hibernation.md`.

## How reversible

Entirely. The field is a hint; dropping it later costs one `NOTE:` and a deletion. The Sereus-side workaround is a small module and one wrapped function, removable in one change once the field exists.
