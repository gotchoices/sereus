description: When a machine of an invitation-only shared workspace restarts, it forgets that it had let a joiner in — and the joiner is shut out again for up to fifteen minutes, because the joiner's own machine believes it has already introduced itself to that machine and does not do it again. Record an introduction against the connection it was made over, not against the machine, so any reconnection prompts a fresh one.
architecture: docs/strands/admission.md#who-the-strands-machines-will-talk-to
files: packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/strand-admission-protocol.spec.ts, docs/strands/admission.md
difficulty: medium
----

# What a presentation is recorded against

`StrandAdmissionPresenter` keeps one record of who it has presented its admission proof to in the current sweep: a set of peer ids (`presentedTo`). A peer id is the wrong key. What a presented proof actually buys is a grant held in the memory of the machine that took it, for that machine's current process — so the fact worth remembering is not "this peer has been presented to" but "this proof was presented over this connection, and the machine on the far end of it still holds the grant".

Keeping only the peer id loses that, and the loss has two consequences at the same site.

**A machine that granted and then restarted is not presented to again.** It loses its grants when its process ends. The connection to it drops with it, the joiner's redial loop re-establishes one, and `peer:identify` fires — but on the presenting side the peer is in `presentedTo` and holds no retry ladder (the grant cleared it), so `presentToPeer` returns and nothing is presented. The restarted machine serves everyone during its own launch window, then reads its membership rows, finds no record of the joiner, and refuses it. The joiner's reads and commits on the strand's database protocols fail from then until the next sweep — up to half the grant lifetime, fifteen minutes.

**The connection is already tracked, twice and partially.** `AdmitLadder.connectionId` exists so a reconnect can be told from an identify-push, and it is populated by `currentConnectionId` — a lookup of the peer's first open connection *after* the attempt, rather than the connection the attempt ran over, which is wrong for a peer holding several. So the presenter holds two overlapping records of one fact, one keyed so it cannot answer the question and one imprecise.

## One record, keyed by peer, holding the connection

Replace both with a single map on `StrandAdmissionPresenter`:

```ts
/** Peers presented to in the current sweep, each against the connection it was presented over. */
private readonly presentedOver = new Map<string, string | undefined>();
```

`presentedCount` reads its `size`; `sweep` clears it where it cleared `presentedTo`; `AdmitLadder.connectionId`, the `connectionId` parameter of `armRung`, and `currentConnectionId` all go away.

**The recorded id is the connection the attempt actually ran over**, carried out of `presentAdmissionProof` rather than looked up afterwards. `presentAdmissionProof` returns an object instead of a bare outcome:

```ts
/** How one presentation ended, and the connection it ran over. */
export interface StrandAdmitAttempt {
	/** What the peer answered; `'unreachable'` folds every failure, as before. */
	outcome: StrandAdmitOutcome;
	/** The connection the attempt ran over, or undefined when the dial never produced one. */
	connectionId: string | undefined;
}
```

To get that id, `sendAdmitRequest` opens the connection itself instead of letting `dialProtocol` do it:

```ts
const connection = await node.dial(target, { signal });
onConnection(connection.id);
const rawStream = await connection.newStream(protocolId, { runOnLimitedConnection: true, signal });
```

This is exactly what `dialProtocol` already does internally — libp2p's `dialProtocol` is `connectionManager.openConnection(peer, options)` followed by `connection.newStream(protocols, options)`, and nothing in the dial path reads `runOnLimitedConnection` (only `isDialable` and `Connection.newStream` do), so moving that option onto the `newStream` call alone is behaviour-preserving. `strand-wake-protocol.ts` and `member-redemption.ts` already have this shape. Do **not** copy `strand-formation-protocol.ts`'s `withoutWebrtcAddrs` filtering — that is specific to formation's address ordering and would change which addresses an admission dial tries.

`onConnection` is a setter `presentAdmissionProof` passes down, so a failure *after* the connection opened still reports which connection it was on:

```ts
let connectionId: string | undefined;
try {
	const outcome = await withDeadline(timeoutMs, label, (signal) =>
		sendAdmitRequest(node, target, protocolId, proof, timeoutMs, signal, (id) => { connectionId = id; }));
	return { outcome, connectionId };
} catch (error) {
	log(...);
	return { outcome: 'unreachable', connectionId };
}
```

`presentToTarget` records it against the peer after every attempt, whatever the answer:

```ts
const attempt = await presentAdmissionProof(this.deps.node, target.dial, proof, { linkRoundTripMs: ... });
this.presentedOver.set(target.peerId, attempt.connectionId);
```

An attempt that opened no connection records `undefined`, so any later connection to that peer is new — the ladder's behaviour today, kept.

## Claiming a peer, and why the checks move onto the tail

`claim` admits a peer whose recorded connection differs from the one in hand, rather than refusing every peer already recorded:

```ts
private claim(peerId: string, connectionId: string | undefined): boolean {
	if (this.deps.excluded?.has(peerId)) return true;
	// `has` as well as `get`: a sweep's own pass has no connection in hand and claims with
	// undefined, which is how two targets naming one peer still share one presentation.
	if (this.presentedOver.has(peerId) && this.presentedOver.get(peerId) === connectionId) return true;
	this.presentedOver.set(peerId, connectionId);
	return false;
}
```

`presentTo` (the sweep's path) calls `this.claim(target.peerId, undefined)`; the reservation is overwritten by `presentToTarget` with the connection the attempt ran over.

`restartLadderOnReconnect` reads the same record instead of the ladder: return false when the peer has no ladder, or when `presentedOver.get(peerId) === connectionId`. A peer that has a ladder always has a record, because a sweep clears both in the same breath and every path to a ladder goes through `presentToTarget`, which writes one.

**`presentToPeer`'s checks move inside its `enqueue` closure.** They read `presentedOver`, which an attempt in flight is about to write, and a sweep's own dial of a bootstrap machine makes libp2p identify the connection it just opened. A check that ran in the event handler would read that identify as a second, new connection and present again — doubling every sweep's presentations to every seed machine, which is the normal case for a joiner. Putting the checks on the presentation tail makes every read and write of `presentedOver` and `ladders` happen on one serialized chain, so the identify observes the record the settled attempt wrote. The closure re-checks `this.stopped`, since it now runs later than the event. It calls `presentToTarget` directly, having already claimed:

```ts
private presentToPeer(result: IdentifyResult): void {
	const peerId = result.peerId.toString();
	const connectionId = result.connection.id;
	if (this.stopped || this.deps.excluded?.has(peerId)) return;
	this.enqueue(async () => {
		if (this.stopped) return;
		if (this.restartLadderOnReconnect(peerId, connectionId)) return;
		if (this.claim(peerId, connectionId)) return;
		const proofs = this.mintProofs();
		if (proofs.length > 0) await this.presentToTarget({ peerId, dial: result.peerId }, proofs);
	});
}
```

## The tradeoff that survives, and where it is recorded

Carrying the real connection id narrows the multi-connection case but does not close it: a peer holding two connections at once, identified on the one the attempt did *not* run over, still reads as new. The `NOTE:` at `currentConnectionId` is therefore **rewritten at `claim`**, not deleted with the method it sits on. Its new substance: a peer holding several connections at once is presented to once per connection an identify arrives on, and ping-pongs if pushes alternate between two; accepted, because each costs one ~1 KiB request→response and a strand peer normally holds one connection, while tracking every connection open to a peer would mean a set per peer and a `connection:close` listener for a case that does not arise. If it ever shows up as retry traffic, do that.

## Documentation

`docs/strands/admission.md` says a proof "stands for 30 minutes on the machine that took it" and never says what happens when that machine loses it. Two additions:

- **"Who the strand's machines will talk to"**, under the *An admission proof* bullet: a labelled sub-paragraph beside the existing *The two keys that can sign one.*, saying the grant lives only in the memory of the machine that took it, so that machine's restart drops it — and that the drop is noticed, because the connection ends with the process and the proof is offered again over the connection that replaces it, inside the restarted machine's own launch window.
- **"Limits and accepted tradeoffs"**: one item for the residual — a grant is in memory only, so a serving machine's restart costs the presenting machine one re-presentation; a presenting machine that cannot re-establish a connection waits out its sweep, up to fifteen minutes, before offering the proof again.

Keep both inside the doc gate's budgets (list item 120 words; the document is at 1,636 of 6,000 by `wc -w`).

## Edge cases & interactions

- **Two sweep targets naming one peer** — a bootstrap address and an open connection, the normal case for a joiner's seed machine. One presentation per sweep must still hold. Verified by the existing `presents once per peer however many targets name it` test, whose bootstrap target already overlaps `getConnections`.
- **The identify fired by the presenter's own dial.** Covered by running the identify path on the tail, above. Verified by a test that fires an identify while the sweep's attempt is still in flight.
- **An identify-push on the connection presented over** must present nothing, while a different connection presents again. The whole point of the change, and tested.
- **A dial that opened no connection** records `undefined`, making any later connection new. Verified by inspection: the recording site in `presentToTarget` is unconditional and `connectionId` stays undefined when the dial throws before `onConnection` runs.
- **Several proofs for one peer.** `presentToTarget` loops over `mintProofs()`; each attempt overwrites the record, so the last attempt's connection stands. Verified by inspection.
- **A ladder never outlives its record.** `sweep` clears `presentedOver` and `ladders` together, which is what lets `restartLadderOnReconnect` compare only when a ladder exists. Verified by inspection at `sweep`.
- **`stop()` between an identify and its closure** — the closure's `this.stopped` re-check. Verified by the existing ladder test's `presenter.stop(); expect(scheduler.armed()).toBe(0)`.
- **An excluded peer** (this strand's relays) is still refused in both the event handler and `claim`. Unchanged.
- **A peer mid-ladder reconnecting** now compares against `presentedOver`. Covered by the existing `doubles the rung … restarts it only on a NEW connection` test, which must become `await`-based now that the comparison runs on the tail rather than synchronously in the event handler.
- **Nothing outside this file reads the changed shapes.** `strand-instance-manager.ts` constructs the presenter and never calls `presentAdmissionProof`; `index.ts` re-exports it and needs `type StrandAdmitAttempt` added. No doc or README states the return type.

## Tests

`packages/cadre-core/test/strand-admission-protocol.spec.ts` — every node stub in it fakes `dialProtocol` and must instead fake `dial`, returning `{ id: 'conn-1', newStream: async () => clientStream }`. Two new cases, both in the presenter describes:

- **A machine that granted and then restarted is presented to again.** The reproduction. A peer grants on the launch sweep (so it holds no ladder), then `peer:identify` arrives on a different connection id: the presenter presents again. An identify on the connection it was presented over presents nothing. Both halves in one test — they are the two sides of one comparison.
- **An identify that lands mid-attempt adds no presentation.** Gate the stub's `newStream` on a deferred promise, fire `peer:identify` for the connection the dial opened while the attempt is parked, release, and assert one dial, not two. This pins the tail ordering, whose breakage is silent and costs a doubled presentation per seed machine per sweep.

Change the first test's `expect(outcome).toBe('granted')` to read `attempt.outcome`. No new test for the `undefined`-connection or several-proofs paths — inspection covers them, per the list above.

# TODO

## Phase 1 — carry the connection out of the attempt

- Add `StrandAdmitAttempt` and change `presentAdmissionProof` to return it, threading an `onConnection` setter into `sendAdmitRequest`.
- Swap `sendAdmitRequest`'s `node.dialProtocol` for `node.dial` + `connection.newStream`, keeping `runOnLimitedConnection: true` on the `newStream` call and its comment about why.
- Export `type StrandAdmitAttempt` from `packages/cadre-core/src/index.ts`.

## Phase 2 — one record on the presenter

- Replace `presentedTo` with `presentedOver`; update `presentedCount` and `sweep`.
- Give `claim` its `connectionId` parameter and the new rule; carry the rewritten multi-connection `NOTE:` to it.
- Record `attempt.connectionId` in `presentToTarget` after every attempt; add the connection to that site's log line.
- Point `restartLadderOnReconnect` at `presentedOver`; drop `AdmitLadder.connectionId`, `armRung`'s `connectionId` parameter, and `currentConnectionId`.
- Move `presentToPeer`'s ladder and claim checks inside its `enqueue` closure, calling `presentToTarget` directly, and say in its doc comment why they run on the tail.
- Refresh the class doc's "The retry ladder" wording where it describes what tells a reconnect from a push.

## Phase 3 — tests and docs

- Convert every node stub in `strand-admission-protocol.spec.ts` from `dialProtocol` to `dial` + `newStream`; make the ladder test's identify assertions `await vi.waitFor`-based.
- Add the two new cases above.
- Add the admission-proof sub-paragraph and the limits item to `docs/strands/admission.md`.
- `yarn workspace @serfab/cadre-core test` and `yarn lint` (which runs `yarn check:docs`) in the foreground, unredirected.
