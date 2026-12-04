description: When a machine asks to be let into a private shared workspace slightly before the record that makes the answer "yes" has reached the machine it is asking, it is told no and has to come back later. It should instead be made to wait a few seconds for that record and then be let in, so that small timing differences between machines stop showing up as slow joins.
architecture: docs/architecture.md#trust-and-admission
files: packages/cadre-core/src/strand-admission-protocol.ts (`StrandAdmissionService.handleStream` and `decide`, `StrandAdmissionJudge`, `DEFAULT_MAX_CONCURRENT_ADMITS`), packages/cadre-core/src/strand-revocation-enforcer.ts (`ready`, `refresh`, `placeAdmissionProof`, `doRefresh`), packages/cadre-core/src/strand-instance-manager.ts (around line 2292, where the admission service is constructed), packages/cadre-core/src/link-budget.ts (the new hold figure), docs/architecture.md (`#trust-and-admission`), docs/strands/admission.md, docs/cadre/control-security.md (`#provisional-admission` — the precedent, and where the per-stream exception is recorded), docs/network/deadlines.md, .release-notes.pending.md
difficulty: hard
----

**From the maintainer, on [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75).** #75 made every "not yet" refusal on the join path named and retryable. The direction now is one step further: a request that is only slightly early should be **sequenced in rather than rejected** — the answering machine waits for the record it is missing and then answers, and the asker is not the one that retries. This ticket establishes that principle and applies it at the first of its two sites, the closed-strand admission exchange. The formation responder is `a-redemption-that-arrives-before-its-record-is-held-not-refused`, which depends on the principle and the figure this ticket writes down.

# The principle

A machine that would refuse a request because a record it needs **has not arrived yet** holds the request open for a short, bounded time instead. It answers as soon as the record arrives, or refuses exactly as it does today once the bound expires.

- **"No" is unchanged, and is still immediate.** A proof that names another peer, another strand, or a key that is in the deny set is answered at once.
- **Only "not yet" is held.** No membership read has succeeded here; the key the proof names is absent from a snapshot that has been read.
- **The bound comes from what the asker budgeted for the answer.** A hold that outlives the asker's patience is a timeout on the asker's side, which is worse than today's named refusal.
- **What ends a hold early is the event that makes the answer "yes"** — here, a membership snapshot refresh — never a timer that re-reads.
- **Held requests are capped**, because some of them are unauthenticated: a proof naming a key this machine cannot place is indistinguishable from a guess. Over the cap, the answer is today's immediate one.
- **A hold must teach a guesser nothing.** A proof held to the bound and then refused looks the same, and takes the same time, as one held for a record that never came.

## Where this principle already holds, and where it deliberately does not

The control network got here first, and this ticket is a generalization of it rather than a new idea. A peer that a control node cannot place is admitted **provisionally**: its connection is kept and the question is asked again at a deadline, one relayed-request budget later ([Provisional admission](../../docs/cadre/control-security.md#provisional-admission)). A sibling whose membership row arrives inside that window keeps its connection; a stranger's is closed. That is this principle at the connection layer, and the surveyed control-network paths — the connection gate, the seed and claim path, and cadre-invitation redemption — all already behave this way. **No change is wanted on the control network.**

One control-network refusal is deliberately *not* held, and this ticket is where that is written down: the **per-stream protocol guard** refuses a members-only stream from a peer it cannot place, immediately, rather than waiting. Three reasons, which belong in `docs/cadre/control-security.md` → "Limits and accepted tradeoffs" as an accepted tradeoff with a revisit condition:

- the guard is a synchronous fail-closed predicate by contract — it is consulted inside libp2p's stream path, where a wait against the database deadlocks;
- the asker is Optimystic's own transactor and FRET's ring maintenance, which already retry on their own schedules, not a person waiting on a join;
- the connection carrying those streams is itself on the provisional deadline, so a stream held longer than that deadline would outlive the connection under it.

Revisit if a sibling's first write after enrollment is ever seen failing for want of approvals in a way the provisional window does not already cover.

# What changes here

The closed-strand admission exchange (`/sereus/strand-admit/1.0.0`) is how a machine with no binding in the strand's own membership rows gets served: it signs a short statement naming the strand and its own peer id, offers it to each machine it meets, and the receiver places it against its membership snapshot ([Who the strand's machines will talk to](../../docs/strands/admission.md#who-the-strands-machines-will-talk-to)).

Two of the receiver's three answers are "not yet" and both become holds.

| Answer today | Why it is "not yet" | What ends the hold |
| --- | --- | --- |
| `unavailable`, before the first successful membership read | The key sets are empty, so no proof can place; the machine holds no evidence about anyone | The first successful refresh (`StrandRevocationEnforcer.ready` turning true) |
| `refused`, for a proof that verifies and cannot be placed | The joiner's `Strand.Invite` row, or its party's `Strand.Member` row, has not replicated to this machine yet | A refresh whose new key sets place the proof |

The third answer, `refused` for a proof that names another peer or another strand, is a real "no" and stays immediate.

## Holding every unplaceable proof, not only the ones that will place

A machine cannot tell "this key may arrive" from "this key will never place": both are an absent key, and the second needs knowledge the machine does not hold. Three reasons to hold both the same way rather than try to separate them:

- the snapshot exposes nothing that distinguishes them, and inventing a distinction would mean guessing on negative evidence;
- a uniform hold is also what satisfies the no-information rule above — a proof for a key that will never place and one for a key in flight must be answered identically;
- the cost is bounded twice over, by the hold cap and by the hold's own length.

The one case where the hold is plainly wasted is a party that has been removed from the strand: its machines offer proofs every remaining machine turns down for good, and each of their retry rungs now costs the hold as well. **Measured consequence:** the asker's ladder reaches its cap on the seventh refusal, about a minute in; with a hold of 7,000 ms on each of seven refusals that becomes about a minute and fifty seconds, so [`strand:admission-stalled`](../../docs/api.md#closed-strand-membership) is reported about 50 seconds later than it is today. That is still well inside the six minutes a joiner's first sync gate allows, and the report's meaning is unchanged. Record it in `docs/strands/admission.md` → "Limits and accepted tradeoffs".

## How long a hold lasts

Add one figure to `packages/cadre-core/src/link-budget.ts`, used by this ticket and by the formation ticket, so there is one definition of "how long a machine waits for a record that is already on its way":

> **`recordArrivalHoldMs(linkRoundTripMs)` = `CIRCUIT_REQUEST_ROUND_TRIPS * L`**, two round trips at the declared link, 7,000 ms at the default declaration. The hold waits for a record another machine of the same party has already committed to cross this link once and land here, and one request and its answer on an open connection is the unit for one crossing. It is the same arithmetic as `cohortReadDeadlineMs`, named separately because what it bounds is a record arriving and not a peer answering a read, and the two should be free to move apart.

Why this and not longer: the measured cases (#72, the scenario behind PR #74) had the record arriving seconds after the refusal, and the asker's own retry ladder starts at one second, so a hold only has to cover the first few pointless round trips. Why this and not shorter: a shorter hold would not contain one crossing of the supported link.

**The asker's side needs no change, and the hold fits inside its budget.** `presentAdmissionProof` gives one attempt `relayedRequestBudgetMs` — 28,500 ms at the default — covering the dial and the exchange, and the receiver's clock starts only once the stream is open. A receiver that holds for two round trips therefore stays inside any correctly declared asker's budget with the whole relayed-dial allowance to spare.

Two asker-side facts to confirm by inspection rather than change, and to state in the handoff:

- **No retry stacks on a held request.** Within a sweep the presenter presents to its peers in parallel (`presentTo` uses `Promise.all`), sweeps are serialized on one chain against each other, the sweep interval is fifteen minutes, and a retry rung is armed only after an outcome. So a hold delays one sweep by at most the hold, and never produces a second presentation to a peer that is still holding the first.
- **A hold can turn a `refused` into an `unreachable`** when the dial spent nearly the whole asker budget before the stream opened. Both outcomes arm the same ladder rung, so the asker behaves identically; only the `outcome` field of a stall report differs. Name it in the handoff; it needs no code.

## Rejected: letting the asker state its remaining budget in the request

The asker knows how much of its budget the dial left, and could put it on the wire so the receiver could hold for longer when the connection was already open. Rejected: it adds an attacker-influenced field to a protocol that answers peers nothing has placed, and therefore a clamp against the receiver's own derivation, to buy a hold longer than the first rung of the asker's ladder already covers. If holds are ever seen expiring on a connection that was already open, this is the change to make.

# The mechanism

Add two members to `StrandAdmissionJudge`, both of which `StrandRevocationEnforcer` already satisfies or nearly does:

```ts
export interface StrandAdmissionJudge {
  readonly ready: boolean;
  placeAdmissionProof(proof: StrandAdmissionProof, strandId: string): StrandAdmissionProofKind | false;
  /** Refresh the snapshot now; resolves once that read has settled. Never rejects. */
  refresh(): Promise<void>;
  /** Called after each refresh settles, whatever it found. Returns an unsubscribe. */
  onSnapshotRefreshed(listener: () => void): () => void;
}
```

`refresh()` exists on the enforcer already, with exactly the contract the hold needs ("each explicit call gets a read that STARTS after the call"). `onSnapshotRefreshed` is new and is one listener set fired at the end of `doRefresh`, success or failure.

The handler then, for a proof that reaches `unavailable` or an unplaceable `refused`:

- **subscribe first, then judge.** Subscribing before the re-judge is what closes the window in which the record lands between the check and the hold.
- **ask for one refresh.** This covers the case where the record is already in this machine's storage but the snapshot predates it. It is the one place an unauthenticated peer can make this machine read, so note that `refresh()` is serialized and single-flight: concurrent holds collapse into at most two reads, and the hold cap bounds how many can ask.
- **re-judge on each refresh that settles**, and answer the moment the verdict is decided. Re-judge the whole ladder, not just the placement, so a refresh that put this peer in the deny set refuses rather than grants.
- **answer today's status at the bound** — `unavailable` if the snapshot still is not ready, `refused` if the proof still does not place.
- **release the hold** on the node's `shutdown()`, and when the asker's stream goes away.

The hold cap is separate from and no larger than the existing stream cap (`DEFAULT_MAX_CONCURRENT_ADMITS`, 32): a held stream is a stream, so the stream cap already bounds the total, and a separate counter is what keeps a flood of unplaceable proofs from filling the whole stream pool with holds while proofs that can be answered at once still need slots. Over the hold cap, answer immediately with today's status; that is the only timing a peer can observe that the hold introduces, and it says something about this node's load rather than about any token.

## Edge cases & interactions

| Case | How it is handled | How it is verified |
| --- | --- | --- |
| **A hold races a revocation.** A refresh lands that puts the proving peer in the deny set. | The re-judge runs the whole `decide` ladder against the new snapshot, so a deny-set peer is refused. A grant for a revoked peer would be inert anyway — `isAdmitted` checks the deny set first — but the hold must not record one. | By inspection: the re-judge calls `decide`'s own path, not `placeAdmissionProof` alone. |
| **The asker drops the stream while held.** | The hold ends and the slot is released; the reply attempt on a dead stream throws into the existing `catch`, which resets the stream. The `finally` that decrements `activeStreams` already covers the stream cap; the hold counter needs the same treatment. | By inspection. The slot accounting is the thing to get right, and it is a `finally`. |
| **The cap under a flood.** More unplaceable proofs arrive than the hold cap allows. | Over the cap, answer today's status with no hold and no subscription. | One test: over the cap the answer is immediate and is today's status. This pins a named piece of the specification on a branch. |
| **The node stops with requests held.** `releaseRuntime` calls `shutdown()`, which unregisters the handler and the enforcer's `stop()` drops its watch. | `shutdown()` must end every hold so nothing awaits a refresh that will never come, and so teardown does not stall. | By inspection, plus the assertion that `shutdown()` leaves no live hold. |
| **The record arrives between the check and the hold.** | Subscribe before re-judging. | By inspection, stated in a source comment at the site. |
| **The enforcer's refresh fails while a hold waits.** A failed read keeps the previous snapshot. | `onSnapshotRefreshed` fires on failure too, so the hold re-judges against the unchanged snapshot, finds nothing, and waits out its bound. It must not treat a failed refresh as a decision. | By inspection. |
| **A strand whose membership rows never arrive** (a storage replica, a machine holding no membership key). | Every presentation pays the hold and then gets today's answer. Bounded by the hold and reported by the asker's stall event, as today. | By inspection; stated in the doc's accepted tradeoffs. |
| **The asker's own deadline.** | Two round trips is inside `relayedRequestBudgetMs` with the whole relayed-dial allowance to spare. | One row in `docs/network/deadlines.md` and the reasoning on the new constant. |

## Tests

Three, and no more. The default is no new test; these earn their place by pinning named behaviour on real branches.

- **A proof that cannot place is held and granted once a refresh places it.** The behaviour this ticket exists for, at the handler's unit level against a stub judge whose key sets change between refreshes. `strand-admission-protocol.spec.ts` (or wherever `decide` is already unit-tested) already drives a two-member stub, so this is one more case there.
- **A proof arriving before the first membership read is held, and answered `granted` once `ready` turns true.** The second "not yet" arm, same file, same stub.
- **Over the hold cap the answer is immediate and is today's status.** One branch, one assertion.

Do **not** add: a test that the service is constructed with a hold cap (wiring), a test per existing refusal code (unchanged behaviour), or a scenario. The end-to-end proof is an arm on `debt-join-through-a-sibling-machine-unscenarioed`.

## Docs

- `docs/architecture.md` → "Trust and admission": state the principle in two or three sentences and say where each half of it lives — the connection gate's provisional admission, this exchange, and the formation responder. This is the principle's home; the subsystem docs carry the mechanisms.
- `docs/strands/admission.md` → "Who the strand's machines will talk to": the hold, what ends it, and the cap. Then in "Limits and accepted tradeoffs": the delayed stall report with its measured magnitude, the uniform hold for proofs that will never place, and the `refused`-becomes-`unreachable` corner.
- `docs/cadre/control-security.md` → "Limits and accepted tradeoffs": the per-stream guard's accepted tradeoff, with its three reasons and its revisit condition.
- `docs/network/deadlines.md` → "What cadre-core derives": one row for `recordArrivalHoldMs`.
- `.release-notes.pending.md`: a closed strand's machines now hold an early admission proof for up to two round trips instead of refusing it at once.

Keep each doc inside its budget (`yarn check:docs`): `admission.md` is at 2,069 words of 6,000 and `control-security.md` at 4,941, so both have room.

## TODO

**Phase 1 — the figure and the seam**

- Add `recordArrivalHoldMs` to `link-budget.ts`, with the reasoning above on the constant and the relationship to `cohortReadDeadlineMs` stated.
- Add `refresh()` and `onSnapshotRefreshed()` to `StrandAdmissionJudge`; implement `onSnapshotRefreshed` on `StrandRevocationEnforcer` as one listener set fired at the end of `doRefresh`, on success and on failure.

**Phase 2 — the hold**

- Add the hold to `StrandAdmissionService`: a hold counter and cap, subscribe-then-judge, one `refresh()`, re-judge on each settled refresh, answer today's status at the bound, release on `shutdown()` and on a dead stream.
- Wire the bound from `strand-instance-manager.ts` (`recordArrivalHoldMs(config.network?.linkRoundTripMs)`), beside where the service is already constructed.

**Phase 3 — proof and prose**

- The three tests above.
- The doc changes above, including the architecture principle and the per-stream accepted tradeoff.
- `yarn lint` and `yarn workspace @serfab/cadre-core test` in the foreground, with no redirection.
