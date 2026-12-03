----
description: When a machine of an invitation-only shared workspace restarts, it forgets that it had let a joiner in — and the joiner is shut out again for up to fifteen minutes, because the joiner's own machine believes it has already introduced itself to that machine and does not do it again. Record an introduction against the connection it was made over, not against the machine, so any reconnection prompts a fresh one.
architecture: docs/strands/membership.md#who-the-strands-machines-will-talk-to
files: packages/cadre-core/src/strand-admission-protocol.ts (`StrandAdmissionPresenter.presentedTo`, `claim`, `presentToPeer`, `restartLadderOnReconnect`, `currentConnectionId`, `AdmitLadder.connectionId`), docs/strands/membership.md
repro: static
severity: wrong-result
likelihood: unusual
tradeoffs: The hole needs a serving machine to restart inside the few minutes between a join being accepted and the joiner's durable record replicating, and the next sweep heals it, so a maintainer may judge fifteen minutes of a stalled join rare enough to leave alone rather than rework the one record the presenter keeps.
----

# What a presentation is recorded against

`StrandAdmissionPresenter` keeps one record of who it has presented its admission proof to in the current sweep: a set of peer ids (`presentedTo`). A peer id is the wrong key. What a presented proof actually buys is a grant held in the memory of the machine that took it, for that machine's current process — so the fact worth remembering is not "this peer has been presented to" but "this proof was presented over this connection, and the machine on the far end of it still holds the grant".

Keeping only the peer id loses that, and the loss has two visible consequences at the same site.

**A machine that granted and then restarted is not presented to again.** It loses its grants when its process ends. The connection to it drops with it, the joiner's redial loop re-establishes one, and `peer:identify` fires — but on the presenting side the peer is in `presentedTo` and holds no retry ladder (the grant cleared it), so `presentToPeer` returns and nothing is presented. The restarted machine serves everyone during its own launch window, then reads its membership rows, finds no record of the joiner, and refuses it. The joiner's reads and commits on the strand's database protocols fail from then until the next sweep — up to half the grant lifetime, the same fifteen-minute stall `closed-strand-admission-proof-retried-on-a-short-ladder` removed for every other way a presentation can fail to place. Found by reading the code during that ticket's review, not observed in a run; what would confirm it is a scenario that restarts the one serving machine after it grants and before the joiner's binding replicates there.

**The connection is already being tracked, twice and partially.** The retry ladder added a `connectionId` of its own so that a reconnect can be told from an identify-push, and it is populated by looking up the peer's first open connection after the attempt rather than by the connection the attempt ran over — which is wrong for a peer holding several, as the `NOTE:` at `currentConnectionId` records. So the presenter now holds two overlapping records of the same thing, one of them keyed in a way that cannot answer the question and one of them imprecise.

## The shape of the fix

One record, keyed by peer id, holding the connection the presentation was made over:

```ts
/** Peers presented to in the current sweep, each against the connection it was presented over. */
private readonly presentedOver = new Map<string, string | undefined>();
```

- `claim` admits a peer whose recorded connection id differs from the one now in hand, rather than refusing every peer already in the set. A peer whose connection is unchanged is still presented to at most once per sweep, which is the property `presentedTo` exists for.
- `AdmitLadder.connectionId` goes away: the reconnect test reads the one record.
- The id must be the connection the attempt actually ran over, carried out of `presentAdmissionProof` rather than looked up afterwards — the fix the `NOTE:` at `currentConnectionId` already names. Without it, a peer holding several connections re-presents on every identify-push under the new rule, which is a worse trade than the one that `NOTE:` accepts today.
- An attempt that opened no connection at all (a dial that failed) records `undefined`, and any later connection to that peer is therefore new. That is already the ladder's behaviour and should stay.

## What it must get right

- **A sweep still bounds itself.** The whole point of the existing set is that one sweep presents to a peer once; a per-connection key must not turn a peer that pushes identify repeatedly on one connection into a presentation per push.
- **An identify-push is not a reconnect.** libp2p dispatches `peer:identify` both on a new connection and on every push over an existing one (`IdentifyResult.connection` names which). The whole value of this change is telling those apart, and it is worth a test that drives both, beside the one the ladder's reconnect reset already has.
- **Say what the limit is now.** `docs/strands/membership.md` → "Limits and accepted tradeoffs" says a proof "stands for 30 minutes on the machine that took it". It does not say that the machine losing it is not noticed. Whichever way this lands, that section should state what a restart of the serving machine costs.
