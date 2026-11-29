description: A machine joining a shared invitation-only database now finishes recording itself as a participant before the app is allowed to write. Review the change.
architecture: docs/strands/membership.md
files: packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-membership-reconciler.ts, packages/cadre-core/src/strand-first-sync-gate.ts, packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-database.ts, packages/cadre-core/test/strand-instance-manager-membership.spec.ts, packages/cadre-core/test/strand-membership-reconciler.spec.ts, docs/strands/membership.md, docs/strands/formation.md
difficulty: hard
----

# Review: a joiner's database is withheld until its membership seat is decided

Implements [gotchoices/sereus#65](https://github.com/gotchoices/sereus/issues/65) option (b) plus option (a), as `implement/joiner-is-seated-before-its-database-is-published` specified. Nothing was descoped and nothing was added beyond the ticket except two small corrections noted under *Beyond the ticket*.

## What changed

**One publish became two stages.** `StrandInstanceManager.publishDatabase` used to set `instance.database` — which resolves every `whenWritable` waiter, flips the instance `'active'`, fires `strand:writable` — and kick the membership reconciler in the same synchronous step. It is now:

- **Stage 1 (`publishDatabase`)** retires the first-sync gate, then asks `holdsPublishForMembership(config)`: a closed strand, the party's own membership key present, the reconciler enabled, AND a formation invitation still staged. If so the database goes into a new `membershipPublishHolds: Map<strandId, StrandDatabase>` instead of onto the instance, and only the runtime half runs. Otherwise it falls straight through to stage 2.
- **Stage 2 (`publishToApp`)** is the app half: `instance.database`, drop the hold, `lastActivity` / `'active'` / the log line, resolve the waiters, the retained config's `onWritable`, `database.reportPublished()`. `wasGated` is still computed here off `instance.status !== 'starting'`, so the announce semantics did not change.
- **`startDatabaseBackedLoops(strandId)`** is the runtime half both stages share (start the revoked-peer enforcer, kick the reconciler). It runs at the point the database became *readable* — through the hold at stage 1, through the instance at stage 2 — never before, because the enforcer's first read goes through the live-database closure.

**The reconciler reports the decision.** A new optional dep `onMembershipDecided?: (outcome: 'seated' | 'unobtainable') => void`, reported from `doPass`'s `finally` off a per-pass `passDecision` field reset at the head of the pass. `'seated'` at the four sites that make a `Member` row visible (already a member under the party's own key; a redemption that landed under it; the pending key found seated; a redemption that landed under the pending key). `'unobtainable'` where no further pass changes the answer (idle with no member row and no invitation; a rotation pending whose key this machine cannot read; a dead, sealed or half-committed invitation; neither key seated with nothing staged). **Nothing** on a `busy` or `retry` consume failure, a read that threw, or a pass with no database — that silence is the whole point. One extra rule in `reportMembershipDecision`: a pass that decided nothing but ends with the loop *stopped* reports `'unobtainable'`, which is what covers the two stops that happen before `attempt` (the step-1 self-revocation stop, an undecodable party key) without a `decide()` call at either.

The manager's `releaseMembershipPublishHold` releases the first hold it is called for and no-ops after; the reconciler keeps no latch. It is wired in `armMembershipReconciler`, not captured at stage 1, so the loop `rekeyParty` rebuilds keeps the hold releasable.

**Every internal reader widened.** `liveDatabase` gained the hold as a third term, and `attachSApp`, `ensureFounderBootstrap`, `retryUnreachableJoin`'s guard and `foundExistingStrand`'s guard were all routed through it instead of spelling the fallback out. The enforcer's local closure in `buildStrandRuntime` and the reconciler's `getDatabase` dep gained the hold but **deliberately not** the first-sync gate's database. `releaseRuntime` closes and forgets a held database, remembering its queue, as its two existing arms do. Stage 1 is a no-op for a database the hold already holds, which is what keeps `ensureFounderBootstrap` from re-running it.

**Arm 2 (option (a)).** `attempt` starts `readPendingKeyState()` without awaiting it and passes the promise down; `ensureMembership` awaits the local `isStrandMember` read first, then the promise, then branches. The one hoisted read now serves both branches (`ensureMembershipUnderOwnKey` takes `isMember` as a parameter rather than reading again). A `NOTE:` at `ensureMembership` says why the order matters now that the publish waits on it.

**`armsMembershipReconciler(config)`** is the shared arming predicate the ticket asked for, factored out of `armMembershipReconciler` so the hold predicate cannot drift from it. It is a type predicate, which is also how the reconciler construction keeps its narrowing on `partyMemberPrivateKey`.

## How it was verified

**End to end, on the real two-party loopback join** (`strand-workload-on-a-phone-link`, loopback arm, with `DEBUG=sereus:cadre:strand-manager`):

```
Strand strand-workload-…: has synced but holds a staged membership invitation — its database is
  withheld from the app until the membership loop decides this party's seat
Strand strand-workload-…: the membership loop reports this party's seat seated — handing the
  database to the app
Strand strand-workload-… is now writable
[workload loopback] B writable 0.8 s after joining
[workload loopback] seated 0.9 s after joining
```

Before this change the same arm measured writable at 0.7 s and seated at 1.1–1.7 s (the figures in that scenario's own header). The join now finishes before the app holds the database, and the whole thing lands sooner than the old "seated" time. **The phone arm was not run and is not the acceptance test** — the implement ticket explains why (its seat's super-majority failures predate the bisected commit and are the phone link's own documented behaviour).

**Commands run, all green:**

- `yarn workspace @serfab/cadre-core exec tsc --noEmit -p tsconfig.json`
- `yarn workspace @serfab/cadre-core test` — 199 files, 2 719 passed, 1 skipped (the pre-existing skip)
- `yarn workspace @serfab/integration-tests exec vitest run strand-workload-on-a-phone-link` — loopback arm passes, phone arm skipped as designed
- `yarn lint` (ESLint + `check:docs`)

No pre-existing failures surfaced, so nothing was written to `tickets/.pre-existing-error.md`.

## Tests added

Three, as the ticket specified.

- `test/strand-instance-manager-membership.spec.ts` → **"keeps a synced joiner `'syncing'` until the loop reports the seat, then hands the database over"**. The reproduction and the acceptance criterion: a gated closed-strand launch with a party key and a staged invitation stays `'syncing'` with `instance.database` unset after the gate opens, the reconciler is kicked exactly once, `isAwaitingFirstSync` reads true, a `whenWritable` with a short budget rejects with `StrandAwaitingFirstSyncError` while nothing is decided, and the wired `onMembershipDecided('seated')` then flips the strand `'active'` and resolves a pending waiter with the launch's own `StrandDatabase`. On master this fails at the `rejects` line (and `onMembershipDecided` does not exist).
- Same file → **"releases on `'unobtainable'` too"**. A decision of `'unobtainable'` publishes as well, announcing through `onWritable` — so a dead invitation, or a rotation this machine cannot act on, never leaves the app withheld with no error. The second half of the test fires a second report and asserts `onWritable` still ran once: the manager owns the once-only, since the loop keeps no latch.
- `test/strand-membership-reconciler.spec.ts` (real strand database) → **"reports the seat only once it is decided: nothing while a redemption is still being retried"**. A pass whose redemption is refused retryably (a phantom invitation whose `Invite` row has not replicated) reports nothing; the next pass, handed a replicated invitation, reports `'seated'` once. This is the half that must not drift — a report on a retryable failure puts the race straight back.

Nothing new for the arming gate, the hold predicate's negative cases, or arm 2, per the ticket: the existing arming tests cover the gate, arm 2 is latency rather than behaviour, and the rest is wiring a type already checks.

## Use cases to exercise, and what to expect

| Launch | Expected |
| --- | --- |
| Joiner, closed strand, party key, invitation staged | `'syncing'` until a pass decides; then `'active'` + `strand:writable` |
| Founder | published in one step, as before |
| Open strand | published in one step |
| Closed strand, no party key (control row not replicated) | published in one step |
| Any launch with `membershipReconciliation.enabled: false` | published in one step |
| Restart of a finished join (nothing staged) | published in one step |
| Restart of an *unfinished* join, or a client, with something staged | published before the reconciler exists, so it **holds**, reports `'syncing'` from `startStrand`, and is announced at stage 2 like a gated launch |
| Removed party handed a fresh invitation | the redemption is refused by the cohort as a retryable failure, so the hold stays and `addStrand` rejects retryably at the 6-minute budget; the loop keeps trying and `strand:writable` fires if a manager admits the party |

## Known gaps and things worth a second pair of eyes

- **The restart-of-an-unfinished-join path has no test.** It holds too (stage 1 reads the retained config, so it does not need the reconciler to exist yet), and I traced it by hand plus confirmed `CadreNode.addStrand` waits on it (`isAwaitingFirstSync` is true during a hold, which is what gates its `whenWritable`). The ticket capped the tests at three and named the other two, so I did not add a fourth. If a reviewer thinks the extra coverage pays for itself, this is the candidate.
- **`clearOwnMemberPeerBinding` was deliberately not widened to the hold.** It still reads `instance.database?.getDatabase()`, so during a hold it logs "no live runtime" and leaves the binding. That matches what it already did for a gated strand, and the ticket's reader list did not include it — but it is a reader of the live database that now has a fourth state it cannot see, so it is worth a conscious second look. Note the in-flight-pass interaction: that method stops the loop and awaits `settle()`, and a pass settling there reports `'unobtainable'` (stopped), releasing the hold — after which its `instance.database` read *does* find the database. So in practice the binding usually is cleared; the "logs and leaves it" case needs no pass to be in flight.
- **The `releaseRuntime` ordering is load-bearing and only a comment protects it.** `reconciler.stop()` does not wait out the pass in flight, and that pass reports `'unobtainable'` on its way out. The hold is therefore forgotten before the first `await` of a held strand's release, so no `publishToApp` can announce a strand being torn down. This holds because a held strand has no first-sync gate (they are mutually exclusive), so the gate arm above it does not await. A comment at the hold arm says so. If a future edit introduces an await between the reconciler's stop and the hold's removal, the invariant breaks quietly: the symptom would be a spurious `strand:writable` immediately before a quiesce, not a leaked database (the instance arm still closes it exactly once).
- **A founder bootstrap on a held strand does not re-kick the loop.** Stage 1 returns early for an already-held database, which is what the ticket asked for, so after `ensureFounderBootstrap` seats the member row the hold waits for the loop's own next ladder rung (≤ 30 s) rather than an immediate pass. Reaching this state needs a founder request against a strand this machine holds a *joining* invitation for, which should not happen; I left it as the ticket specified rather than adding a kick.
- **`holdsPublishForMembership` calls `config.pendingMembershipInvite.get()` inside the synchronous publish**, with no `try`. `CadreNode` backs that with an in-memory map read, and a throw from it would propagate exactly as a throw from the existing `onWritable` callback already does — no new posture, but it is a new synchronous call on the publish path.

## Tripwires parked

None new. Two existing `NOTE:`-tagged comments were extended rather than added: the enforcer's live-database closure and the reconciler's `getDatabase` dep both now say in a comment why they see the hold and **not** the first-sync gate's database — that asymmetry is the one thing in this change that is unsafe to "tidy".

## Docs updated

- `docs/strands/membership.md` → "How the runtime completes a join": a new rule, **the seat comes before the first write**, naming which launches hold and which publish at once; the dead-invitation rule and a new rule for a machine that cannot sign for the seat both say the seat counts as decided, so the database is published.
- `docs/strands/membership.md` → "Limits and accepted tradeoffs": the slow-joiner rejection as the accepted cost, with the shorter-membership-budget alternative and why it was rejected.
- `docs/strands/formation.md` → "Joining: no writes before the first sync": the second reason the database is withheld, and that one budget covers both with the same remedy.
- `strand-membership-reconciler.ts` module doc: "Kicked the moment its database appears" became "It runs against a database the app does not hold yet"; "Redeeming under the pending key" gained the publish decision for the unreadable-key case.
- Cross-references in `strand-first-sync-gate.ts`, `strand-revocation-enforcer.ts` and `strand-database.ts` that named `publishDatabase` as the moment the app gets the database now name the right stage, since opening the gate and the app getting the database are no longer the same event.
