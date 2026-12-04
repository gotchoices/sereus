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

## The same latch for a PARTIAL read — observed, and release-blocking

`implement/a-woken-closed-strand-machine-refuses-on-evidence-it-does-not-have` is this defect's sibling at the same site, with the read returning *some* member keys rather than none: a strand woken from hibernation takes its snapshot 90 ms later, sees its own member key and binding and not the sibling's, latches `ready` on that, and then refuses the sibling — whose blocks are the only thing that would raise the change that refreshes the snapshot. Verified on `joiner-first-commit-over-slow-relay.integration.ts`.

So the guard this ticket proposes — "no member keys means a failed read" — would not catch that one, because one member key was there. Whichever lands first, the two have to agree on the same question from opposite ends: this ticket says which reads may be *accepted*, that one says what re-opens the question once one has been. Its own first arm (refresh after a refusal) is the recovery path this ticket's guard also needs, since a read kept as "not ready" still has to be retried by something.
