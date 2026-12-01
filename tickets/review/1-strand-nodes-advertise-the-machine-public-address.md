description: A Sereus server on the open internet now tells other parties the address they can actually reach it at, for its own party's network and for every strand it serves, instead of publishing only addresses that work on the machine itself.
architecture: docs/network/strand-addressing.md
files: packages/cadre-core/src/public-address.ts (new), packages/cadre-core/test/public-address.spec.ts (new), packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-network-config.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-cli/src/config/types.ts, packages/cadre-cli/src/config/schema.ts, packages/cadre-cli/src/config/env.ts, packages/cadre-cli/README.md, packages/cadre-host/src/nat/address-resolver.ts, packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/orchestrator/types.ts, packages/cadre-host/src/orchestrator/host-process-orchestrator.ts, packages/cadre-host/src/bin/host.ts, packages/cadre-host/README.md, docs/network/strand-addressing.md, docs/network/relay.md, docs/cadre/node.md, docs/hosting/cadre-host.md, .release-notes.pending.md
difficulty: hard
----

# A node advertises the address it is actually reachable at

Implements `fix/strand-nodes-advertise-no-public-address` → `implement/1-strand-nodes-advertise-the-machine-public-address`, for [gotchoices/sereus#71](https://github.com/gotchoices/sereus/issues/71). The sibling ticket `formation-filters-strand-addrs-at-the-party-boundary` (sequence 2, still in `implement/`) is the other half of the reported symptom and is untouched here.

## What was built

One new cadre-core module, `public-address.ts`, with two arms, applied to the control node and to every strand node.

**Arm 1 — a node vouches for the public address its own interface holds.** `publicTransportAddrs(bound)` keeps the bound addresses whose host classifies as `public` through `classifyDialAddress(addr, { includeTcp: true })`. No configuration. This is the arm that fixes the reported VPS.

**Arm 2 — `network.publicHosts`.** Host-only multiaddr prefixes naming no port (`/dns4/server.example.com`, `/ip4/198.18.7.4`). `expandPublicHostAddrs(hosts, bound)` carries each host onto each port-and-transport suffix the node bound, deduplicating suffixes first so several interfaces sharing one port give one entry. Circuit addresses and anything naming a destination contribute no suffix. `resolvePublicHosts(network)` validates at node start and throws naming the field.

**How an address is published.** `vouchPublicAddrs(node, hosts, label)` reads `addressManager.getAddressesWithMetadata()` for the `transport`-typed entries (the bound set — `getMultiaddrs()` is no use, since the withheld address is exactly what it omits), then calls `confirmObservedAddr` with `{ type: 'transport' }` for arm 1 and `{ type: 'observed' }` for arm 2. `components` is reached past the declared `Libp2p` interface through a narrow structural type and feature-checked on both methods: an absent address manager logs one line and leaves today's behaviour. Nothing throws out of it.

**Where it is applied.**

- Control node: in `CadreNode.start()`, right after `installControlProtocolGuard`.
- Strand node: in `StrandInstanceManager.buildStrandRuntime`, right after `instance.libp2pNode = node`, before the admission exchange and the relay supervisors.
- Re-applied on every control-cohort reconcile pass: `CadreNode.vouchPublicAddrsEverywhere()`, called just before `refreshStrandPeerAddrs()`.

**`StrandNodeAddrs.publicHosts`** carries the validated list, including on `strandNodeAddrs`' early-return path (a machine that configures `publicHosts` and no listener at all is the central case — it inherits db-p2p's `/ip4/0.0.0.0/tcp/0`). The accepted-tradeoff NOTE on `StrandNodeAddrs` is replaced by the rule it asked for.

**cadre-cli**: `network.publicHosts` in config types and schema, `CADRE_PUBLIC_HOSTS` in the env table, a README settings row plus a paragraph and a commented example line.

**cadre-host**: `publicHost` exported from `address-resolver.ts` (its parameter narrowed to a new `PublicHostInput`, which `PublicAddressInput` extends); `NatService.publicHosts()` returns the one host in `public` mode and nothing in `lan`; a `publicHosts?: () => string[]` hook on `HostProcessConfig`, wired in `bin/host.ts`, reaches each child as `CADRE_PUBLIC_HOSTS`. `CADRE_APPEND_ANNOUNCE_ADDRS` is unchanged.

## Use cases to check

**The reported deployment.** A cadre-host or cadre-cli node on a VPS whose `eth0` holds the public IPv4. Nothing configured. Both the control node's and every strand node's `getMultiaddrs()` should now carry `/ip4/<public>/tcp/<port>` beside the private ones, so a formation result and a strand-addr RPC answer hand another party something dialable. Only arm 1 is in play.

**A machine reached at a DNS name, or at an address no interface holds.** `network.publicHosts: ['/dns4/server.example.com']` (cadre-cli) or `network: public` with a DDNS hostname (cadre-host). Every node on the machine should publish that host at its *own* port: the control node at the configured one, each strand node at the OS-assigned one. This is the case the `publicHosts` test covers end to end.

**A strand launched after the node started.** Its vouch happens at launch; the reconcile pass is the backstop. Check a strand launched and then a pass running does not double-publish or drop anything (`confirmObservedAddr` is idempotent — re-confirmation only moves the verification deadline).

**An operator who set `announceAddrs`.** libp2p's own precedence replaces the advertised set, and `getAddressesWithMetadata()` then returns only `announce`-typed entries, so the vouch finds no transport addresses and changes nothing. Worth confirming that is the behaviour the reviewer wants (it is the documented one).

**Validation.** `network.publicHosts: ['/dns4/x/tcp/4001']` and `['server.example.com']` must both refuse node start naming `network.publicHosts`. `[]` and absent are both "unset".

**cadre-host in `lan` mode.** No `CADRE_PUBLIC_HOSTS`; children unchanged from before this ticket.

## Tests added

All three the ticket asked for, plus one.

| Test (`packages/cadre-core/test/public-address.spec.ts`) | What it verifies |
| --- | --- |
| "publishes the declared host at the port the OS gave it" | The reproduction. A real libp2p node started on the `strandNodeAddrs` derivation of a config carrying `publicHosts`, TCP and WebSocket on loopback. Before the vouch, `CadreNode.getStrandMultiaddrs` returns nothing naming the declared host; after it, the host appears once per bound port-and-transport, each bound to the strand node's own peer id. |
| "carries a declared host onto each port and transport bound, once" | The expansion: several interfaces on one port collapse to one entry, `/ws` travels with its port, a circuit address contributes nothing. |
| "expands every declared host, and nothing at all with no bound port" | Several hosts each expand; a node listening on nothing but a relay search slot yields none. |
| "keeps a bound address whose host is routable and nothing else" | Arm 1's selection, including that `includeTcp` is set — without it a strand node's plain-TCP listener would be skipped and the no-configuration arm would select nothing. |
| "treats absent and empty alike as unset" | `resolvePublicHosts` empty-means-unset. |
| "refuses an entry that names a port, or that does not parse, naming the field" | Validation, with `network.publicHosts` in each message. |

No test was added for cadre-host setting the variable or cadre-cli mapping it to the config path — the ticket ruled those out, and the schema and env table already pin them.

## Known gaps, honestly

- **Arm 1 has no end-to-end test.** A test cannot bind a routable address, so what is pinned is the *selection*. That the `transport` channel's confirmation makes `getMultiaddrs()` return the address is read from libp2p 3.3.11's `address-manager` (`transportAddresses.get` consults its map for a non-private address; `getAddresses` filters on `verified`) and is the same `confirmObservedAddr` route the arm-2 test exercises end to end through a different channel. A reviewer who wants this pinned would have to drive libp2p's `AddressManager` directly, which is a layer below where this code lives.
- **Arm 2 does not reuse `classifyDialAddress`.** The ticket said both arms would. The expansion needs the component boundary between host and port, which the classifier cannot answer, and the circuit skip falls out of the components it already has. Arm 1 does reuse it.
- **cadre-provider was left out.** Its containers publish specific mapped ports; a strand node's in-container port is not published at all, so a declared host there would advertise a dead address. Deliberate, not an oversight — a provider's strand nodes need the relay route.
- **Nothing tests that the reconcile pass re-applies the vouch.** It is a call site, and the function it calls is covered.
- **The vouch is not driven by a NAT settings change.** cadre-host's existing address watch restarts a child whose announced addresses go stale, and in `public` mode the declared host is a prefix of those addresses, so a change of host or mode already restarts the child. Worth a second look: there is no watch on `publicHosts` itself.

## Tripwires parked

- `packages/cadre-core/src/public-address.ts`, on `vouchPublicAddrs`: a declared host adds one advertised address per bound port-and-transport, so the count is (hosts × suffixes), and libp2p's cap on observed addresses does not apply to a confirmed one. Two or three in every configuration seen; a formation discloses at most sixteen addresses, relayed first, so a machine declaring many hosts would start crowding the direct ones out. Cap the expansion there if an operator ever needs more than a handful.
- `packages/cadre-host/src/nat/address-resolver.ts`, on `isPublicIpv4`: libp2p's own `isPrivateIp` calls the RFC 5737 documentation ranges private while this calls them public. Costs nothing in production — no machine holds one — but it is a trap for a test that uses `203.0.113.x` as a stand-in for a public address and then watches libp2p treat it as a LAN address. The spec file carries the same warning for test authors.

## Accepted tradeoffs recorded

Both in `docs/network/strand-addressing.md` → "Limits and accepted tradeoffs":

- A node vouches for its own public address without testing it, so a public interface behind a blocking firewall now publishes one address that fails to dial. A setting to turn the vouch off was declined; revisit if a deployment reports dial budget lost to it.
- A declared host is not tested either. It is validated as a port-less multiaddr and nothing checks that it reaches the machine.

## Docs changed

- `docs/network/strand-addressing.md`: new section "A node's own public address" (the cause, both arms, the publish route, what NAT still blocks), plus the two limits above.
- `docs/network/relay.md`: "A strand node is not separately dialable at a published fixed address" corrected — a port-less declared host *is* inherited; the inheritance table gains a `publicHosts` row and the announce rationale gains the reason it can be.
- `docs/cadre/node.md`: a network-options row for `publicHosts`, and the `start()` refusal list now names a bad entry.
- `docs/hosting/cadre-host.md`: "The declared host every node inherits" and "What each network mode makes joinable" (a table of four deployments, naming the relay ticket for the two that stay unreachable).
- `packages/cadre-cli/README.md`, `packages/cadre-host/README.md`, `.release-notes.pending.md`.

## Validation run

- `yarn lint` (eslint + `check:docs`): clean.
- `yarn typecheck` across all workspaces, plus the three coverage checks: clean.
- `yarn workspace @serfab/cadre-core test`: 202 files, 2755 passed, 1 skipped.
- `yarn workspace @serfab/cadre-cli test`: 25 files, 298 passed, 1 skipped.
- `yarn workspace @serfab/cadre-host test`: 54 files, 444 passed, 6 skipped.
- No pre-existing failures surfaced; `tickets/.pre-existing-error.md` was not written.
- Not run: `@serfab/integration-tests` (real-network scenarios, out of an agent's wall-clock budget) and `yarn smoke:published`.
