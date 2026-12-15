description: Every network node Sereus builds can hold only 16 connections, and no setting lets the person running it raise that number. In larger groups machines are turned away and cannot join, and a machine that forwards traffic for its group offers room for 128 others but can stay connected to only 16.
architecture: docs/cadre/node.md#network-options
files: packages/cadre-core/src/link-budget.ts (`optimysticDialLimits`, `OptimysticDialLimits`), packages/cadre-core/src/types.ts (`NetworkConfig`), packages/cadre-core/src/cadre-node.ts (control node build, the `optimysticDialLimits` spread), packages/cadre-core/src/strand-instance-manager.ts (strand node build, the same spread), packages/cadre-core/src/relay-server.ts (`PARTY_RELAY_MAX_RESERVATIONS`, `resolveRelayServer`), packages/cadre-cli/src/config/schema.ts (the `network` block), packages/cadre-cli/src/config/types.ts, packages/cadre-cli/src/config/env.ts (`ENV_MAPPINGS`), packages/cadre-host/src/orchestrator/host-process-orchestrator.ts (`buildChildConfig`), packages/cadre-provider/src/service/container-env.ts, docs/cadre/node.md, docs/network/relay.md, ../optimystic/packages/db-p2p/src/connection-monitor.ts (`DEFAULT_MAX_CONNECTIONS`, `ConnectionCountField`, `assertConnectionCount`; read only)
repro: static
----

# Cadre nodes take a connection count from the host, and a relay node holds as many connections as it grants slots

Reported as gotchoices/sereus#83. This ticket also replaces the backlog ticket `bug-party-run-relay-holds-fewer-peers-than-the-slots-it-grants`, whose content is the second arm below. The two arms change the same site.

## The site

Every libp2p node cadre-core builds (the control node and every strand node) gets its `NodeOptions.connectionManager` from one helper, `optimysticDialLimits` in `packages/cadre-core/src/link-budget.ts`. It fills two fields, `addressDialTimeout` and `dialTimeout`, both deadlines derived from the declared link. It is spread into the node options at the control node build in `cadre-node.ts` and at the strand node build in `strand-instance-manager.ts`.

`NetworkConfig` in `packages/cadre-core/src/types.ts` has no field for a connection count. So no count reaches Optimystic, and Optimystic applies its own default:

- `DEFAULT_MAX_CONNECTIONS` = 16 (`@optimystic/db-p2p` `connection-monitor.ts`), chosen for "a leaf machine — often a phone — that talks to its cohort and a relay and nothing else". libp2p's own default is 300 on Node and 100 in a browser build.
- Since Optimystic 1.32.0, `NodeOptions.connectionManager` accepts three counts: `maxConnections`, `inboundConnectionThreshold` (inbound connections per second from one remote host; libp2p default 5) and `maxIncomingPendingConnections` (inbound connections mid-upgrade at once; libp2p default 10). db-p2p exports the type `ConnectionCountField` naming these three, and `assertConnectionCount` refuses any count that is not a whole number of at least 1 at node construction.

Past the count, libp2p refuses an inbound connection before any cadre code runs, and logs `connection from … refused - maxConnections exceeded`. It also closes open connections to get back under the limit. Nothing in cadre reports either.

Checked on master at `629717ea` (cadre-core 2.4.0, `@optimystic/db-p2p` 1.33.0): no file in `packages/cadre-core/src/` mentions `maxConnections`, and the helper and both spread sites are as the issue quotes them.

## Arm 1: a host-set count for every node

### What the reporter saw

The reporter ran 22 peers as Node daemons on one machine, every host node a `device`-class member running no relay server, with all peers reaching each other through one separate relay raised to 256 connections. Their figures, not reproduced here:

- At the default of 16, 15 of 21 joins succeeded. Six joiners failed with `join-unreachable` after 305 s because no member answered the redemption. Every voter peer held exactly 16 control connections.
- In an A/B run on the same network (cap raised by a local edit to `optimysticDialLimits`), the cap-16 phase logged 937 + 487 `maxConnections exceeded` refusals and 373 + 130 prunes across the two processes in about 10 minutes, and one more join failed. The cap-64 phase logged none of either, and four joins that had failed succeeded in 58 to 70 s. The phases ran in a fixed order and the cap-64 phase retried joiners that had already failed once, so the reporter calls this strong evidence rather than proof.
- A fresh run with every node at 64 joined 21 of 21, with no refusals or prunes. Nodes held up to 37 to 38 connections.
- In that same run, the next two elections timed out at 900 s, with the relay at 87% median CPU and the host swapping. The reporter has not separated that from cohort size or host load. A raised count is therefore not known to be free.

The reporter's apps (React Native) still run at 16, because the local edit only reaches Node hosts.

### What is not explained

The control cohort's target degree is 6 ([Network options](../../docs/cadre/node.md#network-options)), yet ordinary member nodes held 16 or more control connections and as many as 38 when allowed. The evidence shows that they did, not why. This ticket therefore does not change the default for ordinary nodes; it makes the count settable. Choosing a different default is a separate decision that needs that explanation first.

### Requirements

- A host can state connection counts in `NetworkConfig`, and the stated values reach the control node and every strand node.
- A count the host leaves unset is absent from what cadre passes to Optimystic, so Optimystic's default applies. With nothing set, a node still runs at 16.
- cadre-core does not re-validate the counts. db-p2p's `assertConnectionCount` already refuses a bad value at node construction, with its own message.
- Every program that runs a node gives its operator a way to set the count (see "Operator plumbing" below). A setting that only an embedder writing TypeScript can reach does not help a cadre-host or cadre-provider operator.

## Arm 2: a relay-running node holds as many connections as it grants slots

Moved from `bug-party-run-relay-holds-fewer-peers-than-the-slots-it-grants`.

### Two numbers that disagree

A machine that cannot accept incoming connections gets an address by reserving a slot on a relay. Holding that slot needs an open connection from that machine to the relay, so the relay needs both a slot and a connection for every machine it serves.

Cadre sizes these in two places that do not agree:

- **Slots.** Every party-run relay grants up to `PARTY_RELAY_MAX_RESERVATIONS` (128) reservations, set in `relay-server.ts` and documented in [What a party-run relay forwards](../../docs/network/relay.md#what-a-party-run-relay-forwards) as NAT'd machines × (1 + strands each) for one party. The source comment's example is ten machines serving eleven strands each (110 reservations).
- **Connections.** 16, Optimystic's default, as above.

Sixteen connections cannot carry 110 reservations, or even the 17 that two phones on eight strands each would ask for. The seventeenth machine is refused before any relay code runs, so it never reserves, never gets a circuit address, and the rest of the party cannot reach it, while the relay reports free slots.

Both node kinds that run a relay server are affected, each with its own count: the control node of an always-on machine, and every strand node of a `server`-class machine (`resolveRelayServer` is called for both). A strand node's peers come from other parties by design, so its connections fill from outside the party.

The dedicated relay container (`ops/docker/libp2p-infra`) and the test harness's relay are not affected. Both build their node with libp2p directly rather than through Optimystic, so they keep libp2p's larger default.

The relay half was found by reading code during the review of `adopt-optimystic-1-32-0`. It has not been observed on a wire; the reporter's relay was a separate process raised to 256. Before Optimystic 1.32.0 the 16 was hard-coded upstream, so this is not a regression.

### Requirements

- On a node that runs a relay server, the connection count is derived from the reservation count it grants, so a node that grants N slots cannot be configured to hold fewer than N connections. An embedder who raises `maxReservations` through `network.relayServerInit` must not be able to leave the connection count behind.
- When the host also states a count (arm 1), a relay-running node uses the larger of the two.
- The derivation lives in one place for both the control node and the strand nodes. `relay-server.ts` already resolves the reservation settings once for both, and already holds a sibling pairing on the same reservation store: the cap for unknown peers has to stay below the store size, recorded in [Limits and accepted tradeoffs](../../docs/network/relay.md#limits-and-accepted-tradeoffs) as "kept apart by hand". This would be the second rule tied to the store size, which is the reason to derive it rather than state another literal.

### Open questions for this arm

- What the derived count is: the reservation count plus the node's own outbound connections (its cohort, its own relays), or the reservation count alone.
- Whether the derivation sits beside the reservation settings in `relay-server.ts` or beside the other stated limits in `link-budget.ts`. Both reach the node through the same `connectionManager` object; `relay-server.ts` already owns the slot count.
- Whether the node logs when it raises a host-stated count to the derived one.

## A starting point exists

The issue's first comment carries a full diff against master `b61a4d91` (the four cadre-core files involved are unchanged since). It adds `NetworkConfig.connectionLimits?: Pick<Libp2pConnectionLimits, ConnectionCountField>`, adds a second parameter to `optimysticDialLimits` that copies each set count into `connectionManager` and leaves an unset one out, widens `OptimysticDialLimits.connectionManager` to match, and passes `network?.connectionLimits` at both spread sites. The reporter applied the same change to the 2.3.0 dist for their green run; they did not type-check the source change. It covers arm 1 in cadre-core only: no relay derivation and no operator plumbing.

Choices that diff makes, which the implementer should confirm or change rather than take as settled:

- **Field name and shape.** `connectionLimits` holding a `Pick` of db-p2p's type. db-p2p's own name for the bag is `Libp2pConnectionLimits`, and it also covers deadlines; a cadre field of the same name holding only counts may read as covering both.
- **Which counts are exposed.** All three, or only `maxConnections`. The reporter's evidence and test cover only `maxConnections`. `inboundConnectionThreshold` matters where many machines share one address (one NAT, one test host) and reconnect together after a relay restart, which is the cadre-host case of several hosted nodes on one machine.
- **Where the counts travel.** The diff routes them through `optimysticDialLimits`, whose name and doc describe deadlines; its own module calls counts "not deadlines". The counts could instead be a separate spread into the same `connectionManager` object, with the relay derivation from arm 2 beside them. The helper is exported from `@serfab/cadre-core` and called by two integration scenarios with one argument.
- **One value for control and strand nodes,** as `connectionMonitor` and `linkRoundTripMs` are, or a separate strand value. The reporter needed both raised.

## Operator plumbing

How a count reaches each kind of node today, checked on master:

- **Apps** build their node through cadre-core's edge node (`edge-node/edge-node.ts` `buildConfig`), which ends with the platform's optional `configure` hook over the whole `CadreNodeConfig` (`edge-node/platform.ts`; the hook's doc names `linkRoundTripMs` as one of its uses). A `NetworkConfig` field therefore reaches an app through that hook with no further change. Whether the edge node should state a count of its own for phones is not asked here.
- **cadre-cli** reads `cadre.json` through `@serfab/config-check`'s `objectOf`, which rejects any key not in its table. The `network` block in `packages/cadre-cli/src/config/schema.ts` lists its keys explicitly, so a count set in `cadre.json` is refused until the key is added there and to `config/types.ts`. `resolveNodeNetwork` in `commands/node-network.ts` spreads the checked block into the node's network config, so the key needs no other change in cadre-cli to reach cadre-core. `config/env.ts` also refuses any `CADRE_*` variable it does not know, so an environment variable needs its own entry in `ENV_MAPPINGS`.
- **cadre-host** writes each child's `cadre.json` in `buildChildConfig` (`host-process-orchestrator.ts`), which sets no `network` keys except through per-child environment variables for ports and reach. It removes every inherited `CADRE_*` variable before spawning ([Child configuration](../../docs/hosting/cadre-host.md#child-configuration)). So a hosted node cannot get a count until cadre-host carries one, from `host.config.json` or the hosted-node record.
- **cadre-provider** configures each container only through environment variables (`container-env.ts`), so it needs the `CADRE_*` variable above and a place in its own config to set it.

Whether cadre-host and cadre-provider get the setting in this ticket or in a follow-up is open. Without them, the hosts the reporter ran on cannot be configured.

## Related, not folded in

- `debt-libp2p-nodes-built-outside-cadre-core-miss-the-ping-defaults` owns the three node build sites outside cadre-core (`quereus-plugin-sereus` `connect.ts` and `connect-browser.ts`, the harness's `test-party.ts`). Those also take Optimystic's 16 and miss cadre's other settings; whatever shape that ticket settles carries the count too.

## How to confirm

`repro: static`: read from the code above, and the reporter's runs. The issue body carries a node:test file (`cadre-max-connections-not-configurable.test.mjs`) that starts a real `CadreNode` on loopback, reads `getMaxConnections()` from the control node and a solo-founded strand node, and dials the control node from 18 plain libp2p peers. On published 2.3.0, its two control tests pass and its three "RED until fixed" tests fail (16 where 64 was asked, 16 of 18 peers accepted); with the proposed diff all five pass. It names the option `network.connectionLimits`; only its `withMaxConnections` helper changes under another name. Running it, or an equivalent spec in cadre-core's own suite, on master confirms arm 1. Arm 2 needs a relay-running node and more than 16 reserving peers.

## Docs to update with the change

- [Network options](../../docs/cadre/node.md#network-options): the new option, its default, and when a node needs more than 16.
- [What a party-run relay forwards](../../docs/network/relay.md#what-a-party-run-relay-forwards): the connection count a party-run relay holds and how it follows the slot count; drop or restate the "kept apart by hand" item under [Limits and accepted tradeoffs](../../docs/network/relay.md#limits-and-accepted-tradeoffs) if the store-size rules are unified.
- cadre-cli, cadre-host and cadre-provider READMEs for any key or variable added.
