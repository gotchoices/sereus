description: A machine of an invitation-only shared workspace used to forget, after a restart, that it had let a joiner in — and the joiner stayed shut out for up to fifteen minutes because its own machine believed it had already introduced itself. Each introduction is now remembered against the connection it was made over, so any reconnection prompts a fresh one.
architecture: docs/strands/admission.md#who-the-strands-machines-will-talk-to
files: packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/strand-admission-protocol.spec.ts, docs/strands/admission.md
----

Implemented from `tickets/implement/debt-admission-presenter-records-a-peer-not-a-connection.md`, which this replaces. Everything the ticket specified landed; the deviations are listed under *Where this differs from the implement ticket*.

## What changed

**One record on `StrandAdmissionPresenter`, keyed by peer and holding the connection.** `presentedTo: Set<string>` and `AdmitLadder.connectionId` are gone, replaced by `presentedOver: Map<string, string | undefined>` — the peer presented to, against the connection the presentation ran over. `presentedCount` reads its `size`, `sweep` clears it where it cleared the set, and `restartLadderOnReconnect` compares against it instead of against the ladder. `currentConnectionId` — which looked up the peer's *first* open connection after the attempt rather than the connection the attempt used — is deleted, and `armRung` lost its `connectionId` parameter.

**The recorded connection comes out of the attempt.** `presentAdmissionProof` now returns `StrandAdmitAttempt` (`{ outcome, connectionId }`) instead of a bare `StrandAdmitOutcome`; the type is exported from `packages/cadre-core/src/index.ts`. `sendAdmitRequest` opens the connection itself — `node.dial(target, { signal })`, then `connection.newStream(protocolId, { runOnLimitedConnection: true, signal })` — and reports the id through an `onConnection` setter the moment the connection exists, so a failure *after* it opened still names the right connection. `presentToTarget` records `attempt.connectionId` after every attempt, whatever it answered, and names it in its log line.

**`claim` takes the connection.** It admits a peer whose recorded connection differs from the one in hand, rather than refusing every peer already recorded. It tests `has` as well as `get` so a sweep's own pass — which claims with no connection in hand — still gives one peer one presentation when two targets name it.

**`presentToPeer`'s checks moved onto the presentation tail.** Both the ladder check and the claim now run inside the queued closure rather than in the `peer:identify` handler, and the closure calls `presentToTarget` directly, having already claimed. This is load-bearing, not tidying: the presenter's own dial makes libp2p identify the connection it just opened, and read in the event handler that identify sees a peer claimed with no connection yet and presents a second time. With both reads on the tail, every read and write of `presentedOver` and `ladders` happens on one serialized chain.

## Use cases to check

- **A serving machine restarts mid-join.** The joiner presented, was granted, and the machine then restarted: its grant went with its process, the joiner's redial loop establishes a new connection, `peer:identify` fires, and the joiner must present again inside the restarted machine's launch window — not wait out its sweep. This is the bug; before the change the joiner's reads and commits failed for up to fifteen minutes.
- **An identify-push on a connection already presented over must present nothing.** The other answer of the same comparison, and the reason a peer id alone ever looked sufficient. libp2p pushes identify when a peer's addresses or protocols change.
- **A joiner's seed machine, named twice.** A bootstrap address and an open connection for one peer still produce one presentation per sweep (the existing `presents once per peer however many targets name it` test; its bootstrap target overlaps `getConnections` deliberately).
- **The sweep's own dial and the identify it causes, racing.** One presentation, not two.
- **A peer mid-ladder.** A push leaves the rung where it is; a different connection restarts it at the bottom rung. The doubling is unaffected.
- **A dial that opened no connection** records `undefined`, so any later connection to that peer reads as new. Verified by inspection only — `presentToTarget`'s recording site is unconditional and `connectionId` stays `undefined` when the dial throws before `onConnection` runs.
- **Several proofs for one peer.** `presentToTarget` loops over `mintProofs()` and each attempt overwrites the record, so the last attempt's connection stands. Inspection only.
- **Excluded peers** (this strand's relays) are still refused in both the event handler and `claim`; unchanged.

## Tests

In `packages/cadre-core/test/strand-admission-protocol.spec.ts`. Every node stub in the file moved from faking `dialProtocol` to faking `dial`, through one new helper, `admitConnection(service, prover, id, gate?)`, that returns a stub connection whose `newStream` runs the whole exchange in process over a loopback pair. Two helpers beside it: `identifyOn` fires `peer:identify`, and `flushTail` gives the presentation tail its turn so "presented nothing" is assertable now that the checks run there.

Two cases added, both in the presenter describes:

- **`presents again to a machine that granted and then restarted, and not on the connection it used`** — the reproduction, with both halves of the comparison in one test because they are its two answers. A peer grants on the launch sweep (so it holds no ladder, and only the record can decide), an identify on the connection presented over adds no dial, and an identify on a new connection does. Mutation-checked: reverting `claim` to the old peer-id-only rule fails this test alone.
- **`adds no presentation for the identify its own dial causes, mid-attempt`** — pins the tail ordering, whose breakage is silent and costs a doubled presentation per seed machine per sweep. The stub's `newStream` parks on a deferred promise, the identify for the connection the dial just opened fires while the attempt is held there, and the assertion is one dial. Mutation-checked: moving the two checks back into the event handler fails this test alone.

One assertion strengthened: the round-trip test now asserts the whole `StrandAdmitAttempt` (`{ outcome: 'granted', connectionId: 'conn-1' }`) rather than the outcome alone, which is what pins that the connection comes out of the attempt rather than from a lookup. The ladder test's identify assertions became `flushTail`/`vi.waitFor`-based, since the comparison no longer runs synchronously in the handler.

No test was added for the no-connection or several-proofs paths — inspection covers both, as the implement ticket reasoned, and neither has branching of its own.

## Where this differs from the implement ticket

**The dial split is not quite behaviour-preserving, and the ticket's reasoning for why it is was incomplete.** The ticket argued that nothing in the dial path reads `runOnLimitedConnection` (only `isDialable` and `Connection.newStream` do). That part checks out in the installed libp2p 3.3.11: `dialProtocol` is `connectionManager.openStream`, which is `openConnection(peer, options)` then `connection.newStream(protocol, options)`, and the only dial-path reader of the option is `isDialable`, which `openConnection` never calls. But `Libp2p.dial` additionally stamps `priority: 75` — the priority it gives every userland dial — where `dialProtocol` left the connection manager's default of 50. The dial queue uses priority only to order its pending dials, with no eviction, so the effect is that a saturated queue starts an admission dial sooner than it used to. Kept, with a comment at the site saying so: ordering a joiner's proof ahead of ordinary dials is the right way round, and asking for the old priority would mean hardcoding a libp2p internal. **Worth a second opinion** — it is a deliberate, small behaviour change that the ticket did not anticipate.

**One tripwire the ticket did not name,** recorded as a `NOTE:` at `restartLadderOnReconnect`. A restart-on-reconnect arms a rung but records nothing, so each identify-push arriving on the new connection before that rung comes due restarts it again — a peer pushing identify oftener than once a second would defer its own retry. The old code did not have this, because `armRung` stamped the connection onto the ladder. Accepted as written: libp2p pushes identify on an address or protocol change rather than on a timer, and what is deferred is a one-second rung. The remedy if it ever shows up is to track the connection a restart was armed on alongside the rung.

Everything else is as specified, including the multi-connection `NOTE:` carried from `currentConnectionId` to `claim` (a peer holding several connections at once is presented to once per connection an identify arrives on, and ping-pongs if pushes alternate).

## Known gaps

- **No end-to-end scenario.** Every case above is unit-level, against a stubbed `node.dial` and a real `StrandAdmissionService` over a loopback stream pair. The actual failure — a serving machine restarting during a joiner's first sync, over a relay — is not exercised anywhere in `integration-tests`, and was not before this change either. Whether that is worth a scenario is a judgement for the review; the existing closed-strand join scenarios do not restart a serving machine mid-join.
- **The two inspection-only paths above** (a dial that opened no connection; several proofs for one peer) are reasoned, not asserted.
- **`flushTail` proves absence by waiting one macrotask.** That is sound for the closures it waits on — they await nothing before deciding — but it is a timing argument, not a barrier, and would need revisiting if the identify path ever awaits something before its checks.

## Documentation

`docs/strands/admission.md` — two additions, both inside the doc gate's budgets (the document is at 1,758 words of 6,000):

- *Who the strand's machines will talk to*, under the **An admission proof** bullet: a labelled sub-paragraph, *What the accepting machine's restart does to it*, beside the existing *The two keys that can sign one.* — the grant is held in that machine's memory alone, so restarting it drops the grant, and the drop is noticed rather than waited out because the connection ends with the process and the proof is offered again over its replacement.
- *Limits and accepted tradeoffs*: one item for the residual — a grant is in memory only, so a serving machine's restart costs the offering machine one further offer, and an offering machine that cannot re-establish a connection at all waits out its repeat interval, up to fifteen minutes.

The presenter's class doc gained a `## What a presentation is recorded against` section stating what the record is keyed on and why, and its "The retry ladder" bullet now names `presentedOver` as what tells a reconnect from a push. The module doc's "The shape of the exchange" no longer says the client uses `dialProtocol`.

## Validation

- `yarn workspace @serfab/cadre-core test` — 204 files, 2,770 passed, 1 skipped (the suite's pre-existing skip).
- `yarn lint` (ESLint, then `yarn check:docs`) — clean; 73 Markdown files OK.
- `yarn workspace @serfab/cadre-core typecheck` and `build` — clean.

No pre-existing failures surfaced, so no `tickets/.pre-existing-error.md` was written.
