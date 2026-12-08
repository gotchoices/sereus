# cadre-host NAT, DDNS and reachability

How cadre-host makes the nodes it runs reachable from outside the home network: where the machine sits, which ports are opened on the router, how the external address is found and published, and which addresses each node announces. It is for maintainers. [cadre-host design](cadre-host.md) covers the rest of the program, and the [package README](../../packages/cadre-host/README.md) covers operating it.

Related: [cadre-host design](cadre-host.md) · [How a strand's nodes find each other](../network/strand-addressing.md) · [Relays](../network/relay.md) · [cadre-host management API](cadre-host-api.md)

For a phone away from home to dial a hosted node, the node's TCP and WebSocket ports must be reachable from the internet and the node must announce an address that leads to them. For a strand of that node to be joinable by another party, the one shared WebSocket port the node publishes its strands on must be reachable too ([Ports](cadre-host.md#ports)). `NatService` handles all of it: it maps ports on the router or records ports the admin forwarded, detects the external IP, optionally keeps a DNS name current, and computes each node's public addresses. It starts before any node is spawned, so that the first spawns see a discovered router.

## Network mode

The `network` setting in `nat.json` says where the machine sits.

- **`lan`.** Behind a router. Ports need a UPnP mapping or a manual forward.
- **`public`.** An interface holds a public IPv4 address, as on a VPS. Every port gets a `direct` route at its own number, and no UPnP runs. A manual forward still takes precedence, for a machine behind a provider's NAT that changes port numbers.
- **`auto`** (default). `public` exactly when some non-loopback interface holds a public IPv4 address, evaluated again on every probe pass. A change of mode re-routes every node, and leaving `lan` releases the UPnP mappings.

## Port mapping

`NatService` keeps one table keyed by node id, with three routes per node: the node's two **control** ports (libp2p TCP and libp2p WebSocket) and the one shared WebSocket port every strand it serves is published on. All three are mapped, renewed and released on the same schedule.

- **UPnP by default.** The service asks the router for the same external port as the internal one. The router may grant another, and the granted port is the one recorded and announced. A refused port records an error on that port only.
- **A manual forward wins.** A port with a manual forward is not requested over UPnP, and a port that becomes manual releases its UPnP mapping.
- **Leases** last one hour and are renewed every 30 minutes. A failed renewal keeps the route until the lease runs out.
- **Which nodes.** A running node is mapped. A node stopped for more than 3 minutes is unmapped, which is long enough for a crash and respawn to keep its mapping. A removed node is unmapped at once.
- **Shutdown unmaps nothing.** Hosted children keep running across a restart of the service, so their mappings must outlive it.
- **Turning UPnP off** releases every UPnP route and keeps the manual ones.

### The strand port has three rules of its own

One router entry per node covers every strand it serves, however many come and go, which is the point of the shared port: a home router's mapping table commonly holds 32 to 128 entries, and a host running four nodes spends four of them on strands rather than two per open strand.

- **Only once the node confirms it.** The port is mapped when the node's own `/status` reports it bound the number cadre-host assigned it. The number the manager put in the child's environment does not prove it was bound: a child that failed its config check, has not started, or whose port something else on the machine holds must not have that port opened. A port reported as another number is not mapped either — the child's configuration and the manager's record disagree, and the route records both numbers. Because the shared listener binds at node start rather than when a strand opens, there is no window where a strand is open and its port is not yet mapped.
- **At its own number or not at all.** A router that grants a different external port has the mapping given up and the route records why. The control ports tolerate a translated grant because the host tells the child its external port directly (`CADRE_APPEND_ANNOUNCE_ADDRS`), while a strand node derives its advertised address by expanding the declared host against the port it bound itself. A node does take a translated number — `network.publicPorts` and `CadreNode.setPublicReach` carry one ([A node's own public address](../network/strand-addressing.md#a-nodes-own-public-address)) — but cadre-host does not yet send it, so a translated mapping would advertise an address that reaches nothing.

  cadre-host picks the port out of its own range, so a conflict on the router is the rare case, and the error beats a dead address. Giving the mapping up only asks: a mapping granted elsewhere is one the library's delete cannot name, so it expires with its lease. (ticket `cadre-host-tells-each-node-which-strand-ports-are-reachable`)
- **The per-strand TCP ports are never mapped.** Each strand node also binds a TCP port the operating system picks. Every platform that dials a strand node across a party boundary dials WebSocket, and the one pair that would have used TCP — two always-on machines in different parties — runs a WebSocket listener too. Those ports stay bound so the party's own machines keep using them on the LAN, where per-message overhead matters most; only the router entry goes. They are not counted against a node's reachability either: they are unmapped on purpose.

Renewal costs one more SOAP call per node per cycle than the two control ports did, so a four-node host renews twelve mappings every 30 minutes whatever its strand count.

## UPnP gateway

Router discovery listens for 10 seconds. It runs at start, when UPnP is switched on, on a change into `lan` mode and on a reachability test. While UPnP is on and no router has answered it runs again every 5 minutes, so a host that boots before its network finds the router without a restart. Mappings point at the local IPv4 address whose subnet contains the router, reported as `gateway.lanAddress`, and not at VPN or container interfaces.

## External IP detection

cadre-host reads its external IP from two sources: the WAN address the router reports, and an HTTPS request to a public echo service (the list is in `src/nat/external-ip.ts`). When both answer and disagree, it sets `cgnatDetected`, because a router whose WAN address is not the public one sits behind carrier-grade NAT. Detection repeats every 5 minutes. A pass that finds nothing, or only the router's answer, keeps the previous result, so one failed probe neither drops every node's public address nor changes the CGNAT flag.

## Reachability verdict

Each node in the NAT status has a verdict and a plain-language `reason`: for `unreachable` the failing port and the remedy, for `direct` the ports a firewall must allow. The first matching row applies.

| Condition | Verdict |
|---|---|
| No DDNS hostname and no public IPv4 is known; or either control port has no route; or a control port's only route is UPnP while CGNAT is detected | `unreachable` |
| Either control port is forwarded by hand | `manual` |
| Either control port is reached as-is (public mode) | `direct` |
| Otherwise | `mapped` |

The verdict is about the node's own two ports, which are what make it dialable. Its shared strand port can be unreachable while they are not, and that shortfall is a sentence appended to the `reason` instead of a changed verdict: what is missing and what to do about it. A node whose control ports already failed carries their remedy and no strand sentence, which would repeat it.

Which remedy the strand sentence names follows where the shortfall is. A port the router has not opened gets the router remedy — forward the strand range, turn UPnP on, or that carrier-grade NAT needs a relay. A port the node itself has not confirmed binding gets no router remedy at all, because no router rule opens a port nothing is listening on: the sentence says how the node's report disagrees with the assignment and sends the operator to that node's configuration and log. A node with no assignment at all is told to widen the range.

The host-level `directReachability` summarises the running nodes' verdicts as `reachable`, `unreachable`, `cgnat` or `unknown`; it is about this machine's route to the internet, which the strand ports do not change. Both rules are in `src/nat/reachability.ts`.

## Manual port forwarding

When the router maps nothing (UPnP is off, no router answered, or the router refused), the admin forwards the ports on the router and tells cadre-host what was forwarded. The [package README](../../packages/cadre-host/README.md#forward-ports-by-hand) has the steps.

- **The two control ports, per node.** Port numbers differ per node, and the NAT status lists them for each `unreachable` node. Recorded by `PUT /nat/nodes/:nodeId/forward`, which the CLI and the Connectivity page both call. The external port is the admin's choice.
- **The strand ports, as one range.** The instruction names the whole host-wide range (21000–21255 by default) rather than the ports in use, because a node added later takes another port out of it and an operator should not have to go back to the router each time.

  Recorded as `strandRangeForwarded` in `nat.json` through `PUT /nat/settings`; the NAT status and `cadre-host nat status` print the range, which of it is in use, and the forward to make. With it set, no UPnP mapping is attempted for a strand port and each reads as a `manual` route at its own number — which is also why an operator who forwarded only the ports in use may set it: those are the numbers the nodes answer on.
- **Forwarded to.** `gateway.lanAddress`, on the same internal port. With no router found, cadre-host cannot tell which local address the router sees and says "this machine's LAN address".
- **Trusted and never verified.** Nothing inside the network can test a forward, so both records are the operator's assertion. A wrong one costs addresses that fail to dial.
- **The node restarts** when the forward changes its public addresses ([Public addresses reach the node](#public-addresses-reach-the-node)).
- **A forward outlives a respawn,** because a respawned node keeps its ports, its strand port included. Removing a node deletes its per-node forward.
- **Behind CGNAT** a router forward does not help. Recording one stays possible because the CGNAT check can be wrong — but only the per-node forwards are then believed; a declared strand range is not ([Limits](#limits-and-accepted-tradeoffs)).

## Dynamic DNS

With a DDNS hostname set, cadre-host uses the name in every node's public addresses. For a provider it knows (DuckDNS is the only one, in `src/nat/ddns/`), it also updates the record: once when configured and then every 5 minutes, skipping the request when the IP has not changed. An externally managed hostname is used in addresses and never updated.

A hostname given for a provider is stored as that provider's full name (`foo` becomes `foo.duckdns.org`), because the node announces the stored name. A hostname that is not a DNS name is ignored, because a malformed address would stop every hosted node from starting.

## Public addresses per node

`NatService.publicAddressesFor` builds the addresses through which one node is reachable from outside: `<host>/tcp/<externalPort>` and `<host>/tcp/<externalPort>/ws`, one per routed **control** port. The host part is `/dns4/<hostname>` when a DDNS hostname is set and otherwise `/ip4/<ip>`: the interface's public address in public mode, else the detected external IP. With neither, the list is empty. A strand node's address is not here: it comes from the declared host below, expanded against the port that node bound itself.

- **Under CGNAT** a UPnP route produces nothing, since the router's mapping is on a carrier-private address. A manual route still produces an address.
- **Prediction at spawn.** When UPnP is on and a router was found, a port with no route yet is assumed to map to the same external number, so a new node starts with the addresses it will most likely have.

## Public addresses reach the node

A node learns its public addresses once, at start, and is restarted when they change.

- **At spawn** the orchestrator passes the list as `CADRE_APPEND_ANNOUNCE_ADDRS`. libp2p adds these to the addresses it reports itself, so the node's `CadrePeer` row and the invitations it mints carry both. The replacing form, `CADRE_ANNOUNCE_ADDRS`, would drop the LAN addresses a phone at home dials.
- **Recorded.** The list is persisted on the node's handle, so a node re-attached after a host restart is compared against what it was started with.
- **Compared and restarted.** After every NAT pass and settings change, `NatService` compares each running node's announced addresses with the current ones. A difference restarts that node through the supervisor, with the same peer id and ports.
- **Rate-limited** to one address restart per node per 10 minutes, which bounds what an unstable router costs.

A restart is used because updating a running child would need a management channel into every hosted node, which does not exist. With a DDNS hostname a change of external IP restarts nothing; without one it restarts every node that has a public address.

## The declared host every node inherits

The addresses above name the two ports the host maps, which are the child's **control** node's. Each strand node the child runs answers behind the node's one shared strand port and binds a TCP port of its own, and nothing reads back which strand took which TCP port, so no announce entry can name one ([A node's own public address](../network/strand-addressing.md#a-nodes-own-public-address)).

The orchestrator therefore also passes `CADRE_PUBLIC_HOSTS`: the same host part with **no port**. Every node the child runs expands it against the port that node bound itself, so the control node advertises the mapped port and each strand node the shared strand port. This is what makes a hosted node's strands joinable from another party.

A host is declared in `public` mode, where every port is reached at its own number, and in `lan` mode when all three of these hold:

- Carrier-grade NAT was not detected. Under it the external address, and any dynamic-DNS name pointing at it, reach the carrier rather than this machine, and a relay is the only route (ticket `feat-cadre-host-children-reserve-on-a-relay`).
- A public host part resolves at all: a dynamic-DNS name, else a public external IPv4.
- The strand range is reachable: UPnP is on and a router answered, or the operator declared the range forwarded.

Short of that, nothing is passed and a child on the open internet still publishes the public address its own interface holds. Two addresses that fail to dial are the accepted cost of declaring a host in `lan` mode, both listed under [Limits](#limits-and-accepted-tradeoffs).

The declared host a child was started with is recorded on its handle and compared on every NAT pass, exactly as the announced addresses above are, under the one rate limit — a node that differs in either is restarted once. Without that comparison a change that moves only the declared host would reach nothing already running, because the announced addresses can come out byte-identical across it: a forward commonly uses the same port number on both sides.

## What each network mode makes joinable

"Joinable" below means another party's machine can reach this machine's strand nodes, which is what a strand formed by invitation needs.

| Deployment | Strands joinable from another party |
|---|---|
| An interface holds a public IPv4 (a VPS), firewall permitting | Yes — each node vouches for its own public address, no setting needed |
| Reached at a DNS name, or at an address no interface holds (one-to-one NAT, as on EC2) | Yes, with `network` set to `public` so the host declares it |
| Behind a router, with the strand range forwarded or mapped by UPnP | Yes — one router entry per node, whatever strands come and go |
| Behind carrier-grade NAT | No |

The last row needs a circuit relay reservation per strand node, which cadre-host does not take out (`feat-cadre-host-children-reserve-on-a-relay`).

## Limits and accepted tradeoffs

- **No relay under carrier-grade NAT.** cadre-host sets no `CADRE_RELAY_ADDRS` on its children, so no hosted node holds a relay reservation ([Which nodes can be reached through a relay](../network/relay.md#which-nodes-can-be-reached-through-a-relay)). Behind carrier-grade NAT neither UPnP nor a forward reaches a node, so a relay is the only route and such a host cannot make its nodes reachable from outside its own network. Nodes listen and announce on IPv4 only, so IPv6 is not an alternative. (ticket `feat-cadre-host-children-reserve-on-a-relay`)
- **A declared host in `lan` mode publishes two addresses that fail to dial.** A strand node expands the host against *every* port it bound, so it publishes an entry on its own unmapped TCP port beside the working one; the control node expands it too, producing an entry on its internal control port, which is wrong whenever the router translated that port. Both are failed dials rather than wrong behaviour: the working addresses are published beside them, relay addresses first, and the disclosed list is capped. Removing them needs cadre-host to tell each child which of its ports are reachable, which a node now accepts and nothing yet sends. (ticket `cadre-host-tells-each-node-which-strand-ports-are-reachable`)
- **A forward is trusted, never verified.** Neither a per-node forward nor `strandRangeForwarded` can be tested from inside the network, so a wrong assertion costs addresses that fail to dial rather than an error anyone sees.
- **A wrongly detected CGNAT cannot be overridden for strands.** A per-node forward is believed under a detected CGNAT, because the detection can misfire; a declared strand range is not — no host is declared at all, so the strands of every node stay unjoinable until the detection clears. Keeping the two consistent would mean believing an assertion that is usually wrong under real CGNAT, which costs every strand node a dead address instead of none.
- **UPnP only, and only version 2 gateways.** NAT-PMP is not implemented (ticket `feat-cadre-host-nat-pmp-mapping`). The mapping library searches for `InternetGatewayDevice:2`, so a router that implements only version 1 reads as not found.
- **Stale router mappings expire instead of being deleted.** The library deletes only mappings the current process made, and only where the external port equals the internal one. Any other unwanted mapping lasts until its one-hour lease ends.
- **The reachability verdict is a heuristic.** Nothing dials the node from outside, and a node with both control ports forwarded by hand reads `manual` whether or not the router rule exists.
- **CGNAT detection can be wrong.** A dual-stack network, a split VPN or a changing IP can make the two sources disagree. Manual forwards remain as the override.
- **`auto` network mode counts any interface.** A machine behind a router with a public address on a second card or a tunnel reads as `public` until `lan` is set by hand.
