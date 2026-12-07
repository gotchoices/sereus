description: A node run by the self-hosting manager behind a home router cannot be reached for any of its shared workspaces, because only the node's own two ports are opened on the router. Open the workspace ports too, and tell the operator the one range to forward when the router will not do it automatically.
prereq: split-the-port-mapping-table-out-of-the-host-nat-service, strand-port-report-names-each-ports-transport, feat-strand-nodes-share-one-websocket-port
architecture: docs/hosting/cadre-host.md#what-each-network-mode-makes-joinable
files: packages/cadre-host/src/nat/nat-mapping-table.ts, packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/nat/types.ts, packages/cadre-host/src/nat/reachability.ts, packages/cadre-host/src/nat/nat-store.ts, packages/cadre-host/src/hosted/hosted-node-watcher.ts, packages/cadre-host/src/hosted/hosted-node-service.ts, packages/cadre-host/src/bin/nat-output.ts, packages/cadre-host/ui/src/routes/Connectivity.svelte, packages/cadre-host/ui/src/components/NodeReachabilityCard.svelte, docs/hosting/cadre-host.md, docs/network/strand-addressing.md
difficulty: hard
----

# cadre-host makes its nodes' strand ports reachable from outside

Fourth of five tickets from the plan of `hosted-strand-nodes-reachable-at-a-stable-external-address` (issue #80). The two tickets before it gave each hosted node a block of strand ports and made the child take its strand listen ports from that block. This one makes those ports reachable from the internet and reports honestly when they are not.

## The shape

Three things, in the order they depend on each other.

### 1. The manager learns which strand ports are live

`cadre-cli`'s `/status` now reports `node.strandPorts: { bound, claimed, outOfRange }` (ticket `strand-nodes-take-their-listen-ports-from-a-configured-block`), each entry of `bound` carrying the transport it serves (`strand-port-report-names-each-ports-transport`). `HostedNodeWatcher` already polls `/status` for every joined node, so it keeps the latest report per node id in memory and `HostedNodeService` exposes it. In-memory only: a manager restart re-polls, and a port nobody has confirmed is bound is a port not worth mapping.

`NatServiceOptions` gains one input beside the node source:

```ts
/** The strand ports each hosted node currently has bound, as its own `/status` last reported them. */
strandPorts?: {
  get(nodeId: string): { bound: BoundDirectPort[]; claimed: number[]; outOfRange: number } | undefined;
  /** Fired when any node's report changed, so a pass runs without waiting for the backstop timer. */
  subscribe(listener: () => void): () => void;
};
```

Absent — the service maps no strand port and reports none, which is where cadre-host is today.

**Why bound ports and not the whole block.** A home router's mapping table commonly holds 32 to 128 entries, and the whole block of every node would fill it with ports no strand is listening on. A hibernating strand keeps its claim on a port but binds nothing, so mapping what is bound is also what makes hibernation cheap on the router. The cost is a window: a strand that has just opened is unmapped until the next status poll and NAT pass, so the first dials to its newly published address fail and later ones succeed. Subscribing to the watcher's report change rather than waiting for the one-minute backstop keeps that window to about one poll interval. State the window in the docs.

### 2. The ports get mapped, one to one or not at all

The mapping table gains a third kind of route per node — a `PortRoute` per bound strand port whose transport is `ws` or `wss` — alongside its `tcp` and `ws` routes. Mapped, renewed, and released on the same schedule and under the same `NAT_UNMAP_GRACE_MS` grace as the control ports, through the same `PortMapper`.

**Why only the WebSocket ports.** A strand node binds two direct ports, one TCP and one WebSocket, so mapping both would spend two of the router's 32 to 128 entries per open strand. Only the WebSocket one has to be reachable from the internet: every platform that dials a strand node dials WebSocket, and the one pair that would have used TCP — two always-on machines in different parties — also runs a WebSocket listener. The per-strand TCP port stays bound and stays in the range, so the party's own machines keep using it on the LAN, where per-message overhead matters most. The research ticket `strand-nodes-share-one-websocket-port` settled this; it took no throughput measurement and none is needed for the choice, because the path that keeps TCP is the one where per-message cost would show.

One new rule: **a strand port is mapped at its own number or not at all.** If the router grants an external port different from the internal one, the mapping is unmapped again and the port records an error. The control ports tolerate a translated grant because the host tells the child its external port directly (`CADRE_APPEND_ANNOUNCE_ADDRS`), but a strand node derives its own advertised address by expanding the declared host against the port it bound itself — there is no channel that could tell it a different external number, so a translated mapping would advertise an address that reaches nothing. The host chooses the strand ports out of its own range, so a conflict on the router is the rare case, and reporting it beats advertising a dead address.

A refusal (a full router table, a port another device holds) lands as `error` on that port's route and leaves the rest of the node's strand ports alone.

### 3. The host declares where it is, in `lan` mode too

`NatService.publicHosts()` returns the port-less host every node inside a child expands against its own bound ports. Today it answers only in `public` mode, deliberately, because in `lan` mode nothing made a strand node's port reachable. That is what this work changes, so the condition becomes: answer with the host in `public` mode as now, and in `lan` mode when all three hold —

- carrier-grade NAT was not detected (under CGNAT the external address and any dynamic-DNS name pointing at it reach the carrier, not this machine; a relay is the only route and is `feat-cadre-host-children-reserve-on-a-relay`);
- a public host resolves at all (`publicHost()` — a dynamic-DNS name, else a public external IPv4);
- the strand range is reachable: UPnP is enabled and a gateway was found, or the operator declared the range forwarded (below).

Two accepted costs come with declaring a host in `lan` mode, both of them extra addresses that fail to dial rather than wrong behaviour, and both are unavoidable without a channel from the manager into each node's address derivation. Record each as a `NOTE:` at the site, and as an item in the document's limits section:

- A strand node expands the declared host against **every** port it bound, including the TCP port this ticket deliberately leaves unmapped and any port whose mapping was refused. Peers try those addresses and fail; the working addresses are published beside them, relay addresses first, and the disclosed list is capped at sixteen. `cadre-host-tells-each-node-which-strand-ports-are-reachable` is what removes this properly, by telling the node which of its ports the manager actually opened.
- The **control** node expands it too, producing `<host>/tcp/<internal control port>`, which is wrong whenever the router translated that port. The correct external address is published beside it as `CADRE_APPEND_ANNOUNCE_ADDRS`, so this costs failed dials only.

### The manual forward

A router that refuses UPnP leaves one instruction, and it has to be one instruction rather than one per strand: strand ports move between strands as they open and close, so there is nothing stable to forward per port. So the operator forwards the whole host-wide range, one to one, to this machine's LAN address, and tells cadre-host they did:

- `NatSettingsFile` gains `strandRangeForwarded: boolean` (default `false`), written through `PUT /api/settings` like the other settings keys. The existing per-node `forwards` map is untouched: it stays the record of the two control ports, which are per node and do not move.
- With it set, strand ports in the range read as `manual` routes and no UPnP mapping is attempted for them.
- The UI and `nat-output` print the instruction with real numbers: the range, the protocol, and the LAN address from `gateway.lanAddress` — "Forward TCP 21000-21255 to 192.168.1.20 on your router".

The manual forward covers the whole range, so it reaches the per-strand TCP ports too, which UPnP mode does not map. That asymmetry is harmless — the extra addresses work rather than fail — and the alternative, forwarding only the WebSocket half, is not available: a strand takes the lowest free port in its block whatever its transport, so the two kinds are interleaved and there is no half to name. Say this in the docs rather than leaving a reader to notice the difference.

### What gets reported

`NodeReachability` gains:

```ts
/** One route per bound WebSocket strand port. Bounded by the node's strand port block size. */
strandPorts: PortRoute[];
/** The block this node's strands take their ports from; null when the range had no room for one. */
strandPortBlock: { start: number; end: number } | null;
/** Strand listen entries this node could not get a block port for — its block is full. */
strandPortsOutOfRange: number;
```

and `NatStatusSnapshot` gains the host-wide `strandRange: { start: number; end: number }` with `strandRangeForwarded`, so the UI can show the one range to forward and how much of it is in use.

`NodeVerdict` stays as it is — it is the verdict for the node's own two ports — and the per-node `reason` gains a strand clause when the strand side is worse than the control side: which strand ports have no route and what to do about it (forward the range, enable UPnP, enlarge the block when `strandPortsOutOfRange` is non-zero, or that CGNAT needs a relay). The `DirectReachability` roll-up is unchanged: it is about this machine's route to the internet, which strand ports do not change.

## Edge cases & interactions

- **A node whose `/status` has never answered** has no report, so no strand port is mapped for it and its `strandPorts` is empty. Not an error state — the node is starting. By inspection.
- **A stopped node** keeps its strand routes until the unmap grace elapses, exactly as its control routes do, so a crash-and-respawn does not churn the router. The strand ports it comes back on are the same ones: the block is reused and the child's own store remembers the assignment. Verified by inspection against the respawn path.
- **A strand that hibernates** stops binding its port; the port leaves `bound`, the mapping is released after the grace, and a wake re-binds the same number and re-maps it. By inspection.
- **The router grants a translated external port** — unmapped and recorded as an error on that port. Verified by a test.
- **The router refuses, table full.** One port's route carries the error, the other ports keep their routes, and the node's `reason` names the likely cause. Verified by a test.
- **UPnP turned off while mappings are live.** The existing release path covers the control ports; the strand routes must take the same path, not be left behind. By inspection of `releaseUpnpRoutes`.
- **Carrier-grade NAT.** `publicHosts()` answers nothing in `lan` mode, so no node advertises a host that reaches the carrier, and the reason points at the relay ticket. Verified by a test on `publicHosts()`.
- **`strandRangeForwarded` set on a machine with no public host** (no dynamic-DNS name, no public external IPv4) declares nothing: there is no host to declare. The routes still read `manual`, which is honest about the forward. By inspection.
- **The operator sets `strandRangeForwarded` and has not actually forwarded.** Same posture the per-node `forwards` map already takes: the user's assertion is trusted, because nothing here can verify a forward from inside the network. Say so in the docs.
- **Network mode flips `public` to `lan` or back.** `publicHosts()` changes answer, and the declared-host comparison added in `cadre-host-gives-each-hosted-node-a-strand-port-block` restarts each running node so it picks the new answer up. Verified by inspection of the `AddressWatch` wiring.
- **A port in the strand range that something else on the machine holds.** The child's own bind-failure fallback takes an operating-system port for that strand (`strand-nodes-take-their-listen-ports-from-a-configured-block`), which lands outside the range; the host sees it in `bound` but not in the range, and must not map it — a port outside the host's own range is not the host's to open. Map only bound ports that lie in the node's block; count the rest toward the reason text. Verified by a test.
- **Snapshot size.** `strandPorts` is bounded by the block size, which is bounded by the range, so the snapshot cannot grow without bound. By inspection.
- **Renewal cost.** Each mapped strand port is one SOAP call per renewal cycle, so a host with four nodes each serving four strands renews 16 mappings every 30 minutes — one per open strand, plus the two control ports per node. That is the reason mapping is bound-only rather than whole-block, and WebSocket-only rather than per bound port; record it as a `NOTE:` at the renewal site with "if a real host's router chokes on this, batch or lengthen the lease" as the condition.
- **A bound strand port whose transport is `tcp`** gets no route and no mapping, by the rule above. It must not be counted toward the node's reason text as a reachability shortfall either — it is unmapped on purpose, not for want of a router entry. Verified by a test.
- **A bound strand port whose transport is neither `tcp` nor a WebSocket spelling** (an embedder supplied its own transport) gets no route. Nothing here knows whether that transport is the one a peer dials, so mapping it would be a guess. By inspection.

## Tests

Four new unit specs, all on branching the plan names. Nothing for the status-snapshot fields, the settings key, the CLI printer or the UI: those are wiring and shape that the types and the existing server tests already hold.

- A translated external port on a strand port is unmapped and recorded as an error, while the node's other strand ports keep their routes.
- A mapping refusal on one strand port leaves the others mapped and sets `error` on that one.
- A bound strand port outside the node's block is not mapped.
- A bound strand port whose transport is `tcp` is not mapped and does not count against the node's reachability reason.
- A bound strand port whose transport is `tcp` is not mapped, while the WebSocket port of the same strand is. One spec — this is the rule that halves what the router has to hold.
- `publicHosts()` in `lan` mode: answers with the host when UPnP found a gateway, answers when `strandRangeForwarded` is set with UPnP off, answers nothing under CGNAT, and answers nothing with no resolvable public host. One spec, four cases — this is the rule the whole feature turns on.

## TODO

- Keep the latest `/status` strand-port report per node in `HostedNodeWatcher`; expose it from `HostedNodeService`; fire the existing change notification when it changes.
- Add the `strandPorts` input to `NatServiceOptions` and subscribe to it so a report change triggers a pass.
- Add the per-strand-port routes to `nat-mapping-table.ts`: map bound in-block ports whose transport is `ws` or `wss`, enforce the identity-port rule, renew, and release under the existing grace. Leave `tcp` and unrecognised transports unrouted, and keep them out of the reachability reason.
- Add `strandRangeForwarded` to `NatSettingsFile` and to the `PUT /api/settings` keys; make it suppress UPnP for strand ports and produce `manual` routes.
- Extend `publicHosts()` with the `lan`-mode condition, with the `NOTE:` for the two accepted costs.
- Add `strandPorts`, `strandPortBlock`, `strandPortsOutOfRange` to `NodeReachability`, and `strandRange` / `strandRangeForwarded` to `NatStatusSnapshot`; extend the per-node `reason` in `reachability.ts` with the strand clause.
- `packages/cadre-host/src/bin/nat-output.ts`: print the strand range, its usage, the forward instruction with the LAN address, and per-port errors.
- UI: the range, its usage and the forward instruction on `Connectivity.svelte`; per-node strand reachability on `NodeReachabilityCard.svelte`.
- Write the five unit specs.
- Docs: `docs/hosting/cadre-host.md` — rewrite "What each network mode makes joinable" (the "behind a router" row becomes yes, with the range forwarded or mapped; the CGNAT row stays no and keeps pointing at the relay ticket, and the sentence calling a relay reservation the route for both goes); extend "Port mapping" with the strand ports, the identity-port rule and why only the WebSocket ones are mapped; extend "Manual port forwarding" with the one-range instruction, `strandRangeForwarded`, and that the forward reaches the per-strand TCP ports UPnP mode does not map; extend "Reachability verdict" and "Public addresses per node" with the strand clause and the `lan`-mode declared host; replace the "No relay for hosted nodes" limit so it is about carrier-grade NAT only, and add the limits named above (the mapping window after a strand opens, the two extra failing addresses in `lan` mode, a trusted-but-unverified manual forward).
- Docs: `docs/network/strand-addressing.md` — "A node's own public address" already loses its "a relay is the route" paragraph in ticket one; check it reads correctly against what this ticket actually ships, and that the cross-link to "What each network mode makes joinable" still points at the right claim.
- `packages/cadre-host/README.md`: the `strandRangeForwarded` setting and what the operator forwards.
- Run `yarn lint`, `yarn workspace @serfab/cadre-host test`, and build the UI (`yarn workspace @serfab/cadre-host build`) so the Svelte edits are checked.

## Note from `cadre-host-gives-each-hosted-node-a-strand-port-block`

`docs/hosting/cadre-host.md` is at 5,950 words against the 6,000-word gate (`yarn check:docs`) after that ticket's additions — about 50 words of headroom for the substantial documentation this ticket's TODO calls for. Budget for splitting the document by topic, or for moving detail into the source comments that own it, as part of this work; raising the limit is not the answer. Measured with `wc -w docs/hosting/cadre-host.md`.
