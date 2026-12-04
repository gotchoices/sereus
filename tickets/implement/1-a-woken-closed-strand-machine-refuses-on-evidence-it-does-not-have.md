description: When a machine of a private shared workspace comes back from sleep it decides who it will talk to from a list it reads immediately, before it has caught up. Anyone missing from that early reading is turned away, and being turned away is exactly what stops them sending the catch-up that would fix the list — so the two machines stay stuck for five minutes, and data one of them wrote never arrives.
architecture: docs/strands/admission.md#who-the-strands-machines-will-talk-to
files: packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/table-change-watch.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/peer-join-backfill.ts, packages/integration-tests/src/scenarios/joiner-first-commit-over-slow-relay.integration.ts
repro: verified
----

This is the second of the two regressions the release gate found (`fix/0-relay-joiner-regressions-found-by-the-release-gate`, now split). The first is `a-strand-seed-dial-leaves-out-the-webrtc-address`; the two are independent and share no code site, so they can land in either order.

## What fails

`packages/integration-tests/src/scenarios/joiner-first-commit-over-slow-relay.integration.ts`, both restart arms — "delivers the rows of a commit made alone once the joiner restarts over its kept storage" and the same case ", still on the slow link". Both fail with `Timeout waiting for every row the joiner committed alone is readable on the founder after the joiner restarts after 180000ms`. Reproduced at `c3b31b1f`; log `tickets/.logs/relay-joiner-regressions.slow-relay-restart-debug.log`.

## Why

The arm's shape: the founder takes its strand offline with `hibernateStrand` (keeping its store), the joiner commits alone, the joiner stops, the founder wakes, and the joiner restarts over its kept storage. The founder must then end up holding every row the joiner committed alone, which it gets by the restarted joiner's peer-join block catch-up pushing them to it.

On a closed strand the founder serves only peers it holds evidence for, and the evidence is a snapshot of its own membership rows (`strand-revocation-enforcer.ts`). What happens, from the log, with the founder's strand peer `…G6H4` and the joiner's `…K4Fz`:

1. The founder's strand wakes and its enforcer takes its one snapshot read **90 ms later**. The read succeeds and returns one member key and one binding — its own. The joiner's binding is not in it. `snapshotReady` latches, so the launch window that would have served everybody is over.
2. The restarted joiner's catch-up push is refused in 6–19 ms: `refused …K4Fz on /optimystic/strand-…/db-p2p/sync/1.0.0: no claim on the membership rows this machine has read`, and `offered=10 … accepted=0`.
3. Nothing re-opens the question. The enforcer refreshes on a membership table change, on its backstop, and after a failed read. There is no change, **because the refusal is what stops the blocks that would raise one**; the read did not fail; and the backstop is `DEFAULT_REVOCATION_BACKSTOP_MS`, five minutes — longer than the 180 s the scenario allows and longer than any user would wait.
4. The joiner cannot break it from its side either. Its own admission presenter is the one thing that could get it served without a binding, and it is stopped within ~100 ms of the restart by the membership reconciler's `onDone` (`strand-instance-manager.ts:2544`), having swept while no connection to the founder existed yet and so presented to nobody. After `stop` the identify-triggered offer — the mechanism `docs/strands/admission.md` describes for exactly this case, "the offering machine offers the proof again over the connection that replaces it" — cannot run.

So the refusal is self-sustaining: the machine refuses the peer whose rows it is missing, and that refusal blocks the only delivery of those rows.

**This is a deadlock, not a slow path.** The pre-hibernate join was normal — the founder granted the joiner's invitation proof and both pushed blocks to each other — so the rows and the binding were replicating fine before the wake.

## Verified by experiment

Setting `DEFAULT_REVOCATION_BACKSTOP_MS` to 15 s and running the undelayed restart arm alone makes it pass: a refresh about 2.8 s after the wake admitted the joiner (`snapshot refreshed: … 2 admitted […G6H4 …K4Fz]`), its next push was accepted, and the scenario logged *"joiner's rows readable on the founder 5.5 s after the restart began"* — the 0.8 s-class figure the file's header records from earlier runs. Log: `tickets/.logs/relay-joiner-regressions.slow-relay-backstop-probe.log`.

That is the proof of the mechanism: the founder's store needed nothing it did not have, only a second look. **It is not the fix** — a shorter backstop makes every strand re-read its membership twenty times as often to paper over a missing trigger.

One thing that experiment left unexplained and the implementer should settle first, with one `DEBUG=sereus:cadre:table-change*,sereus:cadre:strand-revocation` run: with the backstop at 15 s the clearing refresh arrived at **2.8 s**, which no 15 s timer explains, so a change event must have been available in that run and not in the baseline. `backstopMs` is only a re-arm timer inside `TableChangeWatch` (`table-change-watch.ts:219`), so the difference has to come from what the refreshes themselves set in motion — plausibly the read-repair sync the enforcer's own read can start, which the module doc's "a refresh can wake itself once" NOTE already describes. Knowing which trigger fired decides whether the fix below is sufficient or whether the watch itself is missing an event.

## The correction

The principle: **a refusal is evidence that this machine's own evidence may be behind, and it is the one moment worth re-reading at.** Two arms, both at the enforcer:

- **Refresh after a refusal, bounded.** `reportRefusal` is already the single site where a refusal costs the peer something, and it already de-duplicates per (peer id, verdict) through `strand-refusal-report.ts` — once, then at most every five minutes. Arm a refresh on the same latch, with its own short minimum interval, so a peer that keeps dialling cannot turn a refusal into a read loop. Refreshes are already single-flight, so the chain cannot stack.
- **Refresh when a peer-join catch-up lands blocks.** That is the "the rows may have arrived" event the change subscription is missing here, and it is the event that ends the deadlock on the other machine's next attempt rather than on this one's.

Alternatives the implementer should weigh and record rather than silently pick between:

- **Do not latch `snapshotReady` on a read taken before the strand's database has synced.** This is the cleanest statement of the defect — the 90 ms read is not evidence, it is the absence of evidence arriving early — but it reopens the launch window that `strand-closed-admission-is-an-allowlist` deliberately bounded, and it needs a definition of "synced" the enforcer does not have today. Two open backlog tickets already circle this and whichever lands has to agree with them: `debt-admission-snapshot-latches-ready-on-an-empty-membership-read` (the same site, for a read that returns *no* member keys — this ticket is the same defect for a read that returns *some*) and `debt-strand-admission-snapshot-survives-a-restart` (remember the last set across a restart, which would fix this case outright for a machine that has served the strand before).
- **Keep the joiner's admission presenter able to re-offer after `onDone`.** The documented contract says a peer whose grant died with its process is offered the proof again over the replacement connection, and a stopped presenter cannot do that. That is worth fixing on its own merits; it is listed second because it treats the symptom from the other end — the founder would still be refusing a peer it has the rows for. The `onDone` comment at `strand-instance-manager.ts:2544` records an accepted tradeoff whose revisit condition is "a strand wider than its cluster size refusing a bound peer"; this strand has two machines, so that decline does not cover this case. Say so in the handoff if you touch it.

## Guard

The two restart arms of the scenario file are the reproduction and need no new test. Both are long (the undelayed arm about 320 s, the slow-link one about the same), which is why this went unnoticed; that is a property of the arm, not something to fix here.

What is worth adding is one cheap unit test at the enforcer, because the behaviour has real branching and a named rule to pin: a refused peer prompts a bounded re-read, and a second refusal inside the minimum interval does not. `cadre-core/test` already drives the enforcer with an injected scheduler and a `readRows` double, so this costs one table-driven case and no network. Do not add a test for the backstop value or for the wiring.

TODO

- Settle which trigger cleared the snapshot at 2.8 s in the probe run (one DEBUG run, above) before choosing between the arms.
- Arm a bounded snapshot refresh on a refusal, reusing the existing per-peer refusal latch for the bound.
- Arm a refresh when a peer-join catch-up lands blocks for this strand.
- Decide the `snapshotReady`/launch-window question against the two backlog tickets named above; append an arm to whichever it affects rather than re-deriving it there.
- Add the one enforcer unit test for the refusal-prompted re-read and its bound.
- Update `docs/strands/admission.md`: the refresh triggers under "Who the strand's machines will talk to", and the "Limits and accepted tradeoffs" entry about the launch window, so the recovery path after a wake is stated. Mechanism and reason only, no history.
- Run `yarn workspace @serfab/cadre-core test`, then both restart arms of `joiner-first-commit-over-slow-relay.integration.ts` (`-t "restarts over its kept storage"`, about 11 minutes) and `webrtc-ice-failure-falls-back-to-relay.integration.ts`. cadre-core's own suite alone is what let this past review.
- The release gate (`yarn check`, run from `C:\`) must pass in full before the pair of tickets completes. If the other half of the pair has not landed, say so in the handoff rather than claiming a green gate.
