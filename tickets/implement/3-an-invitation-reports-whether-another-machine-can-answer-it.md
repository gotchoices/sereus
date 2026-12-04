description: A person hands out an invitation to a shared workspace and then closes the app, expecting their always-on machine to let the guest in. Nothing tells them when that machine is actually able to do so, so apps guess, and the guess is wrong in both directions: it says "ready" too early and sometimes never says it at all.
prereq: first-sync-rule-gets-its-own-document
architecture: docs/strands/formation.md#which-machines-an-invitation-names
files: packages/cadre-core/src/formation-readiness-protocol.ts (new), packages/cadre-core/src/control-protocol-guard.ts, packages/cadre-core/src/cadre-node.ts (`createOpenInvitation`, `issueStrandMembershipInvite`'s pre-checks, `initializeStrandSolicitation`, the control node's handlers), packages/cadre-core/src/strand-formation-manager.ts (`resolveStrand`), packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/src/strand-addr-protocol.ts (the template to follow), docs/strands/formation.md, docs/api.md, .release-notes.pending.md
difficulty: hard
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoint E8**, with the evidence in [PR #74](https://github.com/gotchoices/sereus/pull/74).

# Nothing says when an invitation can be answered without the inviting machine

## What apps do today, and why it is wrong

An invitation names several machines of the inviting party so that a guest can join through an always-on machine while the inviting phone is offline. Nothing in cadre-core says when that is actually true, so apps infer it. `@serfab/cadre-client` infers it from a commit of the strand being held by another machine (`strand:commit-held`, or a commit reported as held elsewhere) and marks the inference with a `WORKAROUND` naming this gap.

PR #74 shows the inference wrong in both directions:

- **Never ready.** On a 150 ms link the always-on machine does not start the newly founded strand for five minutes, so no commit is ever held elsewhere and the invitation is never reported ready. (That wait is its own ticket, `an-always-on-machine-starts-a-new-shared-workspace-when-its-record-arrives`; this one is the report, and it must be honest whether or not that lands.)
- **Ready too early.** Under a per-frame cap the inference fired at 147 s while the always-on machine's copy of the strand was still syncing with no database — so a join answered by it would have been refused.

Against a real always-on node on a server, an inviter that left at its app's "ready" saw all three closed joins refused at formation: once because the machine could not issue the membership invitation, twice because it did not hold the invitation's record yet.

A commit held elsewhere says one machine stored one commit. Answering a join needs more: that machine must hold the invitation's record, hold the strand's record, hold this party's membership key for the strand, and be running the strand with a database.

## The shape chosen, and the one rejected

**Ask the machine that would answer.** A small party-internal request over the control network, answered by running the same checks the formation responder would run and writing nothing.

**Rejected: advertise readiness in the replicated control database** — a column on the machine's `StrandPeer` row, or a new row. It cannot answer the per-invitation half at all (whether *that* record has replicated to *that* machine), and what it could answer is a live runtime state that changes faster than control replication carries it, so it would be stale in exactly the window that matters. It also needs a schema change in a security-sensitive table. The separate question of where a machine's reachability belongs in the schema is `backlog/feat-machine-reachability-has-no-home-in-the-cadre-schema`; this ticket does not touch it.

The probe's cost is one small request and response per named machine per ask, over a connection the control network usually already holds.

## What to build

### The protocol

`packages/cadre-core/src/formation-readiness-protocol.ts`, protocol id `/sereus/formation-ready/1.0.0`, built the way `strand-addr-protocol.ts` is and deliberately not a second framing: one request and one response on a stream, 4-byte big-endian length-prefixed JSON frames, `node.handle` on the receiver, the shared `ControlStream` primitives, `decodeLengthPrefixedFrame` for the prefix and length guards, each side reading to EOF under a read timeout, a tight maximum frame size, and a cap on concurrent inbound streams. Its attempt deadline is `relayedRequestBudgetMs` at the declared link, the same budget strand-addr gives one small request over a possibly relayed dial.

**Authorization:** classed `members` in `control-protocol-guard.ts`, beside wake and strand-addr. The exchange is party-internal — it answers only about this party's own state, to this party's own machines — and the guard's live voucher-anchored check is what keeps a stranger out. A protocol missing from that table is guarded as members-only with a warning, so adding the entry is required, not optional.

**The request carries the token.** `CadreControl.FormationInvite.Token` is the table's primary key, stored in the clear and replicated to every machine of the party, so a machine authorized to answer this request already holds every token it could be asked about: the request discloses nothing. The rule that no log line or error message contains a token is unchanged — the handler logs the short non-reversible tag, as every other site does.

**The response** carries whether this machine could answer a redemption of that invitation now, and when it could not, which of the five things it is missing: the invitation's record, the strand's record, this party's membership key for the strand, a runtime for the strand, a database for it. Nothing else — no member, no key material, no address.

### What the responder checks

A dry run of the pre-checks `CadreNode.issueStrandMembershipInvite` and `StrandFormationManager.resolveStrand` already make, in the same order, writing nothing and spending no budget:

- the `FormationInvite` row exists here, is unexpired and has uses left;
- for a bound invitation, the `Strand` row exists here, and for a closed one the `StrandPartyKey` row does;
- the strand's runtime is live here, or hibernating. **A hibernating strand counts as answerable and is not woken**: a real redemption wakes it, so reporting it as a gap would say "not ready" about a machine that would in fact admit the joiner, and waking a strand to answer a probe would make a diagnostic cause work.
- the strand's database is built here (a launch still syncing is a gap, which is exactly the case the "ready too early" inference got wrong).

An unbound invitation has no strand, so only the invitation record applies. An open bound host strand needs no membership key.

Keep this beside the issuer rather than duplicating its branches, so the two cannot drift: the probe's answer must be the same question the redemption asks.

### What the inviting app calls

- A one-shot read for a screen: given an invitation, ask each machine the bootstrap list names (grouped by the peer id each address ends in, as the joiner's dial does) and report per machine whether it could answer, which gaps it has, and whether it was reachable at all. This machine is answered locally and reported as itself, and is excluded from the summary of which *other* machines could answer — the whole question is what happens once this machine is gone.
- An awaitable form for a flow: resolve once at least one other machine answers yes, or reject after a caller-supplied budget with a typed error naming the machines asked and the gaps that stood. Poll on a ladder from a couple of seconds doubling to about fifteen, so a fast party is reported in seconds and a slow one costs a handful of requests a minute.

Dial by peer id, so libp2p reuses the control connection the party already holds; fall back to the invitation's own addresses for a machine not currently connected, since those are the addresses the joiner will use.

### Documentation

`docs/strands/formation.md` → "Which machines an invitation names" gains a subsection on whether a named machine can answer yet: what the five gaps are, that a hibernating strand counts as answerable, that the answer is a live probe and not replicated state, and that it says nothing about reachability *from the joiner's* network. `docs/api.md` lists the two calls and the gap values. The new capability goes in `.release-notes.pending.md`.

## Edge cases & interactions

- **A party with only this machine.** The bootstrap list names no other machine, so no other machine can answer and the honest report is "none", not "ready". An app's remedy is to stay online; say so in the documentation. Verified by a unit test of the summary over an empty machine list.
- **A machine that cannot be reached.** Reported as unreachable with no gaps, distinct from reachable-but-not-answerable: the two mean different things to a person deciding whether to close the app. Verified by a unit test with an unreachable target.
- **An older machine with no handler.** The dial fails to negotiate the protocol, which must read as unreachable rather than throw. Verified by the same unit test path.
- **A machine running a replaced responder.** `initializeStrandSolicitation` lets an embedder replace the formation responder. The probe answers from the node's own reads, not from the installed responder, so a replaced responder with its own recorder could answer a redemption this probe calls a gap, or the reverse. State the limit in the documentation rather than trying to reach into the replacement.
- **A token with no row anywhere.** Every machine reports the invitation-record gap, including this one, which is the correct answer for an invitation whose row was never published. Verified by a unit test.
- **A spent or expired invitation.** The record exists and has no uses left, which is not a readiness gap but a dead invitation. Report it as its own answer rather than folding it into the record gap, or an app will show "waiting for replication" forever. Verified by a unit test.
- **Several machines answering differently.** Normal: one may hold the row and not the strand, another the reverse. The per-machine report is the point; the summary must not average them.
- **The concurrency cap.** The handler is reachable by every authorized member of the party and holds a timer and a buffer per stream. Cap it as strand-addr and the admission exchange do, and answer over the cap with an unreachable-shaped refusal rather than queueing.
- **A probe during the strand's own bring-up.** The reads must not block on a database that is still being built; they read what is there now. A probe that awaited a build would make the report lie about the moment it was taken. Verified by inspection.

Four unit tests on the decision — the empty machine list, an unreachable target, a token with no row, and a spent invitation — against an in-memory pair of nodes the way `strand-addr-protocol.spec.ts` drives its exchange. No scenario of its own: the arms that matter end to end are PR #74's, and the next ticket switches `@serfab/cadre-client` onto this call, which is where a wrong answer would show up.

## TODO

- Add `formation-readiness-protocol.ts` following `strand-addr-protocol.ts`: protocol id, frame guards, read timeout, concurrency cap, request and response types, the client call and the receiver.
- Class the protocol as `members` in `control-protocol-guard.ts`.
- Add the responder's dry-run check beside the issuer's pre-checks, sharing their branches, with a hibernating strand counting as answerable.
- Register the handler on the control node where the other party-internal handlers are registered, and tear it down with them.
- Add the one-shot read and the awaitable form to `CadreNode`, dialing by peer id with the invitation's addresses as the fallback, excluding this machine from the summary.
- Export the gap type, the readiness types and the timeout error from `index.ts`.
- Add the four unit tests.
- Write the new subsection in `docs/strands/formation.md`, the two calls in `docs/api.md`, and the release note.
- Run the build, `yarn lint` and the cadre-core test suite.
