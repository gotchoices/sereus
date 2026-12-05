description: A machine joining a shared workspace through a relay used to hand its networking layer an address that cannot work, which was tried first and took 23 seconds to give up while everything else waited behind it. Those addresses are now left out, and the join finishes in about a quarter of a second instead of timing out.
architecture: docs/network/relay.md#direct-connections-over-webrtc
files: packages/cadre-core/src/peer-dial.ts, packages/cadre-core/src/peer-addr-book.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/strand-formation-protocol.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/test/peer-addr-book.spec.ts, packages/integration-tests/src/scenarios/webrtc-ice-failure-falls-back-to-relay.integration.ts, docs/network/relay.md
----

Implemented at the shape the `implement/` ticket specified. The regression it was filed for now passes: `webrtc-ice-failure-falls-back-to-relay.integration.ts` is green in both arms.

## What the change is

One rule — "an address that needs a WebRTC session after the relay hop must not be in a list libp2p will sort, unless it is all a machine has" — now lives in two shaped functions, and three sites ask it.

- `peer-dial.ts` → `withoutWebrtcAddrs(addrs, label)`, exported. Lifted out of `strand-formation-protocol.ts`, where it was private, keeping its reasoning and gaining the fact this ticket established: libp2p's dial queue keys its jobs by peer id and joins any later dial of that machine to a queued job, so a list **nothing waits on** must be filtered too. Takes one machine's addresses.
- `peer-addr-book.ts` → `withoutWebrtcAddrsPerPeer(addrs, label)`, new. The same rule over a flat, peer-agnostic string list, asked per machine so a machine reachable over WebRTC alone keeps its addresses. It lives in that module because deciding which entries belong to the same machine needs that module's attribution. The classification itself (`addrKind`) is still the one in `peer-dial.ts`; nothing is re-derived.

Callers:

| Site | Filter | Why there |
| --- | --- | --- |
| `cadre-node.ts` → `resolveCohortSeed` | per peer | The seed as assembled, so all four of `strand-instance-manager.ts`'s consumers get it from one place |
| `cadre-node.ts` → `mergeStrandPeerAddrs` | per peer group | The peer store is what every dial by bare peer id below cadre-core reads |
| `strand-admission-protocol.ts` → `bootstrapTargets` | per group | The joiner's proof dial, which it waits on |
| `strand-formation-protocol.ts` → `dialFormationChannel` | one peer | Unchanged behaviour; now calls the shared function |

## The two judgement calls the ticket asked to be recorded

**Where in the seed's path.** At the seed's assembly (`resolveCohortSeed`), not at the narrow `createLibp2pNode` call the ticket's probe measured. Nothing downstream wants the WebRTC address: the background upgrade reads it from identify (`webrtc-upgrade.ts`), the redial loop tries WebRTC last anyway, and the removed-machine watch wants only peer ids. One site therefore covers `bootstrapNodes`, FRET's redial seed, the removed-machine watch, the admission presenter's input, and the address-book merge on both the launch and the resume path. `StartStrandConfig.bootstrapNodes` and `ResumeStrandOverrides.bootstrapNodes` now state the expectation, since the manager's correctness depends on its caller having filtered.

**A WebRTC-only machine stays dialable.** Kept, and made per MACHINE rather than per list — which is the one thing that is genuinely new logic here. A list-wide keep-if-empty rule applied to a multi-machine seed would drop a WebRTC-only machine entirely whenever any other machine had a relayed address.

**`mergeStrandPeerAddrs` was fixed, not parked.** It has five callers; only two are on the filtered seed path, so filtering the seed alone would still write a WebRTC address into the strand node's peer store from a strand-addr refresh or a re-formation. The filter is applied per peer group inside the merge, where the grouping already exists.

## Measured

`webrtc-ice-failure-falls-back-to-relay.integration.ts`, run alone (log `tickets/.logs/a-strand-seed-dial.webrtc.log`):

| | before (ticket) | now |
| --- | --- | --- |
| ICE can never connect: joiner writable | 60 s, then rejects | 271 ms |
| ICE can connect: joiner writable | 5 237 ms | 166 ms |
| ICE can connect: WebRTC upgrade | 1 ms | 1 ms |
| ICE can never connect: `formStrand` | — | 275 ms |

## Tests

- **`packages/cadre-core/test/peer-addr-book.spec.ts` → `withoutWebrtcAddrsPerPeer` → "drops a WebRTC address only where that machine has another, machine by machine"** — one test, pinning the per-machine branch described above. The ticket said not to unit-test the filter, and that is right for the one-line `peer-dial.ts` version it had in mind; the per-machine variant is the part that can silently make a WebRTC-only machine unreachable, and the integration scenario (where both machines publish both shapes) cannot reach that branch. Non-vacuous: a list-wide filter returns `[bothRelayed]` and fails it.
- **`webrtc-ice-failure-falls-back-to-relay.integration.ts`: `WRITABLE_MS` (10 s) asserted on the relay-only arm's time to writable.** The reproduction needed no new test, only a tighter budget: the 60 s gate let a 40 s regression of exactly this shape pass unnoticed. The margin is argued at the constant — 271 ms measured, 10 s is about thirty times that and under half of the smaller of the two costs a regression charges (23 s ICE, 28.5 s held-proof request budget).

No other test added. The lift itself is a move, the three call sites are the filter applied, and the docs are prose.

## Use cases to exercise in review

- **Two relay-only machines whose ICE cannot connect form and replicate** — the reproduction. Both arms of `webrtc-ice-failure-falls-back-to-relay`.
- **A machine reachable only over WebRTC is still seeded and still dialed.** Nothing exercises this end to end; the unit test above is the only coverage, and it is a list-shape assertion, not a connection. Worth a reviewer's eye on whether that is enough.
- **A strand resume** takes the same filtered seed (`resumeStrandRuntime`), and a hibernation wake rebuilds from it. Covered incidentally by the hibernation scenarios, not deliberately.
- **A re-formation while the strand is running** merges fresh addresses through `recordFormationStrandAddrs` → `mergeStrandPeerAddrs`, now filtered. Not separately measured.
- **The WebRTC upgrade still happens** — the second arm proves it, because the upgrade's address comes from identify and not from any list this change touches.

## Known gaps — read these before signing off

- **The release gate (`yarn check` from `C:\`) was NOT run.** It cannot be green: the other half of the pair has not landed, and its regression is red (below). Running a multi-hour gate against a known-red tree would say nothing. It is owed once `1-a-woken-closed-strand-machine-refuses-on-evidence-it-does-not-have` lands.
- **`joiner-first-commit-over-slow-relay.integration.ts` is 4 of 6, and the two failures are the sibling ticket's, not this one's.** Both restart arms fail with `Timeout waiting for every row the joiner committed alone is readable on the founder after the joiner restarts after 180000ms` — the exact two test names and the exact error string that `implement/1-a-woken-closed-strand-machine-refuses-on-evidence-it-does-not-have` is filed for. Not re-reported through `tickets/.pre-existing-error.md`: the root cause is already tracked by that slug. The file's other four tests pass, including both of the arms the gate's relay-joiner failure was about. Log: `tickets/.logs/a-strand-seed-dial.joiner-first-commit.log`.
- **`yarn workspace @serfab/cadre-core test`: 206 files, 2797 passed, 1 skipped.** `yarn lint` and `yarn typecheck` (all workspaces) green.
- **The per-peer filter passes through an address it cannot attribute** (unparsable, or a relay hop with no destination behind it) rather than dropping it, so the seed's other consumers see exactly what they saw before for those entries. Deliberate, and documented at the function — but it does mean the filter is silent about an entry that is in fact a WebRTC address libp2p can still parse where this cannot. No such shape is known.
- **The seed filter's effect was measured only through the end-to-end scenario**, not by asserting the list handed to `createLibp2pNode`. A refactor that re-resolves a seed downstream of `resolveCohortSeed` would go unnoticed by the unit suite.

## Tripwires parked

- **`cadre-node.ts` → `dialControlBootstrapPeers`** (about line 3518): the CONTROL node's once-per-start bootstrap dial has the same shape as the bug this ticket fixed, and its `NOTE:` gave "nothing waits on this pass" as the reason for leaving it — the claim this ticket disproves. The note is rewritten to state the real mechanism (the dial-queue job, not the pass's own result), what currently limits the damage (the control dials that could join it either go around libp2p's queue via `dialPeerAddrs` or reuse an open connection), and the revisit condition. Kept rather than fixed because changing control bring-up to a filtered list dial is unmeasured work outside this root cause. **A reviewer should decide whether this clears the filing bar** — it is a second site of one class, and the ladder's rung 3 (an invariant at the seam where a list meets a dial) may be the better ticket than either point fix.
- **`docs/network/relay.md` → "Direct connections over WebRTC"** now carries the dial-queue fact as its own paragraph, corrects the "which nothing waits for" claim about the once-per-start bootstrap dial, and says the strand cohort seed and the strand node's address book carry relayed addresses only. The "single relayed address a seed carries" phrase became "the relayed addresses a seed carries", since a seed names several machines.
