description: Two machines of one party that start serving the same shared workspace at the same moment used to ask each other where their copy was listening a moment too early, get "nowhere" and never ask again, staying unaware of each other for up to two minutes. Now a machine asks again as soon as its own copy is up.
architecture: docs/network/strand-addressing.md#asked-again-while-the-strand-runs
files: packages/cadre-core/src/cadre-node.ts (`reconcileForStartedStrandNode` ~4500 and its two call sites, `startOrFoundStrand` ~8414 and `resumeStrandRuntime` ~7000; the `controlReconcileRuns` field doc ~1310; corrected comments in `resolveSiblingSeed` ~8569, `reconcileControlCohort` ~4785 and the joined-strand sync step ~4959), packages/cadre-core/test/cadre-node-strand-addr-refresh.spec.ts, packages/integration-tests/src/scenarios/strand-always-on-replica-hosts-cross-party-join.integration.ts, docs/cadre/control-convergence.md, docs/network/strand-addressing.md, docs/strands/keys.md
repro: verified
----

A strand node of this machine starting to listen now starts a control-cohort reconcile pass, which is what makes the strand-address ask repeat. Landed in `ticket(implement): a-replica-launched-beside-a-restarting-strand-node-never-learns-its-address`, reviewed and corrected in this pass.

## What shipped

**`CadreNode.reconcileForStartedStrandNode(strandId)`** (`cadre-node.ts` ~4500), beside `onMembershipGateTablesChanged` — the other "something changed, start a pass" method. It logs and calls `this.controlReconcileRuns?.trigger(0)`. Its doc comment carries the argument: why the launch-time ask alone is not enough (it records no due time, so an empty answer schedules no retry and arms no wake), what the pass then does through machinery that needed no change, and the cost.

**Two call sites**, both inside the existing `libp2pNode` guard beside the existing seed merge: `startOrFoundStrand` (the launch) and `resumeStrandRuntime` (the hibernation wake and the check-in resume).

**Corrected comments** at `resolveSiblingSeed` (the sentence this bug lived behind, which claimed that stamping due times there would only save an RPC), at `reconcileControlCohort`'s list of what starts a pass, and at the pass's joined-strand sync step.

**Docs**: the new trigger in `docs/cadre/control-convergence.md` → "What starts a pass"; a corrected closing sentence in `docs/network/strand-addressing.md` → "The first node up"; and, from this review, corrected publication timing in `docs/strands/keys.md` → "Publishing a join to the party".

**Behaviour shift accepted**: a reconcile pass does more than refresh strand addresses, so a cross-party join now publishes party-wide within about 50 ms of the `addStrand` that follows `formStrand`, instead of waiting for an unrelated trigger or the two-minute backstop. The review weighed this and kept it — see below.

**One test**, in `packages/cadre-core/test/cadre-node-strand-addr-refresh.spec.ts`: "leaves a reconcile pass scheduled, so a sibling asked too early is asked again". A connected sibling answering *empty* for `s1` (the race), a `controlReconcileRuns` double recording its triggers, `launchStrand`, then the pass asking that sibling with no other trigger. Without the fix the first assertion fails deterministically.

## Review findings

**Checked by reading the code, not the handoff.** Every path on which a strand's libp2p node comes up, to see whether the two call sites miss one: `startOrFoundStrand` (launch); `resumeStrandRuntime`, reached by the hibernation wake, by `handleStrandCheckIn`, and by `claimTrackedStrand` → `wakeStrand`; and `rebuildWithoutRemovedMachine`, which goes through `handleStrandHibernate` + `handleStrandWake` and so through the resume. The two sites cover all of them; no path was missed. Also checked each factual claim in the new comment against the code it describes: a (sibling, strand) pair with no due time is due (`refreshOneStrandPeerAddrs` reads the map with `?? 0`), `armReconcileWake` is handed `strandAddrDueAt`, `refreshStrandPeerAddrs` runs unconditionally on every pass, and several `trigger(0)` calls in one tick collapse to one pass (the first wake to `fire` calls `clearWakes`). Teardown: `trigger` is a no-op on a disposed watch, `stopRecordRefresh` disposes it, and `runReconcileControlCohort` re-checks `_running` at its head and after every await.

**Checked and found harmless.** `controlReconcileRuns` is built in `startRecordRefresh`, about 1 s after `start()`, so a strand the watcher launches before then has its trigger swallowed by the `?.`. Not a defect: `scheduleSelfRegistration` triggers an eager pass the moment it builds the watch, and that pass asks every connected sibling for that strand, since it has no due time. Nothing to change.

**Minor, fixed in this pass.**

- `docs/strands/keys.md` → "Publishing a join to the party" still read "Recording a join does not start a pass. The join is published on the next one: when the party's machines change, when a sibling connects, or within the pass's 2-minute interval." That section owns publication timing, and the implement change is exactly what made it wrong — the implementer corrected the equivalent source comment at the pass's sync step, and changed an integration scenario because of the shift, but not the doc. It now says that recording a join starts no pass but the `addStrand` that normally follows it does, and links "What starts a pass"; the old list stays, for a join with no launch behind it.
- `cadre-node.ts`'s `controlReconcileRuns` field doc restated the list of things that `trigger` it and was not updated, so the file carried two lists of the triggers and one of them was wrong. Replaced the restatement with a pointer to the single list on `reconcileControlCohort`, so the next trigger added needs one edit rather than two. This is the DRY fix that retires the class, not just this instance.

**Major: none, so no tickets filed.** The one judgment call the handoff asked to have weighed is the behaviour shift, and it holds up. The narrower alternative the implement ticket rejected — a strand-address-only wake instead of a full pass — would stand up a second schedule beside the one in `TableChangeWatch` and `armReconcileWake`, and would have to be kept in step with it. Against that: the pass's other steps at a strand launch are either idempotent and gated on a reachable sibling (the reap, `syncWithParty`) or actively wanted there (the comments on `vouchPublicAddrsEverywhere` and `refreshDelegateGrants` already say they want a pass after a strand launches), publishing a cross-party join sooner is strictly better for the user and passes the same owner-signer and connectivity checks either way, and nothing in `docs/strands/keys.md` promised a delay. Kept as implemented.

**The scenario change was the right call.** `strand-always-on-replica-hosts-cross-party-join` read its "not yet published" state after `addStrand`, which the launch's pass now drains first; the implementer moved those three reads to directly after `formStrand`, where the local record is written. Checked that this does not hollow the scenario out: steps 2-4 still assert the publication, the replica's launch and the leave, and the three moved reads still serve as step 2's precondition. The move also shortens the window in which a stray pass could publish early, so it is less flake-prone than before, not more. Re-ran it four times, green each time.

**Tripwire recorded, not filed.** A hibernation check-in is a full resume, so it comes through `reconcileForStartedStrandNode` too, and check-ins are spread out by their backoff rather than coalesced — a node holding many hibernating strands pays about one extra reconcile pass per check-in. That is wanted while the check-in window is open, because the climbing ladder is what lets a check-in reach a sibling whose node only just came up, so this is conditional, not a defect. Parked as a `NOTE:` on `reconcileForStartedStrandNode`, naming `hibernation-control-network-pending-precheck` as the ticket that would remove both the resume and this pass.

**Tests: none added, none cut.** The implementer's one test is the reproduction of the bug at the lowest layer that reproduces it — the absent call is invisible and silent, and the test fails deterministically without it — so it clears the bar. Its second assertion (the pass then asks that sibling) overlaps the file's existing "no due time means due" coverage, but it is two lines and it is what makes the test's name true end to end, so it stays. No contract was left unverified and no new defect was found, so nothing was added.

**Source hygiene.** `cadre-node.ts` is 13,527 lines (`wc -l packages/cadre-core/src/cadre-node.ts`), already claimed by `backlog/debt-cadre-node-single-file-size`; this whole change is about +40 lines, which is not meaningful new evidence, so nothing was appended there. No comment in the diff narrates a statement — the long doc comment on the new method carries the why, the race and the cost, which is the knowledge that has nowhere else to live now that `docs/network/strand-addressing.md` is at its 6,000-word limit (recorded as a measured arm on `backlog/debt-cadre-node-doc-at-its-word-budget` during implement).

## Validation

| Command | Result |
| --- | --- |
| `yarn typecheck` | green |
| `yarn lint` (includes `check:docs`) | green |
| `yarn build`, then `yarn workspace @serfab/cadre-core build` after the review's comment edits | green |
| `yarn workspace @serfab/cadre-core test` | 212 files, 2,848 passed, 1 skipped |
| `vitest run cadre-node-strand-addr-refresh` after the review's edits | 32 passed |
| `vitest run strand-always-on-replica` (both files), then that one scenario 3 more times | 4 of 4 green |
| `vitest run strand-moves-between-cadres` (the bug's integration reproduction) | passed; its own instrumentation reports coverage closing in 3 ms, against the 60 s wait timing out before the fix |

The full integration suite was not run: 60-plus files at minutes each is past what one agent run can hold. No pre-existing failure surfaced, so `tickets/.pre-existing-error.md` was not written.

**The 2.1.1 gate is clean on this.** The maintainer's fallback was to release with the failure recorded in `tickets/.pre-existing-known.md`; that is not needed. The 60 s wait in `strand-moves-between-cadres` was not touched.
