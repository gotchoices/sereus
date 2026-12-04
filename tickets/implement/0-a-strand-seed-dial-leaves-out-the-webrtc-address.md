description: When a machine joins a shared workspace and can only be reached through a relay, it hands its networking layer two ways to reach the machine it is joining — the relay one and a direct one that cannot work. The direct one is tried first and takes about 23 seconds to give up, and while it does, every other attempt to talk to that machine waits behind it, so the join stalls and times out.
architecture: docs/network/relay.md#direct-connections-over-webrtc
files: packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/strand-formation-protocol.ts, packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/peer-dial.ts, packages/integration-tests/src/scenarios/webrtc-ice-failure-falls-back-to-relay.integration.ts
repro: verified
----

This is the first of the two regressions the release gate found (`fix/0-relay-joiner-regressions-found-by-the-release-gate`, now split). The second is `a-woken-closed-strand-machine-refuses-on-evidence-it-does-not-have`; the two are independent and share no code site.

## What fails

`packages/integration-tests/src/scenarios/webrtc-ice-failure-falls-back-to-relay.integration.ts` → "forms the strand over the relay and replicates, with ICE that can never connect". Run alone it fails every time: the joiner's strand never becomes writable, and `whenStrandWritable` rejects after the gate's 60 s with `StrandAwaitingFirstSyncError` in phase `awaiting-member`. Reproduced at `c3b31b1f`; log `tickets/.logs/relay-joiner-regressions.webrtc-head-debug.log`.

## Why

The strand being joined is closed, so the founder refuses the joiner on the database protocols until the joiner's admission proof is placed (`strand-revocation-enforcer.ts` → `authorizeStream`; `docs/strands/admission.md` → "Who the strand's machines will talk to"). Until that happens the joiner cannot read a block, so it cannot build its database at all, which is what `awaiting-member` means. Everything below is about why the proof never arrives.

Three facts compose into the failure.

**The strand node's cohort seed carries the founder's WebRTC address.** `addStrand` resolves the seed and hands it to the strand's libp2p node as `bootstrapNodes` (`strand-instance-manager.ts:1379`, from `resolveCohortSeed` in `cadre-node.ts`). For a relay-only founder that publishes a `/webrtc` listen address, the seed is a pair: the plain relayed address and the WebRTC one signalled through the same relay.

**libp2p dials that pair WebRTC-first, and the attempt takes about 23 s to give up.** This is gotchoices/sereus#61 at a new site. libp2p re-sorts any address list a single dial is given, and its `circuitRelayAddressesLast` recognises only an exact `Circuit` match, which `/p2p-circuit/webrtc` is not — so the WebRTC address sorts ahead of the relayed one. Confirmed in the libp2p dial-queue log (`tickets/.logs/relay-joiner-regressions.webrtc-libp2p-debug.log`): the once-per-start bootstrap dial creates the peer's dial-queue job at node start with `[relayed, webrtc]` and libp2p starts it `[webrtc, relayed]`.

**Every later dial of that peer joins that job, whatever addresses it names.** This is the behaviour `webrtc-upgrade.ts`'s module doc already records ("libp2p's dial queue joins any dial to a queued job for the same peer id, whatever address the new dial names"). The admission presenter's sweep runs a few milliseconds after node start, inside the window where the job exists and no connection does, so its `node.dial` joins the stalled job and burns its whole 28 500 ms budget (`relayedRequestBudgetMs`) without the proof ever reaching the founder. The dial-queue job is not short-circuited when an inbound connection to the same peer appears, which it does about 70 ms later.

The retry does not recover it, for a second reason at the same root: the presenter's ladder keeps the recorded dial target, which is still the seed's address pair, and libp2p's `findExistingConnection` treats a `/p2p-circuit/webrtc` address as a possible upgrade to a direct connection — so with that address in the list the open relayed connection is **not** handed back and the attempt dials again. Nothing lands inside the first-sync window.

The documented rule this breaks is already written down, in `docs/network/relay.md` → "Direct connections over WebRTC": *a dial whose result something is waiting for goes through the relay*, and the same section states that a seed carries a single relayed address. The strand cohort seed is a site where neither holds. That section's claim that the once-per-start bootstrap dial is one "which nothing waits for" is the specific sentence this disproves — nothing waits for its result, but everything waits behind its dial-queue job.

## The correction, verified

Keeping WebRTC addresses out of the strand node's seed list fixes it. Measured with a probe patch at the `createLibp2pNode` call (`strand-instance-manager.ts:1379`), both arms of the file passing:

| | before | with the seed filtered |
| --- | --- | --- |
| ICE can never connect: joiner writable | 60 s, then rejects | 316 ms |
| ICE can connect: joiner writable | 5 237 ms | 103 ms |
| ICE can connect: WebRTC upgrade | 1 ms | 1 ms |

The WebRTC upgrade is unaffected because `webrtc-upgrade.ts` takes the address from identify, not from the seed, and dials it through `dialAddr` outside the dial queue.

A second, smaller arm at the same root cause was measured separately: filtering the WebRTC address out of the **admission presenter's** dial alone, leaving the seed as it is, moved the joiner from "never writable" to writable in 40 543 ms — inside the 60 s gate but with no margin, because the first attempt still joins the stalled bootstrap job. That measurement is why the presenter's own address list is worth filtering too, and why it is not a substitute for the seed fix.

## Shape

The filter already exists, as `withoutWebrtcAddrs` in `strand-formation-protocol.ts` — private to that module, with the reasoning this ticket needs in its doc comment. Lift it to the module that owns the one classification every site asks (`peer-dial.ts`, beside `addrKind` and `directBeforeRelayed`), export it, and use it at both sites. Do not add a second copy of the rule.

Two judgement calls for the implementer to make and record:

- **Where in the seed's path to filter.** `config.bootstrapNodes` is read in four places in `strand-instance-manager.ts` (the `createLibp2pNode` call at 1379, FRET's `seed` at 1590, `seedPeers` at 1944, the presenter's `bootstrapAddrs` at 2318). Filtering at the `createLibp2pNode` call is the narrow fix and is what was measured; filtering where the seed is assembled (`resolveCohortSeed`'s callers in `cadre-node.ts:6765` and `cadre-node.ts:8084`) covers every consumer at once. Prefer the second if nothing downstream needs the WebRTC address — check `mergeStrandPeerAddrs`, which merges the same list into the libp2p peer store, since an address in the store reaches a dial *by peer id* too and so carries the same hazard. Say in the handoff which was chosen and why.
- **Whether to keep a WebRTC-only seed dialable.** Both existing filters keep the list unchanged when filtering would empty it, so a machine whose every address is a WebRTC one is still reached. Keep that.

## Guard

The scenario file above is the reproduction and it already fails on this bug, at the lowest layer that shows it (two real nodes, a real relay, a real WebRTC transport whose ICE cannot connect). It needs no new test. What it does need is a tightened budget: with the fix the first arm reaches writable in about 300 ms, against a 60 s gate sized as "headroom, not an expectation", and a 40 s regression would pass unnoticed inside it. Add an assertion on the time to writable in the relay-only arm — a few seconds, with the margin argued in a comment — so the next regression of this shape fails here rather than in a release gate. Do not add a unit test for the filter itself; it is one list comprehension and the scenario covers the behaviour.

TODO

- Lift `withoutWebrtcAddrs` out of `strand-formation-protocol.ts` into `peer-dial.ts`, exported, keeping its doc comment's reasoning and adding the dial-queue-join fact this ticket establishes. Leave formation calling the shared one.
- Keep WebRTC addresses out of the strand node's cohort seed, at the site chosen above; keep a WebRTC-only seed dialable.
- Keep WebRTC addresses out of the admission presenter's `bootstrapTargets()` dial list, for the `findExistingConnection` reason above.
- Check `mergeStrandPeerAddrs` and the libp2p peer-store merge for the same hazard; fix or record as a tripwire with the reason.
- Update `docs/network/relay.md` → "Direct connections over WebRTC": correct the "which nothing waits for" claim about the once-per-start bootstrap dial, and state that the strand cohort seed carries relayed addresses only. Keep it to the mechanism and its reason, no history.
- Assert the time to writable in the relay-only arm of `webrtc-ice-failure-falls-back-to-relay.integration.ts`.
- Run `yarn workspace @serfab/cadre-core test`, then the two integration files this regression pair covers (`webrtc-ice-failure-falls-back-to-relay`, `joiner-first-commit-over-slow-relay`) — cadre-core's own suite is what let this past review.
- The release gate (`yarn check`, run from `C:\`) must pass in full before the pair of tickets completes. If the other half of the pair has not landed, say so in the handoff rather than claiming a green gate.
