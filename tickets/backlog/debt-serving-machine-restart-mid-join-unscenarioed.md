description: When a machine of an invitation-only shared workspace restarts while someone is still joining, the joiner has to introduce itself again. Nothing in the end-to-end test suite ever restarts a machine at that moment, so a regression would only be noticed by a user waiting fifteen minutes to get in.
architecture: docs/strands/admission.md#who-the-strands-machines-will-talk-to
files: packages/integration-tests/src/scenarios/pending-join-survives-restart.integration.ts, packages/integration-tests/src/scenarios/strand-formation-cross-party-seed.integration.ts, packages/cadre-core/src/strand-admission-protocol.ts, docs/contributing/topology-coverage.md
tradeoffs: Another multi-process restart scenario is slow and historically the flakiest kind in this suite, and the unit tests in `strand-admission-protocol.spec.ts` already pin the decision the presenter makes — what the scenario would add is only that the real reconnection actually delivers the identify event the decision hangs on.
----

# A serving machine restarting mid-join has no scenario

A machine that accepts another party's admission proof keeps the resulting permission in memory for thirty minutes, and only in memory. So restarting that machine drops it, and the joining machine has to offer its proof again before it can read or write anything. Ticket `debt-admission-presenter-records-a-peer-not-a-connection` made that happen promptly, on the replacement connection, instead of leaving the joiner waiting up to fifteen minutes for the next scheduled offer.

Nothing exercises that end to end. The coverage map records the hole under "Shapes and situations with no scenario".

## Why the existing scenarios do not cover it

The distinguishing feature is that **only the serving machine restarts**, while the joiner keeps running. A joiner that also restarts offers its proof again as part of its own launch, which hides the behaviour entirely:

- `pending-join-survives-restart.integration.ts` stops the host *before* the join is asked for and restarts both parties, so the joiner's launch sweep is what offers the proof.
- `strand-formation-cross-party-seed.integration.ts` has the joiner find and attach to the strand with no restart anywhere; its own header lists a restart as not covered.

## What a scenario would have to show

- Two parties on a closed strand, the joiner attached and reading, with the serving machine's permission for it recorded through a proof rather than through a replicated membership row — that is, before the joiner's binding has replicated.
- The serving machine restarts on the same identity, storage and address, and relaunches the strand.
- The joiner reads or commits again and succeeds **well inside** the fifteen-minute offer interval. That timing is the whole assertion: a regression here does not fail, it waits.
- Worth deciding while writing it: whether the assertion can be made on the joiner's observable progress (a read that returns, a commit that lands) rather than on a presenter log line, so the scenario does not pin the current mechanism.

## Why it is worth a scenario rather than more unit tests

The unit tests in `packages/cadre-core/test/strand-admission-protocol.spec.ts` already pin what the presenter decides when a `peer:identify` event carries a connection it has not presented over. What they cannot show is that a real restart actually produces that event: the joiner's libp2p has to notice the dropped connection, re-establish one, and identify it, and the proof has to be accepted by a machine that is itself still starting up. Every one of those is outside the module the unit tests stub.
