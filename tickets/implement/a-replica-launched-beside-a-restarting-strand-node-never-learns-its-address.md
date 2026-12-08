description: When two machines of the same party start serving the same shared workspace within about a second of each other, each asks the other where its copy is listening a moment too early, gets "nowhere" and never asks again — so they can stay unaware of each other for up to two minutes. Make a machine ask again as soon as its own copy is up.
architecture: docs/network/strand-addressing.md#asked-again-while-the-strand-runs
files: packages/cadre-core/src/cadre-node.ts (`launchStrand` ~8199 with its seed merge ~8380, `resumeStrandRuntime` ~6951 with its merge ~6977, `resolveSiblingSeed` ~8519, `refreshStrandPeerAddrs` ~8821, `armReconcileWake` ~4811, `controlReconcileRuns`), packages/cadre-core/test/cadre-node-strand-addr-refresh.spec.ts, packages/integration-tests/src/scenarios/strand-moves-between-cadres.integration.ts, docs/network/strand-addressing.md
repro: verified
difficulty: medium
----

Reproduced on the first attempt at `34fc2e65` and traced end to end. Trace: `tickets/.logs/a-replica-launched-beside-a-restarting-strand-node-never-learns-its-address.debug1.log` (the scenario run alone with `DEBUG=sereus:cadre:strand-addr,sereus:cadre:strand-manager,sereus:cadre:strand-redial,sereus:cadre:peer-join-backfill`).

## What the trace shows

Party A holds two machines that both serve the moved strands: **N**, the app's device node, and **M**, the always-on machine whose watcher launches a storage replica of each strand. Each machine learns where the other's strand node is listening in exactly one way — the strand-address RPC over the control network (`docs/network/strand-addressing.md` → "Where addresses come from"). In the failing run all four of those asks happen inside half a second, at the four launches, and **no machine ever asks again**:

| Time | Event |
| --- | --- |
| 19:30:59.396 | M asks N for strand S → `ok`, 0 addresses (N has not launched S yet) |
| 19:30:59.527 | M's S replica is up |
| 19:30:59.694 | N asks M for S → `ok`, **1 address** |
| 19:30:59.711 | N launches S, M's replica in its seed; N dials M and pushes every block |
| 19:30:59.722 | M asks N for strand T → `ok`, 0 addresses |
| 19:30:59.911 | N asks M for T → `ok`, 0 addresses (M's T replica is not up for another 175 ms) |
| 19:31:00.086 | M's T replica is up |
| 19:31:00.196 | N's T node is up |
| 19:31:00 – 19:32:01 | no strand-address request of any kind, by either machine, for 61 s |

S survives because the two launches are 300 ms apart and in the lucky order: N launches second, so N's launch-time ask finds M's replica already listening. T fails because the two launches are 175 ms apart and **both** asks land in the other machine's gap between "about to launch" and "listening". Neither machine ends up holding an address for the other, and the one source that would supply one never runs again inside the test.

Everything downstream then behaves exactly as designed, which is why nothing logs: M's replica knows N's T strand peer *id* (it is a party machine, from the control database) but holds no address for it, so `strand-peer-redial.ts`'s `knownMembers` is empty and the loop logs nothing; and N's T node is connected to P, the other party's member, so its own redial loop sees a member connected and never dials M. The replica stays empty and the coverage check times out at 60 s.

## Root cause — one site

`CadreNode.resolveSiblingSeed`, the launch-time ask, records nothing: it deliberately leaves `strandAddrAskDueAt` and `strandAddrAskStreak` alone (see the comment in it), on the reasoning that a refresh pass follows the launch and all a stamp would save is "one extra RPC per sibling on the first tick". **No pass follows the launch.** A strand node coming up is not one of the things that starts a control-cohort reconcile pass: the triggers are the boot one-shot, an address change on the control node, a membership table change, a control connection to a sibling opening or closing, the redial and strand-address wakes a pass arms for itself, and the two-minute backstop (`DEFAULT_CONTROL_COHORT_RECONCILE_MS`). So the launch ask is the only ask, its empty answer schedules no retry and arms no wake, and the climbing retry of `nextStrandAddrAsk` — 1 s, 2 s, 4 s … — never starts.

The gap therefore lasts until something unrelated happens to start a pass, and in the worst case that is the backstop: **up to two minutes** during which two machines of one party, both serving the same strand, hold no address for each other. That is the general defect; the scenario is one instance of it. It is latent in 2.1.0 (the ticket's rate table reproduces it at `ad63fc4f`) and is not specific to a strand move — any two machines of a party whose launches of the same strand fall within a second of each other, in either order, can hit it. A move makes it likely because both machines launch both strands at once, off the same control row arriving.

## The hypotheses the fix ticket listed

- **1 — N answers empty while its T node runs: refuted.** N was asked for T exactly once, at 19:30:59.722, and at that moment its T node genuinely had no libp2p node (it started at 19:31:00.097). No ask of N went unanswered or was answered wrongly.
- **2 — the launch ask is the only ask and no retry is armed: confirmed.** This is the root cause above. The 63 s that looked like a retry ladder (1+2+4+8+16+32) in the original ticket is a coincidence; there is no ladder in the trace, because no pass ever stamped a due time for T.
- **3 — N's T node is missing from M's `partyMachines` set: refuted.** It is present: M's replica logs `no member connected; dialing 1 known member(s)` naming N's T node the moment it has an address for it. What was missing was the address, not the peer id.

## The change

Start a reconcile pass when a strand node starts running, the same way a membership change and a sibling connection already start one — `this.controlReconcileRuns?.trigger(0)`, at both places where this node gains a live strand node:

- `launchStrand`, beside the existing seed merge (`if (strandNode) { … mergeStrandPeerAddrs … }`);
- `resumeStrandRuntime`, beside its matching merge, so a hibernation wake is covered too.

Give it one small private method with a doc comment rather than two bare calls, and guard it on `instance.libp2pNode` as those merges already are.

The pass then does the rest through machinery that already exists and needs no change: every connected sibling has no due time for the new strand, so all of them are asked; each answer is scheduled by `nextStrandAddrAsk`; and `armReconcileWake` arms the wake for the earliest retry. An empty answer is retried 1 s later, doubling — so in the traced window M's second ask lands about a second after its replica is up, by which time N's T node is listening, and M's replica dials it. On the other side N's launch-triggered pass finds M's replica already up and merges its address at once. The window closes in about a second instead of up to two minutes.

Cost is one pass per strand launch. `scheduleRuns` is single-flight with a 50 ms coalescing window and folds a change during a run into exactly one follow-up run, so a node launching several strands at once pays at most two passes, not one per strand. A pass on a freshly launched strand is also what two existing comments in the pass already say they want: `vouchPublicAddrsEverywhere` notes that "a strand node that launched since the last pass has bound ports no earlier pass could expand a declared host against", and `refreshDelegateGrants` wants the new node's relay grants alive.

**Rejected:** stamping the due times from `resolveSiblingSeed`'s own outcomes and arming a wake there. It duplicates the scheduling that lives in one place today (`askSiblingsForStrandAddrs` plus `armReconcileWake`), it has to arm a wake from outside a pass, and it runs into the pruning race the existing comment in `resolveSiblingSeed` names — a strand still coming up has no libp2p node, so a pass that interleaves prunes the keys just stamped. Triggering the pass gets the same ladder through the existing path. Delete or correct that comment's "all it would save is one extra RPC per sibling on the first tick" claim, which is what led here.

**Do not** raise the scenario's 60 s coverage wait. That wait normally closes on its first poll; a fix that needs it longer is not this fix.

## Adjacent tickets, so the implementer does not collide

`backlog/debt-dedicated-relay-asked-for-strand-addr-at-each-start` and `backlog/feat-strand-dials-are-unordered-and-unrecorded` both name `resolveSiblingSeed` / `resolveCohortSeed`, but neither touches the scheduling of a repeat ask; nothing open claims this site. `backlog/feat-strand-redial-notices-a-peer-coming-back` is the redial loop's own backoff and is unrelated.

## Test

The reproduction is the existing scenario, which fails about a third of the time — too flaky to be the only guard. Add **one** unit spec, in `packages/cadre-core/test/cadre-node-strand-addr-refresh.spec.ts`, whose `CadreNode strand launch/resume seed merge` block already drives `launchStrand` and `resumeStrandRuntime` against a fake strand manager. Pin the behaviour, not the call: with a connected sibling and a `controlReconcileRuns` double in place, a launch leaves a pass scheduled, so the sibling is asked for the newly launched strand with no other trigger. One test for the launch path is enough; do not add a second for resume unless the two paths end up wired differently.

## Release

This blocks a clean 2.1.1 gate. Record the result in the review handoff either way — if the fix lands green, say so plainly, since the maintainer's fallback was to release with the failure recorded in `tickets/.pre-existing-known.md`.

## TODO

- Add the strand-node-started reconcile trigger in `cadre-node.ts`, at `launchStrand` and `resumeStrandRuntime`, as one guarded private method.
- Correct the `resolveSiblingSeed` comment that says a stamp would save only one RPC on the first tick, and the `reconcileControlCohort` doc comment's list of what starts a pass.
- Add the one unit spec to `cadre-node-strand-addr-refresh.spec.ts`.
- Update `docs/network/strand-addressing.md` → "Asked again while the strand runs" to say that a strand node coming up starts a pass, so the first repeat ask does not wait for the backstop; check "The first node up", whose "the periodic refresh fills it in later" is the sentence this bug lived behind.
- `yarn build`, `yarn typecheck`, `yarn workspace @serfab/cadre-core test`, `yarn check:docs`.
- Run `yarn workspace @serfab/integration-tests exec vitest run strand-moves-between-cadres` alone **10 times; 10 must pass.** One run is about 2.2 minutes, so split the runs across several foreground commands rather than one that would outlast the ten-minute idle limit. Before the fix: 1 of 1 failed in this pass's trace run, and 2 of 3 at `34fc2e65` in the gate's own series.
- Run `yarn workspace @serfab/integration-tests exec vitest run write-after-always-on-restart` and `strand-always-on-replica` once each: they exercise the same always-on replica launch and would notice a pass triggered at the wrong moment.
