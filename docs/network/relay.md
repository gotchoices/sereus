# Relays

A node behind NAT (a phone, a browser tab, a home machine with no forwarded port) cannot accept connections, so other machines reach it through a relay. This document covers which kinds of node can be reached that way, how a node obtains and keeps its slot on a relay, how a strand node's relay setup is derived from the machine's one network configuration, and whom a party's own machines relay for. Read it when you configure reachability for a node or change the reservation code.

Related: [How a strand's nodes find each other](strand-addressing.md) · [Deadlines and the link budget](deadlines.md) · [Who a node trusts and admits](../cadre/control-security.md) · [The relay container](../../ops/docker/libp2p-infra/README.md)

## Which nodes can be reached through a relay

Relay support has two halves, and only one of them makes a node reachable.

- A **relay server** forwards connections for other nodes. `network.enableRelay` turns it on. A `server`-class node runs one unless the option is `false`; a `device`-class node does not unless it is `true`.
- A **relay reservation** is a slot a node holds on a relay server. While the node holds the slot it has a `/p2p-circuit` address, of the form `<relay address>/p2p/<relay peer id>/p2p-circuit/p2p/<node peer id>`, that other machines can dial.

A node that cannot accept connections is reachable only while it holds a reservation. Running a relay server does nothing for the node's own reachability.

Dialing needs no reservation. Any node can dial through a relay on which it holds no slot, to a peer that holds one there. Two parties can therefore each reserve on a relay of their own and still reach each other: each dials through the other's relay.

```mermaid
sequenceDiagram
    participant A as Node A (behind NAT)
    participant R as Relay
    participant B as Node B
    A->>R: dial, then request a reservation
    R-->>A: slot granted
    Note over A: A advertises<br/>…/p2p/R/p2p-circuit/p2p/A
    B->>R: dial A's circuit address
    R->>A: forward the connection
    A<<->>B: encrypted end to end, relay forwards bytes
```

### One reservation per node, per network

A machine runs one libp2p node for the control network (its **control node**) and one more for each strand it serves (a **strand node**). Each is dialed at its own address, so each holds its own reservation. A machine behind NAT that serves three strands holds four slots on its relay, and two single-machine parties sharing one strand through one relay hold four slots between them.

A circuit relay keys reservations and forwarded connections by peer id. Each strand node therefore runs under its own transport key, derived from the machine's identity key and the strand id (`strand-transport-key.ts`). If the control node and a strand node shared one key, they would collide on a shared relay and streams meant for one would arrive at the other. The derivation is deterministic, so a strand node keeps its peer id across restarts, and it takes the private key as input, so nobody else can compute a member's strand peer ids.

### Node kinds

| Node kind | Can hold a reservation | How its relay is named |
| --- | --- | --- |
| Any `CadreNode` embedding cadre-core | yes | `network.relayAddrs`, or `CadreNode.reserveRelays()` at run time (control node only) |
| Edge node (`createEdgeNode`): the React Native, NativeScript and web reference apps | yes | `relayAddrs` in the edge node's options. The edge node sets `requireRelay: false`, so a relay that is down leaves the app running but not dialable. |
| `cadre-cli` node | yes | `network.relayAddrs` in the config file, or `CADRE_RELAY_ADDRS`. cadre-cli has no `requireRelay` setting, so a relay that grants nothing on the first attempt fails the start. |
| `cadre-host` hosted nodes | no | Host settings have no relay field, and the host passes its `cadre-cli` children no `CADRE_RELAY_ADDRS`. |
| `cadre-provider` tenant containers | no | The provider passes its containers no relay setting. A container is dialable only at the port the provider publishes for it on the Docker host. |

Each platform document says where its app reads the relay address from: [React Native](../platforms/react-native.md#transport-and-reachability), [browser](../platforms/browser.md#transport-and-reachability), [NativeScript](../platforms/nativescript.md). The `cadre-cli` settings are in its [README](../../packages/cadre-cli/README.md).

## Reservations are requested explicitly

Every node cadre-core builds reserves the same way. It listens on the bare `/p2p-circuit` address, which registers one pending reservation with libp2p and opens no connection. Cadre-core then dials the relay and asks it for a slot directly, and keeps a supervisor running that asks again whenever the slot is lost. The code is in `relay-addrs.ts` (configuration to listen entries) and `relay-reservation.ts` (the request and the supervisor).

### When the reservation is requested and what a failure costs

On the control node, `network.relayAddrs` and a call to `CadreNode.reserveRelays()` run the same request. They differ in when it runs and in what happens when the first attempt obtains nothing.

| How the relay is named | When the request runs | First attempt obtains nothing |
| --- | --- | --- |
| `network.relayAddrs`, `requireRelay` at its default (`true`) | at the end of `CadreNode.start()`, after the control database is up | `start()` throws `RelayReservationFailedError`, naming the relays |
| `network.relayAddrs` with `requireRelay: false` | same point in `start()` | logged; the node stays up and the supervisor keeps trying |
| `CadreNode.reserveRelays(addrs)` | when the app calls it | nothing throws; the node stays up and the supervisor keeps trying |

The default is strict because an operator who names a relay is saying the machine has no other way to be reached, and a node that starts but cannot be dialed is worse than one that refuses to start. `requireRelay: false` is for a node that must start with no network at all, which is why the edge node sets it. `reserveRelays()` is for a caller that learns its relay only at run time.

A malformed `relayAddrs` entry throws at configuration time whatever `requireRelay` says. An entry must name the relay's peer id: `<dial address>/p2p/<relay peer id>`.

With `requireRelay: false`, `start()` resolving does not mean the node is dialable, and `start()` still waits for the first attempt. Against an unreachable relay that is the whole request deadline: 18 s at the default declared link (four link round trips plus two admission decisions at the relay; see [Dial budgets are counted in round trips, not milliseconds](deadlines.md#dial-budgets-are-counted-in-round-trips-not-milliseconds)).

### Reading the reservation state

`CadreNode.getRelayReservationState()` reports whether the control node is dialable through a relay. It recomputes the answer from the node's live addresses on every call. A cached answer would keep saying `reserved` after the relay restarted, and a caller would then hand out invitations carrying an address that no longer routes.

Two of its statuses need telling apart. `retrying` means no reservation is held and the supervisor has the next attempt scheduled (`retryAtMs` says when). `error` means no reservation is held and nothing is going to try again: no supervisor is running, or there is no control node. The full type is `RelayReservationState` in `relay-reservation.ts`.

### Why the control node reserves only after its database is built

The control database is built while the node holds no control connection. Building it issues a long series of reads that consult every connected node of the same party. A sibling (another node of the party) that has not yet received this node's `CadrePeer` row refuses those reads, and the build fails. Retrying cannot succeed, because the row that would end the refusal is written through the database being built.

A listen address that names the relay (`<relay>/p2p-circuit`) makes libp2p dial that relay from inside its own start, before the control database exists, and a party-run relay is a sibling. The bare `/p2p-circuit` entry dials nothing, so `relayAddrs` resolves to that entry and the request is made once the database is up. The connection gate enforces the same rule from the other side by refusing every connection, in both directions, while the build is in flight ([The connection gate](../cadre/control-security.md#the-connection-gate)).

### Why libp2p's relay discovery is not used

libp2p normally fills a pending reservation through its relay discovery, which picks a connected peer once that peer's entry in the address book lists the relay protocol. Cadre-core does not rely on it, for two reasons.

**It cannot see a dedicated relay.** The protocol list is written only by libp2p's identify handshake. Optimystic gives every cadre node an identify protocol id that is specific to its network (`/optimystic/control-<partyId>/id/1.0.0`), and a dedicated relay runs the stock one (`/ipfs/id/1.0.0`). The two never complete identify with each other, so discovery never picks the relay. Relaying itself is unaffected, because the reservation request and the forwarding protocols use stock ids that the relay serves.

**It can see the wrong peer.** A member machine that runs a relay server shares the node's identify namespace, so discovery reserves on it as soon as it connects. That takes the slot meant for the configured relay. libp2p's reservation store then drops the configured relay's queued request without settling it, and the supervisor waits out its whole deadline. A reservation that discovery picked is also unmanaged: nothing re-requests it, the reservation state does not count it, and it disappears when that member hibernates the strand.

So a node with configured relays is built with relay discovery switched off (`withoutRelayDiscovery`, applied by `nodeTransportsOption` in `node-transports.ts`), and only the supervisors fill its slots. Switching it off needs the node's transport list. React Native and browser embedders already pass one as `network.transports`. A Node.js host passes `nodeDefaultTransports` from the `@serfab/cadre-core/node-default-transports` subpath as `network.defaultTransports`, as cadre-cli does. That list is injected, not built in, because it names `@libp2p/tcp`, which must stay out of React Native and browser bundles.

libp2p has no public API for reserving on one specific relay. `relay-reservation.ts` reaches the circuit-relay transport's reservation store through libp2p's internal layout. The same reach sets that store's own per-request timeout from the declared link, because libp2p bounds each reservation request by a flat default that expires inside the supervisor's deadline on a slow link — see [Opening and keeping a connection](deadlines.md#opening-and-keeping-a-connection). Every step of that reach returns an error instead of throwing when the layout is not what it expects, and a unit test pins the layout so that a libp2p upgrade which moves it fails the test suite.

### The supervisor

Because discovery is off, nothing in libp2p asks for a slot again after one is lost. `superviseRelayReservation` does. On each tick:

- **A reservation is held.** The supervisor checks again in 5 s and requests nothing, unless a renewal is due.
- **No reservation is held.** The supervisor makes one request: it dials every relay in its list at once, asks the first that answers for a slot, and waits for the circuit address to appear, all under one deadline. If that fails it waits 2 s, doubling up to 60 s, and tries again.

"Held" is read from the addresses the node itself advertises, which say nothing about whether the relay still keeps the slot: a relay can forget a reservation while the connection to it stays open. So while a reservation reads as held, the supervisor re-sends the reservation request every 5 minutes, jittered by a tenth so many nodes on one relay do not renew in step. A renewal refreshes the reservation in place, leaving the circuit address advertised throughout; a relay that refuses one withdraws the address, which falls through to the re-drive above with no backoff.

Before every attempt the supervisor clears the relay's entry in the reservation store's `relayFilter`. libp2p records a relay there when a request to it fails and never clears the record, so without this step a relay that failed once would be refused for the life of the process.

Stopping a supervisor also cancels a request in flight, so a node being torn down is not dialed again and holds no timer that keeps the process alive.

### What takes a circuit address away

Four events remove a node's `/p2p-circuit` address: the relay restarts, either side closes the relay connection, libp2p's own reservation refresh, which removes the reservation before re-creating it and needs no network event at all, and a relay refusing the supervisor's renewal.

A bare `/p2p-circuit` listener republishes its address when its reservation is re-created, which covers the refresh, and the supervisor covers the other three. A listener configured with the relay's address recovers from none of the four, because it publishes its address only once, when it starts listening. For that reason no `NetworkConfig` can produce one. The control node rejects a hand-written `<relay>/p2p-circuit` entry in `network.listenAddrs` at configuration time, with a message that says to move the relay to `relayAddrs`.

## Strand nodes inherit the relay configuration

A machine's control node and all of its strand nodes are built from the same `NetworkConfig`. Some of its fields describe one endpoint on the host and cannot be given to a second node unchanged, so `strand-network-config.ts` derives a strand-node view.

| Field | Control node | Strand node |
| --- | --- | --- |
| `listenAddrs`, direct entry with a fixed port | binds as configured | same entry with the port rewritten to `0` |
| `listenAddrs`, `<relay>/p2p-circuit` entry | rejected at configuration time | treated as a relay: one bare `/p2p-circuit` listener and a supervisor for it |
| `relayAddrs` | one bare `/p2p-circuit` listener for the whole list; whichever relay answers first fills it | one bare `/p2p-circuit` listener per relay, each with its own supervisor |
| `listenAddrs: []` | binds nothing | binds nothing |
| `announceAddrs`, `appendAnnounceAddrs` | advertised | dropped |
| `publicHosts`, `publicPorts` | expanded against the reachable ports it bound | expanded against the reachable ports it bound |

The reasons for the two rewrites:

- **Ports.** The control node binds the configured port first. A strand node that tried the same port would fail with `EADDRINUSE`, so a machine configured with a fixed port could start no strand.
- **Announce addresses.** A configured announce entry names the control node's port. A strand node advertising it would send peers to the wrong node, and because `announceAddrs` replaces the advertised set, that would be the only address the strand node published. `publicHosts` names no port, which is exactly what lets every node take it, and `publicPorts` is keyed by the port a node bound rather than by which node bound it ([A node's own public address](strand-addressing.md#a-nodes-own-public-address)).

Every other field (`transports`, `noiseCrypto`, `connectionMonitor`, `connectionGater`, `enableRelay`, `linkRoundTripMs`) is inherited as written. On a closed strand the node adds its refusal of revoked peers to the inherited gater.

### A strand node is not separately dialable at a published fixed address

A strand node is reached through its own direct listener — the machine's one shared WebSocket port where `network.strandWsPort` names one, plus a TCP port the operating system picks ([Where the port comes from](strand-addressing.md#where-the-port-comes-from)) — and the addresses peers observe for it, or through a relay. It advertises no announce entry, because the port in one is the control node's. It does advertise the port-less hosts `network.publicHosts` declares for the machine, carrying whichever of its bound ports `network.publicPorts` says are reachable, and any TLS proxy that map names for one of them: see [A node's own public address](strand-addressing.md#a-nodes-own-public-address). No setting names a port *per strand*: the shared port is shared by every strand of the node.

Peers learn a strand node's current addresses from the node itself, never from configuration: see [How a strand's nodes find each other](strand-addressing.md).

### One listener and one supervisor per relay

A bare `/p2p-circuit` listener registers exactly one pending reservation, and libp2p fills a pending reservation with exactly one relay. A strand node therefore binds one listener per configured relay, and `StrandInstanceManager` starts one supervisor per relay as soon as the strand's libp2p node exists. Each supervisor judges "held" by a circuit address through its own relay, so losing one relay re-requests only that one.

Strand reservations never fail a launch, whatever `requireRelay` says. The strand waits for every supervisor's first attempt before it becomes `active`; if a relay is down the strand's database still comes up, and the circuit address appears after the first successful retry with no relaunch. The supervisors stop before the node they serve is torn down, on stop, hibernation, a failed launch and removal. A strand waking from hibernation gets new ones.

A strand node reserves only on relays named in configuration. `CadreNode.reserveRelays()` reaches the control node alone, which is why the edge node passes its relay through `relayAddrs`: an invited party dials the inviter's control node first and its strand nodes afterwards, so both need a circuit address.

Before each retry against a relay, a strand supervisor first tells that relay which peer id the strand node runs as. A relay run by the node's own party needs that to admit the strand node: see [Delegate grants](strand-addressing.md#delegate-grants).

## Relaying for other parties

### Who a relay is willing to serve

There are two kinds of relay.

- A **dedicated relay** is the container in `ops/docker/libp2p-infra`. It has no membership check and relays for anyone who reaches it.
- A **party-run relay** is any node of a party whose relay server is on, which by default is every `server`-class machine. It is the party's own infrastructure. It relays for the party's nodes: the control nodes of the party's machines and the strand nodes those machines run.

A phone, a browser tab or any other machine behind NAT can therefore hold its reservations on its party's own always-on machine, by naming that machine in `relayAddrs`, and the party's other machines can reach it through that relay. A party-run relay does not replace a dedicated one, for two reasons:

- **Other parties cannot stay connected through it.** The relay closes the connection of a peer it cannot place, which is what another party's node is ([Limits and accepted tradeoffs](#limits-and-accepted-tradeoffs)).
- **Nothing selects it.** A node reads `relayAddrs` when it is built, so the app or operator supplies the always-on machine's address by hand. No node takes a relay from its party's `CadrePeer` rows.

A node behind NAT that other parties must be able to dial therefore needs a dedicated relay (ticket `feat-phone-relays-through-its-own-always-on-node`).

### How a party-run relay admits a reservation

The control node's relay server decides each reservation request separately from the connection that carries it. The rule, the cap on peers the relay cannot place and the reasons for both are in [Relay reservations from non-members](../cadre/control-security.md#relay-reservations-from-non-members). What the node asking for a slot sees depends on what the relay knows about it at that moment:

- **A relay that is still waiting to be claimed refuses every request.**
- **A machine the relay knows as a member gets a slot,** as does a relay or bootstrap peer named in the relay's own configuration.
- **A strand node the relay has been told about gets a slot.** The relay learns a strand node's peer id from a [delegate grant](strand-addressing.md#delegate-grants).
- **Any other peer gets a slot only while the cap has room.** The cap is `network.unauthorizedRelayReservationCap` concurrent peers, 8 by default, and `0` refuses them all. A peer from another party is in this group whether or not it holds an invitation.

Two kinds of the party's own nodes are unknown to the relay for a short time. A member that has just started asks for its slot before its `CadrePeer` row has replicated to the relay. A strand node whose announcement has not reached the relay, or reached it before a relay restart, is an unknown peer id. Both get a slot from the cap, and the relay stops counting them at their first reservation refresh after the row or the grant arrives.

A request refused because the cap is full looks to the asking node like any failed attempt: its supervisor retries on its backoff, and a control node with `requireRelay` at its default fails `start()`. A request the relay cannot decide, because its membership read failed or took longer than 2 s, is granted.

### What a party-run relay forwards

libp2p's relay server by default stamps every reservation with a limit of 128 KiB or two minutes, marks each connection relayed under it as limited, and resets the connection when either limit is reached. Optimystic's database protocols run over a limited connection, but one of their frames can be larger than 128 KiB, so a sync through such a relay is cut off part-way. Seed delivery opens no stream on a limited connection at all. A party-run relay therefore turns the limit off. Its reservation store holds 128 slots where libp2p's default is 15, sized as NAT'd machines × (1 + strands each) for one party, and a reservation that is not refreshed lasts 2 h.

`network.relayServerInit` overrides these. It is merged over the defaults key by key under `reservations`, so setting only `maxReservations` keeps the limit off, and `reservations: { applyDefaultLimit: true }` restores libp2p's limit. `resolveRelayServer` in `relay-server.ts` resolves the settings once for the control node and every strand node.

A relay needs a slot **and** an open connection per machine it serves, because a machine holds its slot over that connection. So the connection count of a node running a relay server is derived from its slot count rather than stated beside it: it holds at least `maxReservations` connections, whatever [`network.connectionCounts`](../cadre/node.md#network-options) says, and a stated count below that is raised with a warning. Sized apart, a relay refuses the machines it still has slots for — they never reserve, never earn a circuit address, and the party cannot reach them, while the relay reports room.

The dedicated relay container follows the same policy with its own values. Its settings are documented in [`ops/docker/libp2p-infra/README.md`](../../ops/docker/libp2p-infra/README.md).

### Relay servers on strand nodes

A `server`-class machine's strand nodes run a relay server with the same settings, and each takes its connection floor from its own slot count. They have no budget for unknown peers, because a strand's peers come from other parties by design, so any peer that reaches a strand node's relay server is bounded only by `maxReservations`. A closed strand's node refuses a reservation from a peer whose membership was revoked (`strand-revocation-enforcer.ts`).

## Direct connections over WebRTC

A node that listens on `/webrtc` is reachable two ways through each relay it holds a slot on: at the plain relayed address, and at a WebRTC one whose signalling the same relay carries (`<relay address>/p2p/<relay peer id>/p2p-circuit/webrtc/p2p/<node peer id>`). A WebRTC connection opens only if ICE — WebRTC's connectivity check, run over each side's own interface addresses plus whatever a [STUN server](../../ops/docs/ice-servers.md) reports as its address outside its NAT — finds a path between the two networks. Sereus runs no TURN server, so between two networks that allow no direct path there is no path to find, and the attempt answers nothing until the WebRTC stack gives up, about 23 s later.

### Which nodes offer a WebRTC address

A node needs two things: the WebRTC transport, and a `/webrtc` listen entry. Neither is derivable from the other — a transport factory is opaque, so nothing can infer the entry from it — so a node that has one and not the other either advertises an address nothing claims or stays relay-only.

| Node kind | Offers a WebRTC address |
| --- | --- |
| Phone and browser apps (`createEdgeNode`) | Whenever the app has a relay. The app passes the transport, and `webrtcListenAddrs` supplies the entry. |
| `cadre-cli` node | Only with `network.webrtc: true` and a relay. Off by default; see its [README](../../packages/cadre-cli/README.md#direct-connections-over-webrtc) for the platforms the native binary covers. |
| `cadre-host` hosted nodes | No — no reservation, so no signalling path (see [Node kinds](#node-kinds); ticket `feat-cadre-host-children-reserve-on-a-relay`). |
| `cadre-provider` tenant containers | No — directly dialable, so there is nothing to improve on. |

A Node host's transport cannot be a static import: `@libp2p/webrtc`'s Node build loads a `node-datachannel` native addon as its module is evaluated, which fails on a platform with no prebuilt binary for it. So `@serfab/cadre-core/node-default-transports` loads it on demand, on the branch that asked for it, and a node with the setting off loads nothing. A machine whose only reachability is a relay is the case the setting is for; one with a public or forwarded address gains nothing from it.

**A dial whose result something is waiting for goes through the relay. WebRTC is an extra, attempted separately.** The rule holds at every site: one classification answers which shape an address is, and each site asks it rather than testing for a relay hop itself. It covers the order a dial tries a peer's addresses in, the order a machine publishes its own addresses in (and so the order every resolve hands a dial), the relayed addresses a seed carries, and the ranking that fills an invitation to its size cap. A wake applies it at its own dial too, so a WebRTC address takes one of its two attempts only when the target published nothing else.

**A dial nothing waits on still has to follow the rule, because libp2p's dial queue keys its jobs by peer id.** A later dial of the same machine joins the queued job instead of starting its own, whatever address it names — so one unwaited-for dial that libp2p starts on a WebRTC address holds every other dial of that machine behind it for the whole 23 s. That is why a seed is filtered rather than merely ordered.

- **Dials by address** (the control-cohort reconcile pass, seed delivery, a strand peer redial) try every direct address, then every relayed one, then every WebRTC one. A WebRTC address stays in the list, so a peer whose only address is a WebRTC one is still dialed; it just no longer takes the time the relayed address needed. The order is applied one address per dial in `peer-dial.ts`, because libp2p re-sorts any list given to a single dial, and its own sorter puts a `/p2p-circuit/webrtc` address *before* the plain relayed one.
- **Formation** (a joiner's dial of an inviting machine) and **a joiner's admission proof** (its dial of each machine of the closed strand it is joining) leave WebRTC addresses out whenever that machine published any other address. Each needs one short-lived stream, so a direct connection would make nothing faster, and in both the whole list goes to libp2p as one dial, which re-sorts it — so reordering is not an option. The proof's dial has a second reason: libp2p hands back no open connection for a list containing a WebRTC address, treating the dial as a possible upgrade, so the proof would re-dial a machine it is already connected to.
- **Dials by peer id** cannot be ordered from here — libp2p's sorter picks, and it picks the WebRTC address first. What is bounded instead is what cadre-core writes for one: a strand's cohort seed, and every address-book write for a strand peer, carry relayed addresses only, per machine — a machine reachable no other way keeps its WebRTC address. That covers the window before two machines first connect ([Limits and accepted tradeoffs](#limits-and-accepted-tradeoffs)). Three paths dial this way: the once-per-start dial of configured bootstrap peers, `@optimystic/db-p2p`'s strand-peer dials, which forward no address sorter, and a sibling's strand-address request, whose first attempt is libp2p's pick by peer id — the addresses it falls back to behind that are ordered.

An open relayed connection is never handed back to a dial of a WebRTC address, so an attempt to replace it can go ahead. This is the rule libp2p applies as well.

### Relayed connections are upgraded in the background

Nothing in libp2p replaces a relayed connection with a direct one over WebRTC: it has no such upgrade, and DCUtR, its hole-punching service, does not use WebRTC. Since no dial a caller waits on tries a WebRTC address first either, cadre-core makes the attempt itself (`webrtc-upgrade.ts`), on the control node and on every strand node whose embedder passed a WebRTC transport. It is worth making: a 1 MB strand write measured 2.4-3.2 s direct against 3.8 s relayed, a phone and a node on one local network opened directly in about 0.5 s, and a direct path takes those bytes off the relay.

- **The trigger is a peer's identify over a relay-carried connection,** because identify is when the remote's addresses, the WebRTC one among them, are known. A peer that gains its WebRTC address later is judged again when it pushes the new address.
- **Which nodes it reaches follows from that trigger.** Optimystic names each node's identify protocol after the network it serves, so two parties' strand nodes identify each other and their control nodes do not. On a strand, whose peers are other parties' machines, the upgrade therefore applies between parties; on the control network it applies to a party's own machines and to a device redeeming an invitation into the party, and never to another party's node.
- **Exactly one side dials,** so that two upgrades do not cross: the side with the lower peer id when both publish a WebRTC address, otherwise whichever side has one to dial. A dialer needs the WebRTC transport, not a `/webrtc` listener, so a node that publishes no WebRTC address of its own still upgrades towards one that does.
- **One attempt at a time per peer, then a doubling wait** from 1 minute to 30 minutes, cleared by a success. Two networks that allow no direct path between them fail every time, and each attempt costs relay signalling and ICE gathering, which wakes a phone's radio. The wait is held in memory only, so a restart tries each peer once more.
- **A capped relayed connection is upgraded on the same terms.** There a direct path is the only one the database protocols can use at all ([Why there is no TURN](../../ops/docs/ice-servers.md#why-there-is-no-turn)).
- **The relayed connection is left open after a success.** Closing it would race the streams already on it, and new streams prefer the direct connection without being told to: libp2p hands back a direct connection ahead of a relayed one, and Optimystic's stream paths try uncapped connections newest first.

## Limits and accepted tradeoffs

- **A cadre invitation ranks addresses per machine, not across the whole bundle.** The machines keep their own order, the one most likely to answer first ([The order of the machines](../strands/formation.md#the-order-of-the-machines)), because that order carries information an address-kind sort would discard. So one machine's WebRTC address can still stand ahead of the next machine's relayed one, and a redeemer dialing the bundle in order pays about 23 s on it when that machine is down. Revisit if redemptions are seen paying that.
- **A dial by peer id picks a connected machine's WebRTC address first.** libp2p's identify replaces a peer's stored addresses with the set that peer publishes, so the relayed-only lists cadre-core writes hold only until the two machines have connected; from then on libp2p's own sorter ranks the full set, and it puts `/p2p-circuit/webrtc` ahead of the plain relayed address. A reconnect to a strand peer whose ICE cannot connect therefore waits the WebRTC transport out before the relay is tried. Ordering it at the seam needs libp2p's `connectionManager.addressSorter`, which `createLibp2pNode` does not forward (ticket `debt-dials-by-peer-id-are-sorted-by-libp2p-not-by-us`).
- **A direct connection that drops is not replaced while the relayed one beside it survives.** The upgrade is judged on a peer's identify, and libp2p runs identify per new connection and on an address push, never on a timer — so after an ICE consent failure on a network that is otherwise still up, that peer stays relayed until it reconnects or publishes new addresses. Traffic keeps flowing over the relay throughout, so this costs speed, not reachability. Revisit if peers are seen stuck relayed after a direct connection dropped.
- **A `cadre-host` node behind carrier-grade NAT cannot be reached from outside its network** unless its operator runs a TLS front outside it. The host gives its nodes no relay, and neither UPnP nor a port forward helps under carrier-grade NAT. See [cadre-host NAT, DDNS and reachability](../hosting/cadre-host-nat.md) (ticket `feat-cadre-host-children-reserve-on-a-relay`).
- **Provider containers hold no reservation.** They are expected to be directly dialable at a published port, so the provider has no relay setting to pass.
- **A party-run relay closes an outsider's connection through it.** A peer that dials through a party's relay to reach a member is unknown to the relay. Unless the relay holds an outstanding invitation, it closes that connection at its provisional admission deadline (28.5 s at the default declared link), and the relayed connection ends with it. A party's own machine therefore cannot yet stand in for a dedicated relay towards other parties (ticket `bug-party-run-relay-drops-a-stranger-dialing-through-it`).
- **A granted slot has no traffic limit.** Once a party-run relay grants a reservation, nothing caps what is forwarded through it, and a holder that keeps refreshing keeps the slot. Unknown peers are bounded only by count. The alternative, libp2p's limit, cuts off the party's own database traffic.
- **Of the two rules tied to the reservation store size, only one is derived.** The connection count a relay-running node holds follows `maxReservations` on its own, so an embedder who changes the store size cannot leave it behind. The cap for unknown peers is still kept apart **by hand**: an embedder that raises `unauthorizedRelayReservationCap` or shrinks `maxReservations` must keep the first well below the second, or unknown peers can crowd members out.
- **Each strand costs a NAT'd machine one more relay slot.** Reservations are per node per network, so a relay serving many parties must be sized for machines × (1 + strands).
- **A freed slot refills in up to 5 s, not at once.** With discovery off, a slot lost while the relay stays up is noticed at the supervisor's next check.
- **A reservation the relay forgot without closing the connection costs up to 5 minutes of reachability.** Nothing local says the slot is gone — the node keeps advertising its circuit address — so the renewal interval is the whole detection latency. It is set where it is because the alternative is asking every relay more often for a state that almost never changes. Revisit if a relay is seen dropping reservations faster than it drops connections.
- **A Node.js host that passes no `defaultTransports` keeps relay discovery on.** Its configured relays still work, but a relay-capable member can take one of their slots.
- **A node that names its relay only through `reserveRelays()` keeps relay discovery on**, because discovery is the only other thing that could fill its hand-written `/p2p-circuit` listener. Such a node can lose its one slot to a relay-capable member it is connected to. Configure `relayAddrs` to avoid this.
- **A retry against a relay that is down can take 75 s at the default declared link.** The strand supervisor's announcement to the relay is tried by peer id and then by address before the request starts. The relay is unreachable for that whole time anyway; revisit if recovery time after a relay returns matters.
- **A strand node has no way to publish a fixed public address.** Announce configuration is dropped for strand nodes as a whole. Revisit if a hosted or reverse-proxied deployment needs strand nodes that are dialed directly.
