description: Prove on real network nodes that a stranger who knows an invitation-only workspace's id and one machine's address can no longer read it or write to it, and that an open workspace still welcomes the same stranger.
prereq: strand-closed-admission-is-an-allowlist
architecture: docs/strands/membership.md
files: packages/integration-tests/src/scenarios/strand-stranger-is-refused.integration.ts, packages/integration-tests/src/harness/strand-machine.ts, docs/contributing/topology-coverage.md
difficulty: medium
----

# The reported stranger is refused, on real nodes

[gotchoices/sereus#69](https://github.com/gotchoices/sereus/issues/69) is a script, and the fix landed in `strand-closed-admission-is-an-allowlist` is asserted there only at unit level and by the existing scenarios continuing to pass. This ticket keeps the reporter's own shape as a scenario, because the promise an app author has to word — "only the people I invited can read this" — is a network claim, not a row claim.

The issue's script is the specification. Its shape: a closed strand founded on a phone-like node; one serving node claimed into the party; the phone stopped; then a fresh `Database` with nothing but the strand id, the serving node's strand address and the app's schema — public, because it ships in the app — reads all four rows, inserts into an `App` table and sees the insert commit on the serving node; and a second fresh stranger reads that row back.

## The two arms

**Closed.** One serving machine of a founding party, a closed strand with the founder's membership rows and this machine's binding in place, and a stranger node holding only the strand id, that machine's strand address and the app schema. Expected: the stranger's connect or first read fails, and its insert does not commit — asserted against the **serving machine's** view of the table, not the stranger's, because a machine that has synced nothing can commit alone and report success (`docs/strands/formation.md` → "Writable does not mean connected"). The stranger must be built the way the reporter's was: no party identity, no membership key, no invitation.

**Open.** The same topology and the same stranger against a strand with `Type: 'o'`. Expected: the read and the insert both succeed, and the row is visible on the serving machine. This arm is what keeps the flip from having quietly closed open strands, and it is cheap because the two differ only in the header.

Prefer one file with the two arms over two files: they share the stranger fixture and the point is the contrast.

## What to settle before writing it

- **Does the harness already build a strand node with no party identity?** `strand-machine.ts` is where the machine handles, reads and cut assertions live, and `strand-removal-cuts-network.integration.ts` attaches machines without party identity keys already. Reuse that rather than adding a second way to make a bare node. If a genuinely new helper is needed, put it in the harness, not in the scenario file.
- **How the serving machine's launch window is kept out of the result.** The judge admits every peer until its first successful read of the membership rows, so the scenario must not dial the stranger inside that window or it will assert the wrong thing. The serving machine's database is published before the stranger is built, and the enforcer's first refresh follows the publish; await the state that makes "this machine's judge is ready" a fact rather than a hope — `refreshRevocationEnforcement(strandId)` resolves only after a refresh has settled and its sweep has run, which is the hook the removal scenario already uses to drive cuts deterministically.
- **What "the insert did not commit" is asserted as.** A refused stream surfaces to the stranger as a reset, which Optimystic reports as its own failure shape; assert on the serving machine's rows, and let whatever the stranger's call throws be incidental. Do not pin an error class the gate does not promise — the per-stream gate deliberately tells a refused peer nothing (`../optimystic/packages/db-p2p/src/inbound-authorization.ts`).

## Edge cases & interactions

| Case | Expected | How it is verified |
|---|---|---|
| The stranger dials before the serving machine's judge is ready | Not what the scenario asserts; the ordering above prevents it | The awaited readiness step, with a comment saying why it is there |
| The serving machine stores none of the membership rows | Not reachable in a one-machine topology; the cluster holds everything | Inspection |
| The open arm's stranger | Admitted — no judge is constructed for `Type !== 'c'` | The open arm itself |
| A second stranger reading back the first stranger's row | Nothing to read, because nothing committed | The closed arm's assertion on the serving machine's rows covers it; do not add a second stranger for its own sake |
| The scenario's own runtime | Keep it inside the suite's usual budget; one serving machine and one or two bare nodes is already enough | The run |

## Arm added in review of `strand-closed-admission-is-an-allowlist`: the stranger is not chosen to HOLD the data either

Refusing the stranger's requests is half the claim. The other half is that this node never PLACES the strand's blocks on it, which is a separate mechanism with separate wiring: the strand's cohort-membership predicate (`isNetworkMember`, composed in `strandNetworkMember` in `strand-instance-manager.ts`) and the block catch-up's push gate (`PeerJoinBackfill`'s `authorizePeer`). Both now answer the same admission verdict, and neither has a test of its own — the review pass of the allowlist ticket confirmed the verdict they read, not the wiring.

The closed arm already has everything needed to assert it, so this costs one expectation rather than a fixture: after the stranger has connected and been refused, the stranger's own raw block store holds no strand blocks. `strand-membership-closed-strand-e2e.integration.ts` → "replicates the founder's blocks PHYSICALLY into the joiner's own block store" is the positive form of the same check, and its helper is what to reuse. A wrong answer in either gate shows up as blocks arriving there unasked.

Leave the open arm alone: an open strand passes no predicate and no push gate, so blocks reaching a peer there is correct.

## TODO

- Write `packages/integration-tests/src/scenarios/strand-stranger-is-refused.integration.ts` with the two arms, and a module header in the house style: what is asserted, how timing is controlled, and what is a fixture shortcut versus a real mechanism (`strand-removal-cuts-network.integration.ts` is the model — its "FIXTURE HONESTY" section especially).
- Add any bare-stranger helper to `packages/integration-tests/src/harness/strand-machine.ts` rather than the scenario.
- Add the scenario's row to the coverage table in `docs/contributing/topology-coverage.md` — that document is the one place scenario files are listed.
- Run it in the foreground with no redirection; add `| tee tickets/.logs/strand-stranger-is-refused.test.log` only if you need to grep the output.
- Assert in the closed arm that the stranger's raw block store stayed empty (the arm above).
- `yarn lint`.
