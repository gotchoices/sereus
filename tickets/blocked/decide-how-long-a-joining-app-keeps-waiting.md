description: A phone app joining an invitation-only workspace is told the join failed after ten minutes, and on a slow phone link the join itself now takes up to eight of those minutes — so a phone slower than the one measured would be told it failed while it was still working normally. Needs a decision on how long an app should keep waiting, and whether that should be a fixed number at all.
architecture: docs/network/deadlines.md
files: packages/cadre-core/src/edge-node/strands.ts (`DEFAULT_STRAND_PATIENCE_MS`, `attachStrandWhenWritable`), packages/cadre-core/src/strand-first-sync-gate.ts (`DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS` and its sizing rule), docs/api.md (the `attachStrandWhenWritable` line), packages/cadre-rn/README.md (the same, under the phone-node entry), docs/network/deadlines.md ("Limits and accepted tradeoffs")
----

**Blocked: the architecture is silent.** `DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS` has a written sizing rule on its constant and a row in `docs/network/deadlines.md`. The patience that an app spends *after* that budget rejects has neither. Unblocks on one decision: what rule sizes it, and whether it stays a standalone number. Recommended default below; a maintainer accepting or editing it is all that is needed.

**Maintainer direction 2026-12-01:** "6–8 min seems excessive. Maybe 3 min?" This is taken as a target for the join itself, filed as `plan/closed-strand-join-writable-in-three-minutes-on-a-slow-link`. Lowering the patience before the join is faster would report every slow-link closed join as failed. Re-size this decision from what that ticket achieves.

**Update 2026-12-01:** it achieved 101–104 s to writable on the frame-capped, 70%-busy arm (`catch-up-push-never-runs-during-a-closed-strand-join`, `seat-decision-publishes-the-database-before-the-bindings`). Against that, the 600 s default total is about a 5.8x margin, so the urgency below is gone; the "no rule" point still stands.

# How long should a joining app keep waiting before it calls the join failed?

## What an app waits, today

`attachStrandWhenWritable(node, config)` is the join helper every edge app is pointed at — `docs/api.md`, `packages/cadre-rn/README.md` under the phone-node entry, and `docs/platforms/react-native.md`. It calls `addStrand`, and when `addStrand` rejects with the retryable `StrandAwaitingFirstSyncError` it keeps waiting for `strand:writable` up to `patienceMs`, 240 s by default. So an app that takes the defaults gives a join **600 s in total**: the gate's 360 s budget, then 240 s more. When that runs out the app is told the join failed, even though the strand is still launched and still syncing.

The constant's own comment says the default is "generous enough that running out means something is wrong", and cites the measurement it was sized from: a first sync that completed at about 150 s against a 120 s budget — an overshoot of about 30 s.

## Why that no longer holds

Since `joiner-is-seated-before-its-database-is-published` (landed 2026-11-29) the same wait also covers a closed strand's seat and this machine's binding, not the first sync alone. On the congested link `joiner-first-commit-over-slow-relay` measures, the whole wait to writable came out at **331 s to 469 s** over eight runs on one Windows machine on 2026-11-30 (four under `joiner-not-writable-on-a-slow-link-after-seat-hold`, four under `joiner-writable-budget-covers-the-seat-on-a-slow-link`). Against 600 s the worst of them leaves a margin of **1.28x**.

That is the same margin the ticket above judged too thin for a test constant, in its words "which a loaded box spends". A phone slower than the one measured, or one under load, would therefore see `attachStrandWhenWritable` reject a join that was progressing normally — which is exactly the failure the gate's own accepted-tradeoff comment calls the worse one ("refusing attaches that were working").

**How this was measured, and its limits.** The link is the scenario's third arm: a 20 ms per-frame cap and an event loop held 70% busy, process-wide, which is the shape a profiled Galaxy S7 had while serving a joiner. It is a harness, not a device. The only real-device sample on record is in `strand-first-sync-gate.ts` — a Galaxy S7 joining fresh through relay.sereus.org at 178 s — and that was an **open** strand, so it contains no seat. Nothing here is a measurement of a real phone joining a closed strand; the number that matters for a real decision does not exist yet.

## What is actually undecided

Not "is 240 s too small" on its own. Two things:

- **There is no rule.** The gate's budget is re-measured by a written rule (keep it while the worst harness sample is at most 100 s, else 3x the worst sample rounded up to the next minute). Patience has no rule, so nothing re-measures it and nothing warns when the thing it covers grows — which is how it came to be sized against a 30 s overshoot while the wait it follows grew to minutes.
- **It is a standalone number restating an assumption about another budget.** It has to be at least as long as whatever the gate can still be working on, but it cannot see the gate's configured budget. An app that raises `strandFirstSync.timeoutMs` does not move its patience, and nothing tells it to.

## Recommended default, for a maintainer to accept or edit

**Derive the patience from the node's own configured first-sync budget instead of a bare constant.** No new accessor is needed: `CadreNode.whenStrandWritable` already defaults its own `timeoutMs` to `strandFirstSync.timeoutMs`, so the helper passing no timeout when the caller gave no `patienceMs` makes the patience equal to the configured budget — a 720 s total at the defaults, and one that moves whenever an embedder moves the budget. (The node's config is private, so the helper cannot read the number itself; letting the node apply its own default is the only way it gets there.) Then state one rule beside it: the total an app waits clears the worst measured wait to writable on the slowest supported link by at least 2x, which at 469 s means 938 s, which 720 s does **not** meet — so the rule as recommended would also raise the derived factor, or accept 720 s and say why.

This is the recommendation because it removes the restated assumption, not because 720 s is the right number. The number should come from a measurement that does not exist yet (see below).

**Alternatives rejected, and why they are still open to a maintainer:**

- **Raise the constant to 600 s and stop.** Simplest, and it gives a 960 s total that clears the worst measured run by about 2x. Rejected as the recommendation because the next change to the gate's budget puts the two out of step again, which is how this got stale.
- **Leave 240 s and document that a phone app must pass its own `patienceMs`.** Cheapest, and arguably honest: the kit cannot know the link. Rejected because every documented example takes the default, so the default is the behaviour.
- **Have the helper never give up, and let the app decide.** Rejected: a call that can hang forever is worse than one that reports, and `strand:writable` already exists for an app that wants to wait indefinitely.

## What happens if we do nothing

Nothing breaks on a fast link, which is every automated test but the phone-shaped arms. On a congested link a closed-strand join is reported as failed to the app some fraction of the time while it is in fact progressing; the app's remedy (call again, or listen for `strand:writable`) works, so the user-visible cost is a wrong error message and whatever the app does with it. No data is at risk. The decision is fully reversible — it is one default and one sentence of rule.

## What would make this decision on real evidence

A closed-strand join measured on a real phone over the public relay, which is the sample nobody has: no device-run ticket on the board records the time from `addStrand` to `strand:writable`, and the one real-device figure we hold is an open strand. Any device session that joins an invitation-only strand should log that time; one such reading would turn this decision from a harness argument into a measured one. Until then the only figures are harness figures on one machine.
