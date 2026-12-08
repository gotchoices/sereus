description: A node that is told the public name of its machine can now also be told which of its ports are reachable from outside and at which outside number, be told a new answer while it runs, and it stops advertising addresses that no longer apply.
architecture: docs/network/strand-addressing.md#a-nodes-own-public-address
files: packages/cadre-core/src/public-address.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-network-config.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/public-address.spec.ts, docs/network/strand-addressing.md, docs/cadre/node.md, docs/network/relay.md, docs/api.md
difficulty: hard
----

First of five tickets for issue #80, `@serfab/cadre-core` only. The four that build on it are unchanged and unstarted: `cadre-cli-takes-its-reachable-ports-from-a-manager`, `cadre-host-tells-each-node-which-strand-ports-are-reachable`, `cadre-host-stops-restarting-nodes-when-an-address-changes`, `provider-tells-its-container-which-ports-are-published`.

## What landed

### The value

`PublicReach` (`public-address.ts`) is `{ hosts: string[]; ports?: Record<number, number> }` — the declared hosts plus an optional map from a port this machine bound to the number it is reached at from outside. `NetworkConfig.publicPorts` is the config half. Absent `ports` means no restriction (every bound port, at its own number — byte-for-byte today's behaviour); present but empty means the hosts reach no port, so nothing is advertised for them.

`resolvePublicHosts` is gone, replaced by `resolvePublicReach(network)` which validates and returns the whole reach; `validatePublicReach(reach)` does the same for a value handed in programmatically and always returns a NEW object. `samePublicReach(a, b)` compares hosts as a set and ports entry-for-entry, with an absent map unequal to every present one. All four plus `PublicReach` are exported from `index.ts`.

### Expansion

`expandPublicHostAddrs(hosts, bound, ports?)`. With no map, unchanged. With one, a bound suffix whose port is a key is carried onto each host with the port replaced by the mapped value, and a suffix whose port is not a key contributes nothing. The port component is rebuilt field by field, not spread, for the `bytes`-cache reason `strand-network-config.ts` → `withEphemeralPort` documents. Arm 1 (`publicTransportAddrs`, a bound address whose host is already a public IP) is untouched by the map.

### One home for the reach, replaceable while running

`CadreNode.publicReach` is the single stored value; `CadreNode.publicReachReplaced` records whether `setPublicReach` has replaced it, so a value set before `start()` or while stopped survives the next start instead of being overwritten by the config. `buildControlNodeOptions` still resolves and so still VALIDATES the configured value on every start — a malformed config refuses to start a node whose reach was replaced.

`setPublicReach(reach)` validates (throwing before anything is stored), stores, re-applies to the control node and every running strand node, and returns a copy. `getPublicReach()` returns a copy. Both are public on `CadreNode`.

The four vouch sites all read that one field: control-node start, each strand build, each reconcile pass (`vouchPublicAddrsEverywhere`), and the setter. `StrandInstanceManager`'s constructor now takes an accessor `() => PublicReach` (defaulted to `{ hosts: [] }` for the ~150 tests that construct it bare), and `StrandNodeAddrs.publicHosts` is gone — the reach is no longer fixed per build.

### Withdrawal

A module-level `WeakMap` keyed by the libp2p node remembers what arm 2 last confirmed on it. Each vouch computes the difference and withdraws it BEFORE confirming the new set, which is load-bearing (see below). Only arm 2 is remembered, so an address AutoNAT or a peer put in the observed list is never withdrawn by this module. An address that fails to withdraw stays remembered so the next pass retries.

Withdrawal is two calls: `removeObservedAddr`, plus `removePublicAddressMapping` when the host is an IP. The ticket's reading of `libp2p@3.3.11` was **confirmed against a real node** (see "What was verified how"). The two withdrawal methods are feature-checked separately from the two confirmation ones (`withdrawalOf` beside `addressManagerOf`), so a libp2p that can confirm but not withdraw keeps publishing and logs one line.

`IPMappings.remove` keys on the external ip/port/protocol and ignores the internal pair, so `removeIpMapping` passes the external values for both — noted at the call site, because it reads odd otherwise.

## What was verified how

`yarn lint` clean. The full `@serfab/cadre-core` suite: **212 files, 2847 passed, 1 skipped** (the skip is pre-existing and unrelated). `packages/cadre-core/test/public-address.spec.ts` is 12 tests.

Three things worth a reviewer's attention, because they were checked by running rather than by reading:

- **The IP-mapping path really is taken.** A throwaway probe spec (deleted) printed `getAddressesWithMetadata()` across three vouches on a node listening on `/ip4/0.0.0.0/tcp/0` with an `/ip4/93.184.216.34` declared host. After the first vouch the entry is `ip-mapping:true:/ip4/93.184.216.34/tcp/30000`; after moving the outside port it is `ip-mapping:true:…/tcp/30001` with no 30000 entry; after a third, unchanged vouch an extra `observed:true:…/tcp/30001` duplicate appears beside the mapping.
- **`removePublicAddressMapping` is load-bearing.** Commenting out `removeIpMapping` makes exactly one test fail — the moved-port one — on the assertion that the old port is gone, immediately after the move. So the ticket's claim about `IPMappings.confirm` matching on external IP alone is real, and the test pins it.
- **Churn is NOT perfectly idempotent**, contrary to the ticket's "repeated identical replacement must not churn". The duplicate `observed` entry above means the SECOND confirmation of an IP-mapped declared address fires one extra peer-store update (libp2p's `confirmObservedAddr` takes the `observed` branch when `type: 'observed'` is passed, `maybeUpgradeToIPMapping` declines because a mapping at that IP already exists, and `observed.confirm` then creates the entry). It settles from the third pass on, and `getAddresses()` dedupes by string so nothing wrong is advertised. Pre-existing — this is how the module already confirmed IP declared hosts before this ticket — but worth a reviewer deciding whether one extra self-record re-sign per node per reach change is acceptable. I judged it is.

### Tests added, and what each verifies

In `packages/cadre-core/test/public-address.spec.ts`:

- `expandPublicHostAddrs` → "claims only the mapped ports, at the number they are reached at from outside": a bound OS-chosen TCP port and a bound shared-WebSocket port with an `/http-path/<peer id>` suffix, mapped `{ 21000: 30000 }`, give exactly the one renumbered address with the path intact; an empty map gives nothing. Pins the renumbering, the narrowing, and that the path survives the component rebuild.
- "a reach that moves a port stops advertising the old one" → "withdraws the declared-host address the new reach no longer produces": a real libp2p node, an `/ip4/` declared host, three vouches (X, then Y, then Y again). This is the one that catches a missing `removePublicAddressMapping`.
- Same describe → "withdraws everything when the reach says no port is reachable": an empty map withdraws what a non-empty one produced.
- "CadreNode public reach": a real `CadreNode.start()` on a `freePort()` control port with `publicHosts` + `publicPorts`. Pins the outside number at start, the replacement on a running node, the return value, and that a malformed replacement throws and leaves the value in force. A `/dns4/` host here, so between this and the case above both withdrawal paths (observed-only and IP-mapping) are exercised.
- `resolvePublicReach` → "refuses a port that is not a whole number in 1..65535, naming the field": five bad shapes (out of range, 0, fractional value, 0 key, fractional key).
- `resolvePublicReach` → the absent/empty distinction, folded into the existing "treats an empty host list as unset" case.
- `samePublicReach` → host-order independence and the absent-vs-empty asymmetry. The two downstream cadre-host/cadre-cli tickets both depend on that asymmetry.

The existing expansion and `publicTransportAddrs` tests pass unchanged. The existing `resolvePublicHosts` describe was renamed to `resolvePublicReach` with its assertions carried over, since the function it drove was replaced.

## Known gaps and things to look at

- **The IP-mapping arm of the moved-port test only runs on a machine with a non-loopback interface.** libp2p declines to upgrade an observed address to an IP mapping when the transport reports only loopback addresses, so on such a machine the test takes the simpler `observed` path and still passes — proving the contract but not the mapping. The test listens on `0.0.0.0` rather than `127.0.0.1` for exactly this reason, and says so in a comment. It is the only spec in `packages/cadre-core/test` that binds `0.0.0.0` on a real node; if that is unwelcome (a firewall prompt, a locked-down CI runner), say so and the case can be reduced to the observed path with the mapping behaviour left to the probe evidence above.
- **`strandNodeAddrs` no longer validates `publicHosts`.** It previously resolved the field to carry it, and so threw on a malformed entry; it now neither carries nor validates it. Node start (`buildControlNodeOptions`) is the only thing that parses it, which is the same ORDERING guarantee the module's existing NOTE already records for announce entries — that NOTE was extended to cover all three fields. A reviewer who thinks the structural guarantee is worth a bare validation call in `strandNodeAddrs` should say so; I followed the precedent instead.
- **`StrandInstanceManager`'s accessor parameter is optional**, defaulted to `{ hosts: [] }`. Required would have been better at catching a wiring mistake, but it meant touching ~150 `new StrandInstanceManager()` call sites across 14 spec files for no behavioural gain. The one production call site passes the accessor.
- **Tripwire parked in code** — `public-address.ts`, at the withdrawal call in `vouchPublicAddrs`: the withdrawal is computed from the bound-address list, so a pass that read an EMPTY transport list would withdraw every declared-host address and the next pass would re-confirm them. libp2p reports an empty list only for a node configured with `announceAddrs` (which confirms nothing anyway) and for one whose transports have closed, so nothing to do now; the `NOTE:` says what to do if a running node is ever seen reporting none transiently.
- **No new limit was added to `docs/network/strand-addressing.md`.** "A declared host is not tested either" still covers it: nothing checks that a mapped outside port actually reaches this machine either, and a wrong `publicPorts` entry costs the same failed dial as a wrong host.
- **cadre-cli is deliberately untouched.** Its config schema does not accept `network.publicPorts` yet and its README still warns that a declared host advertises one undialable address per strand — both true for cadre-cli until `cadre-cli-takes-its-reachable-ports-from-a-manager` lands.
- **cadre-core's `dist` was rebuilt** (`yarn workspace @serfab/cadre-core build`) so the stale-build guard in the dependent packages' suites does not trip. No sibling repository was built or touched.

### Docs

`docs/network/strand-addressing.md` → "A node's own public address" was rewritten in place, not appended to: the declared-host bullet now names `publicPorts`, the absent/empty distinction is one clause, and the public reach plus withdrawal is one paragraph. The doc was at 5,993 of its 6,000-word budget, so mechanism detail moved to `public-address.ts`'s module comment (which gained the "Which ports a declared host actually reaches" and the two-call-withdrawal sections) and the config semantics moved to `docs/cadre/node.md`'s `network` table, which owns config and defaults and gained a `publicPorts` row plus the `start()`-refusal bullet. `yarn check:docs` passes at 5,999.

Also updated: `docs/network/relay.md`'s inherit table and its two `publicHosts` sentences; `docs/api.md` → "Connectivity" gained `setPublicReach` / `getPublicReach` (`publicHosts` was never documented there, so that bullet is where the embedder-facing surface now lives); the `public-address.ts` module comment and the `NetworkConfig.publicHosts` comment, both of which said a host is expanded against the ports a node bound "itself".

## Use cases to check

- A standalone `cadre-cli` or an embedder that sets `publicHosts` and no map still advertises every bound port at its own number — the regression that would hurt most, covered by the unchanged expansion tests and the first real-node test.
- A manager maps the shared WebSocket port under a different outside number and nothing else: exactly one declared-host address per host, at the outside number, with the `/ws/http-path/<peer id>` suffix intact, and no address for the OS-chosen TCP port.
- A manager that has mapped nothing yet sends `{ hosts: [...], ports: {} }`: no declared-host address at all, and anything it previously advertised is withdrawn.
- A router entry moves while the node runs: `setPublicReach` with the new outside port, and the old address is gone and stays gone across the next reconcile pass.
- A strand opens and hibernates and wakes across a reach change: each build and each wake vouches with the value in force at that moment, not the one captured when the build started.
- A malformed replacement (a host naming a port, a port out of range) throws from `setPublicReach` and the node keeps advertising what it had.
