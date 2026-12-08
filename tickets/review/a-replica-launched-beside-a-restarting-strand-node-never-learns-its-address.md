description: Two machines of one party that start serving the same shared workspace at the same moment used to ask each other where their copy was listening a moment too early, get "nowhere" and never ask again, staying unaware of each other for up to two minutes. Now a machine asks again as soon as its own copy is up.
architecture: docs/network/strand-addressing.md#asked-again-while-the-strand-runs
files: packages/cadre-core/src/cadre-node.ts (`reconcileForStartedStrandNode` ~4500 and its two call sites, `startOrFoundStrand` ~8414 and `resumeStrandRuntime` ~7000; corrected comments in `resolveSiblingSeed` ~8569, `reconcileControlCohort` ~4785 and the joined-strand sync step ~4959), packages/cadre-core/test/cadre-node-strand-addr-refresh.spec.ts, packages/integration-tests/src/scenarios/strand-always-on-replica-hosts-cross-party-join.integration.ts, docs/cadre/control-convergence.md, docs/network/strand-addressing.md
repro: verified
difficulty: medium
----

The fix is the one the implement ticket specified, with no design deviation: a strand node of this machine starting to listen now starts a control-cohort reconcile pass, which is what makes the strand-address ask repeat.

## What changed

**One new private method, `CadreNode.reconcileForStartedStrandNode(strandId)`** (`cadre-node.ts` ~4500), beside `onMembershipGateTablesChanged` — the other "something changed, start a pass" method. It logs and calls `this.controlReconcileRuns?.trigger(0)`. Its doc comment carries the whole argument: why the launch-time ask alone is not enough (it records no due time, so an empty answer schedules no retry and arms no wake), what the pass then does through machinery that needed no change (no due time exists for a strand that just came up, so every connected sibling is asked, `nextStrandAddrAsk` schedules each answer, and `armReconcileWake` arms the 1 s, 2 s, 4 s … ladder), and the cost.

**Two call sites**, both inside the existing `libp2pNode` guard beside the existing seed merge, as the ticket asked: `startOrFoundStrand` (the launch) and `resumeStrandRuntime` (the hibernation wake).

**Three comments corrected.** `resolveSiblingSeed`'s claim that stamping due times there "would save one extra RPC per sibling on the first tick" — the sentence this bug lived behind — now says the opposite thing that is true: leaving the due times alone makes that ask a single shot, which is why the strand node coming up triggers a pass. `reconcileControlCohort`'s list of what starts a pass gained the new trigger. And the pass's joined-strand sync step said "a join recorded locally starts no pass, so it reaches the party on the next pass"; the launch that normally follows a join now does start one (see the behaviour shift below).

**Docs.** `docs/cadre/control-convergence.md` → "What starts a pass" gained the trigger, since that list is its home. `docs/network/strand-addressing.md` → "The first node up" lost its stale closing sentence ("the periodic refresh fills it in later") for one that says the pass this node's own strand start triggers asks again seconds later.

## The one behaviour shift beyond addressing — please check this judgment

A reconcile pass does more than refresh strand addresses, so starting one at a strand launch moves other work earlier. The one place that is observable is **a cross-party join now publishes party-wide almost immediately**: the pass's `syncWithParty()` step publishes this machine's unpublished joins, and a `formStrand` is normally followed by an `addStrand` whose launch now starts a pass. Previously it waited for an unrelated trigger or the two-minute backstop.

This failed `strand-always-on-replica-hosts-cross-party-join` deterministically (3 of 3) on "join recorded on the phone": its step 1 read the local staging record *after* `addStrand`, and by then the launch's pass had published and drained it. I bisected it by disabling the two new calls and rebuilding — the scenario passed, so the failure was mine, not pre-existing.

I judged the scenario's ordering incidental rather than a guarantee, and moved its three "not yet published" reads to directly after `formStrand`, which is where the local record is written; its NOTE about what can start a pass now names `addStrand` as one. Steps 2-4 are unchanged and still assert publication, the replica's launch, and the leave. The argument for the judgment: publishing the join sooner is strictly better for the user (the always-on machine hosts the replica sooner), the publication is gated on a reachable sibling and the owner signer check either way, nothing in `docs/strands/keys.md` promises a delay, and `JoinedStrandSession` treats the local record as staging that drains when the control database names the strand. **If a reviewer disagrees, the alternative is a narrower trigger** — a strand-address-only wake rather than a full pass — which the implement ticket considered and rejected for duplicating the scheduling that lives in one place today.

I swept for other scenarios that pin pass timing (`grep -rln "freshReconcilePass\|reconcileControlCohort\|joinedStore\|queryJoinedStrand" packages/integration-tests/src`): twelve files, and the only pre-pass assertions in the suite are the ones in that scenario. `strand-moves-between-cadres` asserts a join stays machine-local on a node with no reachable sibling and passed 10 of 10; `app-joins-cadre-by-invitation` waits for the published row, so it can only get faster.

## Validation

| Command | Result |
| --- | --- |
| `yarn build`, `yarn typecheck`, `yarn lint` (includes `check:docs`) | green |
| `yarn workspace @serfab/cadre-core test` | 212 files, 2,848 passed, 1 skipped |
| `yarn workspace @serfab/integration-tests exec vitest run strand-moves-between-cadres`, 10 separate runs | **10 of 10 passed**, 68-71 s each |
| `vitest run write-after-always-on-restart` | 2 of 2 passed |
| `vitest run strand-always-on-replica` (two files), 3 runs after the scenario fix | 3 of 3 runs green |
| `yarn workspace @serfab/cadre-client test` / `cadre-host` / `cadre-cli` | 86 / 480 / 303 passed |

No pre-existing failure surfaced, so `tickets/.pre-existing-error.md` was not written.

**The 2.1.1 gate is clean on this.** The maintainer's fallback was to release with the failure recorded in `tickets/.pre-existing-known.md`; that is not needed. The scenario's own instrumentation shows why: coverage now closes in 1-6 ms on most runs (537 ms, 519 ms and 536 ms on the three runs where one strand's replica was briefly behind), against the 60 s wait timing out before the fix. The wait was not touched.

## Test added

One, in `packages/cadre-core/test/cadre-node-strand-addr-refresh.spec.ts`, in the `CadreNode strand launch/resume seed merge` block:

- **"leaves a reconcile pass scheduled, so a sibling asked too early is asked again"** — a connected sibling that answers *empty* for `s1` (its own node for the strand is not listening yet, which is the race), a `controlReconcileRuns` double recording its triggers, and `launchStrand`. Asserts the launch scheduled a pass at zero delay, then that a pass asks that sibling for `s1` with no other trigger. Without the fix the first assertion fails deterministically (`[]` against `[0]`).

No test for the resume path: the ticket said one is enough unless the two paths end up wired differently, and they are the same one-line call inside the same `libp2pNode` guard. The integration reproduction remains `strand-moves-between-cadres`, which is why it was run ten times rather than once.

## For the reviewer

- **The behaviour shift above is the thing to weigh.** Everything else is a one-line trigger and comment corrections.
- **The breadth of the pass is by design, not oversight.** The implement ticket chose the full pass over stamping due times in `resolveSiblingSeed`, and two existing comments in the pass (`vouchPublicAddrsEverywhere`, `refreshDelegateGrants`) already say they want a pass after a strand launches. The reap and dial steps are idempotent and gated.
- **The full integration suite was not run** — 60-plus files at minutes each is not agent-runnable. What was run is the table above plus the grep sweep.
- **The doc budget forced where the "why" lives.** `docs/network/strand-addressing.md` is at 6,000 of its 6,000-word limit, so the reason for the new trigger (two machines launching within a second of each other each ask inside the other's gap) is only in the source comment on `reconcileForStartedStrandNode`, and "The first node up"'s correction was made net +1 words by merging a claim that paragraph stated twice. Recorded as a measured arm on `backlog/debt-cadre-node-doc-at-its-word-budget`, which already tracks this file; no new ticket, per the "Nth instance is evidence" rule.
