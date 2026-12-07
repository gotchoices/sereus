description: A program that asks Sereus for a node without saying which kinds of network connection it should support gets a sensible default from a lower-level library, but that default cannot reach machines that serve several of a party's data sets on one port. We can either refuse to build such a node until the program says what it wants, or keep logging a warning and accept that those machines stay unreachable from it.
architecture: docs/network/strand-addressing.md#where-the-port-comes-from
files: packages/cadre-core/src/node-transports.ts, packages/cadre-core/src/node-default-transports.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/http-path-transport.ts, packages/cadre-core/src/relay-addrs.ts
----

**Blocked category: the architecture is silent where two of its rules meet.** What unblocks it: a decision on whether `CadreNode` and the strand node builder should refuse to build a node whose config names neither `network.transports` nor `network.defaultTransports`. Recommended default below; it is a one-line change in `node-transports.ts` plus the cost named under "What it costs".

# Should a cadre-built node be required to name its transport list?

## What a transport list is, in one paragraph

A libp2p node is given a list of *transports* — one per kind of connection it can open or accept: plain TCP, WebSocket, WebRTC, and the circuit-relay transport that carries traffic through a relay. Sereus does not build that list itself in the module graph every platform shares, because the TCP transport needs Node's `net` module and that graph is bundled into phone and browser apps. So the list arrives from the embedding program, in one of two config fields: `network.transports` (the program's own list — React Native, the browser, the integration-test harness) or `network.defaultTransports` (a function a Node host passes, which builds the list `@optimystic/db-p2p` would have built, plus WebRTC — `cadre-cli` always passes it). A program that sets neither gets db-p2p's own default list.

## The gap

Sereus now adjusts every transport list it is handed so the node can dial a WebSocket address that carries an HTTP path — `/ip4/<host>/tcp/<port>/ws/http-path/<peer id>` — which is how one machine serves every data set it holds on a single port (`implement/strand-nodes-dial-path-routed-websocket-addresses`). `@libp2p/websockets` refuses such an address before it tries to connect, so without the adjustment the node reports `NoValidAddressesError` against every address of such a machine.

A node that names neither config field gets no adjustment, because there is no list to adjust — the list is built inside db-p2p, after Sereus has handed its options over. Such a node cannot reach a machine serving its data sets on a shared port, and nothing but a debug log says so. Closing that was a stated condition on the work above; it was not closed, for the reason below.

## Why it cannot be closed by substituting a list

The obvious fix is for `cadre-core` to supply its own list when the program names none — WebSocket plus circuit relay, the pair the phone and browser apps already use. That was built and then removed, because **it takes plain TCP away from a node that was using it**, and what a node will connect *out* to is not knowable when it is built:

- Its listen addresses say nothing about it. Two existing tests stand up a node that listens only through a relay — no direct address at all — and then connects to a relay at a plain `/ip4/…/tcp/…` address (`packages/cadre-core/test/relay-reservation.spec.ts`, "reserves through the control node and clears the posture on stop"; `packages/cadre-core/test/cadre-node-relay-optional.spec.ts`, both reservation cases). Both failed against the substituted list, in the way the failure actually presents: the relay reservation never lands and the node reports `retrying` until its deadline.
- The relays and starting peers a node connects to arrive as address strings, long after the list is chosen, and nothing derives transports from them at all — that is the open ticket `backlog/bug-dialed-addresses-get-no-transport-derivation`.

So the two honest options are to leave db-p2p's list alone (today's behaviour, plus a log) or to refuse to build the node.

## The recommended default: refuse, and name the two fields

Make a transport list mandatory. `nodeTransportsOption` throws when a config names neither field, with a message naming `network.transports`, `network.defaultTransports`, and `nodeDefaultTransports` from `@serfab/cadre-core/node-default-transports` as the Node host's answer. A program that genuinely wants db-p2p's list passes `defaultTransports: nodeDefaultTransports`, which is one line and is what `cadre-cli` already does.

Why this is the recommendation: every other half-configured node in this area already refuses rather than degrades. A listen address whose transport the node will not have refuses start (`UnbindableListenAddressError`), and a `/webrtc` listen entry on a node that passed no `defaultTransports` refuses too — both because libp2p silently discards what it cannot claim and the operator is left with a node that works and reaches nobody. An unadjusted transport list is the same failure one layer along, and it gets sharper once machines start publishing shared-port addresses: the node is not slow or degraded, it simply cannot reach that machine, and the error names an address rather than a setting.

## What it costs

Measured, not estimated. **62 `cadre-core` spec files** build a node with no `network` block at all — the shape `new CadreNode({ controlNetwork: { partyId, bootstrapNodes: [] }, nodeClass: 'device' })`, used by nearly every control-database test (`control-pending-join.spec.ts`, `control-read-routing.spec.ts`, `control-write-lock.spec.ts`, …). Each needs one added line. The behaviour-identical line is `network: { transports: [tcp(), circuitRelayTransport()] }`, which is exactly what db-p2p builds for them today; `network: { defaultTransports: nodeDefaultTransports }` is the same thing without naming the packages.

Nothing else in the repository is affected: `cadre-cli` always passes `defaultTransports`, the edge-node runtime (React Native, browser, NativeScript) always sets `transports`, and the integration-test harness sets `transports`.

It is also a published-API change for outside embedders of `@serfab/cadre-core`: a program that builds a node with no `network` block stops working until it adds one field. The repository has no backwards-compatibility commitment yet, which is why this is cheap now and expensive later.

## The alternatives, and why they were not recommended

- **Keep today's behaviour (log only).** Free, and the gap is unreachable in every shipped configuration — no in-repo program takes this path, and nothing publishes a shared-port address until `implement/strand-nodes-publish-one-shared-websocket-port` lands. Rejected as the recommendation only because a debug log is not something an operator reads before the fact; but it is a perfectly defensible "not now".
- **Put TCP in the shared module graph.** Rejected outright: `@libp2p/tcp` needs `net`, `os` and `path`, and some bundlers (the NativeScript reference app's webpack) take a package's Node implementation over its browser stub. That is why `node-default-transports.ts` is a separate subpath module in the first place.
- **Derive the transports from everything the config names, including the relays and starting peers it will dial.** The right long-term shape, and already written up as `backlog/bug-dialed-addresses-get-no-transport-derivation`. It does not help here: with no transport list there is nothing to check those addresses against. That ticket's strong form effectively needs this decision first.
- **Wait for the upstream fix.** `@multiformats/multiaddr-matcher` admitting `/http-path` in its WebSocket patterns would remove the adjustment entirely and with it this whole question (`blocked/report-libp2p-websockets-buffered-amount`, third arm). Unscheduled and not in our hands.

## If we do nothing

The log stays, and the node that takes this path stays unable to reach a shared-port machine. The consequence sharpens in one specific way worth knowing before deciding: `implement/strand-nodes-publish-one-shared-websocket-port` wraps the transport list again to make the shared *listener*, so a node on this path cannot serve the shared port either. Its implementer has to handle "there is no list to wrap" one way or another — by refusing, which is this decision made locally and inconsistently, or by leaving the node on one port per data set.

## Reversibility

Fully reversible in either direction, and cheap in both. Refusing is one `throw` and a message; the 62 spec lines are mechanical and behaviour-identical. Backing it out later is deleting the throw. The only cost that does not come back is the embedder churn, which grows with every release that ships the looser rule.
