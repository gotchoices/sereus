description: A machine joining a shared workspace through a relay used to hand its networking layer an address that cannot work, which was tried first and took 23 seconds to give up while everything else waited behind it. Those addresses are now left out, and the join finishes in about a quarter of a second instead of timing out.
architecture: docs/network/relay.md#direct-connections-over-webrtc
files: packages/cadre-core/src/peer-dial.ts, packages/cadre-core/src/peer-addr-book.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/strand-formation-protocol.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/test/peer-addr-book.spec.ts, packages/integration-tests/src/scenarios/webrtc-ice-failure-falls-back-to-relay.integration.ts, docs/network/relay.md
----

# What landed

One rule — an address that needs a WebRTC session after the relay hop must not be in a list libp2p will sort, unless it is all a machine has — now lives in two functions and is asked at five sites.

- `peer-dial.ts` → `withoutWebrtcAddrs(addrs, label)`, lifted out of `strand-formation-protocol.ts` where it was private, over ONE machine's addresses. It gained the fact the implement pass established: libp2p's dial queue keys its jobs by peer id and joins any later dial of that machine to a queued job, so a list nothing waits on has to be filtered too.
- `peer-addr-book.ts` → `withoutWebrtcAddrsPerPeer(addrs, label)`, the same rule over a flat, peer-agnostic string list, asked per machine so a machine reachable over WebRTC alone keeps its addresses.

| Site | Filter | Why there |
| --- | --- | --- |
| `cadre-node.ts` → `resolveCohortSeed` | per peer | The seed as assembled, so all four consumers get it filtered from one place |
| `cadre-node.ts` → `mergeStrandPeerAddrs` | per peer group | The strand node's address book, read by every dial by bare peer id below cadre-core |
| `cadre-node.ts` → `remergeStrandFretRecords` | per peer group | Added by the review: the other write into that same address book (see findings) |
| `strand-admission-protocol.ts` → `bootstrapTargets` | per group | The joiner's proof dial, which it waits on |
| `strand-formation-protocol.ts` → `dialFormationChannel` | one peer | Unchanged behaviour; now calls the shared function |

`StartStrandConfig.bootstrapNodes` and `ResumeStrandOverrides.bootstrapNodes` state the filtering expectation, since the manager's correctness depends on its caller having met it. `docs/network/relay.md` → "Direct connections over WebRTC" carries the dial-queue fact and the corrected scope of what the filtering bounds.

## Measured

`webrtc-ice-failure-falls-back-to-relay.integration.ts`, run alone:

| | before | after |
| --- | --- | --- |
| ICE can never connect: joiner writable | 60 s, then rejects | 248-271 ms |
| ICE can connect: joiner writable | 5 237 ms | 107-166 ms |
| ICE can connect: WebRTC upgrade | 1 ms | 1 ms |

## Review findings

Read `ticket(implement): a-strand-seed-dial-leaves-out-the-webrtc-address` first, then the handoff.

### Fixed in this pass

- **The address book had a second writer that did not follow the rule.** `cadre-node.ts` → `remergeStrandFretRecords` merges each peer's verified FRET address record into the strand node's address book two lines after `mergeStrandPeerAddrs` was changed to filter, and it was merging the record's whole published set — WebRTC address included. FRET distributes a peer's signed record through its neighbours' snapshots, so this can be the first and only thing naming a peer the node has never connected to, which is exactly the window the filter exists for. Now filtered per peer, with the reason at the site. A record carries one peer's complete published set, so the keep-them-if-that-is-all-it-has half of the rule is answered correctly there.
- **Two claims that libp2p does not let us hold.** The handoff's address-book comment and the doc bullet both said a strand node's address book carries relayed addresses only. It does not: libp2p's identify calls `peerStore.patch` with the set the remote publishes about itself, which REPLACES the stored addresses, WebRTC address included, the moment the two machines connect. Verified rather than inferred — a temporary probe of both strand nodes' peer stores in the relay-only arm printed the other machine's `/p2p-circuit/webrtc` address right after the strand became writable (probe removed; log `tickets/.logs/a-strand-seed-dial.review-probe.log`). What the filtering actually bounds is the window before the first connection, which is where the measured cost fell, so the change is right and its description was not. Both now say that, and the residual is recorded as a limit in the owning doc.
- **A shared log line that named the wrong function.** `peer-addr-book.ts` → `attributeAddr` logged every unattributable address as `groupAddrsByPeerId: …`, and the new `withoutWebrtcAddrsPerPeer` is its second caller — which does the opposite thing with a null, passing the entry through instead of dropping it. It now takes the caller's name.

### Filed

- **`backlog/debt-dials-by-peer-id-are-sorted-by-libp2p-not-by-us`.** The finding above is not a missed call site; it is the ceiling of holding this rule per list. libp2p takes `connectionManager.addressSorter`, which REPLACES its `defaultAddressSorter` for a dial by peer id and for a list dial alike — one comparator on the node would order every dial whatever it was handed, and retire three present workarounds: the address-book filter's first-connection-only scope, the control node's bootstrap-dial accepted tradeoff, and the invitation-ranking limit. Filed at that rung rather than as a point fix (ladder rung 3, an invariant at the seam). It carries the part this repo does not own: both of cadre-core's nodes come from `@optimystic/db-p2p`'s `createLibp2pNode`, which forwards three connection-manager options but not a sorter, and that is a read-only sibling repository. The in-repo alternative, re-writing stored addresses on `peer:identify`, is named so it is weighed rather than assumed. A site-claim grep over every open stage found nothing touching these sites; `backlog/feat-strand-dials-are-unordered-and-unrecorded` is adjacent but is about ordering WITHIN direct addresses and recording outcomes, for dials by address.

### Tripwires parked

- **`cadre-node.ts` → `dialControlBootstrapPeers`'s accepted-tradeoff note** now ends with the ticket above, so the next reader meets the class fix rather than re-deriving it. The implement pass asked a reviewer to decide whether that second site clears the filing bar: it does, but as one arm of the class ticket, not as a point fix to control bring-up.
- **The per-peer filter passes an address it cannot attribute through untouched** (unparsable, or a relay hop with no destination behind it). Left as the implement pass decided, and the reason is now checked rather than assumed: every address a machine announces for a strand is bound to a trailing `/p2p/<self>` by `cadre-node.ts` → `getStrandMultiaddrs`, so the shape cannot arise from an honest responder. A hostile one sending a bare `…/p2p-circuit/webrtc` would get it filed under the RELAY's peer id by `@libp2p/bootstrap`, not the machine's — bounded, and conditional on an input no code produces. Already documented at the function; no change.

### Checked and clean

- **Every consumer of the filtered seed.** The libp2p `bootstrapNodes` dial (the one that cannot be ordered), FRET's redial seed, the removed-machine watch, and the admission presenter's input. The redial loop loses nothing: it dials address-by-address with WebRTC last, and a WebRTC address is signalled through the same relay as the relayed one, so it is never a fallback for a dead relay. The watch wants peer ids only, and the filter never empties a machine's group, so every peer id survives. The background WebRTC upgrade judges only connected peers, whose stored addresses identify wrote.
- **Every other write into a strand node's address book.** Five call sites of `mergeStrandPeerAddrs` plus the FRET re-merge; each passes one peer's complete set rather than a delta, so the per-group keep-if-that-is-all-it-has rule is never evaluated against a partial view. `remergeUnrecordedFormationAddrs` filters by peer, not by address, which is what makes that true for the formation-carried half.
- **The two libp2p facts the new doc prose asserts.** `DialQueue.dialPeer` joins a dial to a queued job by peer id regardless of the addresses it names, and `findExistingConnection` returns no open relayed connection when any dial address passes `isDirect` — which `/p2p-circuit/webrtc` does, since `isDirect` is `!Circuit.exactMatch`. Both read in the installed libp2p.
- **Docs that should have been touched.** `docs/network/relay.md` is the only one that describes the seed's contents or the WebRTC rule; `strand-addressing.md`, `formation.md`, `membership.md`, `node.md` and `getting-started.md` mention `bootstrapNodes` only for the control network, and the topology coverage map needed nothing because no scenario file was added or renamed.
- **No import cycle** from `peer-addr-book.ts` → `peer-dial.ts`: `peer-dial.ts` imports only `control-stream.ts`, `link-budget.ts` and `describe-thrown.ts`.
- **The admission presenter's filter is a second application of one the seed already made** — its `bootstrapAddrs` is `StartStrandConfig.bootstrapNodes`, so given that contract it can never drop anything. Left in place: the presenter takes its dependencies structurally, so the guard belongs at that boundary, and its comment is the place the open-connection-reuse reason is written down.

### Tests

No test added or removed by the review, and the implement pass's two are kept.

- `peer-addr-book.spec.ts` → `withoutWebrtcAddrsPerPeer` pins the only branching in the change, the per-machine keep, on a specification the relay doc states (a machine reachable no other way is still dialed) and in a shape the integration scenario cannot reach, since both of its machines publish both address shapes. It is non-vacuous: a list-wide filter fails it.
- The relay-only arm's `WRITABLE_MS` (10 s) budget is the reproduction's real guard. The 60 s gate let a 40.5 s regression of exactly this shape pass unnoticed; 248-271 ms measured against a 10 s ceiling leaves a slow machine room and a regression none.
- Nothing was added for the FRET re-merge fix: a test would have to assert which addresses a libp2p peer store holds after a pass whose input is a verified FRET record, and the honest version of that assertion is the one the class ticket's sorter would make true everywhere. The scenario that could observe it is `webrtc-ice-failure-falls-back-to-relay`, which is green.

### Lint, types, tests

- `yarn lint` (ESLint plus `check:docs`) and `yarn typecheck` across all workspaces: green.
- `yarn workspace @serfab/cadre-core test`: 206 files, 2797 passed, 1 skipped.
- `webrtc-ice-failure-falls-back-to-relay` (both arms), `strand-formation-cross-party-seed`, `strand-relay-only-restart-reconverges`, `blind-relay-phone-to-phone-e2e`: 9 passed, 2 skipped (two opt-in arms behind environment flags). The last three were run because they exercise the FRET re-merge the review changed.
- The rest of the integration suite was not re-run, and the reason is checkable rather than a guess: `webrtc-ice-failure-falls-back-to-relay` is the only scenario in the suite that configures a WebRTC transport at all, and both filters are no-ops on a list with no WebRTC address in it.

### Known gaps carried forward

- **The release gate (`yarn check` from `C:\`) has not been run and cannot be green yet.** `joiner-first-commit-over-slow-relay.integration.ts`'s two restart arms fail with `Timeout waiting for every row the joiner committed alone is readable on the founder after the joiner restarts after 180000ms` — the exact test names and error string that `implement/1-a-woken-closed-strand-machine-refuses-on-evidence-it-does-not-have` is filed for, confirmed against that ticket's own report. Not re-reported through `tickets/.pre-existing-error.md`, and not re-run here. The gate is owed once that ticket lands.
- **No end-to-end coverage of a machine reachable only over WebRTC.** The unit test above is a list-shape assertion, not a connection, and nothing in the suite forms a strand between two machines whose only published address needs ICE. Noted by the implement pass and still true.
- **The seed filter's effect is observed only through the scenario**, not by asserting the list handed to `createLibp2pNode`. A refactor that re-resolved a seed downstream of `resolveCohortSeed` would pass the unit suite.
