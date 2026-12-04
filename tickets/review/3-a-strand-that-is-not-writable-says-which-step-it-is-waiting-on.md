description: A device joining a shared workspace can be waiting on any of three different things, and it used to report the same one whichever it was — with the first of the three reported nowhere at all. Each is now named as it happens and in the error that gives up waiting.
architecture: docs/strands/first-sync.md#what-the-app-sees
files: packages/cadre-core/src/strand-first-sync-gate.ts (`StrandSyncPhase`, `awaitedIn`, `StrandAwaitingFirstSyncError`), packages/cadre-core/src/strand-instance-manager.ts (`syncPhase`, `reportSyncPhase`, `syncPhases`, `onSyncPhase`, `deferUnreachableJoin`, `buildStrandDatabase`, `publishDatabase`, `publishToApp`, `releaseRuntime`, `whenWritable`), packages/cadre-core/src/cadre-node.ts (the `onSyncPhase` wiring near line 8056), packages/cadre-core/src/types.ts (`CadreNodeEvents['strand:syncing']`, `StrandInstance.database`), packages/cadre-core/src/index.ts, packages/cadre-core/src/edge-node/strands.ts (`attachStrandWhenWritable`), packages/cadre-core/test/strand-first-sync-gate.spec.ts, packages/cadre-core/test/edge-node/strands.spec.ts, docs/strands/first-sync.md, docs/strands/lifecycle.md, docs/api.md, .release-notes.pending.md
difficulty: medium
----

**Implemented from [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoints E2 and E5.** Both prerequisites (`first-sync-rule-gets-its-own-document`, `an-unobtainable-seat-is-no-longer-reported-as-writable`) had landed; this built on top of them.

# What changed

A launched strand whose database has not reached the app is waiting on one of three things with three different remedies. Those three are now named, reported as they are entered, and carried on the error that gives up waiting.

**`StrandSyncPhase`** (`strand-first-sync-gate.ts`) is `'awaiting-member' | 'first-sync' | 'seat'`, exported from `@serfab/cadre-core`, with a doc line per value saying what the wait is and what ends it.

**`StrandInstanceManager.syncPhase(strandId)`** derives the live answer from the state the manager already held, in the ticket's precedence: a `membershipPublishHolds` entry is `'seat'`, an armed `unreachableJoinRetries` timer is `'awaiting-member'`, a registered `firstSyncGates` entry is `'first-sync'`, and anything else is `undefined`. No "writable" case is needed — each of the three maps is dropped as the database moves on from it, and `releaseRuntime` drops all three.

**`StrandAwaitingFirstSyncError`** gained `readonly phase` and a message per phase (`awaitedIn`). The class name is unchanged. `whenWritable`'s timer reads the phase at the moment it fires (not when the wait began) and dropped its own branching log line, which the message now carries. `'first-sync'` is the fallback when a withheld strand is in none of the three — a launch still in bring-up, a hibernating one — so such a caller reads the message it read before.

**`strand:syncing`** (`{ strandId, phase }`) is emitted on entry to each wait, threaded through a new `StartStrandConfig.onSyncPhase` the way `onWritable` is. Three code sites report, covering the ticket's four branches: `deferUnreachableJoin` (after arming the retry) reports `'awaiting-member'`; `buildStrandDatabase`'s `gate.start()` branch reports `'first-sync'` and serves both branches that reach it (a launch that never deferred, and a retried build that succeeded); stage 1 of `publishDatabase` reports `'seat'` as it takes the hold. All three go through `reportSyncPhase`, which compares against a recorded `syncPhases` entry and returns early when nothing changed. That entry is dropped in `publishToApp` (the terminal `strand:writable` / `strand:seat-unobtainable`) and in `releaseRuntime`.

**`attachStrandWhenWritable`** logs `err.phase` instead of asserting the first sync.

# Testing and validation

## Automated — what was run

- `yarn workspace @serfab/cadre-core run build` — clean.
- `yarn workspace @serfab/cadre-core run typecheck` (src + tests) — clean.
- `yarn build` (whole workspace, after the source changes) — clean; the vite chunk-size and dynamic-import warnings it prints are pre-existing and unrelated.
- `yarn lint` (eslint + `yarn check:docs`) — clean, 74 Markdown files OK.
- `yarn workspace @serfab/cadre-core test` — **204 files, 2779 passed, 1 skipped**, run twice: once after the implementation and once again after the last code reorder. No pre-existing failures surfaced, so nothing was written to `tickets/.pre-existing-error.md`.

## Tests added — two, as the ticket specified

Both in `packages/cadre-core/test/strand-first-sync-gate.spec.ts`, which already owns the manager-seam doubles (mocked `createLibp2pNode` and `StrandDatabase`, no real network).

- **`reports awaiting-member once over two failed builds, then first-sync, then writable`** (in `describe('first-sync gate in StrandInstanceManager')`). Drives `'awaiting-peer'` by rejecting the first two `StrandDatabase.initialize()` calls with `new BlockUnavailableError(id, 'cohort-unreachable')` — the real failure shape `buildStrandDatabase` claims. Verifies: the launch reports `'awaiting-member'` once although two builds failed (the de-duplication); a `whenWritable` that times out in that window carries `phase: 'awaiting-member'`; the third build arms the gate and reports `'first-sync'` (the recovery arm of E5); a Header arriving then publishes, `onWritable` fires once, no third phase event follows, and `syncPhase` goes `undefined`. **Costs ~10 s of real time** — two `UNREACHABLE_JOIN_RETRY_MS` (5 s) waits, inside the suite's 30 s budget. Real timers, matching how `strand-instance-manager.spec.ts` already tests this retry.
- **`names the wait it ran out in and that wait's own remedy`** (new `describe('StrandAwaitingFirstSyncError')`). Pure unit over the three phases: each message names its own wait and remedy, the `'seat'` message does **not** claim the data has not arrived (the exact wrong report #75's reporter hit), and all three keep `strandId`, `waitedMs` and the retry guidance.

One existing test was adapted, not added: `test/edge-node/strands.spec.ts` now constructs the error with `'seat'`, which also exercises the new log line's `err.phase`.

## What was verified by inspection rather than by a test

The ticket called for these, and each is a read of code the type system or an existing spec already covers:

- **A strand that never gates** (founder, a machine that has synced before, a client): no phase recorded, no event. Covered by the existing gate and instance-manager specs, which pass unchanged — `onSyncPhase` is absent from their configs and `reportSyncPhase` is never reached.
- **A hibernation wake, and a quiesce while a phase is recorded**: `releaseRuntime` deletes the `syncPhases` entry beside the retry timer it already cancelled, and `publishToApp` deletes it as the database goes out. So a wake that is withheld again reports its phase afresh rather than comparing against the phase of a run that ended.
- **An open strand with a deferred build**: `'awaiting-member'` is reported from `deferUnreachableJoin`, which is reached by all three shapes `buildStrandDatabase` defers — a joining replica, a founder whose cohort is silent, and a client. The phase's doc says so explicitly and does not claim it is about joining a closed strand.
- **Every construction site of the error**: the third constructor argument is required, so the compiler is the check; `typecheck` covers src and tests, and a grep found no construction outside cadre-core and its tests (integration tests only use `instanceof`).

## Manual validation an app developer can do

No scenario test was added — nothing here depends on the network, and the three phases are reachable from a fake build result. If a reviewer wants to see it on a real link, the shapes are:

- Launch a joining strand with a bogus-but-parseable seed peer (as `strand-instance-manager.spec.ts` does): `strand:syncing` fires once with `'awaiting-member'`, and `addStrand`'s rejection says a machine has to come online, not that data has not arrived.
- Join a closed strand whose invitation is still staged: `'seat'` fires once the sync lands, and a `whenStrandWritable` that times out there reports `'seat'`.

# Known gaps and things a reviewer should weigh

- **No new bound, and no change to the 5 s retry interval.** Deliberate, per the ticket: the bound on the whole wait is the first-sync budget, which already covers all three phases, and the retry interval belongs to `backlog/debt-joiner-database-build-retries-on-a-blind-timer`. Read the omission as scope, not oversight.
- **The de-duplication is NOT shared with `seatReportIsNews`.** The ticket allowed "share one comparison helper or state plainly why not", and this is the "why not", also recorded in `reportSyncPhase`'s doc: the phase comparison is plain equality, while `seatReportIsNews` is not an equality test (a first `'seated'` is deliberately not news, an `'unobtainable'` is news in both directions). Folding them would mean one predicate with a parameter choosing which rule applies. Worth a second opinion — if a reviewer disagrees, the shared thing would have to be the *site*, not the predicate.
- **`strand:syncing` can arrive before `strand:started`** for the same strand, because a launch enters its first wait inside `buildStrandRuntime` while `addStrand` is still in flight. Judged acceptable and documented on the event and in `docs/strands/first-sync.md`; the alternative (queue the first event until the launch resolves) would mean an app with `awaitFirstSync: false` learns nothing until bring-up finishes, which is what E5 is about. If a reviewer thinks apps will trip on the ordering, that is the decision to revisit.
- **`syncPhase` answers `'first-sync'` transiently while a deferred build's retry is in flight** — the retry timer has fired and the attempt has registered its gate. Nothing is reported (the comparison still holds `'awaiting-member'`), and only a `whenWritable` timing out inside that attempt can observe it. There is a `NOTE:` on the accessor saying so. I did not file this; it is the honest answer for the instant rather than a defect.
- **`onSyncPhase` is unguarded**, so a throwing handler fails the launch or the publish. That is exactly what `onWritable` already does through `publishToApp`, and both hooks' docs ask handlers to stay short. Changing one without the other would make them inconsistent, so I left it; a reviewer who wants both guarded should say so as one finding.
- **`StrandInstance` has no public `syncPhase` field.** The ticket's `files:` list named `types.ts` for `StrandInstance`, but nothing in the body asked for a field, and the event plus `StrandInstanceManager.syncPhase` cover reporting. An instance field would be a second place for the same fact, readable stale mid-retry. What `types.ts` did get is the event declaration and a pointer on `StrandInstance.database` to it. Flag it if the reviewer reads the ticket as requiring the field.
- **The accepted-tradeoff `NOTE:` on `DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS` was amended, not re-opened.** Its cost sentence ("a strand none of whose members is reachable takes six minutes to report") was only true of the CALL once `strand:syncing` exists, so the sentence now says which half still waits. The decision itself — 360 s, and its revisit condition — is untouched.

# Docs and release notes

- `docs/strands/first-sync.md` gained a `### Which of the three waits a strand is in` subsection under "What the app sees" (the ticket's anchor): a three-row table of phase → what is waited for → what ends it, plus the event's de-duplication, its terminal events, and the pre-`strand:started` ordering. The timeout bullet above it no longer claims one remedy for every wait.
- `docs/strands/lifecycle.md` → "A launch with nobody to answer waits" now says the state is reported as `strand:syncing` with `'awaiting-member'` and that the error names it.
- `docs/api.md` gained a `strand:syncing` row in the strand-lifecycle events table, and the `addStrand` and `StrandAwaitingFirstSyncError` entries now mention `phase`.
- `.release-notes.pending.md` gained a section recording the new event, the error's new field, and that neither the budget nor the retry interval moved.
