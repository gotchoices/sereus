description: A machine joining a shared invitation-only database now finishes recording itself as a participant before the app is allowed to write, so the app's first change cannot collide with that recording.
architecture: docs/strands/membership.md
files: packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-membership-reconciler.ts, packages/cadre-core/src/strand-first-sync-gate.ts, packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-database.ts, packages/cadre-core/test/strand-instance-manager-membership.spec.ts, packages/cadre-core/test/strand-membership-reconciler.spec.ts, docs/strands/membership.md, docs/strands/formation.md, docs/strands/lifecycle.md, docs/strands/hibernation.md, docs/cadre/node.md, docs/api.md
----

# What landed

One publish became two stages, so a joining machine's database reaches the app only once its own seat in the strand is settled. Implements [gotchoices/sereus#65](https://github.com/gotchoices/sereus/issues/65) options (b) and (a).

**Stage 1 (`StrandInstanceManager.publishDatabase`)** retires the first-sync gate, then asks `holdsPublishForMembership`: a closed strand, the party's own membership key present, the membership loop enabled, and a formation invitation still staged. If so the database goes into a new `membershipPublishHolds` map rather than onto the instance, and the strand keeps reading `'syncing'`. Otherwise it falls straight through. **Stage 2 (`publishToApp`)** is the app half — `instance.database`, the waiters, `'active'`, `onWritable`, `reportPublished()` — unchanged in what it announces (`wasGated` is still `instance.status !== 'starting'`). The loops that need a readable database (the revoked-peer enforcer, the membership loop's kick) start once, at stage 1, in whichever branch made the database readable.

**The membership loop reports the decision.** A new optional dep `onMembershipDecided('seated' | 'unobtainable')` is reported from the pass's `finally` off a per-pass field. `'seated'` where a `Member` row under the party's current or pending key is visible; `'unobtainable'` where no further pass changes the answer (nothing staged and nobody has admitted the party, a rotation whose key this machine cannot read, a dead or sealed or half-committed invitation). Nothing at all on a retryable redemption failure, a read that threw, or a pass with no database — that silence is the point: reporting a redemption still in flight would hand the app the database the redemption is competing for. The manager's `releaseMembershipPublishHold` releases the first hold it is called for and no-ops after, so the loop keeps no latch of its own.

`armsMembershipReconciler(config)` is the shared arming predicate the hold predicate extends, so the two cannot drift. Every internal reader of the live database was widened: `liveDatabase(strandId)` gained the hold as a third term, and the two loops that must see the hold but NOT the first-sync gate's database read one `loopDatabase(instance)`. `releaseRuntime` closes and forgets a held database as it does a gated or a published one, before its first `await`, so a strand being torn down is never announced writable.

Arm 2 of the ticket hoisted the control-database pending-key read out of the critical path: `attempt` starts it without awaiting and `ensureMembership` awaits the local strand read first.

Measured on the real two-party loopback join (`strand-workload-on-a-phone-link`, loopback arm): B writable 0.9 s after joining, seated 1.0 s — against the scenario's recorded 2026-10-17 figures of writable 0.7 s, seated 1.1–1.7 s. The join now finishes before the app holds the database, and lands sooner than the old seated time.

# Review findings

## Checked

Read the implement diff (`ticket(implement): joiner-is-seated-before-its-database-is-published`) before its handoff summary. Traced every path that can take or release a hold, and every reader of "this strand's database":

- **Each launch shape against the hold predicate**: founder, open strand, no party key, loop disabled, restart with nothing staged — all publish in one step. A gated joiner, a synced joiner, a restart of an unfinished join and a client with something staged all hold. The gated and never-gated orders differ (never-gated takes the hold *before* the loop exists, and the loop's own first pass then sees it through the hold), and both end up releasing.
- **Every `instance.database` reader in the manager** (26 sites). `whenWritable` correctly still waits during a hold; `quiesceStrand` and `resumeStrand` gate on `libp2pNode`, which a held strand has; `attachSApp`, `ensureFounderBootstrap`, `retryUnreachableJoin` and the offline-mode and queue accessors go through `liveDatabase`. One was missed and is fixed below.
- **`releaseRuntime` ordering**, which the handoff flags as load-bearing: the hold is forgotten before the first `await` of a held strand's release, and a held strand has no first-sync gate, so the gate arm above it does not await. Confirmed, and the comment that protects it is accurate.
- **`rekeyParty`**, which rebuilds the loop over a running instance: it stops, settles and drops the old loop, then arms a new one whose `onMembershipDecided` is wired to the same release — so the hold stays releasable. Its `'retained'` early return cannot leave a hold stranded (it requires no live runtime, or a quiesce that forgets the hold).
- **The decision sites in the loop**, including the first-decision-wins latch ordering: a party seated under its current key while a rotation is pending reports `'seated'`, not the `'unobtainable'` the rotation arm would otherwise record. Every retryable arm (`busy`, `retry`, a throw, no database) reports nothing.
- **`holdsPublishForMembership`'s unguarded `pendingMembershipInvite.get()`** on the synchronous publish path, which the handoff asked for a second look at. Left as is: a throw there propagates exactly as a throw from the existing unguarded `onWritable` call on the same path already does (into `StrandFirstSyncGate.probe`, whose promise nothing awaits), so it is the same pre-existing hole rather than a new one, and `CadreNode` backs the accessor with an in-memory map read.
- **Integration scenarios with a writable budget tighter than the six-minute default**, since the wait now covers the seat as well: `convergence-stress` (30 s) and the `strand-join` harness build their strand rows by hand and stage no formation invitation, so they never hold. The formation-based joins all use the full budget. Checked statically — running the whole real-network suite is not agent-runnable inside a ticket.
- **The scenario's own dated measurement block** was deliberately not rewritten: it is a record of a 2026-10-17 run at a named commit, not a claim about current behaviour.

## Found and fixed in this pass

- **A latent permanent withhold: a hold taken after the loop had already stopped was never released.** `doPass` returned before its `finally` when the loop was stopped or done, so it never answered the seat question. Stage 1 always kicks the loop, but a *gated* launch's loop runs its first pass before the gate opens — and if that pass stops the loop (an undecodable party membership key is the reachable case; `clearOwnMemberPeerBinding` stops it permanently too), the hold taken when the gate later opened had nothing left that would ever report. The app would never get the database for that strand: `whenWritable` rejects at the budget forever and `strand:writable` never fires. The design intended this case to publish — the loop's `'unobtainable'` rule names "an undecodable party key" — but the rule only applied when the stop happened *after* the hold. Fixed by making a pass refused because the loop had already stopped report that loop's standing decision; a stopped loop runs no further pass, so the last pass's answer is final. Pinned by extending the existing undecodable-key test with a second kick.
- **`clearOwnMemberPeerBinding` could not see a held database**, so during a hold it logged "no live runtime" and left this machine's binding in place. It is a reader of the live database that the ticket's reader list did not include, and the handoff's account of it was wrong in the common sub-case: it claimed a settling pass releases the hold, which only holds when a pass is actually in flight — between passes `stop()` merely clears the timer. Now reads `loopDatabase`, which is safe here precisely because the loop is stopped and settled and the app holds no handle. It deliberately does not *release* the hold (its only caller detaches the strand on the next line, and announcing a strand writable as it is torn down would be worse); a `NOTE:` at the site says so for a future caller that leaves the strand running.
- **Releasing a hold ran a redundant membership pass.** `publishToApp` started the database-backed loops, so a release kicked the loop immediately after the pass that had just decided the seat — one extra full `Member`/`MemberPeer` read set per held join. The loops now start once, at stage 1, which is also the clearer statement of the invariant.
- **The duplicated "published, else held, never the gate" expression** was spelled out at both sites that need it (the enforcer's closure and the loop's `getDatabase` dep), each with its own paragraph explaining the asymmetry — the exact drift risk `armsMembershipReconciler` was factored out to avoid. Now one `loopDatabase(instance)` owns the pair and the explanation.
- **Five docs stated the old behaviour.** `docs/strands/hibernation.md` defined `syncing` as the first sync alone (and labelled the state transition and the activity rule by it); `docs/strands/lifecycle.md`'s launch sequence stopped at the first sync; `docs/cadre/node.md` promised a client's database is published as soon as it opens, which a closed-strand client with a staged invitation no longer is; `docs/api.md` said `addStrand`, `strand:writable` and `StrandAwaitingFirstSyncError` were about the first sync only. Each corrected in the section that owns it, linking to membership.md rather than restating. The docs the implement stage did update (membership.md, formation.md, and the module and cross-reference comments) were read and are accurate.

## Found and parked as a tripwire

- **A founder bootstrap against a held strand does not kick the loop.** Stage 1 returns early for a database the hold already holds, so after `ensureFounderBootstrap` seats the member row the hold waits for the loop's own next ladder rung (≤ 30 s) rather than an immediate pass. Reaching it needs a founder request against a strand this machine holds a *joining* invitation for, so it is left as the ticket specified; the stage-1 doc comment states the idempotence it follows from.

## Filed

Nothing. Both correctness findings were small and local enough to fix here, and no finding named a class of defect that an invariant, a type or a general test would retire.

One arm of evidence was appended to the open `debt-cadre-node-single-file-size` ticket rather than filed fresh: `strand-instance-manager.ts` measured 3,046 lines (`wc -l`), up 240, and the growth is a fifth state a strand's database can be in, carried as another map on the same class plus the stages and release path that move handles between it and the other two — which is the per-strand runtime-components object that ticket already proposes, written out as maps instead.

## Tests

No new test file and no net new test. The implement stage's three were reviewed as code: all three pin behaviour rather than implementation, and the reconciler one (a retryable redemption reports nothing, the replicated one reports `'seated'`) runs against a real strand database, which is the half that must not drift. Kept as they are. The one addition is two assertions folded into the existing undecodable-party-key test, for the withhold fixed above — the same fixture, so no second real-database setup. The restart-of-an-unfinished-join path the handoff offered as a candidate fourth test was declined: it differs from the covered paths only in whether the loop exists yet at stage 1, which the launch-shape trace above settles without a test.

## Commands run

- `yarn workspace @serfab/cadre-core exec tsc --noEmit -p tsconfig.json` — clean
- `yarn workspace @serfab/cadre-core test` — 199 files, 2,719 passed, 1 skipped (the pre-existing skip)
- `yarn lint` (ESLint + `check:docs`) — clean, 71 Markdown files OK
- `yarn workspace @serfab/cadre-core build`, then `yarn workspace @serfab/integration-tests exec vitest run strand-workload-on-a-phone-link` — loopback arm passes, phone arm skipped by design

No pre-existing failures surfaced, so nothing was written to `tickets/.pre-existing-error.md`.
