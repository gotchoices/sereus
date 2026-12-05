description: A machine of a private shared workspace decides who it will talk to by reading the workspace's own list of members. If that read comes back completely empty — which can only mean it could not see the list, not that the workspace has no members — the machine treats the emptiness as fact and refuses everyone until it is restarted.
architecture: docs/strands/admission.md#who-the-strands-machines-will-talk-to
files: packages/cadre-core/src/strand-revocation-enforcer.ts
repro: static
severity: wrong-result
likelihood: unusual
tradeoffs: The guard adds a shape test to the one place the snapshot is accepted, and it keeps a machine in the admit-everyone launch window longer than it is today whenever a read legitimately returns nothing — so a wrong call in the other direction widens the window the allowlist exists to close.
----

# An empty membership read should not end the launch window

`StrandRevocationEnforcer`'s module doc states the rule this ticket is about, in its own words: *"an empty claim set means 'no evidence', not 'nobody belongs'; that carve-out is the `ready` flag"*. The flag is what makes a machine admit every peer until it has actually read its own membership rows, which is correct and deliberate.

`doRefresh` latches that flag on **any** read that does not throw, including one that returns no member keys at all:

```ts
const rows = await this.deps.readRows();
const { admitted, revoked } = deriveAdmissionSets(rows);
this.admittedPeerIds = admitted;   // empty
this.snapshotReady = true;         // and the launch window is over
```

A closed strand always has at least one `Strand.Member` row — the founding party's — and the machine running this enforcer belongs to a party that is itself a member, so a read returning zero member keys cannot be a true picture of the strand. It is the same "no evidence" the flag exists to protect, arriving one step later. Once latched, the flag never clears, so for the rest of that runtime `isAdmitted` answers false for every peer: no sibling is served, an incoming admission proof cannot place (the proof is checked against the same empty key set, so it is refused rather than deferred), and the machine's own writes cannot reach a super-majority. The recovery is a restart.

`readStrandRevocationRows` is three whole-table scans. A scan over a table that exists but whose rows are not locally resident returning zero rows rather than raising is the shape that reaches this: the enforcer is started at the one seam where the strand's database first becomes readable, which is not the same moment as the membership rows having arrived.

## What the fix looks like

One guard at the one site that accepts a snapshot: a read with no member keys is treated as a failed read — keep the previous snapshot (which on a first read is the empty, not-`ready` one), schedule the follow-up `doRefresh` already schedules for a throw, and log it as what it is. Zero *bindings* with at least one member key must stay a valid snapshot: that is the ordinary state of a strand whose machines have not bound themselves yet, and the state the whole of `gotchoices/sereus#73` turned on (see `closed-strand-in-place-upgrade-from-before-the-allowlist`). The distinction is the point — member keys are the part that cannot legitimately be empty.

Worth deciding at the same time: whether "no member keys" should also be surfaced, as the refusal report already surfaces its own verdicts. A machine that cannot see its strand's membership at all is in a state an operator would want named rather than inferred.

## Relation to the launch-window ticket

`debt-strand-admission-snapshot-survives-a-restart` would have a machine start from the set it last derived instead of from nothing. That makes this finding worse rather than better: its stated rule is that the remembered set is *replaced*, not merged, by the first successful read, so an empty read would discard a good remembered set. Whichever lands first, the other has to agree with it about what counts as a successful read.

## The same latch for a PARTIAL read — and why re-reading is not the recovery

`a-woken-closed-strand-machine-refuses-on-evidence-it-does-not-have` (landed) is this defect's sibling at the same site, with the read returning *some* member keys rather than none: a strand woken from hibernation takes its snapshot before a catch-up has reached it, sees its own member key and binding and not the sibling's, latches `ready` on that, and then refuses the sibling. The guard this ticket proposes — "no member keys means a failed read" — would not catch it, because one member key was there.

What that ticket established, and this one has to build on: **a machine cannot re-read its way out of a stale snapshot when the rows it is missing are held only by the peer it is refusing.** A refused peer is also left out of this node's own cohorts (`StrandInstanceManager`'s `strandNetworkMember`), so every later read reaches the same holders and returns the same answer. That was observed directly — the refusal-prompted re-read that ticket added fires, succeeds, and returns the identical one-member snapshot; what cleared it was the refused machine presenting its admission proof.

Two consequences for the guard here. First, keeping a read as "not ready" is *safer* than this ticket's own framing suggests: a machine still inside its launch window admits everyone, so it can still read, where a machine that has latched on bad evidence may not be able to. Second, what retries a read this guard rejects is already in place — `doRefresh`'s failure path schedules `REVOCATION_REFRESH_RETRY_MS` — so the guard needs no new recovery mechanism, only to route an empty read down that path.
