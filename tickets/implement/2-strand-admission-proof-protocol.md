description: Give a machine a way to show an invitation-only workspace that it belongs there — by signing a short challenge-free statement with the key its party already holds, or with the key from the invitation it was given. Nothing refuses anyone yet; this only lets a machine say who it is.
prereq: strand-admission-snapshot
architecture: docs/strands/membership.md
files: packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-addr-protocol.ts, packages/cadre-core/test/strand-admission-protocol.spec.ts
difficulty: medium
----

# A machine proves its claim on a closed strand in-band

Ticket 1 gave a closed strand's machines the facts to decide who belongs and a pure verifier for a signed claim. This ticket adds the exchange that carries the claim: a small libp2p protocol on the strand node, a handler that records a grant for a proof it can place, and a presenter that offers the proof to every peer the machine meets. **Nothing consults the grants yet** — ticket 3 flips the gate. After this ticket the whole existing suite must still pass, because no verdict anywhere has changed.

Why an in-band proof at all, rather than something that rides the existing formation handshake: the full argument is in the handoff section of `3-strand-closed-admission-is-an-allowlist`. The short version is that the machine which eventually starts a joined strand is often not the machine that performed the formation (`docs/strands/formation.md` → "The membership invitation on other machines"), and one machine cannot compute a sibling's strand peer id, so nothing decided at formation time can name the machine that will actually dial.

## The protocol

Model it on `strand-addr-protocol.ts` and do not invent a second framing: a dedicated protocol id, 4-byte big-endian length-prefixed JSON frames, `node.handle` on the receiver, `node.dialProtocol` on the client, the shared primitives from `control-stream.ts`, and `decodeLengthPrefixedFrame` for the prefix and length guards. One request, one response, each side reading to EOF under a read timeout.

```ts
export const STRAND_ADMIT_PROTOCOL = '/sereus/strand-admit/1.0.0';

/** What the prover sends: the proof from ticket 1, unchanged. */
export type StrandAdmitRequest = StrandAdmissionProof;

export type StrandAdmitStatus =
	/** The proof was placed; a grant stands for this peer id. */
	| 'granted'
	/** The proof names a key this machine cannot place, or does not verify. */
	| 'refused'
	/** This machine cannot answer right now: no snapshot read has succeeded yet, or the stream cap is spent. */
	| 'unavailable';

export interface StrandAdmitResponse {
	status: StrandAdmitStatus;
}
```

The reply carries no detail beyond the status. A refusal must not tell the prover anything about the strand's membership — and it cannot, because the prover had to hold the private key of whatever it signed with, so there is no oracle here to narrow. Keep it that way anyway; it costs nothing.

**This protocol is deliberately not behind `authorizeInboundStream`.** That option gates only the Optimystic database and blob protocols (`../optimystic/packages/db-p2p/src/inbound-authorization.ts`); a protocol registered through `node.handle` is outside it. That is what makes the proof reachable by a machine the allowlist has not yet placed — the same shape the control network uses for `/sereus/cadre-invite/1.0.0`, where a device that is not yet a member must be able to reach the exchange that makes it one.

## The handler

A `StrandAdmissionService`, constructed for closed strands only, registered on the strand's libp2p node. Its dependencies are the node and the enforcer's proof-placing method from ticket 1 — not the strand database. The verification is a synchronous check against the snapshot the enforcer already refreshes, so an unproven peer cannot make this machine do a database read.

Per request, in order:

- **The frame is well-formed** and within the size cap, or the stream is aborted with nothing recorded.
- **`proof.peerId` equals `connection.remotePeer.toString()`.** This is the one check the pure verifier cannot make, and it is what binds a captured proof to the one peer that can use it: libp2p's encrypted handshake already established that the dialer holds that peer id's private key, so a proof naming peer id P is useless to anyone but P.
- **`proof.strandId` equals this strand's id.** Cheap, and it keeps a proof minted for one strand from being presented to another.
- **The proof places against the current snapshot.** On success, record the grant and reply `'granted'`. When no snapshot read has succeeded yet, reply `'unavailable'` rather than `'refused'`, so the prover knows to come back.

Bounds, each with the value and the reason beside it: a frame cap well under `strand-addr`'s (a proof is four short strings — 8 KiB is already generous), a read timeout for a peer that opens a stream and sends nothing, and a cap on concurrent inbound streams so one peer cannot pin them all. Follow `strand-addr-protocol.ts`'s constants and comments for all three.

## The presenter

A `StrandAdmissionPresenter`, closed strands only, on a machine that holds at least one provable key. It never throws and never delays bring-up.

**Which key, and how many requests.** The machine may hold the party's membership key (`StartStrandConfig.partyMemberPrivateKey`), a staged membership invitation (`StartStrandConfig.pendingMembershipInvite`, whose `get()` returns the invitation's private key), or both. Present one request per key it holds rather than guessing which one a given peer can place: a joining party's own key has no `Member` row anywhere yet, and after the join the invitation is spent, so the two cover different halves of the same sequence and a peer places whichever it can. Two tiny requests per peer is the honest cost of not guessing.

**When it presents:**

- At launch, to each of the strand's configured bootstrap peers — the addresses a joiner was handed by the formation result, which is exactly the set it must reach to sync.
- On each `peer:identify` for a peer it has not presented to this launch, the same listener shape `WebrtcUpgradeService` and `PeerJoinBackfill` use.
- Again at half the grant TTL, so a grant never lapses while the machine is still unplaced and a machine that proved before the verifier's first snapshot read gets a second chance.

**When it stops.** `StrandInstanceManager` stops it once the strand's membership reconciler reports its done state — at that point this machine's own binding is in place and replicating, and the allowlist is the durable answer. A presenter left running costs one small stream per peer per half-TTL, so getting this wrong is a cost, not a fault; prefer stopping it to adding a database read that asks whether it is still needed.

## Wiring in `StrandInstanceManager`

Both live in `buildStrandRuntime`, beside the existing per-runtime components, registered in their maps immediately so `releaseRuntime` tears them down like everything else:

- The handler is registered right after `createLibp2pNode`. It needs no database, and before the enforcer's first successful read it answers `'unavailable'` — harmless, because until ticket 3 nothing is refused, and from ticket 3 on the gate admits while the judge is not ready.
- The presenter starts right after the node too, **before** `buildStrandDatabase`. That ordering is the point: a joiner's proof has to reach the machines it is about to read from before it reads from them.

`releaseRuntime` unhandles the protocol, stops the presenter and clears the grants, so a quiesce-and-resume re-proves rather than inheriting grants recorded against a transport that no longer exists.

## Edge cases & interactions

| Case | Expected | How it is verified |
|---|---|---|
| The verifier has had no successful snapshot read | `'unavailable'`; the prover retries on its next peer-connect or half-TTL tick | Inspection of the handler's ordering |
| `proof.peerId` is not the presenting peer | `'refused'`, no grant | Unit test |
| The signature is tampered with, or the key is in neither set | `'refused'`, no grant | Unit test |
| A malformed, truncated or oversized frame | Stream aborted, no grant, no throw out of the handler | Unit test |
| The concurrent-stream cap is spent | `'unavailable'`, no verification attempted | Unit test |
| The prover holds neither key (its `StrandPartyKey` row has not replicated yet) | No presenter is started; the machine is bound by a sibling instead (`docs/strands/membership.md` → "Binding the party's machines") | Inspection |
| An open strand | Neither handler nor presenter is constructed | Inspection of the `Type === 'c'` guard |
| A relayed connection | `connection.remotePeer` is the same either way, so the peer-id binding holds | Inspection |
| Hibernation resume | Runtime rebuilt, grants cleared, presenter re-presents from scratch | Inspection of `releaseRuntime` |
| A member signs a proof for a peer id that is not one of its own machines | Granted. A member can already write that peer's `MemberPeer` binding under its own key — the reconciler does exactly that for siblings — so the proof delegates nothing the member could not delegate durably. Bounded by the per-key grant cap | Inspection; recorded as a limit by ticket 3 |
| An invitation holder proves many peer ids | Bounded by the per-key cap and the invitation's own 7-day expiry | Inspection; the cap is tested in ticket 1 |
| Two machines of one party present the same party key | Two grants, one per peer id — the store is keyed by peer id | Inspection |

## TODO

- New `packages/cadre-core/src/strand-admission-protocol.ts`: the protocol id, the request and response types, the frame caps and read timeout with their reasons, the `StrandAdmissionService` handler and the client call. Follow `strand-addr-protocol.ts` for framing, caps and the module-doc shape.
- Add the `StrandAdmissionPresenter` (same file, or its own if the file is getting long): key selection, the launch pass over the bootstrap peers, the `peer:identify` listener, the half-TTL timer, `stop()`.
- Wire both in `strand-instance-manager.ts` for `Type === 'c'`: handler and presenter after `createLibp2pNode` and before `buildStrandDatabase`; both in per-strand maps; both torn down in `releaseRuntime` along with `clear()` on the grants.
- Stop the presenter when the membership reconciler reaches its done state.
- Export what an embedder or a test needs from `packages/cadre-core/src/index.ts`, in line with how `strand-addr-protocol.ts` is exported.
- New `packages/cadre-core/test/strand-admission-protocol.spec.ts`: a granted round trip on a live member key's proof; refusals for a mismatched peer id, a tampered signature and an unplaceable key; a malformed frame; the stream cap. One test per behaviour, against a stub node in the style of `strand-addr-protocol.spec.ts`.
- `yarn workspace @serfab/cadre-core test`, `yarn lint`, and confirm the integration suite is unchanged — this ticket alters no verdict.
