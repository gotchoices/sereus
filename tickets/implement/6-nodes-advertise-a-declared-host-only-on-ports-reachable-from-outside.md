description: A node that is told the public name or address of its machine advertises that name on every port it opened, including ports nothing outside can reach, and always at the inside port number. Let the node also be told which of its ports are reachable and at which outside number, let that be changed while it runs, and have it stop advertising addresses that no longer apply.
architecture: docs/network/strand-addressing.md#a-nodes-own-public-address
files: packages/cadre-core/src/public-address.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-network-config.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/public-address.spec.ts, docs/network/strand-addressing.md, docs/api.md
difficulty: hard
----

First of five tickets planned together for issue #80 (a way for whatever runs a node to tell it which of its ports are reachable from outside). This one is `@serfab/cadre-core` only. The others build on it: `cadre-cli-takes-its-reachable-ports-from-a-manager`, `cadre-host-tells-each-node-which-strand-ports-are-reachable`, `cadre-host-stops-restarting-nodes-when-an-address-changes`, `provider-tells-its-container-which-ports-are-published`.

## The gap

`network.publicHosts` holds port-less host prefixes (`/dns4/server.example.com`). `vouchPublicAddrs` in `public-address.ts` expands each one against **every** port the node's transports bound, at the bound number, and confirms the results with libp2p's address manager. Three things follow that a manager such as cadre-host cannot prevent today:

- A strand node binds a TCP port the operating system picks, which no router entry or published container port ever covers. The declared host is expanded against it anyway, so every strand node publishes one address that cannot be dialed from outside.
- A port the router or Docker exposes under a **different** outside number is advertised at the inside number. cadre-host therefore gives up a strand port mapping the router translated, and a provider container's control node would advertise its in-container ports 4001 and 4002.
- Nothing is ever withdrawn, and the declared hosts are read once at start. A change reaches a running node only by restarting it.

## What to build

### The value: a node's public reach

One value says where a machine is reachable from outside. Call it the node's **public reach**: the declared hosts, plus an optional map of ports.

```ts
/** Where this machine is reachable from outside. */
export interface PublicReach {
	/** Host-only multiaddr prefixes naming no port — what `network.publicHosts` holds today. */
	hosts: string[];
	/**
	 * Which bound ports those hosts reach: key = the port this machine bound, value = the port
	 * number seen from outside. Absent: every bound port, at its own number (today's behaviour).
	 * Present, even empty: only the ports listed.
	 */
	ports?: Record<number, number>;
}
```

- `NetworkConfig` gains `publicPorts?: Record<number, number>` beside `publicHosts`. The two together are the reach a node starts with.
- **Absent and empty differ for `publicPorts`**, unlike `publicHosts` where empty means unset. Absent means "no restriction"; `{}` means "the hosts reach no port", so nothing is expanded. Say so in the field's doc comment.
- Validation is fail-fast, as `resolvePublicHosts` is today: each key and each value a whole number in 1..65535, else throw naming `network.publicPorts` and the entry. Replace `resolvePublicHosts` with one resolver that returns the whole validated `PublicReach` (hosts validated exactly as now).
- The map is keyed by port number alone, not by protocol. Every listener a cadre node binds is TCP. Leave a `NOTE:` at the lookup: if a UDP transport (QUIC) is ever bound, a TCP and a UDP listener sharing a number would share one entry.
- Export a `samePublicReach(a, b)` comparison (hosts as a set, ports entry-for-entry, absent ports unequal to any present map). cadre-cli and cadre-host both need it, and one definition keeps them from disagreeing.

### Expansion honours the map

`expandPublicHostAddrs(hosts, bound, ports?)`:

- `ports` absent: unchanged.
- `ports` present: a bound suffix whose port is a key is carried onto each host **with the port replaced by the mapped value**; a suffix whose port is not a key contributes nothing.

Rebuild the port component field by field when replacing its value. `strand-network-config.ts` → `withEphemeralPort` documents why: a parsed component can carry a `bytes` cache that wins over `value`, so a spread would re-encode the old port.

The map restricts the declared-host arm only. The other arm, `publicTransportAddrs` (a bound address whose host is itself a public IP), is unchanged: such a machine is on the open internet and its ports are reached at their own numbers.

### The reach can be replaced on a running node

On `CadreNode`:

- `setPublicReach(reach: PublicReach): PublicReach` — validate (throw on a malformed value, leaving the value in force untouched), store, and when the node is running re-apply at once to the control node and every running strand node. Returns the validated value now in force. Callable before `start()` and while stopped: the value is then simply what the next start uses.
- `getPublicReach(): PublicReach` — the value in force.

The value has one home on `CadreNode`, read at the moment of each vouch: at control-node start, at each strand build, on each reconcile pass (`vouchPublicAddrsEverywhere`), and from the setter. Today `strand-instance-manager.ts` captures `publicHosts` from `strandNodeAddrs(config.network)` when a strand build begins. Replace that capture with an accessor handed to the strand manager, and drop `publicHosts` from `StrandNodeAddrs`: the value is no longer fixed per build.

### Addresses that no longer apply are withdrawn

`vouchPublicAddrs` must remove, from one node, every declared-host address it confirmed earlier that the current reach no longer produces.

- Remember what was confirmed per libp2p node, for the declared-host arm only. A `WeakMap` keyed by the node object, held in `public-address.ts`, covers the control node and every strand node with no caller state and no lifecycle to manage: a rebuilt strand node is a new object.
- Never withdraw an address this module did not confirm. libp2p's observed list also holds addresses peers reported, which AutoNAT may confirm on its own.
- Withdrawal uses `addressManager.removeObservedAddr`. Extend the feature check: a libp2p without it logs one line and skips withdrawal, the same posture as the existing check.

**One libp2p behaviour makes plain removal insufficient.** Found by reading `libp2p@3.3.11` → `address-manager/index.js` and `ip-mappings.js`; not run:

- Confirming an `observed` address whose host is a public **IPv4** on a node with exactly one listener of that transport turns it into an "IP mapping" (`maybeUpgradeToIPMapping`) rather than an observed entry.
- `removeObservedAddr` only marks such a mapping unverified. It stays in the table.
- `IPMappings.confirm` then matches on the external **IP alone**. The next confirmation of any address at that IP, which the reconcile pass issues at least every two minutes, re-verifies the stale mapping, and the old port is advertised again.

So when the outside port of an `/ip4/` host moves from X to Y, the address at X comes back on the next pass unless the mapping itself is deleted. `addressManager.removePublicAddressMapping(internalIp, internalPort, externalIp, externalPort, protocol)` deletes by external IP, port and protocol (`IPMappings.remove`); call it for a withdrawn address whose host is an IP, in addition to `removeObservedAddr`. A `/dns4/` host is never upgraded and needs only `removeObservedAddr`. Confirm this reading with the real-node test below before relying on it; if libp2p behaves differently from what is described here, fix the withdrawal to match what the test shows and correct this description in the handoff.

Withdrawing or confirming fires libp2p's own peer-store update, which re-signs the node's self record. On the control node that raises `self:peer:update`, which already republishes the `CadrePeer` row and triggers a reconcile pass (`startRecordRefresh`). No new wiring is needed for the change to reach the party's other machines; confirm it by reading that handler.

## Edge cases & interactions

- **`ports` absent stays byte-for-byte today's behaviour.** A standalone cadre-cli, a provider container before its own ticket, a browser or React Native embedder: none sets the map. Covered by the existing expansion tests, which must pass unchanged.
- **An empty map expands nothing** and withdraws whatever the declared hosts had produced. Test (below).
- **A strand node's two ports.** Its shared-port address is `/ip4/…/tcp/<shared>/ws/http-path/<peer id>`; the port is still the first component after the host, so the map applies to it like any other. Its OS-assigned TCP port is simply not a key. Test (below).
- **A replacement that lands while a strand is being built.** The setter's pass skips an instance with no node yet; the build's own vouch then reads the accessor and gets the new value. Holds only if the build reads the value at vouch time rather than capturing it earlier. By inspection.
- **A hibernating strand** has no node. It vouches with the value in force when it wakes. By inspection.
- **`announceAddrs` non-empty.** libp2p then reports no `transport` addresses, so nothing is expanded, with or without a map. Unchanged; by inspection.
- **Malformed replacement.** `setPublicReach` throws and the old value stays in force. One assertion in the test below is enough.
- **Repeated identical replacement** must not churn: confirming an already-confirmed address and withdrawing nothing fires no peer-store update. By inspection of libp2p's "only when confidence changed" guard, which the confirm and remove paths both have.
- **The vouch never throws** today, and withdrawal must keep that: each removal in its own try, as `confirmEach` does for confirmations.
- **A node on a machine with no non-loopback interface** is never upgraded to an IP mapping (libp2p finds no link-local address). Nothing to handle; noted so the reviewer does not look for it.

## Tests

`packages/cadre-core/test/public-address.spec.ts`. Use `93.184.216.34` as the routable address, as that file's header explains.

- `expandPublicHostAddrs` with a map: bound `/tcp/54321` and `/tcp/21000/ws/http-path/<id>`, map `{ 21000: 30000 }` → exactly the one address at 30000, path intact. An empty map → nothing.
- Against a real libp2p node (the file already starts one), with an `/ip4/93.184.216.34` host and one listener per transport: vouch with the bound port mapped to X, then to Y. `getMultiaddrs()` holds the address at Y and not the one at X, **and still does after one more vouch with the same reach**. This is the stale-mapping behaviour above and the reason withdrawal is not a one-liner.
- A `CadreNode` given `publicHosts` and a `publicPorts` entry translating its control port reports the translated address from `getMultiaddrs()` right after `start()` and no declared-host address at the bound number; after `setPublicReach` with another outside port it reports the new one only. If a full `CadreNode` start is too heavy for this file's setup, pin the same contract at the `vouchPublicAddrs` level and say so in the handoff.
- The resolver refuses a port outside 1..65535 or a non-integer, naming `network.publicPorts`.

## Docs

- `docs/network/strand-addressing.md` → "A node's own public address": the declared-host item gains the port map (which ports, at which outside number, absent means all), and the paragraph on how an address becomes advertisable gains that a reach can be replaced on a running node and that addresses it no longer produces are withdrawn. The sentence "A machine behind ordinary NAT needs a forwarded port its strand nodes are actually on" stays true.
- That document measured 5,993 words with `wc -w` against a 6,000-word gate (`yarn check:docs`; the gate's own count may differ slightly). Rewrite in place rather than append, and move mechanism detail to the `public-address.ts` module comment, which owns it.
- The limit "A declared host is not tested either" stays. Nothing here tests reachability.
- `docs/api.md`, wherever `publicHosts` is documented for embedders: add `publicPorts`, `setPublicReach` and `getPublicReach`.
- Update the `public-address.ts` module comment and the `NetworkConfig.publicHosts` comment, both of which say a host is expanded against the ports a node bound "itself".

## TODO

- Add `PublicReach`, `NetworkConfig.publicPorts`, the resolver and `samePublicReach`; export them from `index.ts`
- Make `expandPublicHostAddrs` honour the map
- Give `CadreNode` the one stored reach, `setPublicReach` and `getPublicReach`; route the four vouch sites through it; drop `StrandNodeAddrs.publicHosts`
- Add per-node bookkeeping and withdrawal to `vouchPublicAddrs`, including the IP-mapping deletion
- Write the tests above
- Update the two docs and the source comments
- `yarn lint` and the cadre-core tests pass
