description: A device joining a shared workspace can be waiting on any of three different things, and when it gives up waiting it always reports the same one — often the wrong one. One of the three is reported nowhere at all, so the app shows an endless spinner. Each should be named as it happens and in the error.
prereq: first-sync-rule-gets-its-own-document, an-unobtainable-seat-is-no-longer-reported-as-writable
architecture: docs/strands/first-sync.md#what-the-app-sees
files: packages/cadre-core/src/strand-first-sync-gate.ts (`StrandAwaitingFirstSyncError`), packages/cadre-core/src/strand-instance-manager.ts (`whenWritable`, `isAwaitingFirstSync`, `buildStrandDatabase`, `deferUnreachableJoin`, `retryUnreachableJoin`, `publishDatabase`, `StartStrandConfig`), packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/types.ts (`StrandInstance`, `CadreNodeEvents`), packages/cadre-core/src/index.ts, packages/cadre-core/src/edge-node/strands.ts (`attachStrandWhenWritable`), docs/strands/first-sync.md, docs/strands/lifecycle.md, docs/api.md, .release-notes.pending.md
difficulty: medium
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoints E2 and E5.** The reporter read the join path on master at `2e17d993`.

# One error, and one silence, for three different waits

A launched strand whose database has not reached the app is waiting on one of three different things, with three different remedies:

- **Nobody to answer.** The database could not be built at all, because no machine that can answer for the strand's blocks was reachable. The attempt is discarded and retried every five seconds, forever, logged at debug level. No event, no bound, and the strand sits in `'syncing'`. The remedy is for another machine to come online.
- **The first sync.** The database exists but is withheld until this machine has read every `Strand` and `App` table once. The remedy is time, or a reachable member.
- **The seat.** The strand has synced, and the database is withheld until the membership loop decides this party's seat. The remedy is a seat — somebody admitting this party.

Two reporting failures follow from that.

**E2: the timeout says the wrong thing.** `whenWritable`'s timer already works out which of the last two it ran out in — its comment says "the remedies differ (a peer to sync from, versus a member row to be seated)" — logs it, and then throws the same `StrandAwaitingFirstSyncError` either way. That error's message always says "this machine has not yet received the strand's data from another member". The reporter hit exactly the wrong case against a cadre-host node: the strand had synced, the seat was pending, and the error said no data had arrived. `attachStrandWhenWritable` repeats the same wrong claim in its own log line.

**E5: the first wait is reported nowhere.** The app has no way to tell "waiting for the other side to come online" from "receiving data", so it shows a spinner for both. `backlog/debt-joiner-database-build-retries-on-a-blind-timer` owns the retry timer itself and keeps it; this ticket adds only the missing outcome, and the two must not both change the timer.

## What to build

### One name per wait

A `StrandSyncPhase` of `'awaiting-member' | 'first-sync' | 'seat'`, exported from `strand-first-sync-gate.ts` beside the error that reports it, with a doc line per value saying what it is waiting on and what resolves it.

The manager answers it from state it already holds, in this precedence: a membership publish hold is `'seat'`; an armed deferred-build retry is `'awaiting-member'`; a registered first-sync gate is `'first-sync'`. A writable, quiesced or untracked strand has no phase. `isAwaitingFirstSync` keeps its meaning as the predicate the waiters gate on, and its doc NOTE about "the two phases it does not tell apart" becomes a pointer to the new accessor.

### The error names its phase

`StrandAwaitingFirstSyncError` gains `readonly phase: StrandSyncPhase` and a message per phase — what ran out, what it was waiting on, and the remedy. All three stay retryable in the same sense the class already documents: nothing is torn down, and a later call or the `strand:writable` event continues the wait. Keep the class name: `attachStrandWhenWritable`, `docs/api.md`, `docs/network/deadlines.md` and `docs/platforms/react-native.md` all name it, and renaming it buys nothing.

`whenWritable`'s timer passes the phase and drops its own log line, which the message now carries.

### The phase is reported as it changes

`'strand:syncing': { strandId: string; phase: StrandSyncPhase }`, emitted on entry to each phase — including the first, so an app that attached with `awaitFirstSync: false` learns where a launch stands without polling. It stops at the terminal events: `strand:writable`, or `strand:seat-unobtainable` from the prerequisite ticket.

Four places change the phase, and each is an existing branch: a build that returns `'awaiting-peer'` enters `'awaiting-member'`; a retried build that succeeds and arms the gate enters `'first-sync'`; a launch that arms the gate without ever deferring enters `'first-sync'`; stage 1 of the publish taking a hold enters `'seat'`. Route all four through one comparison that notifies only on a change, so a deferred build that retries for an hour produces one event and not seven hundred. Threaded to `CadreNode` as a `StartStrandConfig` hook, the way `onWritable` is.

`attachStrandWhenWritable`'s log line names the phase it is waiting out instead of asserting the first sync.

### What stays as it is

No new bound and no change to the five-second retry: the bound on the whole wait is the first-sync budget, which already covers all three phases, and the retry interval is another ticket's. Say so in the handoff so a reviewer does not read the omission as an oversight.

## Edge cases & interactions

- **A strand that never gates.** A founder, a machine that has synced before, a client that holds no strand blocks: no phase, no event, no change. The common path. Verified by inspection plus the existing instance-manager specs, which must stay green unchanged.
- **A deferred build that is retried many times.** The phase is entered once. A retry that fails again re-arms the timer and must not re-emit. Verified by a unit test: two consecutive `'awaiting-peer'` builds produce one event.
- **A deferred build whose retry succeeds.** `'awaiting-member'` → `'first-sync'` → writable, three notifications in order. This is E5's "and when it recovers" arm. Verified by the same unit test.
- **A hibernation wake that rebuilds.** The rebuild can enter a phase again on a strand that was writable before. The event is honest there — the strand is not writable now — but the recorded phase must be cleared when the database is published, or a wake reports a phase change that never happened. Verified by inspection of `releaseRuntime` and the wake path.
- **A quiesce while a phase is recorded.** The instance's phase must not outlive its runtime; a resume starts over. Verified by inspection.
- **An open strand with a deferred build.** `'awaiting-member'` is not closed-strand-specific — a founder whose own cohort is silent, and a client, both reach it. The event has to be emitted for them too, and the phase's doc must not claim it is about joining a closed strand. Verified by inspection of `buildStrandDatabase`'s two unreachable shapes.
- **The error constructor's extra argument.** Every construction site is in cadre-core and its tests; a missed one is a type error, so the compiler is the check.
- **The prerequisite's terminal event.** `strand:seat-unobtainable` ends the phase stream exactly as `strand:writable` does. If that ticket's de-duplication and this one's are written separately they will drift; share one comparison helper or state plainly why not.

Two unit tests: the phase transitions above at the manager seam, and the error's message per phase. No scenario — nothing here depends on the network, and the three phases are reachable from a fake build result.

## TODO

- Add `StrandSyncPhase` to `strand-first-sync-gate.ts` with a doc line per value, and export it.
- Give `StrandAwaitingFirstSyncError` its `phase` field and a message per phase; update every construction site.
- Add the manager's phase accessor with the precedence above, and repoint `isAwaitingFirstSync`'s NOTE at it.
- Notify on entry to each of the four phase changes through one comparison that fires only on a change, and thread the hook to `CadreNode`.
- Emit `strand:syncing`, ending at the two terminal events; clear the recorded phase when the database is published and when a runtime is released.
- Make `whenWritable`'s timer pass the phase and drop its log line.
- Name the phase in `attachStrandWhenWritable`'s log line.
- Add the two unit tests.
- Update `docs/strands/first-sync.md` ("What the app sees"), `docs/strands/lifecycle.md` ("A launch with nobody to answer waits") and `docs/api.md`; record the error's new field and the new event in `.release-notes.pending.md`.
- Run the build, `yarn lint` and the cadre-core test suite.
