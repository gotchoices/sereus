description: Today anyone who learns an invitation-only workspace's id and the address of one of its machines can read it and write to it, because those machines refuse people who were thrown out but serve strangers. Flip the default so only machines with a recorded claim are served.
prereq: strand-admission-proof-protocol
architecture: docs/strands/membership.md
files: packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/peer-join-backfill.ts, packages/cadre-core/src/strand-reactivity.ts, packages/cadre-core/src/types.ts, docs/strands/membership.md, docs/strands/keys.md, docs/cadre/node.md, packages/integration-tests/src/harness/node-fixtures.ts
difficulty: hard
----

# Closed-strand admission becomes an allowlist

Reported as [gotchoices/sereus#69](https://github.com/gotchoices/sereus/issues/69): a fresh `Database` holding nothing but a closed strand's id, one serving machine's strand address and the app's schema (which ships in the app) read every row and committed an insert into an `App` table. Tickets 1 and 2 built the facts, the proof and the exchange. This ticket is the flip: a closed strand's machine serves a peer only if that peer has a claim it can see, or has just proved one.

Read **Design handoff** at the bottom first. It carries the reasoning that decided every choice below, including the three places that deliberately stay as they are.

## What changes

**The per-stream gate becomes the allowlist.** `authorizeInboundStream` (wired in `buildStrandRuntime`, and `StrandRevocationEnforcer.authorizeStream`) currently answers "not revoked". It becomes `isAdmitted` from ticket 1. This is the boundary that matters: it gates `/optimystic/strand-<id>/{repo,cluster,sync,block-transfer}` and the blob protocol — every protocol through which a row is read or a transaction is committed — and it is fail-closed by contract (only a literal `true` admits; a throw, a rejection or a timeout denies). It is what closes both halves of the report, the read and the write, because a commit cannot reach the cohort without one of those streams.

**The cohort predicate becomes the allowlist.** `isNetworkMember` is passed today only when the offline queue is configured, and only to exclude the party's own removed machines. On a closed strand it must also exclude a peer with no claim, or a stranger can still be chosen to hold or coordinate the strand's blocks (`../optimystic/packages/db-p2p/src/network-membership-gate.ts`). Compose: a peer is a network member if `isAdmitted(peer)` and not in `partyMachines.removed()`. Keep the existing predicate's behaviour for open strands exactly as it is.

**The block catch-up gets its gate.** `PeerJoinBackfill` pushes this machine's blocks to every newly connected peer and passes no `authorizePeer` on strands. Its module comment argues that pushing to a peer which already receives cohort replicas exposes nothing new — true under a deny list, false the moment an unplaced peer's streams are refused, because then the push is the one path left that hands a stranger the data. Pass `authorizePeer: async (peerId) => judge.isAdmitted(peerId)` for closed strands and rewrite that bullet of the comment to say so.

**A node-level switch.** `StrandRevocationEnforcementConfig` gains `admitBoundPeersOnly?: boolean`, default true. False keeps the deny-list-only posture for this node's strands. It exists for the test fixtures below and as an operator escape hatch, in the same spirit as the existing `enabled: false`.

## What deliberately does not change

Each of these is a decision, not an omission. State each one in the code comment at its site, so the next reader does not re-open it.

- **The connection gater stays revoked-only.** `denyInboundEncryptedConnection` must admit an unplaced peer, because the proof from ticket 2 has to ride a connection: refusing the connection refuses the proof and the chicken-and-egg returns. This is the same reason the control network's gate admits every stranger's connection and leaves the judgement to the per-stream guard.
- **`denyDialPeer` stays revoked-only.** An allowlist on outbound dials would refuse the seed a joiner was given, which is the one machine it must reach.
- **`denyInboundRelayReservation` stays revoked-only.** A reservation that is wrongly denied is not self-healing (the control gate's "relay-reservation seam" explains why), and what a stranger gets from one is forwarding capacity, not data — its streams are still refused. The existing `NOTE:` in `buildStrandRuntime` about strand nodes having no unauthorized-reservation budget already names this; extend it to say the allowlist landed and reservations were deliberately left out of it, and that the fix if strand relays are ever abused is a budget of their own.

## The test fixtures

This is the largest and least predictable part of the work, so plan for it first. Sixteen integration scenarios and about thirty unit specs build closed strands, and several attach machines **without party identity keys** — those machines write no bindings, so once the judge is ready they have no claim and are refused. `strand-removal-cuts-network.integration.ts` already registers its bindings explicitly and says why in its "FIXTURE HONESTY" header; others do not.

The rule for repairing each one:

- **A fixture whose machines could be bound, binds them** — either by letting the membership reconciler run or by registering the `MemberPeer` rows explicitly, with a comment saying which and why, the way the removal scenario does.
- **A fixture whose machines deliberately have no party identity** sets `admitBoundPeersOnly: false` through the harness, with a one-line comment naming the reason. `node-fixtures.ts` already threads `strandRevocationEnforcement` for the suspended-backstop case; add the switch the same way.
- **Report the count.** The review handoff must say how many fixtures took the opt-out and why each did. A fixture that could have bound and took the opt-out instead is a finding, so do not reach for it first.

Do not loosen an assertion, skip a test or disable a suite to get a green run. A closed-strand scenario that fails because the machines genuinely have no claim is this ticket's change working; a closed-strand scenario that fails for any other reason is a defect in the flip.

## Documentation

`docs/strands/membership.md` is the anchor and carries several statements this ticket falsifies:

- **"Binding the party's machines"** opens by saying bindings are used to recognise a removed party and that "Nothing reads bindings to decide which peers to admit". That is the sentence this ticket deletes. The section now says bindings are what admit a machine, and that a machine left unbound is refused — which raises the stakes of the existing rule that every machine of every party gets one.
- **"What removal does to the network"** describes the deny set. Add a sibling section — "Who the strand's machines will talk to" — covering the allowlist: the claim a machine needs, the proof a machine without one can present and the two keys it can present with, how long a proved grant stands, and the launch window in which a machine holds no evidence and admits.
- **The limits list.** Replace the "Admission to the strand's network is a deny list" bullet. The new bullets, each one claim plus its reason:
  - A machine admits every peer until its first successful read of the membership rows, because that read needs a database that needs the strand's other machines. The window is one per launch or wake and is logged. Ticket `debt-strand-admission-snapshot-survives-a-restart` would close it for a restart.
  - A legitimate machine with no claim this machine can see yet is refused until either a sibling's binding for it replicates here or it presents a proof. That turns a replication delay into a visible connection failure, which the deny-list posture never did.
  - No commit-time check. A peer admitted by the launch window or by a proof can write the app's own tables, not only the membership tables. Narrowing it would need per-collection authorisation inside Optimystic's commit path, which does not exist; and in the launch window this machine holds none of the evidence such a check would need either. Revisit if that upstream capability appears.
  - A member can prove a peer id that is not one of its own machines, handing it stream access for the grant's life. It could already write that peer's binding durably, so this adds no authority; the per-key grant cap bounds the breadth.
  - The protocols outside the per-stream gate stay reachable by any peer that can open a connection: the admission exchange itself (`/sereus/strand-admit/1.0.0`, which must be reachable by a machine no binding has placed yet — that is its purpose), Optimystic's change-notification registration, and the overlay's own routing. The latter two carry metadata — which table changed, which peers hold what — not rows. Change notifications are off unless an operator turns them on (`app-schema.md` → "Change notifications"). `docs/strands/lifecycle.md` → "Network isolation" already names the admission protocol as one of the handlers outside the network-name prefix; the new section is where it gets said that it is also outside the per-stream gate, and why that is deliberate rather than an omission.
  - Relay reservations on a strand node are still decided on revocation alone.

Also: `docs/strands/keys.md`'s limits say the read secret is not checked when a peer connects — still true, and now worth one clause saying what *is* checked instead, pointing at the new section. `docs/cadre/node.md`'s config table names `strandRevocationEnforcement`; make sure its one-line description still reads correctly now that the setting governs both halves.

Add a `NOTE:` tripwire in `strand-reactivity.ts`: turning change notifications on puts the cohort-topic protocols outside the per-stream gate, so a peer with no claim can register for whole-table invalidations on a closed strand; metadata only, and off by default — if reactivity is ever shipped on a closed strand, gate the registration by the admission judge.

Finally, update the two source comments that promised this work: the "an allowlist was considered and rejected" paragraph in `strand-revocation-enforcer.ts`'s module doc, and the `NOTE:` at `clearOwnMemberPeerBinding` in `strand-instance-manager.ts` that says to revisit "when `feat-strand-member-allowlist-admission` lands and a stale binding starts granting admission". The revisit's answer: a party's `Member` row survives `unpublishStrand`, so its machines' bindings stay joined to a live member and keep admitting exactly as they were served before — no new exposure, and the remedy is still `leaveStrand` before `unpublishStrand`. Record that answer at the site and drop the dangling ticket reference.

## Edge cases & interactions

| Case | Expected | How it is verified |
|---|---|---|
| A stranger with the strand id and one machine's address, closed strand | Its reads fail and its insert does not commit | Scenario in ticket `strand-stranger-is-refused-scenario`; a unit test here pins `authorizeStream` denying an unclaimed peer |
| The same stranger, open strand | Reads and writes succeed, unchanged | Same scenario's second arm; no enforcer exists for `Type !== 'c'` |
| This machine's own launch, before its first membership read | Every peer admitted; one log line | Unit test on `isAdmitted` with `ready` false (ticket 1) plus inspection of the publish ordering |
| A joiner syncing with a staged invitation | Admitted by its proof's grant at each machine it presented to | Inspection of the ticket-2 ordering; end-to-end cover comes from the existing `strand-membership-closed-strand-e2e` and `strand-formation-cross-party-seed` scenarios, which must keep passing |
| A second machine of a seated party, before a sibling binds it | Refused by the other parties' machines until either its proof lands or the sibling's binding replicates. A delay, never a deadlock: the binding is written by a machine that is already admitted | Inspection; `strand-membership-second-machine.integration.ts` must keep passing |
| A machine whose only binding was orphaned by its party's key replacement | Refused, as today — and it can present no member proof, because the only key it holds is the one being retired. Recovery is unchanged: a sibling binds it under the current key | Inspection; `machine-removal-rotates-party-key` and `party-key-rotation-across-parties` scenarios must keep passing |
| A removed party presenting a fresh invitation | Admitted by the invite proof, which is what lets it redeem its way back. The deny set still refuses the peer ids its orphaned bindings name, so it must present a new peer id — which the proof covers | Inspection; `bug-removed-party-cannot-redeem-its-way-back` names a join-loop blocker ahead of this one, so do not claim that ticket is fixed here |
| A peer both revoked and admitted | Impossible: ticket 1 made the two sets disjoint | Inspection of the derivation's invariant |
| A machine that holds no strand blocks (a client) | Registers no storage protocol services, so the gate covers only its blob protocol; it serves nothing, so nothing changes for it | Inspection |
| Hibernation resume | A fresh runtime, an empty snapshot, the launch window again | Inspection |
| `admitBoundPeersOnly: false` | Exactly today's behaviour on every hook | Unit test |
| A strand wide enough that this machine stores none of the membership rows | The refresh is a remote read; its failure keeps the previous snapshot, and a machine that has never succeeded stays in the launch window and admits. The wide-strand follow-up refresh already exists for this | Inspection |

## Tests

Three unit tests in `strand-instance-manager-revocation.spec.ts` or `strand-revocation-enforcer.spec.ts`, one behaviour each: `authorizeStream` denies an unclaimed peer and admits a claimed one; a proved grant admits; `admitBoundPeersOnly: false` admits everything the deny set does not refuse. No new test for the `isNetworkMember` or `authorizePeer` wiring — it is one predicate passed to one option, and the scenario in the next ticket is what proves the behaviour.

## TODO

- Flip `authorizeStream` to `isAdmitted`; keep the connection gater, dial hook and reservation hook on `isRevoked`, each with the comment saying why.
- Add `admitBoundPeersOnly` to `StrandRevocationEnforcementConfig` and honour it in the judge (false → `isAdmitted` answers "not revoked").
- Compose `isAdmitted` into the strand's `isNetworkMember` option for closed strands, keeping the removed-machine exclusion.
- Pass `authorizePeer` to `PeerJoinBackfill` for closed strands; rewrite the strand bullet of its membership comment.
- Repair the closed-strand fixtures by the rule above; thread `admitBoundPeersOnly` through `node-fixtures.ts`.
- Rewrite the affected parts of `docs/strands/membership.md`, touch `keys.md` and `docs/cadre/node.md`, add the `strand-reactivity.ts` tripwire, and settle the two stale source comments.
- Unit tests above.
- `yarn lint`, `yarn workspace @serfab/cadre-core test`, then the integration suite in the foreground with no redirection (`| tee tickets/.logs/strand-admission-allowlist.test.log` only if you need to grep it afterwards).
- Review handoff must state: how many fixtures took the opt-out and why each did, and which closed-strand scenarios changed and how.

---

## Design handoff

This is the reasoning the plan settled. It is here rather than in the docs because most of it is why the design is shaped this way, not what the system does.

**The report.** The bar for a stranger today is the strand id — carried in every invitation — and one serving machine's address. The use case behind the report is a private health record shared with professionals the owner can later remove; a closed strand gave the membership and the removal but not the privacy. `machine-removal-rotates-party-member-key` found the same hole from the other side: rotating a party's key kills a removed machine's *recorded* identity, and a modified client on that machine presents an unrecorded one and is served as a stranger.

**Writes need no separate mechanism.** A commit reaches the cohort only through the Optimystic database protocols, and those are exactly what the per-stream gate covers. Refusing an unplaced peer's streams refuses its pends and commits with them. The two places a commit could still arrive from an unplaced peer are the launch window and a proved grant, and both are argued below.

**Why an in-band proof.** Three cheaper designs were considered and rejected:

- *Hard deny, no carve-out.* A joiner's first membership writes must travel through the machines an allowlist would close to it, and so must its first sync. Nothing it could do would get it in.
- *A grant announced during formation*, like the control network's delegate grant for strand nodes. The joiner can compute its own strand peer id before the handshake (it is derived from its identity seed and the strand id), so it could announce it. But a closed strand joined in the background on one owner machine is often started first on another — the invitation is replicated in the `JoinSuccess` row and whichever machine starts the strand redeems it (`formation.md` → "The membership invitation on other machines") — and no machine can compute a sibling's strand peer id, because the derivation takes the sibling's private seed. So a grant fixed at formation time names the wrong machine.
- *A manager seats the member and its binding during formation.* Same defect, plus it needs a new manager-signed insert branch on `MemberPeer`, which the schema deliberately reserves to the member's own key.

An in-band proof has none of those problems: it works at every serving machine, for whichever machine actually starts the strand, across restarts of both sides, for the whole life of the invitation.

**Why the two proof kinds are the right pair.** A signature by a key with a live `Member` row is not a weaker claim than a binding — it is the *same* authority presented live instead of through replication, since a binding is that key's own statement about a peer id. A signature by a redeemable invitation's key is the strand's own manager having already consented to admit whoever holds it. Together they cover the joiner's first machine, a machine whose binding has not replicated to the peer it dialled, and a removed party handed a fresh invitation — which is the one admission story the plan was asked to produce for all of those at once.

**Why the carve-out surface is narrow.** Every other case heals without a carve-out, because a binding is always writable by someone already admitted: a new sibling of a seated party is bound by a sibling that holds the party key (the membership reconciler already does this, waking on the sibling's `StrandPeer` row), and a machine waiting for a binding to replicate is waiting on a row written elsewhere. Only the very first machine of a joining party has nobody to bind it, and the invitation proof is for exactly that.

**Why the launch window cannot be removed.** The allowlist is derived from the strand's own membership tables, read through the strand's Quereus database. That database cannot be built without reading blocks from the strand's other machines. So on every launch and every wake there is an interval in which the judge holds no evidence, and the only posture consistent with "deny only on evidence held locally" is to admit. Seeding the set from the party's control database does not help: it records the party's own machines, not other parties'. Persisting the last derived set would close the window for a restart, which is why that is a backlog ticket rather than a limit to live with forever.

**Why there is no commit-time check.** The plan was asked to decide. There is no check available: a commit arrives at the cohort as block mutations, and nothing in the schema or the transaction sees which machine wrote it. Even if it did, it would need the same membership evidence the judge lacks during the launch window, and the other carve-out admits a party a manager has already consented to admit. So: no check, recorded as a limit with the upstream capability it would need.
