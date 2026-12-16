description: A host can now state how many connections its nodes accept, and a machine that forwards traffic for its group automatically holds as many connections as it hands out slots, so larger groups stop turning machines away.
architecture: docs/cadre/node.md#network-options
files: packages/cadre-core/src/types.ts (`ConnectionCounts`, `NetworkConfig.connectionCounts`), packages/cadre-core/src/connection-limits.ts (new), packages/cadre-core/src/relay-server.ts (`relayConnectionFloor`), packages/cadre-core/src/cadre-node.ts (~line 3144), packages/cadre-core/src/strand-instance-manager.ts (~line 1625), packages/cadre-core/src/index.ts, packages/cadre-core/test/cadre-node-control-node-options.spec.ts, docs/cadre/node.md, docs/network/relay.md
----

# What landed

Both arms of gotchoices/sereus#83, at the one site they share: the `connectionManager` option every cadre-built libp2p node hands to Optimystic.

**Arm 1 — a host can state the counts.** `NetworkConfig.connectionCounts` (new) carries the three counts db-p2p calls `ConnectionCountField`: `maxConnections`, `inboundConnectionThreshold`, `maxIncomingPendingConnections`. Every count is absent unless stated, so an unset `maxConnections` still takes Optimystic's 16. One value serves the control node and every strand node, as `connectionMonitor` and `linkRoundTripMs` do.

**Arm 2 — a relay-running node holds as many connections as it grants slots.** `relayConnectionFloor` in `relay-server.ts` reads the RESOLVED `reservations.maxReservations` (so an embedder raising it through `network.relayServerInit` cannot leave the connection count behind) and returns `undefined` for a node running no relay server. `resolveNodeConnectionLimits` takes the larger of a stated count and that floor, and warns when the floor overrides a stated one.

**Where it travels.** New module `connection-limits.ts` holds `NodeConnectionLimits` and `resolveNodeConnectionLimits(network, relayServer)`: it calls `optimysticDialLimits` for the deadlines and merges the counts into `connectionManager`. Both build sites now make exactly one call — `cadre-node.ts` → `buildControlNodeOptions` (with `this.relayServer`) and `strand-instance-manager.ts` → `buildStrandRuntime` (with its own local `relayServer`). `optimysticDialLimits` and `OptimysticDialLimits` are unchanged, so the two integration scenarios calling the helper with one argument still compile.

## Deviations from the ticket, and why

- **A `ConnectionCounts` type alias was added** in `types.ts` (`Pick<Libp2pConnectionLimits, ConnectionCountField>`), because that expression would otherwise be written out five times across two modules. The public shape is identical; `ConnectionCountField` is re-exported from `index.ts` as the ticket asked, and `ConnectionCounts` rides out on `export * from './types.js'`.
- **`resolveNodeConnectionLimits`, `NodeConnectionLimits` and `relayConnectionFloor` are NOT exported** from `index.ts`. Nothing outside cadre-core calls them, and the ticket said to leave them internal in that case.
- **The documentation sentence the ticket asked for does not exist in `docs/cadre/node.md`.** See the next section — it is the one thing a reviewer should weigh.

## The one thing to weigh: `docs/cadre/node.md` is at the word gate's ceiling

`docs/cadre/node.md` measured **5,997 words of the gate's 6,000** before this change (`yarn check:docs` counts prose, list items and tables, not fenced code). Three words of headroom. The ticket asked for a table row *and* a sentence; the row alone costs about 30 words.

What was done instead:

- `connectionCounts` is named in the **Admission** row (`connectionGater`'s row — db-p2p calls these counts "admission limits", and that is the question they answer), with its default of 16 and the relay-slot floor, linked to the relay document.
- The behavioural detail — that libp2p refuses inbound connections past the count before any cadre code runs, closes open ones to get back under it, and reports neither — lives in `docs/network/relay.md` (the relay half) and in the `NetworkConfig.connectionCounts` source comment, which the Configuration section already names as each option's contract.
- To pay for the row, **two restatements were removed from node.md's Storage summary**: the sentence restating `storage.allotmentBytes`, whose home is [The storage allotment](../../docs/cadre/node-storage.md#the-storage-allotment) and which the same section already links out for, and two words in the pointer sentence beneath it. These are the only edits in this change outside the ticket's scope. Reviewer: if you would rather have them back, the row has to shrink or the document has to split.

node.md is now **5,998 words**. The next option anyone documents there cannot fit, and the gate's own message prescribes the remedy ("Split it by topic") — the precedent is `docs/cadre/node-storage.md`, already split out of this document. Splitting it was deliberately NOT done here: it moves a topic four other documents link into, which is a decision with its own blast radius and does not belong in a connection-count change. **This is the finding most worth a judgement call** — either a `debt-` ticket to split node.md, or an explicit decision that the table row is enough.

## Behaviour change a reviewer should see

**Every `server`-class node's effective `maxConnections` goes from 16 to 128** (`PARTY_RELAY_MAX_RESERVATIONS`), and so does every strand node of such a machine, because each runs its own relay server. That is arm 2's requirement, not a side effect — but it is a default change on a whole node class, so it should be a conscious one. It is a limit rather than an allocation: libp2p holds no state for a connection nobody opens, and a machine serving eleven strands has twelve nodes each *permitted* 128 connections, not holding them. The ordinary member node's default is untouched: with nothing set and no relay server, no count reaches Optimystic and the node still runs at 16, as the ticket required.

## Tests

One test added, in `packages/cadre-core/test/cadre-node-control-node-options.spec.ts` → "network passthrough":

| Test | What it pins |
|---|---|
| `states no count by default, forwards the ones set, and floors a relay-running node at its slot count` | Four things in one behaviour: a `device` node's `connectionManager` key set is exactly `['addressDialTimeout', 'dialTimeout']` (no count key, so Optimystic's 16 applies); stated counts reach `connectionManager` and an unset one stays absent; a `server` node's `maxConnections` equals its own `relayServerInit.reservations.maxReservations` read out of the SAME options object (plus a guard that the slot count is a real number above 16, so two `undefined`s cannot satisfy it); and a raised `maxReservations` carries the count with it while a smaller stated count loses to the floor, with the warning naming both numbers. |

No second spec for the strand node: `resolveNodeConnectionLimits` is one function and the strand site makes one call to it, which is wiring. The reporter's 18-dialer `node:test` reproduction (in the issue body) was not adopted — it starts a real `CadreNode` and is not worth the suite's run time beside the unit assertions; it is a useful by-hand confirmation, and note it names the option `network.connectionLimits` rather than `connectionCounts`.

## How to validate by hand

- **The setting reaches a node.** Start two `cadre-cli` nodes with `network.connectionCounts.maxConnections` raised (the config-file key is the sibling ticket `cadre-cli-operators-set-the-connection-counts`; until it lands, an embedder sets the field directly) and confirm no `connection from … refused - maxConnections exceeded` in a party larger than 16 machines.
- **The relay floor.** Run an always-on node, dial it from more than 16 peers, and confirm all reserve. On master the 17th was refused before any relay code ran while the relay still reported free slots.
- **The warning.** Build a `server`-class node with `connectionCounts.maxConnections: 32` and watch for the warning naming 32 and 128.
- **A bad count is still refused.** `connectionCounts.maxConnections: 0` must throw from db-p2p at node construction (`CadreNode.start()`), with a message naming `connectionManager.maxConnections` — cadre adds no check of its own.

## Tripwires parked

- **`relay-server.ts`, at `relayConnectionFloor`** — `NOTE:` a relay-running node's own outbound dials share this budget. The floor is the slot count with no allowance added, because a node's dials to its owner and backbone members are bounded by no setting and any allowance would be unmeasured. If a party ever fills its reservation store, the node's own cohort dials compete with reservers; the remedy is raising `maxReservations` or stating a count above it.

## Validation run

- `yarn workspace @serfab/cadre-core test` — 222 files, 2,907 passed, 1 skipped. No failures, pre-existing or otherwise.
- `yarn lint` (ESLint + `check:docs`) — clean, 77 Markdown files OK.
- `yarn typecheck` (every workspace, plus the three coverage checks) — clean.
- `yarn workspace @serfab/cadre-core build` — clean, so dependent packages' stale-build guard sees a fresh `dist`.
- `yarn dep-check` (knip; not part of `yarn check`) fails at HEAD with a long pre-existing list of unused exports across other packages. Nothing from this change appears in its output.

## What was deliberately left out

- **No change to the default for an ordinary node.** The reporter's evidence shows member nodes holding up to 38 control connections against a control-cohort target degree of 6, and does not explain why; and the 64-connection run's two elections timed out at 900 s with the relay at 87% median CPU and the host swapping, which has not been separated from cohort size or host load. Choosing a different default needs the degree-6-versus-38 explanation first.
- **The edge node states no count of its own.** An app reaches the field through the platform's `configure` hook over the whole `CadreNodeConfig`.
- **The three node build sites outside cadre-core** (the dedicated relay container and the test harness's relay) are untouched; they build with libp2p directly and keep its larger default. `debt-libp2p-nodes-built-outside-cadre-core-miss-the-ping-defaults` owns them.
- **The operator surface.** `cadre-cli-operators-set-the-connection-counts` (the `cadre.json` key and the environment variables) and `hosted-and-container-nodes-carry-the-connection-counts` (cadre-host, cadre-provider) can both start now: the field is `network.connectionCounts`, and the type to check a config file against is `ConnectionCountField` (or `ConnectionCounts`), exported from `@serfab/cadre-core`.
