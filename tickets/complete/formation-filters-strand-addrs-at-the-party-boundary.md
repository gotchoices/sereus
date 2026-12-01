description: When a Sereus machine helps someone from another party join a shared workspace, it used to tell them its own loopback and home-network addresses, which that person's machine can never reach. It now sends only the addresses the other side could plausibly use.
architecture: docs/network/strand-addressing.md
files: packages/cadre-core/src/strand-addr-audience.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/strand-formation-protocol.ts, packages/cadre-core/src/strand-addr-protocol.ts, packages/cadre-core/src/strand-formation-manager.ts, packages/cadre-core/src/strand-solicitation.ts, packages/cadre-core/src/node-claim-payload.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/strand-formation-protocol.spec.ts, packages/cadre-core/test/formation-stream-helpers.ts, packages/cadre-core/test/cadre-node-strand-seed.spec.ts, packages/cadre-core/test/public-address.spec.ts, docs/network/strand-addressing.md, docs/strands/formation.md
----

# Formation filters strand addrs at the party boundary

Part of [gotchoices/sereus#71](https://github.com/gotchoices/sereus/issues/71). Implemented in `ticket(implement): formation-filters-strand-addrs-at-the-party-boundary`, reviewed and amended in this pass.

## What landed

A strand node's advertised address list now has a stated **audience**, and the list is narrowed to it at the one place that produces it.

`packages/cadre-core/src/strand-addr-audience.ts` holds the whole rule, pure:

- `StrandAddrAudience` is `{ party: 'own' }` or `{ party: 'other'; reachedFrom: 'loopback' | 'private' | 'elsewhere' }`.
- `OWN_PARTY_AUDIENCE` is the constant the strand-address RPC passes; its own machines are told everything.
- `otherPartyAudience(remoteAddr)` derives the cross-party audience from the remote address of the connection a formation request arrived over.
- `strandAddrsForAudience(addrs, audience)` returns `{ addrs, withheld }` — the kept list in the order given, plus one `<addr> (<reach>)` string per withheld entry so the caller can log what went and why.

Both halves of the rule — which of this node's addresses may cross, and what the joiner's own address proves about where it is — are the same question asked of different addresses: how widely can this address be dialed. One recursive function (`dialReachOf`) answers it as `anywhere` / `shared-network` / `this-machine` / `nowhere`, reusing `classifyDialAddress` from `node-claim-payload.ts` with `includeTcp: true`; a relayed or WebRTC address reaches exactly as widely as its relay hop, so a circuit resolves to its hop's answer and a multi-hop circuit by recursion. An address dialable from anywhere always crosses; one dialable on a shared network crosses when the joiner reached this node from loopback or a private host; one dialable only on this machine crosses only from loopback; anything the rule cannot place is withheld.

Reading the relay hop is what keeps every local scenario in this repo working: they all form over loopback, or over a relay bound to `127.0.0.1`, so the joiner's reach comes out `loopback` and nothing is withheld.

Wiring: `CadreNode.getStrandMultiaddrs(strandId, audience)` applies the rule and logs what it withheld; `StrandAddrServiceOptions.getStrandMultiaddrs` passes `OWN_PARTY_AUDIENCE` from the RPC itself; `FormationListener` reads the connection it was already given (`remoteAddrOf`) and threads `otherPartyAudience(...)` through `handleStream` → `runSession` → `strandAddrsFor`. The same two-parameter hook type runs through `StrandFormationManagerOptions` and `StrandSolicitationServiceOptions`. An emptied list is sent as an absent field, which was already the behaviour.

## Review findings

The implement-stage diff was read before its handoff summary. Checked: the audience rule against every address kind a strand node advertises and every remote address libp2p reports for an inbound connection (direct, relayed, multi-hop, unparsable, the unspecified address, IPv6 with a zone); the two hook wirings and every other producer or consumer of the list; recursion termination in the relay-hop walk; error paths (nothing in the new module can throw); the docs that own the rule and the ones that merely state its consequences; and the implementer's test.

**Fixed in this pass (one real defect):**

- **A circuit through a relay only the responder's own network can reach was disclosed to a joiner out on the internet.** `relay` and `webrtc` crossed the boundary unconditionally, so `/ip4/127.0.0.1/tcp/4002/ws/p2p/<relay>/p2p-circuit/p2p/<node>` was sent to a public joiner — the same undialable address the ticket exists to withhold, just wrapped in a circuit, and `127.0.0.1` as a relay hop names the joiner's own machine exactly as it does as a destination. Verified against the shipped build before the fix. The module already read the relay hop in the opposite direction (to judge the joiner's own address), so the fix was to ask one question in one place: `dialReachOf` now resolves a circuit to its hop's reach, and the evidence rule and the disclosure rule both read it. That removed the two near-duplicate relay recursions the implementation had. Its cost is bounded: in this repo every relay is on loopback and every joiner arrives over loopback, so nothing changes for any scenario; in a deployment the relay is public and still crosses.
- **A test comment cited a spec file that does not exist** (`strand-formation-cross-party-addrs.spec.ts`, in `cadre-node-strand-seed.spec.ts`). Pointed at the file the test actually lives in.
- **`docs/strands/formation.md` gave one reason for an empty address list when there are now two.** It said the list can be empty because the responder's strand may not be running yet; narrowing can empty it too. Corrected, with a link to the heading that owns the rule. `docs/network/strand-addressing.md` and its limits entry were brought in line with the hop-reading rule. `docs/api.md` ("often empty, which is not an error") and `docs/getting-started.md` needed nothing. `docs/contributing/topology-coverage.md` needed nothing: no scenario was added or retargeted.

**Tripwires parked (no ticket — each is fine now and only becomes work if its condition trips):**

- `NOTE:` on `DialAddressKind` in `node-claim-payload.ts`: the `relay` and `webrtc` kinds say nothing about how widely the relay itself can be reached, so a caller ranking or filtering by reach cannot treat them as reachable from anywhere. `strand-addr-audience.ts` now reads the hop; the invitation rankings in `invitation-bootstrap.ts` (`PHONE_DIAL_RANK`, `cadreInvitationReach`) do not, because every relay a cadre invitation names today is public. Read the hop there too if a deployment ever puts a relay on a private network.
- `NOTE:` kept from the implement pass, now on `dialReachOf`: an address whose transport the classifier cannot place never crosses a party boundary, so adding a transport to a strand node's listen set means teaching `classifyComponents` about its host component.
- **The responder's `cadrePeerAddrs` crosses the same boundary unfiltered**, and nothing in this repo reads it on the joiner side — `FormStrandResult` does not carry it. Pre-existing, outside this ticket's diff, and harmless while no one dials it; it becomes the same defect the moment a joiner does. Left where it is rather than changing a wire message's contents in a review pass; recorded here because the next reader of the party boundary will meet it.

**Found and deliberately not changed:**

- **`StrandAddrSelection.withheld` is strings, not structured data.** It exists only to be logged, and nothing acts on a withheld address. Left as is; the shape would have to change if anything ever did.
- **Where the filter lives.** Inside `CadreNode.getStrandMultiaddrs` rather than at the wire boundary beside `sanitizeStrandAddrs`. Confirmed sound: the producing method cannot hand out an over-broad list, the listener's only job is to say who is asking, and `CadreNode` overrides any embedder-supplied `resolveStrandAddrs`, so there is no route around it. The pure helper is exported for an embedder that builds `StrandSolicitationService` directly.
- **The ticket's bullet list said "a loopback address is always dropped" and the implementation keeps it for a joiner on this machine.** The implementer's reading is right: the same ticket's test specification and its scenario-preservation paragraph both require it, and a recipient reached over loopback is on this machine, the one deployment where a loopback address is correct.

**No findings** on resource cleanup (the new code allocates nothing and holds no handles), error handling (every path in the module is total; `classifyDialAddress` and `relayHopOf` swallow their parse failures into a withholding answer, which is the safe direction), or type safety (the audience is a discriminated union, the reach switch is exhaustive, and no `any` or non-null assertion was added). File sizes are fine — `strand-addr-audience.ts` is 184 lines. `cadre-node.ts` is 12,631 lines, already tracked by `debt-cadre-node-single-file-size`; this change added 13 lines to it.

**Tests.** The implementer's one added test was kept and extended rather than replaced: it drives the real listener, derives the audience from a real connection, and wires `strandAddrsForAudience` the way `CadreNode` does, so it covers the derivation and the policy together — not a mock's behaviour. A second relayed address through a loopback relay was added to its advertised list, which is the reproduction of the defect above: it was disclosed to a public joiner before the fix and is withheld after, while a joiner on this machine still gets it. No test was added for the strand-address RPC's own answer (unchanged, and the audience it passes is a constant the types fix), and none was cut.

## What was run

| Command | Result |
| --- | --- |
| `yarn build` | pass |
| `yarn typecheck` | pass |
| `yarn lint` (ESLint + `check:docs`, 71 Markdown files) | pass |
| `yarn workspace @serfab/cadre-core test` (full unit suite, 202 files) | 2756 passed, 1 skipped |
| `yarn workspace @serfab/cadre-core test` on the nine affected specs, after the doc edits | 144 passed |
| `vitest run strand-formation` | 3 files, 27 tests pass — includes `strand-formation-cross-party-seed` |
| `vitest run blind-relay-phone-to-phone strand-addr-seed-convergence strand-always-on-replica-hosts-cross-party-join strand-two-party-two-machine` | 4 files, 6 tests pass |
| `vitest run webrtc-ice-failure-falls-back-to-relay strand-relay-only-restart-reconverges multi-party strand-party-removal-via-formation` | 5 files, 15 passed, 2 skipped |

No pre-existing failures surfaced; `tickets/.pre-existing-error.md` was not written.

**The full `yarn test` was not run.** The integration suite's wall-clock is far past the ten-minute agent idle limit — `joiner-first-commit-over-slow-relay` alone takes about 22 minutes — so the scenarios above were selected as the ones that form cross-party, form over a relay, or read strand addresses, which is where this change could bite. `joiner-first-commit-over-slow-relay` was skipped and reasoned about instead: its nodes have no listen addresses and reach each other only through `startDedicatedRelay`, which binds `/ip4/127.0.0.1/tcp/0/ws`, and its latency proxy also binds loopback, so the joiner's reach is `loopback` and nothing is withheld. The implement pass ran it green. Other relay-based scenarios worth a cheap CI pass: `strand-workload-on-a-phone-link`, `strand-read-cost-over-relay`, `strand-reattach-first-sync-measure`, `message-cost-accounting`, `relay-round-trip-measure` — none asserts on the formation result's address list.

## Known limit, recorded in the doc

A joiner behind a **public** relay is told only the addresses dialable from anywhere, even when it does share a network with the responder: its connection's remote address names the relay, not the joiner. It keeps the relayed address, so it still reaches the strand over a hop until FRET forwards a better record. Inferring more would mean trusting what the joiner says about itself, which nothing verifies. In `docs/network/strand-addressing.md` → "Limits and accepted tradeoffs".
