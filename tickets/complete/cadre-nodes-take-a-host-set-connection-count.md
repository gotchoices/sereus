description: A host can now state how many connections its nodes accept, and a machine that forwards traffic for its group automatically holds as many connections as it hands out slots, so larger groups stop turning machines away.
architecture: docs/cadre/node.md#network-options
files:
  - packages/cadre-core/src/types.ts (`ConnectionCounts`, `NetworkConfig.connectionCounts`)
  - packages/cadre-core/src/connection-limits.ts (new: `NodeConnectionLimits`, `resolveNodeConnectionLimits`)
  - packages/cadre-core/src/defined-entries.ts (new, from this review: the `undefined`-stripping spread helper both resolutions share)
  - packages/cadre-core/src/relay-server.ts (`relayConnectionFloor`)
  - packages/cadre-core/src/cadre-node.ts (`buildControlNodeOptions`), packages/cadre-core/src/strand-instance-manager.ts (`buildStrandRuntime`)
  - packages/cadre-core/src/index.ts (`ConnectionCountField` re-export)
  - packages/cadre-core/test/cadre-node-control-node-options.spec.ts
  - docs/cadre/node.md ("Network options"), docs/network/relay.md
----

# What landed

Both arms of gotchoices/sereus#83, at the one site they share: the `connectionManager` option every cadre-built libp2p node hands to Optimystic.

**A host can state the counts.** `NetworkConfig.connectionCounts` carries the three counts db-p2p calls `ConnectionCountField` — `maxConnections`, `inboundConnectionThreshold`, `maxIncomingPendingConnections`. Each is absent unless stated, so an unset `maxConnections` still takes Optimystic's default of 16. One value serves the control node and every strand node, as `connectionMonitor` and `linkRoundTripMs` do. `ConnectionCountField` is re-exported from `@serfab/cadre-core` so a program checking a config file against the field needs no db-p2p dependency.

**A relay-running node holds as many connections as it grants slots.** `relayConnectionFloor` in `relay-server.ts` reads the resolved `reservations.maxReservations`, so an embedder who raises it through `network.relayServerInit` cannot leave the connection count behind, and returns `undefined` for a node running no relay server. `resolveNodeConnectionLimits` raises `maxConnections` to that floor and warns when the floor overrides a stated count. The effective `maxConnections` of every `server`-class machine's nodes — its control node and each of its strand nodes, each running its own relay server — therefore goes from 16 to `PARTY_RELAY_MAX_RESERVATIONS` (128). That is the arm's requirement rather than a side effect: it is a limit, not an allocation, and the ordinary member node's default is untouched.

New module `connection-limits.ts` is the one thing both build sites call, so no site can state the deadlines and forget the counts. `optimysticDialLimits` and `OptimysticDialLimits` are unchanged, so the two integration scenarios that call the helper with one argument still compile.

# Review findings

## Checked

Read the implement diff of `ticket(implement): cadre-nodes-take-a-host-set-connection-count` before its handoff summary. Traced where a count can reach a node and where it cannot: `cadre-node.ts` resolves `this.relayServer` in the constructor, before `buildControlNodeOptions`, and `strand-instance-manager.ts` resolves its own from the same `resolveRelayServer` before `buildStrandRuntime` — so a strand node floors against its own slot count, not the control node's. `CadreNode` passes the whole `network` block through to the strand manager (`network: this.config.network`), so the counts reach strand nodes unfiltered. The edge node assembles `network` key by key and names no count, which is what the handoff says; confirmed `EdgeNodePlatform.configure` receives and returns the whole `CadreNodeConfig`, so an app can still set one.

Confirmed there is no third build site inside cadre-core: `createLibp2pNode` is called from exactly those two places, and both now make one call to `resolveNodeConnectionLimits`.

Checked the counts against db-p2p's own contract (`connection-monitor.ts`, `libp2p-node-base.ts`): an absent count really does fall through to `DEFAULT_MAX_CONNECTIONS`, the two arrival-rate counts are forwarded only when set, and `assertConnectionCount` refuses a non-integer or anything below 1 at node construction — so cadre re-validating nothing is right, and a `NaN` from a host's `Number(…)` is still refused rather than silently becoming a limit that refuses every inbound connection.

Docs: read both changed documents in full around the change. `docs/cadre/node.md`'s Admission row and `docs/network/relay.md`'s new paragraph agree with the code after this pass's fix (a relay-running node still holds *at least* its slot count). `packages/cadre-core/README.md` does not enumerate network options — it lists neither `linkRoundTripMs` nor `connectionMonitor` — so it owes nothing here. `docs/network/deadlines.md` owns deadlines, not counts, and makes no claim about which `connectionManager` fields cadre states. The one restatement removed from node.md to pay for the row (`storage.allotmentBytes`'s sentence) is still documented at its home, `docs/cadre/node-storage.md`, and node.md still names the option in its summary table and in the platform-contract section.

Tests: the one test the implementer added earns its place — the absent-by-default and relay-floor halves are the reproduction of both arms of #83, and the `maxIncomingPendingConnections` assertion pins the only branch in the `undefined`-stripping helper. Nothing was cut. One assertion was added for the defect found below.

Ran, all clean: `yarn typecheck` (every workspace plus the three coverage checks), `yarn lint` (ESLint + `check:docs`, 77 Markdown files), `yarn workspace @serfab/cadre-core test` (**222 files, 2,907 passed, 1 skipped** — the pre-existing skip), the touched spec alone (67 passed), and `yarn workspace @serfab/cadre-core build` so dependent packages' stale-build guard sees a fresh `dist`. `yarn dep-check` (knip, not part of `yarn check`) still fails at HEAD on its pre-existing list (`debt-dependency-check-gate-is-red`); nothing from this change or this pass appears in its output. No pre-existing test failure surfaced, so `tickets/.pre-existing-error.md` was not written.

## Found and fixed in this pass

**A small reservation store pulled a node below Optimystic's default.** `resolveMaxConnections` took `Math.max(stated ?? 0, floor)`, so with no count stated the floor became the count outright. A `server`-class machine whose embedder shrank `network.relayServerInit.reservations.maxReservations` to 8 — which `docs/network/relay.md`'s limits list contemplates, and which the new warning itself suggests ("lower `maxReservations`") — got `maxConnections: 8`, fewer than the 16 the same node holds with no relay server at all, and nothing said so. At `maxReservations: 0` it produced `maxConnections: 0`, which `assertConnectionCount` then refuses, so a configuration that boots today would have failed to start with an error naming a field the operator never set. The floor is now weighed against the count the node would really run at (a stated one, or `DEFAULT_MAX_CONNECTIONS` imported from db-p2p rather than written out here) and only ever raises; the comparison is written `!(floor > baseline)` so a stated `NaN` still reaches db-p2p's check instead of being replaced by the floor. One assertion was added to the existing spec: a `server` node with 8 slots and no stated count states no `maxConnections` at all. It fails without the fix.

**The `undefined`-stripping spread helper was written twice.** `definedCounts` in `connection-limits.ts` was `definedEntries` from `relay-server.ts` with the generic removed. Both spread a caller's partial settings over values that must survive an unset key, so the generic one moved to its own module, `defined-entries.ts`, and both resolutions import it.

**The relay floor's tripwire named only half of what shares the budget.** The `NOTE:` at `relayConnectionFloor` said a relay-running node's own outbound dials compete with reservers for `maxConnections`. A circuit dial also opens a connection to the relay itself, so every peer dialing *through* the relay competes too — on a strand node those are peers from other parties, which `docs/network/relay.md` says are bounded only by `maxReservations`. The NOTE now names both. The floor itself is unchanged: an allowance for either would be a number nobody measured.

**Two prose fixes.** The sentence in `docs/network/relay.md` explaining why a relay needs a slot and a connection per machine said "holding a slot is what the connection carries", which states nothing; it now says a machine holds its slot over that connection. `NetworkConfig.connectionCounts`'s comment said the resolution "takes the larger of the two", which after the fix above is not what it does.

## Found and filed

**The dedicated relay container grants more slots than it will hold connections** — the same mismatch as arm 2, at a site the implement ticket called "not affected". `ops/docker/libp2p-infra/src/main.ts` sets `maxReservations` to 500 (`RELAY_MAX_RESERVATIONS`) and states no `maxConnections`, so it keeps libp2p's own default; past that the relay refuses machines it still has free slots for. Filed as `backlog/debt-relay-nodes-built-outside-cadre-core-state-no-connection-count`, framed as the invariant rather than the instance, with the measurement left to whoever picks it up because that container is a libp2p major behind its clients. `repro: static`. Not fixed here: it builds with libp2p directly and shares no code with cadre-core, and the party-run relay is what #83 reported.

## Found and recorded, not filed

**`docs/cadre/node.md` is at 5,998 of the gate's 6,000 words** — measured with the counter `scripts/check-docs.mjs` uses. The implement stage paid for the `connectionCounts` table row by deleting node.md's restatement of `storage.allotmentBytes`, whose home is `docs/cadre/node-storage.md`. That is the pattern `backlog/debt-cadre-node-doc-at-its-word-budget` exists to record, so this is its next arm rather than a new ticket; the arm is appended there with the measurement. The handoff asked for a judgement between a split ticket and "the row is enough": the split ticket already exists, and splitting node.md inside a connection-count change was correctly not attempted. Neither sibling ticket of this chain writes to node.md, so nothing queued is blocked on it.

**The warning repeats once per node built, not once per machine.** A `server`-class machine running eleven strands with a count below its slot count warns twelve times at start. Left as is: each warning names that node's own slot count, which can differ, and the resolution has no machine-wide seam to warn from. Not worth a code comment at the site — the per-node call is visible in the two call sites' own comments.

## Not found

No resource to clean up and no error path of its own: the resolution allocates nothing, performs no I/O and cannot throw (every value it reads is already resolved or validated downstream). No type-safety gap left: the only cast is inside the shared `definedEntries`, which is the pre-existing one that moved. File sizes are not a concern here — `connection-limits.ts` is 97 lines and `defined-entries.ts` is 10. The implement stage's own two caveats both hold up: the ordinary node's default is untouched, and the three node build sites outside cadre-core are genuinely out of this change (the one that is *not* fine is filed above).

## Validation by hand that is still owed

Unit assertions pin the options a node is built with; nothing here started a real node. Worth one confirmation on real hardware, from the implement handoff: dial an always-on node from more than 16 peers and confirm all reserve (on master the 17th was refused while the relay reported free slots), and start a party larger than 16 machines with `network.connectionCounts.maxConnections` raised and confirm no `connection from … refused - maxConnections exceeded`. The operator surface for that arrives with `cadre-cli-operators-set-the-connection-counts`; until it lands an embedder sets the field directly.

# What the next tickets need

`cadre-cli-operators-set-the-connection-counts` and `hosted-and-container-nodes-carry-the-connection-counts` can both start: the field is `network.connectionCounts`, and the type to check a config file against is `ConnectionCountField` (or `ConnectionCounts`), both exported from `@serfab/cadre-core`.
