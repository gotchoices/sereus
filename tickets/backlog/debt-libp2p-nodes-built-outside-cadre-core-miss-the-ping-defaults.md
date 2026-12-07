description: Sereus now waits longer before deciding a peer has gone quiet, so a slow phone is no longer disconnected mid-sync. Three other places in the codebase build the same kind of network node and were not given that setting, so a slow phone talking to one of them can still be dropped.
architecture: docs/network/deadlines.md
files:
  - packages/quereus-plugin-sereus/src/connect.ts (`createNode`)
  - packages/quereus-plugin-sereus/src/connect-browser.ts (`createNode`)
  - packages/integration-tests/src/harness/test-party.ts (`createLibp2pNode` call)
  - packages/cadre-core/src/types.ts (`DEFAULT_CONNECTION_MONITOR`, the value to share)
  - packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/strand-instance-manager.ts (the two sites that already apply it)
  - packages/cadre-core/src/relay-addrs.ts (the sibling "convention, not structure" note about the same two sites)
tradeoffs: Nothing in this repo reaches the uncovered paths today — cadre always injects a node it built itself — so a maintainer may reasonably judge this speculative until someone actually runs a standalone SQL session against a strand, and the cheapest version of the fix moves a constant between packages, which is churn for a value nobody is currently reading.
----

# Every libp2p node this repo builds should run the same liveness-ping settings

## What is going on

libp2p pings each open connection on a timer and closes the connection when a ping is not answered in time. Its stock settings are aggressive enough to disconnect a phone that is merely busy — the problem reported as gotchoices/sereus#13. Sereus now ships its own settings for that ping (`DEFAULT_CONNECTION_MONITOR`), and applies them at the two places `cadre-core` builds a node: the control node and each strand node.

Three other places in this repo build a libp2p node and get libp2p's stock settings instead:

- `packages/quereus-plugin-sereus/src/connect.ts` — the Node path a standalone Quereus SQL session takes to join a strand.
- `packages/quereus-plugin-sereus/src/connect-browser.ts` — the browser path of the same.
- `packages/integration-tests/src/harness/test-party.ts` — the bare nodes the cross-package test harness builds.

The setting has to match on both ends, because either end's monitor closing the connection closes it for both. So a slow phone on a strand whose other participant came in through one of these paths can still be dropped mid-sync, with the same symptom the original report describes.

## Why it is not urgent

No code path in this repo reaches the two `quereus-plugin-sereus` node builders today. `cadre-core` always constructs the libp2p node itself and injects it, so `connectToStrand` never creates one. The gap is reachable only by an outside consumer of the published `@serfab/quereus-plugin-sereus` package that lets it build its own node, and by the test harness — where it means the harness exercises settings production does not use.

## What would settle it

The useful outcome is not three more copies of the same literal. It is that a new node-build site cannot silently miss the settings. `packages/cadre-core/src/relay-addrs.ts` already carries a note saying the same thing about listen-address derivation: pairing the two halves is a convention, and a third site can forget.

The obvious shape, and the one the codebase already uses for shared constants that both packages need (`CONTROL_CLUSTER_POLICY` and its siblings live in `quereus-plugin-sereus` and are re-exported from `cadre-core`'s `types.ts`), is to move the settings down to `quereus-plugin-sereus`, apply them at its own node builders, and re-export from `cadre-core` so nothing about the public surface changes. `cadre-core` depends on `quereus-plugin-sereus`, not the other way round, so this is the only direction that works without a new package.

Whether the integration harness should take the same settings or deliberately keep libp2p's — a harness that pings on the production schedule is slower to notice a node it killed — is part of the same decision and should be answered explicitly rather than by default.

Picking that shape is a design call, which is why it is written up rather than done inline.

## Second arm (2026-09-26, from `relayed-links-up-to-a-three-second-round-trip`): the connection limits

cadre-core now also sets libp2p's `connectionManager.dialTimeout` and `inboundUpgradeTimeout` on the control node and every strand node, derived from `NetworkConfig.linkRoundTripMs` (`connectionManagerTimeouts()` in `packages/cadre-core/src/link-budget.ts`, 16 s each at the default). The same three sites miss it and keep libp2p's 10 s. Its failure is sharper than the ping one: a node built at one of these sites is the LISTENER for connections other machines open to it, and above a 2.5-second round trip it discards a half-built relayed connection while the dialer's own dial still succeeds, so every stream on that connection dies with `Unexpected EOF` and nothing reports why. Whatever shape settles the ping settings should carry these two limits as well — with the extra wrinkle that they are derived from a declaration, not a constant, so moving them down to `quereus-plugin-sereus` means moving the derivation (or taking the limits as an input) rather than moving one frozen value.

**Update 2026-09-29 (`adopt-optimystic-link-round-trip-option`):** cadre-core no longer sets the two limits itself and `connectionManagerTimeouts()` is gone. It now hands the declared round trip to Optimystic (`NodeOptions.linkRoundTripMs`, `@optimystic/db-p2p` 1.8.0), which derives the two limits from it (five round trips with a 10 s floor, 17.5 s at the default) along with its own request dial and response deadlines (21 s and 10.5 s at the default, against 3 s and 10 s undeclared). A node built at one of the three sites declares no link, so it keeps all of Optimystic's LAN deadlines, not only libp2p's 10 s. The wrinkle above gets simpler: what has to reach those sites is now one number, `linkRoundTripMs` (resolved with `resolveLinkRoundTripMs`), not a derivation.

**Update 2026-10-01 (`adopt-optimystic-address-dial-timeout`):** with `@optimystic/*` 1.9.0, cadre-core also states three connection limits on top of the declared round trip: `connectionManager.addressDialTimeout` and `dialTimeout`, and `rpcDeadlines.dialTimeoutMs`, each Optimystic's derivation plus two admission decisions (`optimysticDialLimits()` in `packages/cadre-core/src/link-budget.ts`; 39 s, 39 s and 42.5 s at the default). A node built at one of the three sites gets Optimystic's undeclared values instead, including libp2p's 6 s per-address limit, which is the cut-off reported on #13. So what has to reach those sites is again more than one number: the declared round trip and the helper's output, or the helper itself if the settings move down to `quereus-plugin-sereus`. Relays (`ops/docker/libp2p-infra`, the harness's `dedicated-relay.ts`) need none of the three: a relay serves a circuit over the target's existing reservation connection and does not dial.

## Third arm: the harness relay (settled elsewhere)

`packages/integration-tests/src/harness/dedicated-relay.ts` now carries the deployed relay's connection monitor, connection-manager limits and ping service (`slow-relay-joiner-strand-connection-keeps-dropping`), so this ticket no longer covers it. Since Optimystic 1.16.0 every cadre node's ping handler waits twice its monitor deadline (`complete/optimystic-ping-handler-timeout-below-the-monitor-deadline`), and the slow-link drops that remain are the pinging side's own 30 s deadline on a saturated link.

## Fourth arm (2026-12-07, from the plan of `feat-strand-nodes-share-one-websocket-port`): the two SQL node builders cannot dial a shared-port strand address

A strand node will soon publish its address with an HTTP path in it — `/ip4/<host>/tcp/<port>/ws/http-path/<peer id>/p2p/<peer id>` — so that one WebSocket port can serve every strand a machine holds. `@libp2p/websockets` refuses such an address before dialing, because `@multiformats/multiaddr-matcher`'s `WebSockets` pattern has no place for `/http-path`. cadre-core now carries a filter that widens it (`packages/cadre-core/src/http-path-transport.ts`, from `implement/strand-nodes-dial-path-routed-websocket-addresses`) and applies it to every node it builds from a transport list it was given — which is every node in this repository and every shipped configuration.

The same two sites this ticket already names miss it, for the same structural reason: `packages/quereus-plugin-sereus/src/connect.ts` and `connect-browser.ts` build their own libp2p nodes and cannot import from cadre-core, because cadre-core depends on that package and not the other way round. So a standalone Quereus SQL session pointed at a strand served on a shared port fails with `NoValidAddressesError` and nothing names the reason — the silent-unreachability class, one layer up from where `relay-addrs.ts` prevents it.

This changes the shape of the fix rather than adding a fourth setting to move. What has to reach those two sites is now a transport-list wrapper as well as the link declaration and the derived limits, which makes the "move it down to `quereus-plugin-sereus` and re-export from cadre-core" option less obviously right: a libp2p transport wrapper is not a thing the SQL-access package is about. The two alternatives worth weighing when this is planned are a small shared package both can depend on, and making the `createNode` seams take the whole set — transports included — from their caller, so a consumer that has cadre-core passes cadre-core's and one that does not gets a documented default. Either way, the upstream matcher change in `blocked/report-libp2p-websockets-buffered-amount` (third arm) would remove the transport half of the problem entirely.
