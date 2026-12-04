description: A test now covers a stranger joining a members-only workspace through the inviting person's always-on machine while their phone is off, but not the same join on an open workspace, and no test checks that the addresses that machine hands out would work from another computer.
architecture: docs/strands/formation.md#which-machines-an-invitation-names
files: packages/integration-tests/src/scenarios/strand-formation-cross-party-seed.integration.ts (harness to copy: a host that founds a strand and publishes a bound invitation), packages/integration-tests/src/scenarios/strand-always-on-replica-hosts-cross-party-join.integration.ts (a two-machine party with an always-on storage node), packages/cadre-core/src/cadre-node.ts (createOpenInvitation, siblingInvitationAddrs, admitInboundControlConnection check 6), packages/cadre-core/src/strand-formation-protocol.ts (dialFormationByMachine), packages/cadre-core/src/control-formation-recorder.ts
tradeoffs: another multi-node real-network scenario adds a minute or more to the integration tier, and each part of the path already has its own narrower test.
----
# Joining through a sibling machine has no end-to-end test

Part of gotchoices/sereus#25. Found in review of `invitation-names-every-party-machine`.

## The gap

Since `invitation-names-every-party-machine`, `CadreNode.createOpenInvitation` lists the minting machine and up to three other machines of its party, and the joiner tries each in turn. The case this exists for is: the phone that minted the invitation is offline, and the party's always-on machine answers the join.

Each part of that path has a narrower test, and nothing joins them up:

- the sibling's addresses come from its signed `CadrePeer` record (no test; a sort and two caps);
- the joiner walks the machines (`strand-solicitation.spec.ts` uses a peer id nobody runs plus one responder; `strand-formation-manager.spec.ts` uses in-memory responders);
- the sibling's connection gate admits the stranger because the published `FormationInvite` row has replicated to it (`admitInboundControlConnection`, check 6), and its responder checks the token against its own control database (`formation-responder-installed-at-start`'s tests).

A regression in how these fit together (for example, a sibling whose record carries no address the joiner can reach, or a gate that reads only the in-memory mint registry) would pass every existing test.

## Expected behaviour to pin

One real-network scenario:

- Inviting party: an owner machine (stands in for the phone) and an always-on storage machine, enrolled and converged on the control network, both with fresh self records.
- The owner founds a strand, mints an invitation with `createOpenInvitation`, publishes its `FormationInvite`, and waits until that row and the strand row have replicated to the always-on machine. Assert the invitation's bootstrap list names both machines.
- Stop the owner machine.
- A second party's node calls `formStrand` with the invitation. It succeeds, the result comes from the always-on machine, and the `FormationUsage` row is on the always-on machine's control database.

An open (unbound) invite keeps this off the closed-strand path, where the sibling would also need to run the host strand.

**Note (2026-10-07):** once `implement/stranger-connections-admitted-provisionally` lands, the sibling admits the stranger's connection whether or not the `FormationInvite` row has replicated. The replicated row then only decides whether the connection is kept past the provisional deadline and whether the responder accepts the token.

## Second arm: the scenario as written would not have caught sereus#71

Added while working `fix/strand-nodes-advertise-no-public-address` (gotchoices/sereus#71), where exactly this case — the inviter offline, an always-on machine answering — failed in the field because the answering machine's strand addresses were all unreachable from the joiner. The scenario above would have passed anyway: every party in the integration harness runs on loopback, so every address the responder hands over works. The gap is not the join path but the **addresses the join path carries**, and a scenario where all machines share loopback cannot see it.

So assert the content of the result, not only its success: the `strandAddrs` the always-on machine discloses must contain at least one address that is not loopback and not a private interface of the test machine. That holds on a loopback harness as soon as `strand-nodes-advertise-the-machine-public-address` lands, because a declared public host expands against the strand node's own bound port regardless of what it bound on, and it fails today.

## Third arm: the same topology on a CLOSED strand, where the joiner must be admitted by proof

**Closed as of 2026-12-04 — see the last section.** Kept here for the reasoning behind what was built.

Added while working `fix/closed-strand-admission-proof-not-retried-before-the-join-gives-up` ([gotchoices/sereus#72](https://github.com/gotchoices/sereus/issues/72)), where this topology failed in the field on a closed strand: the inviting phone offline, the party's always-on machine answering, and the joiner never admitted because its admission proof was presented once and not again for 15 minutes.

The two arms above deliberately use an open (unbound) invitation to keep the scenario off the closed-strand path. That leaves the closed-strand half of the same topology untested, and it is the half with the extra mechanism in it: the joiner has no membership row anywhere, so the always-on machine serves it only on a presented admission proof, and that machine must also be running the host strand to judge one.

So a second scenario, or a closed arm of the first:

- Inviting party: an owner machine and an always-on machine, both running the host strand, converged on the control network.
- The owner founds a **closed** strand, mints a bound invitation, publishes it, and waits until the invitation and strand rows have replicated to the always-on machine.
- Stop the owner machine.
- A second party's node joins. Assert it becomes writable well inside `DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS` — the field failure took about 919 s, so a scenario that only asserts eventual success would pass on the broken code. Asserting the time to writable is the point of this arm.
- An arm where the always-on machine's own database build is still deferred when the joiner first presents would cover the second shape in #72; it needs a way to hold that build, so treat it as optional.

`implement/closed-strand-admission-proof-retried-on-a-short-ladder` carries a presenter unit test for the retry ladder itself, so this arm is about the path, not the ladder.

## Updated 2026-12-04: the third arm has landed; the first two are what is left

`packages/integration-tests/src/scenarios/closed-join-through-inviters-always-on.integration.ts` is in the tree (commit `ticket(implement): an-always-on-machine-starts-a-new-shared-workspace-when-its-record-arrives`, taken from [gotchoices/sereus#74](https://github.com/gotchoices/sereus/pull/74) rather than copied again). It is the third arm above: an inviting party of a phone and an always-on machine, both running a closed host strand, the phone founding it and publishing a bound invitation, the phone stopping, and another party's phone joining through the always-on machine. Three arms — loopback, a 150 ms link, and a 20 ms per-frame cap with the event loop 70% busy — each logging every step's time with the always-on machine's state at the moment the phone goes. The busy arm also covers the third arm's optional shape, where the always-on machine's own copy is still syncing with no database when the joiner first presents.

So **treat the third arm as closed.** What this ticket still owns is the first two arms:

- **The same topology on an open (unbound) strand**, where the always-on machine need not be running the host strand to answer.
- **Asserting that the addresses the always-on machine discloses are not all loopback or a private interface of the test machine** — the second arm above. The landed scenario asserts success and times, not address content, so this is untouched by it.

Pull request #74 is still open and its branch has diverged from master (it reverts `docs/strands/first-sync.md`, the eslint config and about twenty tickets), so it cannot be merged as it stands; if a maintainer does merge it, its scenario file and the one in the tree are the same path. Closing or re-pointing that pull request is the maintainer's call.

## Third arm: nothing proves that a join is held through a late record

Added while planning `a-redemption-that-arrives-before-its-record-is-held-not-refused`, which makes the always-on machine **wait** a couple of round trips for a record it is missing and then answer, instead of refusing retryably and leaving the joiner to come back.

That behaviour has unit coverage for the wait itself and for the deadlines around it, and no coverage of the thing it was built for: a join that **completes on the first request** where today it takes a retry. The scenario shape is the one this ticket already describes, with the ordering inverted:

- Inviting party: an owner machine standing in for the phone, plus an always-on machine, both enrolled and converged.
- The owner founds the strand, mints and publishes the invitation, and is stopped **immediately** — without waiting for the `FormationInvite` and `Strand` rows to reach the always-on machine, which is the wait the first arm of this ticket asks for.
- The second party calls `formStrand` **once**. Assert that it succeeds on that one call, and that the inviting side's log shows the redemption was held rather than answered at once.
- The same scenario proves the other half of the same principle for free, and should assert it too (added in review of `a-proof-that-arrives-before-its-record-is-held-not-refused`, which holds an admission offer the serving machine cannot accept yet): once the joiner is in, it offers a signed proof to the always-on machine, which is missing the membership row that accepts it for the same reason it was missing the invitation row. Assert that the offer is accepted on the **first** offer — the always-on machine's log holding it and then granting — rather than turned down and offered again on the next sweep a second later. That is the behaviour the hold was built for and the only thing it has no end-to-end coverage of; it needs no extra scenario, only two more assertions on this one.

The reporter on [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75) offered a fault-injection suite of the form "the inviter leaves after step k", which is the general version: for each k, the machine that answers is missing whatever step k would have produced, and the join should still complete on the first request. That is the stronger proof and the larger scenario; one arm at the cheapest k — the invitation row — would already catch a regression that puts the refusal back.

Same tradeoff as the rest of this ticket: another multi-node real-network scenario costs a minute or more of the integration tier, and a race the harness wins by accident proves nothing — so the stop must be unconditional rather than "stop once the row has not replicated".
