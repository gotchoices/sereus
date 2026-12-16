description: Every network node Sereus builds can hold only 16 connections and no setting lets the person running it raise that number, so in larger groups machines are turned away; a machine that forwards traffic for its group offers room for 128 others but can stay connected to only 16.
architecture: docs/cadre/node.md#network-options
files: packages/cadre-core/src/types.ts (`NetworkConfig`), packages/cadre-core/src/connection-limits.ts (new), packages/cadre-core/src/link-budget.ts (`optimysticDialLimits`, `OptimysticDialLimits` — read, not changed), packages/cadre-core/src/relay-server.ts (`PARTY_RELAY_MAX_RESERVATIONS`, `ResolvedRelayServer`), packages/cadre-core/src/cadre-node.ts (line ~3145, the `optimysticDialLimits` spread in `buildControlNodeOptions`), packages/cadre-core/src/strand-instance-manager.ts (line ~1625, the same spread in `buildStrandRuntime`), packages/cadre-core/src/index.ts, packages/cadre-core/test/cadre-node-control-node-options.spec.ts, docs/cadre/node.md, docs/network/relay.md
repro: verified
----

# A host can state connection counts, and a relay-running node holds as many connections as it grants slots

Reported as gotchoices/sereus#83. Filed from `fix/cadre-nodes-take-a-host-set-connection-limit`, which also folded in the backlog ticket `bug-party-run-relay-holds-fewer-peers-than-the-slots-it-grants` — both arms change the same site, so they are one ticket with two arms.

Two further tickets carry the operator surface: `cadre-cli-operators-set-the-connection-counts` (the `cadre.json` key and the environment variables) and `hosted-and-container-nodes-carry-the-connection-counts` (cadre-host and cadre-provider). Neither can start before the field name here exists.

## What is wrong

Every libp2p node cadre-core builds — the control node and every strand node — gets its `NodeOptions.connectionManager` from `optimysticDialLimits` in `link-budget.ts`, which fills two fields, `addressDialTimeout` and `dialTimeout`. Both are deadlines derived from the declared link. No connection COUNT is stated anywhere, so Optimystic applies its own default of 16 (`DEFAULT_MAX_CONNECTIONS` in `@optimystic/db-p2p`'s `connection-monitor.ts`, chosen for a leaf machine that talks to its cohort and a relay and nothing else; libp2p's own default is 300 on Node and 100 in a browser build). Past the count libp2p refuses an inbound connection before any cadre code runs, logging `connection from … refused - maxConnections exceeded`, and closes open connections to get back under the limit. Nothing in cadre reports either.

Two consequences, which this ticket fixes together:

- **Arm 1 — no host can raise it.** `NetworkConfig` has no field for a count, so a deployment where every machine talks to more than 16 others has no setting to change. The reporter ran 22 peers as Node daemons: at 16, six joiners failed with `join-unreachable` after 305 s and the two processes logged 1424 refusals and 503 prunes in about 10 minutes; a fresh run with every node raised to 64 joined 21 of 21 with no refusals and no prunes, nodes holding up to 38 connections.
- **Arm 2 — a relay-running node holds fewer connections than it grants slots.** A machine that cannot accept incoming connections reserves a slot on a relay, and holding that slot needs an open connection to the relay — so a relay needs both a slot and a connection per machine it serves. Cadre sizes these in two places that disagree: `PARTY_RELAY_MAX_RESERVATIONS` (128 slots, `relay-server.ts`) against Optimystic's 16 connections. The 17th machine is refused before any relay code runs, so it never reserves, never gets a circuit address, and the rest of the party cannot reach it — while the relay reports free slots. Both node kinds that run a relay server are affected, each with its own count: the control node of an always-on machine, and every strand node of a `server`-class machine.

Not affected: the dedicated relay container (`ops/docker/libp2p-infra`) and the test harness's relay, which build their node with libp2p directly rather than through Optimystic and so keep libp2p's larger default. The three node build sites outside cadre-core are owned by `debt-libp2p-nodes-built-outside-cadre-core-miss-the-ping-defaults`; whatever shape that ticket settles carries the count too.

## Reproduced

Verified on master at `a73e16c4` with `@optimystic/db-p2p` 1.34.0, as a pure unit test on `buildControlNodeOptions` (the private config-to-options mapping `cadre-node-control-node-options.spec.ts` already drives — no libp2p node is started):

- `options.connectionManager` has exactly the keys `['addressDialTimeout', 'dialTimeout']`. No count is stated, so the node runs at 16.
- A `server`-class node's `options.relayServerInit.reservations.maxReservations` is 128 while `options.connectionManager.maxConnections` is `undefined` — 128 slots against 16 connections, in one options object.

Both assertions are RED on master and are what the new spec below pins.

## What to build

### The setting

Add one field to `NetworkConfig` in `types.ts`, beside `connectionMonitor` and `linkRoundTripMs` (the other settings that describe the machine rather than one node, and that the control node and every strand node share):

```typescript
/** The three counts that decide which inbound connections a node accepts at all. */
connectionCounts?: Pick<Libp2pConnectionLimits, ConnectionCountField>;
```

Both types come from `@optimystic/db-p2p`, imported as types the way `Libp2pConnectionMonitorInit` already is in `types.ts`, so an app needs no direct `libp2p` dependency and a count added upstream widens this field rather than being silently dropped. `ConnectionCountField` names `maxConnections`, `inboundConnectionThreshold` and `maxIncomingPendingConnections`; re-export it from `index.ts` alongside the field so an embedder can name the type.

Decisions taken here, which the fix stage weighed and which should not be re-opened without a reason:

- **The name is `connectionCounts`, not `connectionLimits`.** db-p2p's own `Libp2pConnectionLimits` covers the three deadlines as well as the three counts, and cadre OWNS those deadlines — they are derived from `linkRoundTripMs`, and a hand-written millisecond value is the defect `link-budget.ts` exists to make impossible to reintroduce. A cadre field called `connectionLimits` would read as a place to state a deadline. `connectionCounts` says what it holds, and matches db-p2p's `ConnectionCountField`.
- **All three counts are exposed, not just `maxConnections`.** Forwarding one count costs the same code as forwarding three, and exposing a field is not the same as changing a default — every count stays absent unless the host sets it. `inboundConnectionThreshold` (inbound connections per second from one remote host; libp2p's default is 5) is what governs several nodes on one machine reconnecting together after a relay restart, which is exactly the cadre-host and multi-daemon case.
- **One value for the control node and every strand node,** as `connectionMonitor` and `linkRoundTripMs` are. The reporter needed both raised, and arm 2 already differentiates the two kinds where it matters, because each resolves its own relay server.

### Where the counts travel: a new module, not `optimysticDialLimits`

Do NOT route the counts through `optimysticDialLimits`. That helper is named and documented as deadlines, its module is declared the only place a new deadline over the link should be written, and it is exported from `@serfab/cadre-core` and called with one argument by two integration scenarios. Leave it and `OptimysticDialLimits` unchanged.

Add `packages/cadre-core/src/connection-limits.ts`, which is the one thing both build sites call:

```typescript
/** The deadlines and the counts one node states to Optimystic, in the shape `NodeOptions` takes. */
export interface NodeConnectionLimits {
  connectionManager: OptimysticDialLimits['connectionManager'] & Pick<Libp2pConnectionLimits, ConnectionCountField>;
  rpcDeadlines: OptimysticDialLimits['rpcDeadlines'];
}

export function resolveNodeConnectionLimits(
  network: NetworkConfig | undefined,
  relayServer: ResolvedRelayServer
): NodeConnectionLimits;
```

It calls `optimysticDialLimits(network?.linkRoundTripMs)` for the deadlines and merges the resolved counts into `connectionManager`. A count the host leaves unset, on a node that runs no relay server, must be ABSENT from the returned object rather than present as `undefined` — the spec below asserts the key set, and an explicit `undefined` would read to a later reader as a stated value. cadre-core does not re-validate any count: db-p2p's `assertConnectionCount` already refuses anything that is not a whole number at or above 1, at node construction, with its own message naming the field.

Both build sites then replace their `...optimysticDialLimits(…)` spread with `...resolveNodeConnectionLimits(network, relayServer)` — one line each, and `relayServer` is already in scope at both (`cadre-node.ts` reads `this.relayServer`, resolved in the constructor; `strand-instance-manager.ts` has the local `relayServer` from `resolveRelayServer`). One call per site is the point: no site can forget the counts.

A new module rather than a function in `link-budget.ts` because the counts are not deadlines (db-p2p's own comment at its default says so) and because the answer needs the relay server's resolved slot count, which the budget module has no business importing.

### Arm 2: the floor a relay-running node cannot go below

Put the floor beside the slot count it derives from, in `relay-server.ts` — that module already resolves the reservation settings once for both node kinds, and already holds the sibling rule tied to the same store size (the cap for unknown peers has to stay below it). Export something of this shape:

```typescript
/** Connections a node running this relay server must hold, or `undefined` when it runs none. */
export function relayConnectionFloor(relayServer: ResolvedRelayServer): number | undefined;
```

It reads `relayServer.init.reservations.maxReservations` — the RESOLVED count, not `PARTY_RELAY_MAX_RESERVATIONS` — so an embedder who raises `maxReservations` through `network.relayServerInit` cannot leave the connection count behind. `resolveNodeConnectionLimits` then sets `maxConnections` to the larger of the host's stated count and this floor, as arm 2's requirement asks. With no relay server, the floor does not apply and an unset count stays absent.

**The floor is the slot count itself, not the slot count plus an allowance.** libp2p's `maxConnections` counts a node's own outbound connections too — its cohort siblings, its own relays — so in principle a relay-running node needs its slots plus whatever it dials. That addition cannot be derived: a node's dials to owner and backbone members are not bounded by any setting, so any number put there would be invented, and this repo does not state unmeasured magnitudes. The slot store is already sized with headroom over a realistic party (`PARTY_RELAY_MAX_RESERVATIONS`'s own comment: 128 covers ten NAT'd machines serving eleven strands each, with the 8-slot unauthorized budget still free on top), so the slot count in practice carries room for the node's own dials. Record the residue as a `NOTE:` tripwire at the floor's site: a relay-running node's own outbound dials share this budget, so if a party ever fills its reservation store the node's own cohort dials compete with reservers — raise `relayServerInit.reservations.maxReservations` or state `network.connectionCounts.maxConnections` above it.

**Warn when a stated count is raised to the floor.** An operator who writes `maxConnections: 32` on a node granting 128 slots is running a node that does not do what their config says, and silently replacing an operator's number is not what this repo does elsewhere. Warn once at resolution, naming both numbers and why the floor wins, the way `warnIfAnnounceAddrsDiscardRelay` warns in `cadre-node.ts`. A stated `NaN` survives `Math.max` unchanged and is still refused downstream by `assertConnectionCount`, so the warning does not need to guard against it.

### What is NOT changed

**The default for an ordinary node stays Optimystic's 16.** With nothing set and no relay server running, no count reaches Optimystic and a node still runs at 16. The reporter's evidence shows that ordinary member nodes held 16 and as many as 38 control connections where the control cohort's target degree is 6 — it does not show WHY, and until that is explained a different default would be a number chosen from one host's runs. The reporter also saw the two elections after a 21-of-21 join at 64 time out at 900 s with the relay at 87% median CPU and the host swapping, and has not separated that from cohort size or host load, so a raised count is not known to be free. Choosing a different default is a separate decision that needs the degree-6-versus-38 explanation first; do not fold it in here.

Whether the edge node should state a count of its own for phones is likewise out of scope. An app reaches the new field today through the platform's `configure` hook over the whole `CadreNodeConfig` (`edge-node/platform.ts`), with no further change.

## The test

One spec, in `packages/cadre-core/test/cadre-node-control-node-options.spec.ts` — it already drives `buildControlNodeOptions` as a pure unit test with no node started, no database opened and no filesystem touched, and already asserts `connectionMonitor`'s default-and-replace behaviour, which is the same question in the same place. Do not add a file.

One test for the whole behaviour, asserting against `buildControlNodeOptions`:

- With nothing set on a `device`-class node (no relay server), `connectionManager`'s key set is exactly the two deadlines — no count key at all, so Optimystic's default applies.
- A stated `network.connectionCounts` reaches `connectionManager` with every set count, and leaves an unset one out.
- A `server`-class node's `connectionManager.maxConnections` is at least its own `relayServerInit.reservations.maxReservations`, read out of the same options object rather than compared against a constant — that is the assertion that cannot drift when either number changes.
- A `server`-class node whose `network.relayServerInit.reservations.maxReservations` raises the slot count follows it, and a stated count below the floor loses to the floor.

The strand node's half needs no second spec: `resolveNodeConnectionLimits` is one function and the strand build site makes one call to it, which is wiring and not a behaviour of its own. The reporter's own node:test file (`cadre-max-connections-not-configurable.test.mjs`, in the issue body) starts a real `CadreNode` on loopback and dials it from 18 plain libp2p peers; it is useful as a confirmation to run by hand once, but it is not worth the suite's run time next to the unit spec above, and it names the option `network.connectionLimits` rather than `connectionCounts`.

## Docs

- [Network options](../../docs/cadre/node.md#network-options) — a row in the options table for `connectionCounts`, and a sentence on what a node needs more than 16 connections for and that the default stays 16. The table's shape is Concern | Options | What to know.
- [What a party-run relay forwards](../../docs/network/relay.md#what-a-party-run-relay-forwards) — the connection count a party-run relay holds and that it follows the slot count rather than being stated separately.
- [Limits and accepted tradeoffs](../../docs/network/relay.md#limits-and-accepted-tradeoffs) — the item "The cap for unknown peers and the store size are kept apart by hand" now has a sibling that is NOT kept apart by hand. Restate it so a reader can tell which of the two rules tied to the reservation store is derived and which is still manual; do not drop it, because the unauthorized cap is still the embedder's to keep below the store size.
- [Relay servers on strand nodes](../../docs/network/relay.md#relay-servers-on-strand-nodes) — note that a strand node's own count follows its own slot count, if the forwards section does not already cover it.

Keep both documents inside the 6,000-word budget (`yarn check:docs`, part of `yarn lint`); `docs/cadre/node.md` is at about 6,244 raw words today and passes, so the check counts less than `wc -w` does — run it rather than guessing.

## TODO

- Add `NetworkConfig.connectionCounts` to `packages/cadre-core/src/types.ts`, typed `Pick<Libp2pConnectionLimits, ConnectionCountField>` from `@optimystic/db-p2p`, documented on the terms the neighbouring `connectionMonitor` and `linkRoundTripMs` fields are: what it governs, that an unset count takes Optimystic's default of 16, that cadre does not validate it and db-p2p refuses a bad value at node construction, and that a relay-running node takes the larger of this and its slot count.
- Export `ConnectionCountField` from `packages/cadre-core/src/index.ts`.
- Add `relayConnectionFloor` to `packages/cadre-core/src/relay-server.ts`, reading the RESOLVED `maxReservations`, with the `NOTE:` tripwire about the node's own outbound dials sharing the budget.
- Add `packages/cadre-core/src/connection-limits.ts` with `NodeConnectionLimits` and `resolveNodeConnectionLimits`, merging the host's counts and the relay floor over `optimysticDialLimits`' deadlines, leaving an unset count absent, taking the larger of a stated count and the floor, and warning when the floor raises a stated count.
- Replace the `...optimysticDialLimits(…)` spread with `...resolveNodeConnectionLimits(…)` in `cadre-node.ts` (`buildControlNodeOptions`) and `strand-instance-manager.ts` (`buildStrandRuntime`), keeping the explanatory comment at each site accurate about what it now covers.
- Export `resolveNodeConnectionLimits` and `NodeConnectionLimits` from `packages/cadre-core/src/index.ts` if anything outside cadre-core needs them; leave them internal if not.
- Leave `optimysticDialLimits` and `OptimysticDialLimits` unchanged, so the two integration scenarios that call the helper with one argument keep compiling.
- Add the one spec to `packages/cadre-core/test/cadre-node-control-node-options.spec.ts` described under "The test".
- Update `docs/cadre/node.md` and `docs/network/relay.md` as described under "Docs".
- Run `yarn workspace @serfab/cadre-core test`, `yarn lint` and the repo's type check, and report any failure honestly in the review handoff.
