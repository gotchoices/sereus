description: When a Sereus machine helps someone from another party join a shared workspace, it used to tell them its own loopback and home-network addresses, which that person's machine can never reach. It now sends only the addresses the other side could plausibly use.
architecture: docs/network/strand-addressing.md
files: packages/cadre-core/src/strand-addr-audience.ts (new, the whole rule), packages/cadre-core/src/cadre-node.ts (`getStrandMultiaddrs` ~8668 and the two hook wirings at ~1734 and ~11935), packages/cadre-core/src/strand-formation-protocol.ts (`register`/`handleStream`/`runSession`/`strandAddrsFor`, `remoteAddrOf`), packages/cadre-core/src/strand-addr-protocol.ts, packages/cadre-core/src/strand-formation-manager.ts, packages/cadre-core/src/strand-solicitation.ts, packages/cadre-core/src/node-claim-payload.ts (doc only), packages/cadre-core/src/index.ts, packages/cadre-core/test/strand-formation-protocol.spec.ts (the new test), packages/cadre-core/test/formation-stream-helpers.ts, packages/cadre-core/test/cadre-node-strand-seed.spec.ts, packages/cadre-core/test/public-address.spec.ts, docs/network/strand-addressing.md
----

# Formation filters strand addrs at the party boundary

Part of [gotchoices/sereus#71](https://github.com/gotchoices/sereus/issues/71). Implemented; this is the review handoff.

## What was built

A strand node's advertised address list now has a stated **audience**, and the list is narrowed to it at the one place that produces it.

`packages/cadre-core/src/strand-addr-audience.ts` is new and holds the whole rule, pure:

- `StrandAddrAudience` is `{ party: 'own' }` or `{ party: 'other'; reachedFrom: 'loopback' | 'private' | 'elsewhere' }`.
- `OWN_PARTY_AUDIENCE` is the constant the strand-address RPC passes.
- `otherPartyAudience(remoteAddr)` derives the cross-party audience from the remote address of the connection a formation request arrived over.
- `strandAddrsForAudience(addrs, audience)` returns `{ addrs, withheld }` — the kept list in the order given, plus one `<addr> (<kind>)` string per withheld entry so the caller can log what went and why.

The policy: `public`, `name`, `relay` and `webrtc` always cross; `private` crosses when the recipient reached this node from loopback or from a private host; `loopback` crosses only when the recipient reached this node from loopback (it is then on this very machine); anything the classifier cannot place is withheld. `classifyDialAddress` from `node-claim-payload.ts` is reused with `includeTcp: true` — no second classifier was written.

A relayed remote address is read as evidence only when the relay hop's own host is loopback or private (the hop is the prefix before `/p2p-circuit`, which is the only part of a relayed address naming a host; the derivation recurses, so a two-hop circuit is handled). A public relay is no evidence. This is what keeps every local scenario in this repo working: they form over loopback, or over a relay on loopback.

Wiring:

- `CadreNode.getStrandMultiaddrs(strandId, audience)` — audience is now required, and the method logs each withheld address when anything is withheld.
- `StrandAddrServiceOptions.getStrandMultiaddrs(strandId, audience)` — the RPC passes `OWN_PARTY_AUDIENCE` itself, so its audience is fixed by the call site rather than guessed at the hook wiring.
- `FormationListenerOptions.resolveStrandAddrs?(strandId, audience)` — the listener now reads the connection it was already given (the handler's second argument was `_connection`) through `remoteAddrOf`, and passes `otherPartyAudience(...)` down through `handleStream` → `runSession` → `strandAddrsFor`.
- The same two-parameter hook type was threaded through `StrandFormationManagerOptions` and `StrandSolicitationServiceOptions`. `strand-solicitation.ts` needed nothing else: it only relays an *arriving* list on the initiator side, which is unaffected.

An emptied list is sent as an absent field, which was already the behaviour (`strandAddrs.length > 0 ? { strandAddrs } : {}`) — the new case just reaches it by a different route.

## Tests

One test added:

| Test | What it verifies |
| --- | --- |
| `strand-formation-protocol.spec.ts` → `FormationListener strandAddrs disclosure` → "discloses only what the joiner could dial, judged by where it dialed in from" | An approving result over a connection from a public address carries only the responder's relayed and public addresses; over a loopback connection it carries all four kinds; a public relay behaves like the public address and a loopback relay like the loopback one. Wires `strandAddrsForAudience` exactly as `CadreNode` does, so it covers the listener's derivation and the policy together. |

No test was added for the strand-address RPC's own answer: its behaviour is unchanged and the audience it passes is a constant the types fix.

`captureHandler` in `test/formation-stream-helpers.ts` gained an optional `remoteAddr` on `invoke`, so a test can say where the caller dialed in from; omitted, the connection carries none, exactly as before.

Three existing specs were adjusted for the required parameter, all passing `OWN_PARTY_AUDIENCE` (they assert what a node advertises, not what crosses): `cadre-node-strand-seed.spec.ts`, `public-address.spec.ts`. A doc comment in `public-address.spec.ts` that said "would hand another party" was corrected — it drives the own-party path.

## What was run

| Command | Result |
| --- | --- |
| `yarn build` | pass |
| `yarn typecheck` | pass |
| `yarn lint` (ESLint + `check:docs`) | pass |
| `yarn workspace @serfab/cadre-core test` (full unit suite, 202 files) | 2756 passed, 1 skipped |
| `vitest run strand-formation` (integration) | 3 files, 27 tests pass — includes `strand-formation-cross-party-seed`, the scenario this rule could most easily have broken |
| `vitest run joiner-first-commit-over-slow-relay strand-always-on-replica-hosts-cross-party-join strand-party-removal-via-formation strand-moves-between-cadres` | 4 files, 10 tests pass |
| `vitest run strand-addr-seed-convergence multi-party blind-relay-phone-to-phone strand-two-party-two-machine` | 5 files, 14 tests pass |
| `vitest run strand-relay-only-restart-reconverges webrtc-ice-failure-falls-back-to-relay strand-membership-closed-strand-e2e strand-late-cadre-join cadre-host-join-by-invitation` | 5 files, 19 passed, 2 skipped |

No pre-existing failures surfaced; `tickets/.pre-existing-error.md` was not written.

**The full `yarn test` was not run inside this ticket.** The integration suite's wall-clock is far past the ten-minute agent limit — `joiner-first-commit-over-slow-relay` alone took about 22 minutes — so the scenarios above were selected as the ones that form cross-party, form over a relay, or read strand addresses. Unselected scenarios worth a reviewer's attention if cheap: `strand-workload-on-a-phone-link`, `strand-read-cost-over-relay`, `strand-reattach-first-sync-measure`, `message-cost-accounting`, `relay-round-trip-measure` — all relay-based, none asserting on the formation result's address list.

## What a reviewer should look at

- **The relay-evidence rule is the judgement call.** Treating a loopback/private relay hop as evidence of a shared network is what keeps local scenarios working; the alternative (a circuit address is never evidence) would have cost `blind-relay-phone-to-phone-e2e`, `joiner-first-commit-over-slow-relay` and `webrtc-ice-failure-falls-back-to-relay` their only usable addresses. The cost is recorded in the doc's limits section: a joiner behind a *public* relay is told only public and relayed addresses even when it does share a network with the responder.
- **The ticket's bullet list said "a loopback address is always dropped", and the implementation does not.** The same ticket's test specification and its scenario-preservation paragraph both require loopback to survive when the recipient is itself on loopback, so loopback is kept exactly in the `reachedFrom === 'loopback'` case — the recipient is then on this machine, which is the one deployment where a loopback address is right. Worth a second opinion on that reading.
- **`StrandAddrSelection.withheld` is strings, not structured data.** It exists only to be logged; if anything ever needs to act on a withheld address, the shape is wrong.
- **Where the filter lives.** It is applied inside `CadreNode.getStrandMultiaddrs`, not in the formation listener: one place produces the list and it cannot produce an over-broad one, while the listener's only job is to say who is asking. An alternative design filters at the wire boundary beside `sanitizeStrandAddrs`.

## Tripwires parked

- `NOTE:` in `strand-addr-audience.ts` → `crossesPartyBoundary` default branch: an address whose transport the classifier does not place never crosses a party boundary. The classifier places tcp, ws/wss, a relay hop and webrtc, which is every transport a strand node listens on today; adding one to that listen set means teaching `classifyComponents` in `node-claim-payload.ts` about its host component, or that transport's addresses silently stop reaching other parties.
