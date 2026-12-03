description: Someone joining a private shared workspace through the owner's always-on server can wait 15 minutes before they are let in, because when their first "I was invited" message is not accepted it is not sent again until a quarter-hour timer fires — long after the app has reported the join as failed.
architecture: docs/strands/membership.md#who-the-strands-machines-will-talk-to
files: packages/cadre-core/src/strand-admission-protocol.ts (`StrandAdmissionPresenter.sweep`, `presentToTarget`, `presentAdmissionProof`, the two NOTEs above `sweep`), packages/cadre-core/src/strand-instance-manager.ts (`admissionProvingKeys`, `deferUnreachableJoin`), packages/cadre-core/src/strand-revocation-enforcer.ts (`ready`, `placeAdmissionProof`), docs/strands/membership.md, docs/strands/formation.md
repro: static
----

**From [gotchoices/sereus#72](https://github.com/gotchoices/sereus/issues/72)** (sereus-chat, on 2.0.0). Read the issue and its follow-up comment for the full traces.

## What the reporter sees

A joiner (Carol) redeems an invitation to a **closed** strand. The inviting party (Alice) has an always-on machine of her own (a cadron, here a cadre-host 2.0.0 node on a VPS); Alice herself is offline. Formation succeeds, Carol connects to the cadron's strand node, and then the strand stays `syncing` with no database. `attachStrandWhenWritable` gives up at 600 s. Given 25 minutes, the join completes at ~919 s: the presenter's interval sweep, 15 minutes after launch, presents the same proofs and the cadron grants one.

Carol's trace (abridged):

```
admission presenter started (sweeping every 900000ms)
admission sweep (launch): 2 proof(s) to present
admission proof under <key> presented to <cadron strand peer>: refused
admission proof under <key> presented to <cadron strand peer>: unreachable
a writable wait gave up after 360008ms, with the strand still waiting for its first sync
admission sweep (interval): 2 proof(s) to present          ← ~15 min after launch
admission proof under <key> presented to <cadron strand peer>: granted
```

An **open** strand on the same node joins in 7 s, so reachability is not the problem.

A second shape (all nodes in one process, inviter online, ~3 runs in 7): Alice's own cadre member (a `server`-class node) launched its copy before any peer could answer, deferred its database build, and answered Bob's proofs `unavailable` ("no membership read has succeeded"). Bob's seat was never committed in 7 minutes.

## Diagnosis (static — the logs fit it, not yet reproduced here)

1. **Nothing re-presents a proof that was not granted until the next sweep**, half the grant TTL (15 min). `StrandAdmissionPresenter.sweep` has two NOTEs that name this exact gap, for `unavailable` and for `refused`, and both end "if a joiner is ever seen waiting on this, retry on a short ladder". #72 is that sighting, for both shapes.
2. **The proof that would place is the second one sent.** `admissionProvingKeys` puts the party's membership key first and the staged invitation key second. A joining party has no `Member` row, so the first proof is always `refused`. That `refused` in Carol's trace is expected. The invitation proof, the one the cadron could place, came back `unreachable` — which `presentAdmissionProof` reports for any dial failure, timeout or bad reply. Why it was unreachable is not in the trace (the refusal does not hang up the connection: only revoked peers are hung up). A relayed phone link timing out on the second stream is the likeliest reading.
3. **Second shape:** the member's deferred build retries every 5 s (`UNREACHABLE_JOIN_RETRY_MS`), so it probably became ready within seconds — but Bob's proofs were never presented again, and the seat commit needs the member's cohort. Confirm on the member's side whether its enforcer ever became `ready` within the 7 minutes; if it did not, that is a second defect.

## Expected behaviour

A joiner holding a valid invitation is admitted within seconds of a machine that can judge it becoming able to, as on an open strand. In particular, a peer that answers anything other than `granted` (`refused`, `unavailable`, or an `unreachable` attempt) is presented to again on a short, bounded backoff (on the order of 1, 2, 4 … 60 s) until it grants or the next sweep supersedes the ladder. A new connection to that peer restarts its ladder.

While a membership invitation is staged, the invitation proof should be presented before the membership-key proof, so a joiner's one useful proof is not queued behind a refusal on a slow link. (A seated party with a stale staged invitation must still be admitted: present both, invitation first.)

## Decided against

- **Admit at formation** (the reporter's first suggestion: the machine that validated the token records the joiner's peer as admitted). The formation responder need not be one of the strand's machines that judges the proof, and it would add a second way to place a grant besides a signed proof. The proof path is the single admission mechanism; fix its cadence instead.
- **Receiver-driven re-judge** (the reporter's second suggestion: the verifier remembers an unjudgeable presenter and tells it when ready). Sound, but needs a protocol message the presenter does not handle today. Consider it only if the ladder measurably falls short.

## Reproduction to build first

A scenario at the lowest layer that shows it: a closed strand whose founder's cadre member answers the joiner `unavailable` or drops the invitation proof's first attempt, and the joiner becomes writable well inside `attachStrandWhenWritable`'s default. The existing join scenarios in `packages/integration-tests` (see `docs/contributing/topology-coverage.md`) are the place to look for a fixture with an owner cadre member; `debt-join-through-a-sibling-machine-unscenarioed` in backlog names a nearby gap. A unit test on the presenter with a fake `presentAdmissionProof` outcome sequence (refused/unavailable/unreachable → granted) pins the ladder itself.

Reporter offers to run instrumentation and their opt-in test against a real cadre-host node (`join-through-remote-cadron.test.ts` in gotchoices/sereus-chat).
