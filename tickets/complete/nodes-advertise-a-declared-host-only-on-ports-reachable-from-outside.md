description: A node that is told the public name of its machine can now also be told which of its ports are reachable from outside and at which outside number, be told a new answer while it runs, and it stops advertising addresses that no longer apply.
architecture: docs/network/strand-addressing.md#a-nodes-own-public-address
files:
  - packages/cadre-core/src/public-address.ts (`PublicReach`, `resolvePublicReach`, `validatePublicReach`, `samePublicReach`, `expandPublicHostAddrs`, `reachableSuffix`, `vouchPublicAddrs`, `withdrawStaleDeclared`, `removeIpMapping`, `confirmedDeclared`, `AddressWithdrawal`)
  - packages/cadre-core/src/cadre-node.ts (`publicReach`, `publicReachReplaced`, `setPublicReach`, `getPublicReach`, `buildControlNodeOptions`, `vouchPublicAddrsEverywhere`)
  - packages/cadre-core/src/strand-instance-manager.ts (constructor accessor, the vouch after a strand node starts)
  - packages/cadre-core/src/strand-network-config.ts (`StrandNodeAddrs` — `publicHosts` removed; module prose and the ordering-guarantee NOTE)
  - packages/cadre-core/src/types.ts (`NetworkConfig.publicHosts`, `NetworkConfig.publicPorts`)
  - packages/cadre-core/src/index.ts (the public-address export block)
  - packages/cadre-core/test/public-address.spec.ts
  - docs/network/strand-addressing.md ("A node's own public address"), docs/cadre/node.md (the `network` table and the start-refusal list), docs/network/relay.md (the inherit table), docs/api.md ("Connectivity")
  - docs/hosting/cadre-host-nat.md, docs/hosting/provider.md (review stage: the stale "no channel could tell it another number" justification)
----

# What landed

A node's declared public hosts are now expanded only against the ports something outside can actually reach, at the number it reaches them at.

**The value.** `PublicReach` in `public-address.ts` is `{ hosts: string[]; ports?: Record<number, number> }` — the declared hosts plus an optional map from a port this machine bound to the number it is reached at from outside. `NetworkConfig.publicPorts` is the config half. An absent map means no restriction (every bound port at its own number, byte-for-byte the old behaviour, which is what a standalone `cadre-cli`, a browser and a React Native embedder all get); a present but empty map means the hosts reach no port, so nothing is advertised for them. `resolvePublicHosts` is replaced by `resolvePublicReach(network)`, with `validatePublicReach(reach)` for a value handed in programmatically and `samePublicReach(a, b)` as the one definition of "same" two downstream programs will compare against.

**Expansion.** `expandPublicHostAddrs(hosts, bound, ports?)` carries a bound port-and-transport suffix onto each host only when the map names its port, with the mapped value substituted — so a shared WebSocket port mapped to another outside number keeps its `/http-path/<peer id>` suffix and the operating-system-chosen TCP port beside it contributes nothing. Arm 1 (`publicTransportAddrs`, a bound address whose host is already a public IP) is deliberately not narrowed.

**One home, replaceable while running.** `CadreNode.publicReach` is the single stored value, read at control-node start, at each strand build, on each reconcile pass and by the new `getPublicReach()`. `setPublicReach(reach)` validates before storing, applies to the control node and every running strand node at once, and returns the value in force; `publicReachReplaced` makes a value set before `start()` or while stopped survive the next start, while `buildControlNodeOptions` still resolves — and so still validates — the configured value on every start. `StrandInstanceManager` takes an accessor rather than a captured value, and `StrandNodeAddrs.publicHosts` is gone.

**Withdrawal.** A module-level `WeakMap` keyed by the libp2p node remembers what arm 2 last confirmed on it; each vouch withdraws the difference *before* confirming the new set, which is load-bearing. Withdrawal is two calls — `removeObservedAddr` plus `removePublicAddressMapping` when the host is an IP — because libp2p turns a confirmed public-IPv4 observed address into an "IP mapping" and `IPMappings.confirm` matches on the external IP alone, so a merely unverified stale mapping comes straight back on the next pass. Only arm 2 is remembered, so an address AutoNAT or a peer put in the observed list is never withdrawn here, and an address that fails to withdraw stays remembered for the next pass to retry.

This is the first of five tickets for issue #80 and the only one that touches `@serfab/cadre-core`. The four that consume it are unchanged and unstarted: `cadre-cli-takes-its-reachable-ports-from-a-manager`, `cadre-host-tells-each-node-which-strand-ports-are-reachable`, `cadre-host-stops-restarting-nodes-when-an-address-changes`, `provider-tells-its-container-which-ports-are-published`. Until they land, `cadre-cli` accepts no `network.publicPorts` and neither cadre-host nor the provider sends one, so nothing in those programs changed behaviour.

# Review findings

## Checked

Read the implement diff (`ticket(implement): nodes-advertise-a-declared-host-only-on-ports-reachable-from-outside`) before the handoff summary.

The handoff rests on three claims about `libp2p@3.3.11` internals, which it had verified by running a throwaway probe. All three were re-checked against the installed source (`node_modules/libp2p/dist/src/address-manager/{index,ip-mappings,observed-addresses}.js`) and all three hold: `IPMappings.confirm` matches on the external IP alone with no port comparison; `removePublicAddressMapping` builds its multiaddr from the external ip, port and protocol and ignores the internal pair entirely, so passing the external values for both is correct; `maybeUpgradeToIPMapping` upgrades only a public IPv4 address and only when exactly one listener of that transport reports a non-loopback address. `getAddresses()` does dedupe verified addresses by string, so the handoff's note that the extra `observed` entry on a second confirmation advertises nothing wrong is right, and that churn is pre-existing — the module confirmed IP declared hosts the same way before this ticket.

One interaction the tests do not reach was traced through that source rather than run: **two mapped ports on the same declared IP.** Only the first becomes an IP mapping; the second finds `ipMappings.has` true (IP match, port ignored), declines the upgrade, and takes `observed.confirm`, which creates its entry even though `observed.add` never ran and which bypasses the ten-address observed cap. Both end up advertised, and both are withdrawn correctly — `removeObservedAddr` takes the observed one and `IPMappings.remove` finds nothing for it. No defect.

Also read and traced: the host-set and entry-for-entry port equality in `samePublicReach` (including the absent-unequal-to-empty asymmetry two downstream tickets depend on), numeric key normalization through `Object.entries`, the suffix dedupe that collapses the several interfaces a `0.0.0.0` listener reports, the field-by-field port rebuild that avoids the `bytes` cache `strand-network-config.ts` → `withEphemeralPort` documents, `portSuffix`'s exclusion of circuit and `/p2p/` entries, and its `findIndex === -1` guard.

Grepped every `publicHosts` / `publicPorts` / `PublicReach` site across `packages`, `ops`, `integration-tests`, `schemas` and `scripts`: no reference to the removed `resolvePublicHosts` or `StrandNodeAddrs.publicHosts` survives, and cadre-host and cadre-cli are untouched as the ticket says. Read every doc that mentions `publicHosts` or a declared host, including the ones the change did not touch — two of those carried a claim this ticket falsified (below).

`yarn lint` clean (ESLint and `check-docs`, 76 files). Full `@serfab/cadre-core` suite: **212 files, 2847 passed, 1 skipped** — the same pre-existing, unrelated skip the handoff reported. `@serfab/cadre-core`'s `dist` was rebuilt after these edits so the dependent packages' stale-build guard does not trip. No sibling repository was built or touched.

## Found and fixed in this pass

- **The port map's shape was never validated, and an unusable shape read as "no port is reachable".** `validatePublicReach` checked the host list with `Array.isArray` but handed `ports` straight to `Object.entries`, so a value that is not a plain object — `30000`, `[30000]` — enumerated as zero entries and was accepted as an empty map, which means "these hosts reach no port" and silently withdraws every declared-host address the node had; `null` threw a bare `TypeError` naming no field. This is the worst available failure mode and it sits exactly where the next two tickets feed the value in from a manager over a management API, where the static type is a claim rather than a guarantee. `validatedPorts` now refuses a non-object shape, naming `network.publicPorts`.
- **Port values were coerced rather than checked.** `validatedPort` took `string | number` and applied `Number()`, so `{ 4001: true }` became the valid-looking port 1. Widened to `unknown`, accepting a number or a numeric string and refusing anything else.
- **A withdrawal log claimed more than had happened.** `withdrawStaleDeclared` logged "withdrew ... (%o)" with the whole stale list unconditionally, after a loop in which each entry may have thrown — so a pass where every withdrawal failed reported having withdrawn them all, next to the per-entry failure lines. It now logs only what actually came off, and nothing when none did.
- **`docs/hosting/cadre-host-nat.md` → "The strand port has three rules of its own"** justified giving up a translated router grant with "no channel could tell it another number". That channel is what this ticket built. Restated: a node does accept a translated number, and cadre-host does not yet send it. The matching Limits entry said removing the dead `lan`-mode addresses "needs a channel from the manager into each node's address derivation"; changed to name what is actually left, which is cadre-host sending it.
- **`docs/hosting/provider.md` → "What a container is told about where it is"** carried the same stale justification for publishing the shared WebSocket port at its own number. Restated the same way, citing `provider-tells-its-container-which-ports-are-published`.

## Tests

Nothing new. The three bad shapes and the boolean value that the two validation fixes cover were added to the existing `resolvePublicReach` port-refusal case — same `it`, no new node start.

Nothing cut. Cutting "withdraws everything when the reach says no port is reachable" was weighed, since its withdrawal logic overlaps the moved-port case and its expansion half is already a unit assertion; it was kept because it is the one end-to-end assertion of the `{ ports: {} }` case two downstream tickets send, and because the whole spec file's twelve tests run in 647 ms (the 41 s wall clock is transform and import), so its real libp2p node is nearly free. That measurement also settles the handoff's worry about the cost of the real-node cases generally.

The implementer's tests were read as code under review: the moved-port case earns its real node — it is what fails when `removePublicAddressMapping` is removed — and the `CadreNode` case is the only coverage of the public surface and of the `/dns4/` withdrawal path. None restates the implementation or verifies a mock.

## Considered and left alone

- **The `0.0.0.0` listener the handoff asked a reviewer to rule on.** It is the first spec in `packages/cadre-core/test` to bind the wildcard on a started node. Kept: on a loopback-only machine libp2p declines the IP-mapping upgrade and the test takes the simpler `observed` path and still passes, so the case is weaker there rather than flaky, and the comment in the spec already says so.
- **`strandNodeAddrs` no longer validating `publicHosts`.** The implementer followed the module's existing ordering-guarantee NOTE and extended it to cover all three fields instead of adding a bare validation call. Agreed: the call would duplicate `buildControlNodeOptions` to shore up a structural guarantee the NOTE already records as absent, with its revisit condition stated.
- **`StrandInstanceManager`'s accessor parameter being optional.** Required would catch a wiring mistake, but the default is the inert "no declared host" value and the one production call site passes the accessor; ~150 spec call sites is the wrong price.
- **`samePublicReach` exported with no in-repo caller.** Kept: two named downstream tickets consume it and `index.ts` states why one definition of "same" exists rather than two.
- **`publicReachReplaced` has no test.** The branch that makes a pre-start replacement survive `start()` was verified by reading — a single two-line guard with `setPublicReach` as its only writer — and judged not worth a second real `CadreNode.start()`.
- **Arm 1 is not narrowed by the port map.** Already stated as deliberate in the module doc: a machine holding a public IP on an interface is on the open internet and its ports are reached at their own numbers.
- **`cadre-node.ts` is 13,481 lines** and gained about 45 here. `debt-cadre-node-single-file-size` already tracks that; `public-address.ts` at 690 lines is in line with the package.

## Tripwires

None added. The one the implementer parked — `public-address.ts` → `vouchPublicAddrs`, that a pass reading an empty transport list would withdraw every declared-host address and re-confirm it on the next pass — was read and agreed with, including its stated condition for acting.

## Not filed

Nothing met the filing bar. Everything found was minor and fixed in this pass; no finding named a class-level invariant or a latent defect needing a ticket.
