description: A party's always-on machine does not notice when someone else writes to a shared database it stores, so it never wakes the party's sleeping phones even when the push credentials are in place; make the machine watch its own storage and send the wake itself.
architecture: docs/strands/hibernation.md#server-fan-out
files: packages/cadre-core/src/strand-activity-detector.ts (new), packages/cadre-core/src/strand-local-write.ts (new), packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-membership-writer.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/strand-activity-detector.spec.ts (new), packages/cadre-core/test/cadre-node.spec.ts, docs/strands/hibernation.md, packages/cadre-cli/README.md, packages/cadre-host/README.md, packages/cadre-provider/README.md
difficulty: hard
----

# An always-on machine detects strand arrivals itself

Promoted from `plan/passive-strand-activity-fanout-detector`. The scenario that proves this end to end, and the coverage-map entry for it, are `strand-activity-detector-scenario`.

## Why this is buildable now, and what the research settled

The parked version of this work said Optimystic exposed no "a commit arrived" hook. That is stale: every strand's libp2p node exposes a storage-wide change feed, `storageRepo.onAnyCollectionChange`, and cadre-core already subscribes to it in three places (`strand-first-sync-gate.ts`, `peer-join-backfill.ts`, `StrandWatcher`). Each strand runs its own libp2p node with its own storage, so a subscription there names one strand with no lookup, and it needs neither an `App` schema nor Quereus — which is what makes it work for a **storage replica**, a strand this machine stores and serves with no app attached.

Three sources were compared. The storage change feed is the one to use:

- **`storageRepo.onAnyCollectionChange`** — per strand node, fires on every revision that lands, available with no app schema. **Chosen.**
- **The Quereus plugin's adopted-commits callback** (`CollectionFactory.setExternalCommitsListener` in `../optimystic`) — needs a Quereus table tree, so a storage replica has none; and it may be set only once per plugin registration, where the plugin's own materialized-view follower already claims it.
- **`StrandDatabase.watchTables`** — needs the app schema and a list of table names, so again not available to a replica, and it cannot tell a local write from a remote one either (one local commit fires it twice).

### What the feed does and does not tell you

Each event carries the collection id, the block ids, an action id, a revision, and `tailId` — the committing collection's chain tail. Optimystic emits an event from exactly three places in `StorageRepo`:

- **A consensus commit this node applied** (`tailId` set). This fires whether the write was made here or by another machine whose cohort includes this node.
- **A pushed replica that advanced the block's revision** (no `tailId`). A catch-up push of revisions this node already holds advances nothing and emits nothing, which is what keeps a reconnect from looking like activity.
- **A read-driven promotion** (no `tailId`): a pending revision this node held became committed and materialized during a read. It is new data here, so it counts.

So the feed is a sound "new data landed" signal, and no filtering on `tailId` is wanted — `tailId` separates a commit from a push, not a local write from a remote one.

**The feed carries no writer identity, and none is reachable from this repo.** This was checked rather than assumed, and the plan ticket's premise that "a transaction's stamp carries the originating strand peer id" is wrong:

- "Stamp" in the Sereus schemas (`Member.StampId` and its siblings) is a per-row authorization nonce; it has nothing to do with who wrote a transaction.
- The action id on the event is `tx:<base64url>`, derived from the transaction stamp, the statements, the reads, a hybrid logical clock and the write's conflict class. It names the write, not the writer.
- The commit report the Quereus plugin gives cadre-core (`onCommitDurability`, which reaches `StrandDatabase.commitDurability`) carries `StampId()`, a `stamp:<base64url>` value. It is a **different string** from the action id, so a locally made commit cannot be matched against a feed event by id. It also arrives after the event.
- Optimystic does mark a write made in this process (`MessageOptions.localWriter`, which never travels on the wire), but the mark reaches the pending record's run stamp only, and is not on the emitted event.

That is why **party-vs-other-party origin is not delivered by this ticket.** It needs a change in `../optimystic`, which is read-only here; the request is filed as `blocked/report-change-event-carries-no-writer-identity`. What this ticket does deliver is the self-exclusion that actually matters, by a route that lives entirely in this repo (below).

## What to build

### The detector

A new module, `packages/cadre-core/src/strand-activity-detector.ts`. It holds one strand's subscription and coalescing window and nothing else — no node, no database, no fan-out — so it is unit-tested over a fake feed and a fake clock, in the shape `strand-first-sync-gate.ts` and `peer-join-backfill.ts` already use.

```ts
/** One coalesced report that data this node did not write landed on a strand it stores. */
export interface StrandActivityDetected {
  readonly strandId: string;
  /** How many storage change events the window folded into this report. Diagnostics only. */
  readonly events: number;
}

export interface StrandActivityDetectorDeps {
  readonly strandId: string;
  /** The strand node's storage-wide change feed. */
  readonly subscribeStorageChanges: (listener: CollectionChangeListener) => () => void;
  /** Whether a write this machine is making on this strand is in flight right now. */
  readonly localWriteInFlight: () => boolean;
  /** Called from a timer, never from inside a commit. Throws are logged and dropped. */
  readonly onDetected: (detected: StrandActivityDetected) => void;
  readonly scheduler?: TimeoutScheduler;
  readonly coalesceMs?: number;
}

export const DEFAULT_STRAND_ACTIVITY_COALESCE_MS = 250;

export class StrandActivityDetector {
  constructor(deps: StrandActivityDetectorDeps);
  /** Subscribe and begin reporting. Idempotent. */
  arm(): void;
  /** Unsubscribe, cancel a pending window, report nothing afterwards. Idempotent. */
  disarm(): void;
}
```

Rules:

- The listener runs inside Optimystic's synchronous change dispatch, so it does map or counter work and arms a timer, and nothing else — no `await`, no read, no fan-out call. The same discipline `PeerJoinBackfill.noteCommitted` documents.
- The first event in a window arms a timer for `coalesceMs`; later events in the window increment the count. When the timer fires, one report goes to `onDetected`. 250 ms is enough to fold the several events of one multi-collection commit (the catch-all feed is never held, so they all arrive in that commit's own call) and is negligible against the wake's own dial budget, which is tens of seconds.
- For each event, record whether `localWriteInFlight()` was true at the moment it arrived. **The window reports only if at least one of its events arrived outside a local write.** A window every event of which fell inside one is this machine's own write and is dropped. A mixed window reports, because a remote arrival must not be lost.

### The local-write marker

A new module, `packages/cadre-core/src/strand-local-write.ts`, holding a per-strand in-flight counter:

```ts
/** Run `body` marked as a write this machine is making on `strandId`. */
export async function inLocalStrandWrite<T>(strandId: string, body: () => Promise<T>): Promise<T>;
/** Whether such a write is in flight on `strandId` right now. */
export function localStrandWriteInFlight(strandId: string): boolean;
```

Every strand write cadre-core makes of its own accord goes through one function — `execStrandTransaction` in `strand-membership-writer.ts`, which is the sole `db.exec` site for a strand in the whole package (membership reconciliation, the founder bootstrap, seats, peer bindings, party-key rotation, revocations, invites, all of it). Wrap its body in `inLocalStrandWrite`. The writer's functions reach the strand id already; thread it in if the one `execStrandTransaction` signature does not have it.

The marker is a counter, not a set of action ids, so it is coarse: a remote arrival landing inside the brief window of one of this machine's own membership writes is attributed to the write and dropped. That is accepted — the window is one `db.exec`, these writes happen at launch and on membership change, and a dropped wake is recoverable (the next arrival reports, and under the timers the check-in is the backstop). Say so in a `NOTE:` at the marker, with the revisit condition: if a machine ever writes a strand continuously, go back to matching action ids, which needs the upstream change named above.

An app's own writes on the same node are deliberately **not** marked. A node that both runs an app and holds push credentials is an embedder's choice, and such a node triggering the fan-out on its own app's write is exactly what `notifyStrandActivity` does today. A phone holds no push credentials, so it builds no fan-out and cannot wake itself for its own write — which is the case the plan ticket asked about.

### Wiring it into the strand runtime

`StrandInstanceManager` builds one detector per strand runtime, beside the first-sync gate and the peer-join catch-up in `buildStrandRuntime`, kept in a `Map<string, StrandActivityDetector>` with the same lifecycle as `firstSyncGates` and `backfills`: dropped and disarmed in `releaseRuntime`, so a hibernate releases it and a resume builds a fresh one.

- Built only when the strand node exposes a `storageRepo` and the launch config supplies the callback. A client (`roles.strandCohortMember: false`) builds no storage repo, so it gets no detector — the same test the first-sync gate makes.
- **Armed in `publishDatabase`**, not at runtime build. That is the point where the instance stops being `syncing`, so a first join's whole-store catch-up push — which advances every block and would otherwise produce a report — arms nothing. Arm in stage 1 of the publish, not in `publishToApp`: a joiner waiting for its party's seat still stores the strand's arrivals and should still wake the party's phones.
- A new launch-config callback on `StartStrandConfig`, `onActivityDetected?: (detected: StrandActivityDetected) => void`, documented and isolated like the `onCommitDurability` entry beside it, and retained with the launch config so a hibernation resume reports too.

### Using it

`CadreNode` passes a handler that does three things, in this order:

1. Records activity on the instance through `HibernationManager.recordActivity`. An arrival is the clearest case of a strand being in use. With the hibernation timers off — which is how cadre-host and cadre-provider run their nodes — that call does nothing; that is pre-existing and owned by `backlog/bug-activity-recorded-with-hibernation-timers-off-is-dropped`. **Do not fix that here.**
2. Emits a new typed event, `'strand:activity-detected': StrandActivityDetected` in `CadreNodeEvents`, so the later consumers named in the plan — the extension host in `always-on-nodes-load-extensions`, and `backlog/feat-background-check-in-asks-own-cadre-what-changed` — have the signal.
3. Calls `notifyStrandActivity(strandId, 'detected')`. The fan-out's policy is untouched: participation gate, per-strand debounce, per-(machine, strand) cooldown, direct control-network dial first, platform push only when that dial cannot reach. The explicit `notifyStrandActivity` call stays, and because both arrive at the same `PushFanoutService.notify`, a strand triggered both ways is merged by the existing debounce and in-flight join.

Do **not** route the handler through `recordStrandActivity`: that would send the wake with the reason `activity` and hide why it was sent.

Keep the handler out of `cadre-node.ts`'s bulk as far as the wiring allows — that file is already over 13,000 lines and `backlog/debt-cadre-node-single-file-size` tracks it. The detector and the marker are their own modules precisely so that only the handler and the event entry land there.

Nothing in cadre-cli, cadre-host or cadre-provider changes. `CadreNode` already builds `PushFanoutService` whenever `CadreNodeConfig.push` is set, and it will now always pass `onActivityDetected`, so push credentials alone are enough.

### Stale comments to correct in the same change

`notifyStrandActivity`'s doc comment in `cadre-node.ts` says Optimystic "exposes no passive repo-level 'new transaction' hook" and points at a "deferred passive-detector follow-up". Both are false once this lands. `StrandInstance.lastActivity` in `types.ts` lists what sets it and must list a detected arrival.

## Edge cases & interactions

- **One commit, several events.** A transaction that writes a table and its indexes commits each collection as its own request under one action id, and the catch-all feed is never held, so the events all arrive within that commit's own call. The coalescing window folds them into one report. *Verified by test.*
- **A burst of consecutive commits on a chatty strand.** The detector reports once per 250 ms window; the fan-out's 10-second debounce and 5-minute per-(machine, strand) cooldown bound the wakes after that. No new bound is needed. *Verified by inspection of the existing fan-out policy.*
- **A catch-up push to a machine that was offline.** Revisions it already holds advance nothing and emit nothing. Revisions it genuinely missed advance and emit, and the window folds the burst into one report — which is right, because the phone did miss those commits. *Verified by inspection of `StorageRepo.saveReplica`, whose emit is guarded on the revision having advanced.*
- **A first join over an empty store.** Every block of the whole-store push advances, so the feed floods. Arming at `publishDatabase` rather than at runtime build is what keeps that silent. *Verified by test of the arming point (armed/not-armed → report/no report).*
- **A restart.** The feed fires on a commit, a replica landing and a read promotion; loading a store fires nothing. The fan-out's debounce and cooldown are in memory and start empty, which is correct — a restarted machine has told nobody anything yet. The only reports after a restart are genuine arrivals, and they are coalesced. *Verified by inspection.*
- **A hibernated strand.** Hibernating stops the strand's libp2p node and closes its database, so there is no storage, no inbound stream, and nothing can arrive. The question of whether a detected arrival should wake a hibernated strand locally therefore does not arise, and no local wake is built. `disarm` in `releaseRuntime` is what makes that true rather than leaving a listener on a dead node. *Verified by inspection; state it in the doc.*
- **A client node.** `roles.strandCohortMember: false` builds no storage repo for the strand node, so no arrival is visible this way and no detector is built. A client is also the one launch the first-sync gate treats as synced for the same reason. *Verified by the construction-time guard; state it as a limit in the doc.*
- **The detector's own throw.** `onDetected` is called from a timer; a throw out of it is logged and dropped, as the fan-out already guarantees for its trigger. The listener itself cannot throw into Optimystic's dispatch. *Verified by inspection.*
- **Disarm with a window pending.** The timer is cancelled and nothing is reported. *Verified by test.*
- **A strand this node does not take part in.** Unreachable — the detector exists only per launched strand — and the fan-out's participation gate is a second line anyway. *By construction.*

## Tests

Four, and no more. Nothing here tests the registration, the event type or the launch-config plumbing: a type and a read of `buildStrandRuntime` already settle those.

`packages/cadre-core/test/strand-activity-detector.spec.ts`, over a fake feed and the injected scheduler:

- Several events in one window produce exactly one report, with `events` counting them.
- A window every event of which arrived while `localWriteInFlight()` was true produces no report; a window with one event outside one produces a report.
- `disarm()` with a window pending reports nothing.

`packages/cadre-core/test/cadre-node.spec.ts` has a fake `PushFanoutService` harness already (see the `recordStrandActivity` tests). Add one case: the detected-activity handler drives `notify(strandId, 'detected')` and emits `strand:activity-detected`.

## Docs

- `docs/strands/hibernation.md` → **Server fan-out**: the trigger is no longer only explicit. Describe the detected trigger — what the machine watches, that it reports arrivals and not its own writes, and that both triggers meet at the same debounce — and keep the explicit call documented.
- `docs/strands/hibernation.md` → **What counts as activity**: add a detected arrival, with the note that it has no effect while the timers are off.
- `docs/strands/hibernation.md` → **Limits and accepted tradeoffs**: delete *"Activity is reported, not detected"* and *"None of this repo's always-on programs reports activity"* — both become false. Add, in their place: a machine that holds no strand blocks cannot detect arrivals; a hibernated strand detects nothing because its node is stopped; an arrival cannot be attributed to the party that wrote it, so a wake is sent for another machine of this party's write as readily as for another party's (cite `report-change-event-carries-no-writer-identity`); a remote arrival that lands inside one of this machine's own membership writes is attributed to the write and dropped.
- `packages/cadre-cli/README.md`, `packages/cadre-host/README.md`, `packages/cadre-provider/README.md`: all three say the credentials send nothing without embedder code and cite this ticket. Rewrite each to say the node sends a wake on its own when another machine writes to a strand it stores, and drop the ticket citation.

Watch the doc size gate (`yarn check:docs`, part of `yarn lint`): `hibernation.md` is close to its budget, and two bullets are being removed, so there is room — keep the replacements to one claim each.

## TODO

- Read `packages/cadre-core/src/strand-first-sync-gate.ts` and `peer-join-backfill.ts` for the established shape of a storage-feed subscriber: construction-time guard, synchronous listener, injected scheduler, idempotent stop.
- Add `packages/cadre-core/src/strand-local-write.ts` and wrap `execStrandTransaction` in `strand-membership-writer.ts`.
- Add `packages/cadre-core/src/strand-activity-detector.ts`.
- Add `onActivityDetected` to `StartStrandConfig`; build the detector in `buildStrandRuntime`, arm it in `publishDatabase`, disarm and drop it in `releaseRuntime`.
- Add `StrandActivityDetected` and the `strand:activity-detected` entry to `types.ts`; export the new public names from `index.ts`.
- Wire `CadreNode`'s handler: record activity, emit the event, `notifyStrandActivity(strandId, 'detected')`.
- Correct the stale comments on `notifyStrandActivity` and `StrandInstance.lastActivity`.
- Write the four tests named above.
- Update `docs/strands/hibernation.md` and the three package READMEs.
- Run `yarn workspace @serfab/cadre-core test`, then `yarn lint` and the type check.
