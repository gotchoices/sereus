description: When an app joins a shared workspace, the first attempt to open it usually fails because the machine it needs has not answered yet, and the retry then waits a fixed five seconds whether or not that machine has arrived. On a slow phone connection that wasted wait is measurable.
architecture: docs/strands/formation.md#joining-no-writes-before-the-first-sync
files: packages/cadre-core/src/strand-instance-manager.ts (`UNREACHABLE_JOIN_RETRY_MS`, `deferUnreachableJoin`, `buildStrandDatabase`), packages/cadre-core/src/strand-peer-redial.ts, packages/integration-tests/src/scenarios/joiner-first-commit-over-slow-relay.integration.ts
difficulty: medium
tradeoffs: It is the smallest of the three phases a measured slow-link join spends time in, the join should already meet its target without it, and each build attempt composes a fresh database and re-reads the schema catalog over the network — so retrying sooner, or on a connection event that does not mean the peer can answer yet, can cost more than the wait it saves.
----

# A joining machine's first database build is attempted before any strand peer is there, and its retry waits a fixed five seconds

## What happens today

A launch that cannot build its strand database because no machine able to answer for the strand's blocks is reachable yet is deferred and retried on a timer, `UNREACHABLE_JOIN_RETRY_MS`, which is 5 000 ms (`StrandInstanceManager.deferUnreachableJoin`). The timer is blind: it does not know whether a strand peer has connected since the failed attempt. The constant's own comment anticipates exactly this and says what to do about it — "A joiner whose seed peer answered just after a failed attempt waits up to this long to become writable; if that wait shows up in a measured join, try a shorter first retry."

## It has now shown up in a measured join

One run of `joiner-first-commit-over-slow-relay`'s frame-capped arm (a 20 ms per-frame cap with the event loop 70% busy, process-wide) on an idle Windows machine, 2026-12-01: `addStrand` to writable 452.1 s. Of that:

- **21.0 s** from `addStrand` to the first database build failing with "no machine that can answer for this strand is reachable yet". Within it, `createLibp2pNode` took 26 ms and the relay's first attempts 0 ms, so almost all of it was a build attempt that could not succeed.
- **5.0 s** waiting out `UNREACHABLE_JOIN_RETRY_MS`.
- **47.2 s** for the retried build's `connectToStrand`, hydrating the founder's catalog of 19 tables.

So 26.0 s of the join — 5.8% — went on an attempt made too early and a wait that ignored what had happened since. How much of the 47.2 s that follows is the retry still being early is not visible from the channels that were traced.

## What is not known yet

When the joiner's strand node actually connected to the founder's. That was not captured: the run traced `sereus:cadre:timing`, `sereus:cadre:strand-first-sync`, `sereus:cadre:strand-membership-reconciler` and `sereus:cadre:strand-manager`, and the connection moment lives on `sereus:cadre:strand-peer-redial`. Without it there is no way to say whether the retry fired before or after the peer arrived, which is the difference between "retry sooner" and "retry on the connection".

A comparable figure from a different harness arm, in `DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS`'s own record (Optimystic 1.17.0, the supported 3-second round trip, a re-attach over an empty store): the first build failed at 7.0 s, the strand node connected at 15.1 s, and the retried build's `connectToStrand` took 21.2 s. There the retry at 12 s was 3 s too early and the next one would have been at 17 s.

## Expected behaviour

A deferred build is retried when a strand peer this launch can read from has connected, rather than on a fixed wait that cannot see it — with the timer kept as the backstop for the case where no connection event comes. A build attempt made before any strand peer is connected should ideally not be made at all, but a launch has to try once to discover there is nobody there, so the first attempt stays.

## Where this came from

The plan pass that broke down a closed-strand join on the phone-shaped link into phases (`closed-strand-join-writable-in-three-minutes-on-a-slow-link`, now split and gone). It is deliberately parked rather than planned: the two larger phases — `plan/2-joiner-pulls-every-table-because-the-catch-up-push-fails` at 261.1 s and `implement/1-seat-decision-publishes-the-database-before-the-bindings` at 72.2 s — should reach the roughly 180 s target without it, and this is the reserve if they do not. Promote it if that measurement falls short, or if the connection moment turns out to be what the 47.2 s is waiting for.

## Added 2026-12-03 by the plan of `1-join-path-failures-reach-the-app-as-named-outcomes`: the missing report is a separate ticket

[gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75) names the same deferral as endpoint E5, from the other side: while the build is being retried there is no event and no status, so the app shows a spinner and cannot say "waiting for the other side to come online".

That half is `implement/a-strand-that-is-not-writable-says-which-step-it-is-waiting-on`, which adds a named phase for a launch whose database could not be built, reported as it is entered and left, and names the same phase in the timeout error. It deliberately changes nothing about the timer: this ticket still owns `UNREACHABLE_JOIN_RETRY_MS` and whether the retry should wait on a connection instead. The two must not both touch it.
