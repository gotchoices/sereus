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

### The strand port has two rules of its own

One router entry per node covers every strand it serves, however many come and go, which is the point of the shared port: a home router's mapping table commonly holds 32 to 128 entries, and a host running four nodes spends four of them on strands rather than two per open strand.

- **Only once the node confirms it.** The port is mapped when the node's own `/status` reports it bound the number cadre-host assigned it. The number the manager put in the child's environment does not prove it was bound: a child that failed its config check, has not started, or whose port something else on the machine holds must not have that port opened. A port reported as another number is not mapped either — the child's configuration and the manager's record disagree, and the route records both numbers. Because the shared listener binds at node start rather than when a strand opens, there is no window where a strand is open and its port is not yet mapped.
- **The per-strand TCP ports are never mapped.** Each strand node also binds a TCP port the operating system picks. Every platform that dials a strand node across a party boundary dials WebSocket, and the one pair that would have used TCP — two always-on machines in different parties — runs a WebSocket listener too. Those ports stay bound so the party's own machines keep using them on the LAN, where per-message overhead matters most; only the router entry goes. They are not counted against a node's reachability either: they are unmapped on purpose.

Renewal costs one more SOAP call per node per cycle than the two control ports did, so a four-node host renews twelve mappings every 30 minutes whatever its strand count.

## UPnP gateway

Router discovery listens for 10 seconds. It runs at start, when UPnP is switched on, on a change into `lan` mode and on a reachability test. While UPnP is on and no router has answered it runs again every 5 minutes, so a host that boots before its network finds the router without a restart. Mappings point at the local IPv4 address whose subnet contains the router, reported as `gateway.lanAddress`, and not at VPN or container interfaces.

The search is for `InternetGatewayDevice:1`. A gateway answers a search for its device type at its own version or any lower one, so this one search finds UPnP 1.0 and 2.0 routers alike. Mappings go through whichever of `WANIPConnection:2`, `WANIPConnection:1` or `WANPPPConnection:1` the router offers (`@runonflux/nat-upnp`). A router that keeps only permanent mappings is asked again with no lease.

## External IP detection

cadre-host reads its external IP from two sources: the WAN address the router reports, and an HTTPS request to a public echo service (the list is in `src/nat/external-ip.ts`). When both answer and disagree, it sets `cgnatDetected`, because a router whose WAN address is not the public one sits behind carrier-grade NAT. Detection repeats every 5 minutes. A pass that finds nothing, or only the router's answer, keeps the previous result, so one failed probe neither drops every node's public address nor changes the CGNAT flag.

## Reachability verdict

Each node in the NAT status has a verdict and a plain-language `reason`: for `unreachable` the failing port and the remedy, for `direct` the ports a firewall must allow. The first matching row applies.

| Condition | Verdict |
|---|---|
| No DDNS hostname and no public IPv4 is known; or either control port has no route; or a control port's only route is UPnP while CGNAT is detected | `manual` when a [TLS front](#ports-reached-through-a-tls-front) is declared for the control WebSocket port, else `unreachable` |
| Either control port is forwarded by hand | `manual` |
| Either control port is reached as-is (public mode) | `direct` |
| Otherwise | `mapped` |

The verdict is about the node's own two ports, which are what make it dialable. Its shared strand port can be unreachable while they are not, and that shortfall is a sentence appended to the `reason` instead of a changed verdict: what is missing and what to do about it. An `unreachable` node carries the remedy for its control ports and no strand sentence, which would repeat it. A node that only a TLS front makes `manual` says so in its `reason`, names the front, and then explains its own ports as an `unreachable` node does.

Which remedy the strand sentence names follows where the shortfall is. A port the router has not opened gets the router remedy — forward the strand range, turn UPnP on, or that carrier-grade NAT needs a relay. A port the node itself has not confirmed binding gets no router remedy at all, because no router rule opens a port nothing is listening on: the sentence says how the node's report disagrees with the assignment and sends the operator to that node's configuration and log. A node with no assignment at all is told to widen the range.

A TLS front declared for the strand port answers only the first of these shortfalls. With the other two, the proxy has nothing behind it.

The host-level `directReachability` summarises the running nodes' verdicts as `reachable`, `unreachable`, `cgnat` or `unknown`; it is about this machine's route to the internet, which the strand ports do not change. Both rules are in `src/nat/reachability.ts`.

## Manual port forwarding

When the router maps nothing (UPnP is off, no router answered, or the router refused), the admin forwards the ports on the router and tells cadre-host what was forwarded. The [package README](../../packages/cadre-host/README.md#forward-ports-by-hand) has the steps.

- **The two control ports, per node.** Port numbers differ per node, and the NAT status lists them for each `unreachable` node. Recorded by `PUT /nat/nodes/:nodeId/forward`, which the CLI and the Connectivity page both call. The external port is the admin's choice.
- **The strand ports, as one range.** The instruction names the whole host-wide range (21000–21255 by default) rather than the ports in use, because a node added later takes another port out of it and an operator should not have to go back to the router each time.

  Recorded as `strandRangeForwarded` in `nat.json` through `PUT /nat/settings`; the NAT status and `cadre-host nat status` print the range, which of it is in use, and the forward to make. With it set, no UPnP mapping is attempted for a strand port and each reads as a `manual` route at its own number — which is also why an operator who forwarded only the ports in use may set it: those are the numbers the nodes answer on.
- **Forwarded to.** `gateway.lanAddress`, on the same internal port. With no router found, cadre-host cannot tell which local address the router sees and says "this machine's LAN address".
- **Trusted and never verified.** Nothing inside the network can test a forward, so both records are the operator's assertion. A wrong one costs addresses that fail to dial.
- **The node is told** when the forward changes where it is reachable, without restarting ([Public addresses reach the node](#public-addresses-reach-the-node)).
- **A forward outlives a respawn,** because a respawned node keeps its ports, its strand port included. Removing a node deletes its per-node forward.
- **Behind CGNAT** a router forward does not help. Recording one stays possible because the CGNAT check can be wrong — but only the per-node forwards are then believed; a declared strand range is not ([Limits](#limits-and-accepted-tradeoffs)).

## Dynamic DNS

With a DDNS hostname set, cadre-host uses the name in every node's public addresses. For a provider it knows (DuckDNS is the only one, in `src/nat/ddns/`), it also updates the record: once when configured and then every 5 minutes, skipping the request when the IP has not changed. An externally managed hostname is used in addresses and never updated.

A hostname given for a provider is stored as that provider's full name (`foo` becomes `foo.duckdns.org`), because the node announces the stored name. A hostname that is not a DNS name is ignored, because a malformed address would stop every hosted node from starting.

## Public addresses per node

`NatService.publicAddressesFor` builds the addresses through which one node is reachable from outside: `<host>/tcp/<externalPort>` and `<host>/tcp/<externalPort>/ws`, one per routed **control** port, then `/dns4/<name>/tcp/<port>/tls/ws` when the control WebSocket port has a TLS front. The host part is `/dns4/<hostname>` when a DDNS hostname is set and otherwise `/ip4/<ip>`: the interface's public address in public mode, else the detected external IP. With neither, only the TLS front's address is left. A strand node's address is not here: it is produced inside the node, from the reach below.

The node is not told this list. Two readers are: the NAT status an operator reads, as each node's `publicAddrs`, and the claim code a phone scans, which carries them beside the addresses the node reports itself ([Claiming](cadre-host.md#join-a-cadre)). The node's control node arrives at the same addresses on its own, out of the reach below — both are built from one rule for "this port works from outside, under this number" — which is why the operator's view and the node's own cannot disagree about a port.

- **Under CGNAT** a UPnP route produces nothing, since the router's mapping is on a carrier-private address. A manual route still produces an address.
- **Prediction at spawn.** When UPnP is on and a router was found, a port with no route yet is assumed to map to the same external number, so a node spawned before its mapping exists is given the addresses it will most likely have.

### What each node is told it is reachable at

`NatService.publicReachFor` answers, for one node, the pair of values every node inside that child vouches for itself with — its control node and each of its strand nodes alike:

- **The hosts**, port-less: the same host part as above, with no port in it. Naming no port is what makes the value usable by a node whose port the operating system chose.
- **The port map**: each of THAT node's three ports — its two control ports and its one shared strand port — against the number it is reached at from outside, the TLS front that leads to it, or both. The two numbers differ whenever the router granted a port under another number. A port with neither is left out, so nothing is advertised on a port that nothing outside leads to.

Each node expands the hosts against the ports it bound itself and keeps only the ones the map names, which is how a strand node produces its own address ([A node's own public address](../network/strand-addressing.md#a-nodes-own-public-address)). A strand node's direct TCP port is never in the map and so is never advertised.

A host is named only beside a port it reaches, and a port has an outside number only when there is a host to reach it at. A TLS front names its own host, so a machine that knows no public host of its own still gives its nodes a map of fronts. When nothing leads to any port the reach is empty, and the node advertises no declared address at all. An empty port map is not the same as no port map — no map means "every bound port, at its own number", which is what a standalone `cadre-cli` gets and what a manager must never say.

### Ports reached through a TLS front

A browser on an HTTPS page can dial only `wss`. cadre-host does not terminate TLS and holds no certificates. An operator who runs a TLS reverse proxy in front of a node declares, per node and per port, the DNS name and outside port the proxy answers on: one declaration for the node's control WebSocket port, one for its strand port. The `cadre-host nat forward` command and the reachability card in the web page both record them; the [package README](../../packages/cadre-host/README.md#reach-a-node-from-a-web-page-over-https) has the steps. Each is stored in `nat.json` beside the manual forwards, and like them is kept when the node respawns and deleted when it is removed.

The two may name the same name and port when the proxy routes by path, because the control connection uses the path `/` and each strand node its own `/<peer id>`. For the same reason two nodes may share a strand declaration but never a control one: every node's control connection uses `/`, so a proxy could not tell them apart, and the second is refused.

Sharing a strand declaration between nodes is allowed but costs upkeep. The proxy needs a rule saying which node each peer id belongs to, and a node has another peer id for every strand it joins. A name or port per node needs one rule and no changes later.

A declaration is part of the node's public reach, so it reaches a running node without a restart, exactly as a forward does. The control node announces `/dns4/<name>/tcp/<port>/tls/ws`, and each strand node the same followed by its `/http-path/<peer id>`. The declaration is **added** to the port's existing routes: the plain `/ws` address from UPnP or a manual forward stays, because phones and other native nodes use it and need no proxy. The claim code carries the declared address like any other public one, so `claimAddresses.addrs` is no longer needed for a host with several nodes.

Like a manual forward, a declaration is the operator's assertion and is not verified from inside the network. A wrong one costs an address that fails to dial. Both declarations are believed under a detected carrier-grade NAT, the strand one included, because the proxy may run on a machine outside.

## Public addresses reach the node

The reach is the one address-shaped thing a node is given, and it is replaceable while the node runs. So nothing restarts for a changed mapping, forward, TLS front, dynamic-DNS name, external IP or network mode.

- **At spawn** the orchestrator passes it as `CADRE_PUBLIC_HOSTS` and `CADRE_PUBLIC_PORTS`. Each is set when it has something to say: the map goes alone when TLS fronts are all that leads to the node, and a child told neither advertises no declared host — one on the open internet still publishes the public address its own interface holds. cadre-core applies the value before the node can form a connection, so the first peer it meets, its first `CadrePeer` row and its own `/status` carry its public addresses.
- **While the node runs** cadre-host corrects it. After every NAT pass and settings change, `NatService` compares each running node's reported reach — read from its own `/status` — with the one it should hold, and writes the difference to the child through `PUT /public-reach` on its health port, authenticated with the startup token that spawn generated. One request at a time per node; cadre-host then re-reads that node's `/status`, so its report catches up and the comparison settles. A failed request is retried by the next pass, and the backstop pass runs every 60 seconds.

A replaced reach re-signs the node's own address record, which raises libp2p's `self:peer:update`; cadre-core republishes the node's `CadrePeer` row on it, so the party's other machines learn the new addresses ([A node's own public address](../network/strand-addressing.md#a-nodes-own-public-address)).

A node that has not answered `/status` yet holds whatever its environment gave it and is left alone; its first answer is what brings on the comparison.

A child that refuses the value outright — it holds a different startup token, or the value is one the node's own validation rejects — is still asked again on every pass, since a respawn or a settings edit can clear the cause. What is said about such a child is said once per child process rather than once per pass, so the 60-second cadence cannot flood the log. A child that an older cadre-host started refuses any reach naming a TLS front in this way, and keeps the reach it holds until it next starts.

### The one node that is restarted

Hosted children are detached and outlive an update of the manager, so a running child can be a `cadre-cli` from before `PUT /public-reach` existed: it answers `/status` with no reach at all and there is no way to correct it. Such a child is stopped and started again once, which brings it back on the cadre-cli this host has installed, with the current reach in its environment. This is the only restart cadre-host performs for an address.

- **Only a `joined` node.** An `unclaimed` or `joining` child is mid-handshake — a phone is scanning its claim code, or it is redeeming an invitation — and a restart would interrupt that for a value its next spawn gives it anyway. It is left alone, and restarted on a later pass once its record reads `joined`.
- **Once per node.** A node restarted here comes back as a different process. If that one also reports no reach, the installed cadre-cli is itself older than the field, which no restart changes: the node is left advertising whatever it started with, and the operator gets one line — once per child process, not once per pass — naming the node and sending them to an update of cadre-host, which is what carries cadre-cli.
- **It costs no respawn budget,** like every other deliberate restart ([Respawn (keeping a hosted node up)](cadre-host.md#respawn-keeping-a-hosted-node-up)).

## What each network mode makes joinable

"Joinable" below means another party's machine can reach this machine's strand nodes, which is what a strand formed by invitation needs.

| Deployment | Strands joinable from another party |
|---|---|
| An interface holds a public IPv4 (a VPS), firewall permitting | Yes — each node vouches for its own public address, no setting needed |
| Reached at a DNS name, or at an address no interface holds (one-to-one NAT, as on EC2) | Yes, with `network` set to `public` so the host declares it |
| Behind a router, with the strand range forwarded or mapped by UPnP | Yes — one router entry per node, whatever strands come and go |
| Behind carrier-grade NAT | No, unless a TLS front outside it leads to the strand port |

A [TLS front](#ports-reached-through-a-tls-front) for the strand port makes a node's strands joinable in every row, and it is the only thing here that makes them joinable from a web page served over HTTPS.

Without one, the last row needs a circuit relay reservation per strand node, which cadre-host does not take out (`feat-cadre-host-children-reserve-on-a-relay`).

## Limits and accepted tradeoffs

- **No relay under carrier-grade NAT.** cadre-host sets no `CADRE_RELAY_ADDRS` on its children, so no hosted node holds a relay reservation ([Which nodes can be reached through a relay](../network/relay.md#which-nodes-can-be-reached-through-a-relay)). Behind carrier-grade NAT neither UPnP nor a forward reaches a node, so such a host cannot make its nodes reachable from outside by itself: it takes a relay, or a [TLS front](#ports-reached-through-a-tls-front) the operator runs outside. Nodes listen and announce on IPv4 only, so IPv6 is not an alternative. (ticket `feat-cadre-host-children-reserve-on-a-relay`)
- **A node keeps the last reach it was given while cadre-host is down.** Children are detached and keep running across a restart of the manager, so a router mapping that expires in that window is still advertised — a dial that fails — until cadre-host comes back and corrects the node. The same holds for a changed external IP. Bounded by how long the manager stays down, and the alternative (a node that forgets where it is reachable the moment its manager stops answering) would cost every hosted node its public address on every manager update.
- **One mechanism rather than two.** A node's public addresses reach it only as a reach, which cadre-core applies through libp2p's address manager — reached past the public `Libp2p` interface and feature-checked (`cadre-core/src/public-address.ts`). An appended announce address would be plain libp2p configuration, but it is readable only at node start and so would cost a restart on every change. The tradeoff: were a future libp2p to remove that access, a hosted node would log one line and advertise no public address at all, where a node configured both ways would lose only its strand addresses. `cadre-core/test/public-address.spec.ts` runs a real libp2p node and fails on such an upgrade; revisit if that guard ever goes.
- **A forward is trusted, never verified.** Neither a per-node forward nor `strandRangeForwarded` can be tested from inside the network, so a wrong assertion costs addresses that fail to dial rather than an error anyone sees.
- **A wrongly detected CGNAT cannot be overridden for the strand range.** A per-node forward or TLS front is believed under a detected CGNAT, because the detection can misfire; a declared strand range is not — the strand port is left out of every node's reach, so the strands of every node without a TLS front stay unjoinable until the detection clears. Keeping the two consistent would mean believing an assertion that is usually wrong under real CGNAT, which costs every strand node a dead address instead of none.
- **Connections through a TLS front share one inbound allowance.** Each arrives from the proxy's address, and `inboundConnectionThreshold` is libp2p's limit on new connections per second from one address. An operator with many browser users raises it under `connectionCounts` in `host.config.json`.
- **Connections through a TLS front look local.** The proxy usually has a loopback or private address, so a joiner from another party is also told the machine's private strand addresses. That costs the joiner failed dials and shows LAN addresses to someone holding a valid invitation.
- **UPnP only.** NAT-PMP is not implemented (ticket `feat-cadre-host-nat-pmp-mapping`). UPnP 1.0 and 2.0 gateways are both supported.
- **A stale mapping is deleted only when its port is released.** Releasing a port deletes the router's mapping for it, whichever host process made it. A mapping for a port no node uses any more is never released, so it lasts until its one-hour lease ends, or, on a router that keeps only permanent mappings, until the router restarts.
- **The reachability verdict is a heuristic.** Nothing dials the node from outside, and a node with both control ports forwarded by hand reads `manual` whether or not the router rule exists.
- **CGNAT detection can be wrong.** A dual-stack network, a split VPN or a changing IP can make the two sources disagree. Manual forwards remain as the override.
- **`auto` network mode counts any interface.** A machine behind a router with a public address on a second card or a tunnel reads as `public` until `lan` is set by hand.
