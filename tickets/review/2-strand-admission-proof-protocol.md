description: A machine can now show an invitation-only workspace that it belongs there, by signing a short statement with a key the workspace already trusts and handing it over a direct connection. Nobody's access changed yet — this only lets a machine say who it is.
prereq: strand-admission-snapshot
architecture: docs/strands/membership.md
files: packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-membership-reconciler.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/strand-admission-protocol.spec.ts, packages/cadre-core/test/strand-instance-manager-membership.spec.ts, packages/cadre-core/test/strand-instance-manager-revocation.spec.ts, packages/cadre-core/test/strand-instance-manager-backfill.spec.ts, docs/strands/lifecycle.md
----

# What landed

Ticket 1 built the proof and a pure verifier for it. This ticket adds the exchange that carries one: a libp2p protocol on a closed strand's own node, a handler that records a grant for a proof it can place, and a presenter that offers this machine's proof to every peer it meets. **No verdict anywhere changed** — nothing reads `isAdmitted`, and the only thing a placed grant moves is a value no gate consults until `strand-closed-admission-is-an-allowlist`.

## The new module — `packages/cadre-core/src/strand-admission-protocol.ts`

657 lines, 316 of them code (`strand-addr-protocol.ts`, the module it is modeled on, is 612/261), so it was left as one file rather than split; the presenter is the client call's only user.

**The wire.** `STRAND_ADMIT_PROTOCOL = '/sereus/strand-admit/1.0.0'`, `StrandAdmitRequest` (the proof, unchanged), and `StrandAdmitResponse` carrying only a `StrandAdmitStatus` — `'granted' | 'refused' | 'unavailable'`. Framing, caps and the read-to-EOF shape are strand-addr's, through the shared `control-stream.ts` primitives: 4-byte big-endian length-prefixed JSON, one request and one response per stream. Three bounds, each with its reason at the constant: an 8 KiB frame cap (a proof is four short strings), a 10 s read timeout for a peer that opens a stream and sends nothing, and 32 concurrent inbound streams — a cap on the node rather than per peer, which is the bound that matters when the protocol is reachable by peers no allowlist has placed.

**`StrandAdmissionService`.** Registered with `node.handle` on the strand node, deliberately outside `authorizeInboundStream` (verified against `../optimystic/packages/db-p2p/src/inbound-authorization.ts`: the gate lives inside each db-p2p service's own handler, so a cadre-core registration is not covered by it). Its only dependency besides the node is a two-member `StrandAdmissionJudge` — `ready` and `placeAdmissionProof` — which `StrandRevocationEnforcer` satisfies structurally, so the handler takes no dependency on the strand database and an unproven peer cannot make this machine do a database read.

Per request: the frame must be readable and must shape-check as four strings (a body that is not — `null` included — resets the stream, because the verifier's parameter is typed and would throw on property access instead of refusing); then `proof.peerId` must equal `connection.remotePeer.toString()`; then `proof.strandId` must be this strand; then the snapshot must have been read at least once (`'unavailable'`, not `'refused'`); then the proof must place.

**`presentAdmissionProof`** — the client call, one peer, never throws: a failed dial, a refused negotiation, a timeout and a malformed reply all fold to `'unreachable'`, because the presenter's answer to each is the same. One `relayedRequestBudgetMs` deadline covers the dial and the read, with `runOnLimitedConnection` on both sides (a joiner's only connection is often relayed).

**`StrandAdmissionPresenter`.** A sweep presents to the configured bootstrap addresses and to every open connection, at most once per peer id, concurrently across peers and sequentially per peer, stopping at the first proof that peer grants (a grant covers the peer id whichever key placed it). It re-sweeps every `STRAND_ADMISSION_PRESENT_INTERVAL_MS` — half the grant TTL, 15 minutes — and each sweep clears its presented-to set, so a peer that reconnected in between is presented to again by the `peer:identify` listener. Proofs are signed once per sweep, not per peer. A machine holding no provable key stays inert: no listener, no timer, no streams.

## Wiring

**`strand-instance-manager.ts`.** `startAdmissionExchange` runs immediately after `createLibp2pNode` and before `buildStrandDatabase`, gated on the same thing the deny set is gated on — a closed strand with enforcement armed, so `revocationEnforcement.enabled: false` stays a complete opt-out. The handler's registration is awaited (a strand that cannot answer a proof would silently refuse every machine that needs one, once ticket 3 lands); the presenter's first sweep is not. Both land in per-strand maps before anything can fail, so the build's rollback tears them down.

`admissionProvingKeys(config)` is the key selection, beside the existing `armsMembershipReconciler` predicate: the party's membership key (`StartStrandConfig.partyMemberPrivateKey`, through `strandMemberKeyPair`) first, then a staged formation invitation (`pendingMembershipInvite.get()`, whose `inviteKey` and `invitePrivateKey` are already both halves of a keypair). Read per sweep, through the retained launch config, so a spent invitation is not re-presented and a `rekeyParty` is picked up.

`releaseRuntime` stops the presenter with the other things that dial, and unregisters the handler immediately before the node stop — split deliberately, because everything between the membership reconciler's stop and the publish hold's release has to stay synchronous (that block's existing comment says why). The grants themselves are cleared by the enforcer's own `stop()`, which was already there.

**`strand-membership-reconciler.ts`** gains one optional dep, `onDone`, fired where `latchDone` sets its flag. The manager wires it to `admissionPresenters.get(strandId)?.stop()`: once this machine's own binding and every known sibling's are in place, the durable rows are the answer and a proof buys nothing.

## Tests

`packages/cadre-core/test/strand-admission-protocol.spec.ts` — 8 tests, each pinning one behaviour, with a **real** `StrandRevocationEnforcer` over an injected row read as the judge, so a granted proof is one that actually moved `isAdmitted`:

| Test | What it verifies |
|---|---|
| grants a live member key's proof and admits the peer | The whole round trip over a loopback stream pair: request framing, reply framing, the peer-id binding, and the grant the placement records |
| refuses a proof naming another peer | The one check the pure verifier cannot make, with a perfectly good signature |
| refuses a tampered signature | The crypto refusal reaches the status rather than escaping the handler |
| refuses a key the snapshot cannot place | A stranger's key, a removed member's and a spent invitation's are one answer |
| answers `unavailable` before any membership read | The "come back later" branch ticket 3 depends on, distinct from `refused` |
| resets the stream on a malformed frame | No reply, no grant, no throw out of the handler |
| resets the stream on a well-formed non-proof | The shape guard ahead of the typed verifier |
| answers `unavailable` over the stream cap | No frame read and no placement attempted (counted through a spy that wraps the real judge) |

The `unavailable`-before-ready case is one more than the ticket's list, which assigned it to inspection. It is a named piece of the specification on a branch of its own, it is the distinction ticket 3 is built on, and it costs one call — so it was written rather than inspected.

Three existing specs' libp2p node doubles gained `handle`/`unhandle` (`strand-instance-manager-{membership,revocation,backfill}.spec.ts`), with a comment saying why. That is the only change to existing tests; no assertion was loosened.

## Validation run

- `yarn workspace @serfab/cadre-core typecheck` — clean.
- `yarn lint` (eslint + `check:docs`) — clean.
- `yarn workspace @serfab/cadre-core test` — 201 files, 2745 passed, 1 skipped. No pre-existing failure surfaced; the load-sensitive `strand-formation-protocol` timing test that `tickets/.pre-existing-known.md` records as a one-off did not recur, so nothing was written to `.pre-existing-error.md`.
- **Integration: a targeted subset, not the whole suite.** Seven scenario files that build closed strands, all passing: `strand-membership-closed-strand-e2e` (9 tests), `strand-formation-cross-party-seed`, `strand-membership-second-machine`, `strand-removal-cuts-network`, `machine-removal-rotates-party-key`, `party-key-rotation-across-parties`, `strand-circuit-same-party-e2e` (the relay-only path, which exercises the relay exclusion and the limited-connection flags). These are the files ticket 3 names as "must keep passing" plus the relay case. The full 86-scenario suite was NOT run — at roughly a minute per file it is past the ten-minute agent budget. Unlike ticket 1, this ticket does put real streams on every closed-strand launch, so the subset was the honest minimum; a reviewer with time may want the whole suite.

# What a reviewer should weigh

Decisions made inside the ticket's latitude, each stated at its site:

- **A malformed frame resets the stream instead of answering `unavailable`**, which is what the ticket's edge-case table asks for and where this departs from `strand-addr`. There is no request to answer, and a peer sending garbage is told nothing.
- **The presenter stops at the first proof a peer grants.** The ticket says to present one request per key rather than guess; this still does, but skips the second key once the first has already produced the grant that covers the peer id. In the common case (a seated party's machine) that halves the streams and avoids churning the per-key grant cap.
- **Relays are excluded from the presenter's targets** by the same peer ids the strand's redial loop excludes. They serve no admission handler, so presenting to one costs a refused negotiation per sweep. The set is computed once at launch, so a relay configured later is not excluded — one wasted negotiation per sweep, not a fault.
- **The concurrent-stream cap is 32, not strand-addr's 100**, with the reason at the constant: this protocol answers peers the allowlist has not placed.
- **`onDone` on the reconciler rather than a predicate the presenter polls.** The manager then owns the stop, which is what the ticket asked for; the callback is looked up at call time so a `rekeyParty` rebuild still stops the right presenter.

## Known gaps

- **The presenter has no unit tests.** The ticket's test list covers the receiver only, and that is what was written. Its judgement — the per-sweep dedupe, the set-clearing across sweeps, stop-at-first-granted, the inert-with-no-key path, the identify listener and the timer re-arm — is verified by inspection and by the seven integration scenarios exercising the launch sweep for real. A reviewer who wants one test here should take the dedupe-and-clear behaviour: it is the piece whose breakage is silent (a grant that lapses, or a peer presented to twice per sweep) and it needs only a node double with `getConnections`, `addEventListener` and `dialProtocol`.
- **Nothing exercises the half-TTL re-sweep.** It is one injected-scheduler test away (`repeatMs` and `scheduler` are both deps), and was left out as a timer rather than a behaviour. If a reviewer disagrees, that is the second test to add.
- **The `'unavailable'` path is only ever answered by a machine whose snapshot has never been read**, which no scenario produces deterministically today — a closed strand's publish starts the enforcer before any peer presents in practice. Ticket 3's launch-window work is where that becomes observable end to end.

## Tripwires parked

- **The presenter's running cost** — one `peer:identify` listener plus one timer per running closed strand, and one stream per peer per sweep until the join finishes. `NOTE:` on the presenter class, naming the same fix `PeerJoinBackfill`'s own NOTE names (one shared listener dispatching by strand id) if a node ever hosts strands by the hundred.
- **A peer that answered `unavailable` is not retried before the next sweep**, so up to 15 minutes. `NOTE:` on the sweep, with the reason it is harmless (a machine with no snapshot has nothing to refuse anyone with and admits every peer) and the fix if a joiner is ever seen waiting on one: a short ladder for that peer, not a shorter sweep.

## Documentation

One addition, to `docs/strands/lifecycle.md` → "Network isolation": a labelled sub-paragraph under the "Network name" bullet naming the two sets of handlers on a strand node that are **not** namespaced by the network name — Optimystic's change-notification protocols and this ticket's `/sereus/strand-admit/1.0.0` — and why neither breaks the isolation that bullet claims (each strand still runs its own node with its own peer id, and the admission request names the strand it is about, which the handler checks against its own).

Nothing was added to `docs/strands/membership.md`. Its new user-facing section — "Who the strand's machines will talk to", covering the claim a machine needs, the proof it can present, the two keys, the grant's life and the launch window — is `strand-closed-admission-is-an-allowlist`'s to write, by that ticket's own TODO, and writing it now would describe a mechanism nothing consults. Ticket 3's doc pass should also mention that the admission exchange sits outside the per-stream gate, which is the half of the story the isolation sub-paragraph above does not tell.

## Handoff to ticket 3

- `StrandRevocationEnforcer` is already the judge the handler holds, so the flip to an allowlist needs no change in this module.
- The handler answers `'unavailable'` while `ready` is false; from ticket 3 on, that same machine also admits every peer at the gate, which is why a prover waiting out a sweep for an `unavailable` peer is not blocked.
- `admitBoundPeersOnly: false` (ticket 3's escape hatch) must not disarm this exchange — a node that still judges revocations should still record grants, since the switch is about the verdict, not the evidence. The construction gate here is `revocationEnforcement.enabled !== false`, which is the behaviour to keep.
- The fixture repair ticket 3 plans may find it cheaper in some closed-strand fixtures to let the presenter place a grant than to register `MemberPeer` rows by hand — but only where the fixture's machines hold a party key, and a grant lapses at 30 minutes, so a binding is still the right fix for a fixture that could write one.
