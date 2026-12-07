description: A node run by the self-hosting manager behind a home router cannot be reached for any of its shared workspaces, because only the node's own two ports are opened on the router. Open the one port its workspaces all answer on too, and tell the operator what to forward when the router will not do it automatically.
prereq: split-the-port-mapping-table-out-of-the-host-nat-service, trim-the-strand-port-block, strand-port-report-names-the-shared-websocket-port
architecture: docs/hosting/cadre-host.md#what-each-network-mode-makes-joinable
files: packages/cadre-host/src/nat/nat-mapping-table.ts, packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/nat/types.ts, packages/cadre-host/src/nat/reachability.ts, packages/cadre-host/src/nat/nat-store.ts, packages/cadre-host/src/hosted/hosted-node-watcher.ts, packages/cadre-host/src/hosted/hosted-node-service.ts, packages/cadre-host/src/bin/nat-output.ts, packages/cadre-host/ui/src/routes/Connectivity.svelte, packages/cadre-host/ui/src/components/NodeReachabilityCard.svelte, docs/hosting/cadre-host.md, docs/network/strand-addressing.md
difficulty: hard
----

# cadre-host makes its nodes' strand ports reachable from outside

From the plan of `hosted-strand-nodes-reachable-at-a-stable-external-address` (issue #80), rewritten on 2026-12-07 for one shared WebSocket port per node.

The tickets before it settled the port: every strand node of a node publishes on one WebSocket port, routed by its peer id in the HTTP path (`strand-nodes-publish-one-shared-websocket-port`), the per-strand port block is gone (`trim-the-strand-port-block`), cadre-host allocates one such port per node out of its host-wide range and hands it over as `CADRE_STRAND_WS_PORT`, and the child reports whether it bound it (`strand-port-report-names-the-shared-websocket-port`). This ticket opens that port on the router and reports honestly when it cannot.

**One router entry per node, whatever strands come and go.** That is the whole point of the chain: a home router's mapping table commonly holds 32 to 128 entries, and a host running four nodes now spends four of them on strands rather than two per open strand.

## The shape

Three things, in the order they depend on each other.

### 1. The manager learns whether the port is live

`cadre-cli`'s `/status` reports `node.strandPorts: { sharedWsPort, bound }`. `HostedNodeWatcher` already polls `/status` for every joined node, so it keeps the latest report per node id in memory and `HostedNodeService` exposes it. In-memory only: a manager restart re-polls.

`NatServiceOptions` gains one input beside the node source:

```ts
/** The shared strand WebSocket port each hosted node has bound, as its own `/status` last reported it. */
strandPorts?: {
  get(nodeId: string): { sharedWsPort: number | null } | undefined;
  /** Fired when any node's report changed, so a pass runs without waiting for the backstop timer. */
  subscribe(listener: () => void): () => void;
};
```

Absent — the service maps no strand port and reports none, which is where cadre-host is today.

**Why the reported port and not simply the one cadre-host assigned.** The manager knows the number it put in the child's environment, but not that the child bound it: a child that failed its config check, or has not started, or whose port something else on the machine holds, is a child whose port must not be mapped. One field confirms it. Because the shared listener binds at node start rather than when a strand opens, there is **no mapping window**: the port is live and mappable before the node serves its first strand, and a strand that opens later is reachable at once. That removes a cost the earlier shape of this ticket had to accept.

### 2. The port gets mapped, at its own number or not at all

The mapping table gains a third route per node — one `PortRoute` for the node's shared strand WebSocket port — alongside its `tcp` and `ws` routes. Mapped, renewed, and released on the same schedule and under the same `NAT_UNMAP_GRACE_MS` grace as the control ports, through the same `PortMapper`.

One new rule: **a strand port is mapped at its own number or not at all.** If the router grants an external port different from the internal one, the mapping is unmapped again and the route records an error. The control ports tolerate a translated grant because the host tells the child its external port directly (`CADRE_APPEND_ANNOUNCE_ADDRS`), but a strand node derives its own advertised address by expanding the declared host against the port it bound itself — there is no channel that could tell it a different external number, so a translated mapping would advertise an address that reaches nothing. The host chooses the port out of its own range, so a conflict on the router is the rare case, and reporting it beats advertising a dead address. `cadre-host-tells-each-node-which-strand-ports-are-reachable` is what lets this rule be relaxed.

**Only the shared WebSocket port is mapped.** Each strand node also binds a TCP port of its own, at an operating-system number nothing knew in advance, and it is deliberately unmapped: every platform that dials a strand node dials WebSocket, and the one pair that would have used TCP — two always-on machines in different parties — also runs a WebSocket listener. Those ports stay bound so the party's own machines keep using them on the LAN, where per-message overhead matters most; it is only the router entry that goes. They must not count toward a node's reachability shortfall either — they are unmapped on purpose, not for want of a router entry.

A refusal (a full router table, a port another device holds) lands as `error` on that node's strand route and leaves its control routes alone.

### 3. The host declares where it is, in `lan` mode too

`NatService.publicHosts()` returns the port-less host every node inside a child expands against its own bound ports. Today it answers only in `public` mode, deliberately, because in `lan` mode nothing made a strand node's port reachable. That is what this work changes, so the condition becomes: answer with the host in `public` mode as now, and in `lan` mode when all three hold —

- carrier-grade NAT was not detected (under CGNAT the external address and any dynamic-DNS name pointing at it reach the carrier, not this machine; a relay is the only route and is `feat-cadre-host-children-reserve-on-a-relay`);
- a public host resolves at all (`publicHost()` — a dynamic-DNS name, else a public external IPv4);
- the strand range is reachable: UPnP is enabled and a gateway was found, or the operator declared the range forwarded (below).

Two accepted costs come with declaring a host in `lan` mode, both of them extra addresses that fail to dial rather than wrong behaviour, and both unavoidable without a channel from the manager into each node's address derivation. Record each as a `NOTE:` at the site, and as an item in the document's limits section:

- A strand node expands the declared host against **every** port it bound, so it publishes `<host>/tcp/<its own TCP port>` beside the working shared-port address. Peers try it and fail; the working addresses are published beside it, relay addresses first, and the disclosed list is capped at sixteen. `cadre-host-tells-each-node-which-strand-ports-are-reachable` is what removes this properly.
- The **control** node expands it too, producing `<host>/tcp/<internal control port>`, which is wrong whenever the router translated that port. The correct external address is published beside it as `CADRE_APPEND_ANNOUNCE_ADDRS`, so this costs failed dials only.

### The manual forward

A router that refuses UPnP leaves one instruction. It has to name the host-wide **range** rather than the ports in use: a node that is added later takes a port out of the same range, and an operator should not have to go back to the router each time.

- `NatSettingsFile` gains `strandRangeForwarded: boolean` (default `false`), written through `PUT /api/settings` like the other settings keys. The existing per-node `forwards` map is untouched: it stays the record of the two control ports.
- With it set, a node's strand port reads as a `manual` route and no UPnP mapping is attempted for it.
- The UI and `nat-output` print the instruction with real numbers: the range, the protocol, and the LAN address from `gateway.lanAddress` — "Forward TCP 21000-21255 to 192.168.1.20 on your router" — plus which ports in it are actually in use, so an operator can narrow the forward by hand if they prefer.

### What gets reported

`NodeReachability` gains:

```ts
/** The route for this node's shared strand WebSocket port; null when it has none. */
strandWsPort: PortRoute | null;
/** The port cadre-host assigned this node out of the host-wide range; null when the range had no room. */
strandWsPortAssigned: number | null;
```

and `NatStatusSnapshot` gains the host-wide `strandRange: { start: number; end: number }` with `strandRangeForwarded`, so the UI can show the one range to forward and how much of it is in use.

`NodeVerdict` stays as it is — it is the verdict for the node's own two ports — and the per-node `reason` gains a strand clause when the strand side is worse than the control side: the port has no route and what to do about it (forward the range, enable UPnP, or that CGNAT needs a relay). The `DirectReachability` roll-up is unchanged: it is about this machine's route to the internet, which strand ports do not change.

## Edge cases & interactions

- **A node whose `/status` has never answered** has no report, so no strand port is mapped for it and its `strandWsPort` route is null. Not an error state — the node is starting. By inspection.
- **A node whose `/status` reports `sharedWsPort: null`.** The child was given no port, or was given one and has not bound it. Nothing is mapped and the node's `reason` says the child reports no shared strand port. Verified by a test.
- **A node whose reported port is not the one cadre-host assigned.** Do not map it: a port outside the host's own allocation is not the host's to open, and a mismatch means the child's configuration and the manager's record disagree. Record it on the route as an error naming both numbers. Verified by a test.
- **A stopped node** keeps its strand route until the unmap grace elapses, exactly as its control routes do, so a crash-and-respawn does not churn the router. It comes back on the same port: the allocation is reused on respawn. Verified by inspection against the respawn path.
- **A strand that hibernates or closes.** Nothing changes — the port belongs to the node, not to a strand, and stays bound and mapped. This is the simplification the shared port buys; the earlier shape had to release and re-map per strand. By inspection.
- **The router grants a translated external port** — unmapped and recorded as an error on the route. Verified by a test.
- **The router refuses, table full.** The node's strand route carries the error, its control routes keep theirs, and the `reason` names the likely cause. Verified by a test.
- **UPnP turned off while mappings are live.** The existing release path covers the control ports; the strand route must take the same path, not be left behind. By inspection of `releaseUpnpRoutes`.
- **Carrier-grade NAT.** `publicHosts()` answers nothing in `lan` mode, so no node advertises a host that reaches the carrier, and the reason points at the relay ticket. Verified by a test on `publicHosts()`.
- **`strandRangeForwarded` set on a machine with no public host** (no dynamic-DNS name, no public external IPv4) declares nothing: there is no host to declare. The route still reads `manual`, which is honest about the forward. By inspection.
- **The operator sets `strandRangeForwarded` and has not actually forwarded.** Same posture the per-node `forwards` map already takes: the user's assertion is trusted, because nothing here can verify a forward from inside the network. Say so in the docs.
- **Network mode flips `public` to `lan` or back.** `publicHosts()` changes answer, and the declared-host comparison added in `cadre-host-gives-each-hosted-node-a-strand-port-block` restarts each running node so it picks the new answer up. Verified by inspection of the `AddressWatch` wiring.
- **Snapshot size.** One strand route per node, so the snapshot grows with the node count and nothing else. By inspection.
- **Renewal cost.** One SOAP call per node per renewal cycle on top of its two control ports, so a four-node host renews twelve mappings every 30 minutes whatever its strand count. No `NOTE:` needed — this is the cost the whole chain exists to reach.
- **The two control ports are unchanged.** Nothing here touches them; a reader should not have to work that out from the diff, so say it in the mapping table's doc comment.

## Tests

Four new unit specs, all on branching the plan names. Nothing for the status-snapshot fields, the settings key, the CLI printer or the UI: those are wiring and shape that the types and the existing server tests already hold.

- A translated external port on the strand port is unmapped and recorded as an error, while the node's control routes keep their mappings.
- A mapping refusal on the strand port leaves the control routes mapped and sets `error` on the strand route.
- A reported port that is not the one the host assigned, and a reported `null`, are both unmapped, each with its own route state and reason text. One spec, two cases.
- `publicHosts()` in `lan` mode: answers with the host when UPnP found a gateway, answers when `strandRangeForwarded` is set with UPnP off, answers nothing under CGNAT, and answers nothing with no resolvable public host. One spec, four cases — this is the rule the whole feature turns on.

## TODO

- Keep the latest `/status` strand-port report per node in `HostedNodeWatcher`; expose it from `HostedNodeService`; fire the existing change notification when it changes.
- Add the `strandPorts` input to `NatServiceOptions` and subscribe to it so a report change triggers a pass.
- Add the per-node strand route to `nat-mapping-table.ts`: map the reported shared port when it matches the node's assignment, enforce the identity-port rule, renew, and release under the existing grace. Say in the doc comment that the control ports are untouched and that per-strand TCP ports are deliberately unmapped.
- Add `strandRangeForwarded` to `NatSettingsFile` and to the `PUT /api/settings` keys; make it suppress UPnP for the strand route and produce a `manual` route.
- Extend `publicHosts()` with the `lan`-mode condition, with the `NOTE:` for the two accepted costs.
- Add `strandWsPort` and `strandWsPortAssigned` to `NodeReachability`, and `strandRange` / `strandRangeForwarded` to `NatStatusSnapshot`; extend the per-node `reason` in `reachability.ts` with the strand clause.
- `packages/cadre-host/src/bin/nat-output.ts`: print the strand range, which of it is in use, the forward instruction with the LAN address, and the per-node route state.
- UI: the range, its usage and the forward instruction on `Connectivity.svelte`; per-node strand reachability on `NodeReachabilityCard.svelte`.
- Write the four unit specs.
- Docs: `docs/hosting/cadre-host.md` — rewrite "What each network mode makes joinable" (the "behind a router" row becomes yes, with the range forwarded or mapped; the CGNAT row stays no and keeps pointing at the relay ticket, and the sentence calling a relay reservation the route for both goes); extend "Port mapping" with the one strand port per node, the identity-port rule and why the per-strand TCP ports are not mapped; extend "Manual port forwarding" with the range instruction, `strandRangeForwarded`, and that it is trusted and unverified; extend "Reachability verdict" and "Public addresses per node" with the strand clause and the `lan`-mode declared host; replace the "No relay for hosted nodes" limit so it is about carrier-grade NAT only, and add the limits named above (the extra failing addresses in `lan` mode, the trusted-but-unverified manual forward).
- Docs: `docs/network/strand-addressing.md` — check "A node's own public address" and the cross-link to "What each network mode makes joinable" read correctly against what this ticket ships.
- `packages/cadre-host/README.md`: the `strandRangeForwarded` setting and what the operator forwards.
- Run `yarn lint`, `yarn workspace @serfab/cadre-host test`, and build the UI (`yarn workspace @serfab/cadre-host build`) so the Svelte edits are checked.

## Note on the document's word budget

`docs/hosting/cadre-host.md` was 5,969 words of the 6,000-word gate (`yarn check:docs`) on 2026-12-07, measured with `wc -w` — about 30 words of headroom for the documentation this TODO calls for. The additions here are smaller than the earlier shape of this ticket needed (one port per node rather than a route per bound port, no mapping window, no out-of-range counting), but they will not fit in 30 words. Budget for splitting the document by topic, or for moving detail into the source comments that own it, as part of this work; raising the limit is not the answer.
