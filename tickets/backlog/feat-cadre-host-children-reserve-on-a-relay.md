---
prereq: node-hosts-carry-webrtc
description: A home machine running cadre-host behind carrier-grade NAT, or a router that refuses port mapping, cannot be reached from the internet, because cadre-host has no way to point the nodes it runs at a relay. The underlying node program already supports relays; cadre-host just never passes one through.
architecture: docs/hosting/cadre-host-nat.md
files: packages/cadre-host/src/orchestrator/host-process-orchestrator.ts, packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/nat/address-resolver.ts, packages/cadre-cli/src/config/env.ts, docs/hosting/cadre-host.md
tradeoffs: UPnP or a manual port forward already cover most home networks, and a relay puts a third-party (or self-run) server on the data path with a per-reservation byte limit, so this may wait until a real CGNAT user needs it.
----

# cadre-host's nodes cannot reserve on a relay

## What is missing

cadre-host runs every hosted node as a `cadre-cli` child process. `cadre-cli` can already hold a relay reservation (`network.relayAddrs`, env `CADRE_RELAY_ADDRS`), which gives a node behind NAT a `/p2p-circuit` address other machines can dial. cadre-host never uses it:

- host configuration (`host.config.json`, `nat.json`) has no field for relay addresses;
- the child spawn in `host-process-orchestrator.ts` removes every `CADRE_*` variable inherited from the manager (`scrubbedParentEnv`) and sets only the fixed per-child variables, none of which is `CADRE_RELAY_ADDRS`.

So when UPnP fails and the operator cannot forward a port (the CGNAT case the host already detects as `cgnatDetected`), the host has no fallback. `docs/hosting/cadre-host.md` lists a relay as one of its three NAT layers and marks it "not wired".

## Expected behaviour

- The operator can name one or more relay dial addresses (`<addr>/p2p/<relayPeerId>`) in host settings, from the CLI (`cadre-host nat settings` or similar) and the local UI.
- Every hosted node is started with those relays: a hosted node is dialed by its cadre's phones, which cannot reach it behind CGNAT otherwise.
- A relay that is down must not stop a hosted node from starting: the host is an always-on manager, so it needs the fail-soft posture (`requireRelay: false`), which `cadre-cli` does not currently expose at all (`grep -rn requireRelay packages/cadre-cli/src` is empty), so a cadre-cli node with `relayAddrs` fails `start()` when its relay is down.
- Invite addresses (`NatService.getInviteAddresses`) include the relayed address when the host is not directly reachable; `buildInviteAddresses` already falls through to the node's reported addresses in that case, so check that the relayed address reaches it.
- Status reporting (`/nat/*`, the UI) shows whether a reservation is held.

## Not this

Deploying relays (regions, dnsaddr discovery, abuse limits) is `4-relay-bootstrap-infrastructure` in `backlog/later/`. This ticket only lets cadre-host use a relay someone already runs, such as the `ops/docker/libp2p-infra` container.

## Docs that change when this lands

The `cadre-host` row of `docs/network/relay.md` → "Which nodes can be reached through a relay" (and the cadre-host item under "Limits and accepted tradeoffs" in that file), the "No relay for hosted nodes" item of `docs/hosting/cadre-host.md` → "Limits and accepted tradeoffs" plus the CGNAT mentions in that file ("Reachability verdict", "Manual port forwarding", "Public addresses per node"), the matching comment in `packages/cadre-host/src/nat/address-resolver.ts`, and the `NOTE:` in the child env block of `host-process-orchestrator.ts` that says children hold no relay reservation.

## Note from planning `cadre-host-node-reachability`

`cadre-host-nat-per-node-mappings` removes `NatService.getInviteAddresses` and the invite-address push. Each hosted node instead gets its public addresses at spawn as `CADRE_APPEND_ANNOUNCE_ADDRS` (`cadre-host-nodes-announce-public-addresses`), computed by `buildPublicAddresses` in `address-resolver.ts`, and status reports a per-node verdict with a CGNAT reason that points here. So the "invite addresses include the relayed address" bullet above becomes: a node holding a reservation publishes its `/p2p-circuit` address through cadre-core's own `collectSelfAddrs` (no host involvement), and the per-node verdict in `/nat/status` counts a held reservation as reachable.

## Arm: turn on WebRTC for children given a relay

Added 2026-11-16. `node-hosts-carry-webrtc` adds cadre-cli's opt-in `network.webrtc` (env `CADRE_WEBRTC`). The project owner decided that cadre-host turns it on for every child it starts with a relay, so a home machine behind carrier-grade NAT can move its connections with phones and browsers from the relay to a direct WebRTC path wherever ICE connects. Pass `CADRE_WEBRTC=true` beside `CADRE_RELAY_ADDRS` in the child env block of `host-process-orchestrator.ts`, and say in `docs/hosting/cadre-host.md` that relayed children also offer WebRTC. That ticket records whether `node-datachannel` loads on the platforms cadre-host supports; a platform without it needs the flag left off there.

## Doc references

The "three NAT layers … not wired" wording quoted under "What is missing" is no longer in the document; the current statement is the "No relay for hosted nodes" item of `docs/hosting/cadre-host.md` → "Limits and accepted tradeoffs" (`#limits-and-accepted-tradeoffs`), which cites this ticket.

## Note from planning `hosted-strand-nodes-reachable-at-a-stable-external-address`

Added 2026-12-07. The project owner decided that a hosted node's strands are made reachable by a **direct forwarded port**, not by a relay: cadre-host hands each node one strand port out of one host-wide range, maps it with UPnP or asks the operator to forward the range, and declares the machine's public host in `lan` mode too. So this ticket narrows to the one case that leaves: a machine that cannot get a forwarded port at all — behind carrier-grade NAT, or a router that refuses both UPnP and a manual forward.

**One port per node, not a block** (revised the same day, when the owner decided to build the shared strand WebSocket port): every strand node of a node publishes on a single WebSocket port, routed by its peer id in the HTTP path, so cadre-host opens one router entry per node whatever strands come and go. That removes the ceiling this ticket's relay route was the escape from — a home router's 32-to-128-entry mapping table is no longer reached by opening strands — which narrows this ticket further still. The tickets that carry the work are `strand-nodes-take-their-listen-ports-from-a-configured-block` and `cadre-host-gives-each-hosted-node-a-strand-port-block` (landed, and largely replaced by the two below), `split-the-port-mapping-table-out-of-the-host-nat-service` (landed), `strand-nodes-dial-path-routed-websocket-addresses`, `strand-nodes-publish-one-shared-websocket-port`, `trim-the-strand-port-block`, `strand-port-report-names-the-shared-websocket-port`, `cadre-host-makes-strand-ports-reachable-from-outside` and `provider-publishes-one-strand-websocket-port-per-container`.

Two consequences for the text above. The "Docs that change when this lands" list is partly stale once those land: the "No relay for hosted nodes" item of `docs/hosting/cadre-host.md` → "Limits and accepted tradeoffs" is rewritten there to be about carrier-grade NAT only, and the "What each network mode makes joinable" table's "behind a router" row becomes a yes. Re-read both before working this ticket. And a relay for a hosted node is no longer the route to a reachable strand node — it is the fallback when the reachability check for the forwarded range comes back negative, which is also where the trigger for taking a reservation belongs.

## Arm: a browser on an HTTPS page uses the circuit route only through a `wss` relay

Added from gotchoices/sereus#87. A tab on a page served over HTTPS can dial only `wss`, and the nodes cadre-host runs announce only plain `/ws`. This ticket's relay route also serves those tabs, but only when the relay named in the host settings is dialed at a `/tls/ws` address. A tab reaches a `/p2p-circuit` address through the relay's own transport address, so a relay reached only at plain `/ws` or TCP gives an HTTPS page nothing. The settings validation or the NAT status should say when no configured relay offers `/tls/ws`. With this ticket's WebRTC arm, a tab's relayed connection can then move to a direct WebRTC path, which needs no certificate. The direct route for an operator who runs their own TLS proxy is described in `docs/hosting/cadre-host-nat.md` → "Ports reached through a TLS front".
