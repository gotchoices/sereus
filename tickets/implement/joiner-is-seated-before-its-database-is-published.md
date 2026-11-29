description: When someone joins a shared invitation-only database, the app is told it may start writing a moment before the join has finished recording them as a participant. Finish the join first, then hand the database to the app.
architecture: docs/strands/membership.md
files: packages/cadre-core/src/strand-instance-manager.ts (`publishDatabase`, `liveDatabase`, `armMembershipReconciler`, `releaseRuntime`, `retryUnreachableJoin`, `foundExistingStrand`, `ensureFounderBootstrap`, `whenWritable`, `isAwaitingFirstSync`, and the enforcer's local `liveDatabase` closure in `buildStrandRuntime`), packages/cadre-core/src/strand-membership-reconciler.ts (`attempt`, `doPass`, `ensureMembership`, `readPendingKeyState`, `StrandMembershipReconcilerDeps`), packages/cadre-core/test/strand-instance-manager-membership.spec.ts, packages/cadre-core/test/strand-membership-reconciler.spec.ts, docs/strands/membership.md, docs/strands/formation.md
difficulty: hard
repro: verified
----

# A joiner is told it may write before its own membership is recorded

From [gotchoices/sereus#65](https://github.com/gotchoices/sereus/issues/65), via `fix/joiner-first-write-races-its-own-membership-redemption`. Implements the reporter's option (b), plus their option (a), which becomes load-bearing once (b) lands.

## What is wrong, verified

`StrandInstanceManager.publishDatabase` does two things in one synchronous step: it sets `instance.database` — which resolves every `whenWritable` waiter, flips the instance `'active'` and fires `strand:writable` — and it kicks the membership reconciler, whose job is to redeem the joiner's staged formation invitation into the party's `Strand.Member` row. So the app is told the strand is ready in the same turn the redemption is merely *started*. Which of the two commits first is down to scheduling.

Reproduced deterministically against the existing mock harness (a joiner held by the first-sync gate, one staged invitation, a reconciler pass that never completes): `whenWritable` resolves and the instance reads `'active'` while nothing has been redeemed. The reproduction is in Tests below and is the regression test for this ticket.

`6c73e360` (`party-key-rotation-redeems-an-invitation-under-the-pending-key`, in 1.22.0) widened the window without creating it: it put `readPendingKeyState()`, a **control**-database read, ahead of the pass's first strand read. The app's first transaction now usually wins the strand `Database` during that gap, and the reconciler's membership read queues behind the whole app transaction — 115 s in the reporter's trace.

## Two claims in the report that do not hold, and what that changes

Both are corrections to the reported *mechanism*, not to the defect above.

**"The founder does not approve a write from a machine that is not a member yet" is not true of this codebase today.** Nothing gates an app's own tables on membership: the `App` tables carry no membership constraint, and the strand's network admission is a deny list that serves any peer with no orphaned binding. `docs/strands/membership.md` ("Limits and accepted tradeoffs") says so, and `plan/feat-strand-member-allowlist-admission` reports a *stranger* — never a member at all — reading and writing a closed strand successfully. So an unredeemed invitation cannot be why a joiner's first write is refused.

**The phone arm of #48's scenario was already failing to seat on its first attempt before `6c73e360`.** `packages/integration-tests/src/scenarios/strand-workload-on-a-phone-link.integration.ts` records, in its own measurement blocks, `Failed to get super-majority: 1/2 approvals` on B's seat attempt 1 at sereus 1.16.0 (2026-10-17) and twice at `bb4fd02f` (2026-10-30; attempt 1 failed after 233.4 s and after 285.6 s). `git merge-base --is-ancestor bb4fd02f 6c73e360` confirms both predate the bisected commit, and those two runs were stopped mid-attempt 2 and 3, so the scenario was not completing its seating then either. The reporter's bisect is two runs a side on a link whose own recorded measurements vary by a factor of three; that is not enough to attribute the failure here.

**Consequence for this ticket: the phone arm is not the acceptance test.** Do not try to make `-t 'seats both parties'` pass on its first attempt, and do not read a failure there as this fix not working. The seat's super-majority failures are the phone link's documented behaviour (requests abandoned to deadlines, stream resets) and are tracked elsewhere. Acceptance is the deterministic ordering test below.

## Why do it anyway

- **It is the precondition for `plan/feat-strand-member-allowlist-admission`.** That plan closes a closed strand to peers not bound to a live member — which is exactly what the reported mechanism assumed already existed. The moment it lands, a joiner told it may write before its `Member` row exists gets a hard refusal rather than a race. Fixing the order first means that plan does not have to.
- **A joiner's first app transaction competes with its own redemption** for one serialized Quereus `Database`. The reconciler's writes pass `joinOpenTransaction: false`, so an app transaction open at that moment refuses the redemption with `StrandTransactionBusyError` and pushes it onto the retry ladder. With the database withheld the app holds no handle, so the contention cannot arise.
- **`addStrand` resolving should mean the join is finished**, not that it has been started. An app that reads `Strand.Member` to show the user they are in sees an empty table today.

## The rule to implement

**A machine launching a closed strand with a staged formation invitation does not hand its database to the app until a reconciler pass has decided the party's seat — either a `Strand.Member` row is visible locally, or this loop will not seat one without outside action.**

Unchanged, published in one step as today: a founder, an open strand, a closed strand with no party key, a launch with the loop disabled, and any launch with nothing staged (a sibling machine, a restart of a finished join). The hold's predicate has to be synchronous and narrow, because `publishDatabase` must stay synchronous.

### Shape

Split `publishDatabase` into two stages, keyed on `instance.database` staying unset for the whole hold — so `isAwaitingFirstSync` and `liveStrandStatus`, both derived from that field, already read a held instance as `'syncing'` with no change.

- **Stage 1, every publish.** Retire the first-sync gate, then: if the hold predicate says hold, record the database in a new `membershipPublishHolds: Map<strandId, StrandDatabase>` and run only the internal half — start the revoked-peer enforcer, kick the reconciler. Otherwise go straight to stage 2.
- **Stage 2, the app half.** Set `instance.database`, drop the hold entry, set `lastActivity` / `'active'` / the log line, resolve the `whenWritable` waiters, call the retained config's `onWritable`, and `database.reportPublished()`. Compute `wasGated` here from `instance.status !== 'starting'`, exactly as today, so the announce semantics do not change.

**The hold predicate** is the arming gate of `armMembershipReconciler` (closed strand, `partyMemberPrivateKey` present, `membershipReconciliation?.enabled !== false`) AND `config.pendingMembershipInvite?.get()` returning an invitation. Factor the arming gate into one predicate used by both, so the two cannot drift.

A never-gated launch publishes *before* `armMembershipReconciler` runs, so stage 1 must read the retained launch config rather than ask the reconciler. Such a launch — a restart of an unfinished join, or a client — then holds, reports `'syncing'` from `startStrand`, and is announced at stage 2 like a gated one.

### The database must stay visible to the runtime while it is held

The hold is the one state where a strand has a live, synced database that `instance.database` does not name and no first-sync gate holds either. Every internal reader has to see it, or a held strand loses its database:

- `StrandInstanceManager.liveDatabase` gains the hold as a third term. Route the two places that spell the fallback out by hand — `attachSApp` and `ensureFounderBootstrap` — through it, so there is one definition.
- The enforcer's local `liveDatabase()` closure in `buildStrandRuntime` throws when `instance.database` is unset; widen it to the hold, since stage 1 starts the enforcer.
- The reconciler's `getDatabase` dep becomes `instance.database ?? holds.get(strandId)`. **It must never see the first-sync gate's database** — writing before first sync is what that gate exists to prevent. The hold only ever holds a database whose first sync has already completed, which is what keeps this safe.
- `releaseRuntime` must close and forget a held database, remembering its queue, exactly as its two existing arms do for the gate's and the instance's.
- `retryUnreachableJoin` and `foundExistingStrand` both test "no database and no gate" and would act on a held strand — rebuilding a database that already exists, and reporting `needs-resume` for a live strand. Add the hold to both guards.
- `ensureFounderBootstrap` publishes a still-gated database and must not re-run stage 1 on a strand already holding; make stage 1 a no-op for a database the hold already holds.
- `runQuiesce` and `resumeStrand` test `instance.libp2pNode || instance.database`, and `libp2pNode` is set throughout a hold, so both are already right. Leave them.

### How the reconciler reports the decision

A new optional dep on `StrandMembershipReconcilerDeps`:

```ts
/**
 * The party's seat in this strand is decided for now: `'seated'` when a `Strand.Member`
 * row under the party's current or pending key is visible locally, `'unobtainable'` when
 * this loop will not seat one without outside action. Never called while a redemption is
 * merely waiting to be retried.
 */
onMembershipDecided?: (outcome: 'seated' | 'unobtainable') => void;
```

Report it from **`doPass`'s `finally`**, off a per-pass field reset at the head of the pass, so the stops that happen before `attempt` — the step-1 self-revocation stop, an undecodable party key — are covered by the same seam. Mapping:

- `'seated'` — `ensureMembership` returned true (already a member, or just redeemed under the party's own key), or `seatPendingKey` found or seated the pending key.
- `'unobtainable'` — the staged invitation was dropped as dead, sealed or half-committed; the invitation was deliberately left staged (a rotation pending whose key this machine cannot read); the pass was idle with no member row and no invitation; or the loop is stopped by the end of the pass and nothing above decided.
- Nothing reported — a `busy` or `retry` consume failure, a read that threw, or a pass that found no database. These are the race this ticket closes: reporting here would hand the app a database before the redemption lands.

**No latch in the reconciler.** The manager's handler releases the first hold it is called for and ignores every later call, so the loop may report once per pass with no bookkeeping. Wire the callback in `armMembershipReconciler`, not captured at stage 1, so the reconciler that `rekeyParty` rebuilds keeps the hold releasable.

### What "writable" means for the cases the rule has to keep right

- **A rotation is pending and this machine cannot read the pending key** (`leaveInviteStaged`): the only key this machine could sign with is the one being retired, so it can never seat the party itself. The pass reports `'unobtainable'` and the database is published; the party either is a member under its current key or is not, and no waiting by this machine changes that. State this in the reconciler's module doc, under "Redeeming under the pending key".
- **A redemption refused retryably** — the `Invite` row has not replicated here yet, no write quorum, or the cohort refusing this machine: the hold stays, and the `whenWritable` waiter gets the existing retryable `StrandAwaitingFirstSyncError` when the first-sync budget runs out (6 minutes by default, shared with the sync wait). The launch stays up and the reconciler keeps going, so a later `whenStrandWritable` or `strand:writable` resolves once the seat lands — the remedy `docs/strands/formation.md` already documents for that rejection. Keep the same error type; log which phase the wait was in.
- **A dead or spent invitation, a sealed strand, a half-committed join, a self-revocation**: `'unobtainable'`, so the database is published, with the warning the loop already emits.

**The cost, stated plainly.** `docs/strands/membership.md` says a joiner's first redemption attempt usually fails because the `Invite` row has not replicated yet, so most joiners will wait one or more ladder rungs (1 s, doubling) longer before `addStrand` resolves. On loopback the workload scenario measures writable at 0.7 s and seated at 1.1-1.7 s, so under a second. On a slow link it is the tens of seconds between those two events, and a joiner slow enough gets the retryable rejection where it previously got a database it was not yet a member on. The alternative considered and rejected: publish anyway after a separate, shorter membership budget. That keeps today's availability but puts the race back for exactly the slow joiner this ticket is about, and leaves the app with no signal that its first write is from a non-member.

## Arm 2: read membership before the pending-key read

The reporter's option (a). Under (b) it is no longer about correctness — the app cannot write during the hold — but it moves into the **publish critical path**: with `readPendingKeyState()` first, every held joiner's release waits on a control-database read before its local strand read. Keep the pass's first await a local strand read, as it was before `6c73e360`:

- In `attempt`, start `readPendingKeyState()` without awaiting it (it never rejects — it catches and returns "pending, key unreadable") and pass the promise to `ensureMembership`.
- In `ensureMembership`, await `isStrandMember(...)` first, then the pending-key promise, then branch as today. The own-key branch currently reads membership again; restructure so the one hoisted read serves both branches.
- Leave `seatPendingKey`'s own read of the pending key's member row alone — a different key.
- No test for the ordering: under (b) it is latency, not behaviour. Leave a `NOTE:` at `ensureMembership` saying the membership read comes first because the publish hold waits on it, so the next edit does not put a control read back in front of it.

## Tests

Three, no more. The reproduction is the acceptance criterion.

**`strand-instance-manager-membership.spec.ts`** — the reproduction: a gated closed-strand launch with a party key and a staged invitation stays `'syncing'` with `instance.database` unset, `whenWritable` rejects retryably while nothing is decided, and the strand goes `'active'` once the wired `onMembershipDecided('seated')` fires. Starting point, which fails on master today at the `rejects` line (run and verified):

```ts
mocks.gateState.headerHeld = false;
mocks.reconcilerReconcile.mockImplementation(() => new Promise<void>(() => {}));
const invite = { inviteKey: 'ik', invitePrivateKey: 'ipk' };
const manager = new StrandInstanceManager();
const instance = await manager.startStrand(createStartConfig('mem-race', 'c', {
  partyMemberPrivateKey: partyKey,
  pendingMembershipInvite: { get: () => invite, clear: () => {} },
  firstSync: { backstopMs: 10 },
}));
expect(instance.status).toBe('syncing');
mocks.gateState.headerHeld = true;              // the Header arrives; the gate opens
await vi.waitFor(() => { expect(mocks.reconcilerReconcile).toHaveBeenCalledTimes(1); });
await expect(manager.whenWritable('mem-race', { timeoutMs: 250 })).rejects.toThrow(/sync/i);
expect(instance.database).toBeUndefined();
// then: lastReconcilerArgs()[0].onMembershipDecided!('seated') → 'active', waiters resolved
```

**Same file** — `'unobtainable'` releases the hold too, so a dead invitation, or a pending rotation this machine cannot act on, never leaves the app withheld with no error.

**`strand-membership-reconciler.spec.ts`** (real strand database) — a pass whose redemption is refused retryably reports nothing, and the next pass, which redeems, reports `'seated'`. This is the half that must not drift: a report on a retryable failure puts the race straight back.

Nothing new for the arming gate, the hold predicate's negative cases, or arm 2 — the existing arming tests cover the gate, and the rest is wiring a type already checks.

## Docs

- `docs/strands/formation.md` → "Joining: no writes before the first sync": a second reason the database is withheld, and what the app sees — `addStrand` can now reject retryably while the seat is still landing, with the same remedy as the sync wait. Add to the section that owns the topic.
- `docs/strands/membership.md` → "How the runtime completes a join": the loop's redemption now precedes publication on a machine with a staged invitation, and what publication means for a machine that cannot seat the party itself.
- The reconciler's module doc: "Kicked the moment its database appears" becomes the hold — the pass runs against a database the app does not have yet — and "Redeeming under the pending key" gains the publish decision for the unreadable-key case.
- `docs/strands/membership.md` → "Limits and accepted tradeoffs": the slow-joiner rejection, as the accepted cost of ordering the seat before the first write.

## TODO

- Factor the reconciler arming gate out of `armMembershipReconciler` into one predicate, and add the staged-invitation term as the publish-hold predicate.
- Split `publishDatabase` into stage 1 (gate retirement, hold or continue, enforcer start, reconciler kick) and stage 2 (the app half), with `wasGated` computed at stage 2.
- Add `membershipPublishHolds`, and make stage 1 a no-op for a database the hold already holds.
- Widen every internal reader of the live database to the hold: `liveDatabase` (and route `attachSApp` and `ensureFounderBootstrap` through it), the enforcer's `liveDatabase` closure, and the reconciler's `getDatabase` dep — and *not* the first-sync gate's database.
- Add the hold to `releaseRuntime` (close, remember its queue, forget), to `retryUnreachableJoin`'s guard and to `foundExistingStrand`'s guard.
- Add `onMembershipDecided` to `StrandMembershipReconcilerDeps`, report it from `doPass`'s `finally` off a per-pass field, and wire it in `armMembershipReconciler` to a handler that releases the first hold and ignores the rest.
- Arm 2: hoist the membership read ahead of the pending-key read in `ensureMembership`, with the `NOTE:` saying why.
- Update `whenWritable`'s and `isAwaitingFirstSync`'s doc comments to name the membership phase, and log which phase a rejected wait was in.
- Tests: the three above.
- Docs: the four edits above.
- `yarn lint`, `yarn workspace @serfab/cadre-core test`, and the loopback arm of `strand-workload-on-a-phone-link` (seconds; it is the one end-to-end check of a joiner's seat that is agent-runnable). Do **not** run the phone arm.
