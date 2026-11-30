description: A Sereus server sitting on the open internet never tells anyone its public address for the per-strand connections it serves, so someone from another party cannot dial it even when the server is wide open. Make a node advertise the address it is actually reachable at, for every strand it serves as well as for its party's own network.
architecture: docs/network/strand-addressing.md
files: packages/cadre-core/src/cadre-node.ts (the control node's libp2p build around line 2782, `getStrandMultiaddrs` at 8611, `refreshStrandPeerAddrs`), packages/cadre-core/src/strand-instance-manager.ts (`buildStrandRuntime`, the `instance.libp2pNode = node` assignment at 1363), packages/cadre-core/src/strand-network-config.ts (`StrandNodeAddrs`, the accepted-tradeoff NOTE on it), packages/cadre-core/src/announce-addrs.ts, packages/cadre-core/src/node-claim-payload.ts (`classifyDialAddress`, the existing address classifier to reuse), packages/cadre-core/src/types.ts (`NetworkConfig`), packages/cadre-cli/src/config/types.ts, packages/cadre-cli/src/config/schema.ts, packages/cadre-cli/src/config/env.ts, packages/cadre-host/src/nat/address-resolver.ts (`publicHost`), packages/cadre-host/src/nat/network-mode.ts, packages/cadre-host/src/orchestrator/host-process-orchestrator.ts (the child env block), docs/network/strand-addressing.md, docs/hosting/cadre-host.md, packages/cadre-cli/README.md
difficulty: hard
repro: verified
----

# A node withholds the one address another party can dial

Reported as [gotchoices/sereus#71](https://github.com/gotchoices/sereus/issues/71) (kjeib). A cadre-host node on a VPS with a public address and no firewall answers an invitation from another party; formation succeeds at once, but the addresses it hands back are all unreachable from outside the machine, so the joiner's strand never connects and the app reports `database not available (status: syncing)` after a 7-minute wait. A plain dial to the same strand node at the machine's public DNS name connects in 173 ms.

## What was confirmed

Four separate things combine. The first three were read in the code, and the first was also run; the end-to-end symptom is the reporter's observation, not reproduced here.

**libp2p publishes every private and loopback address immediately and withholds the public one.** This is the decisive cause and it affects the control node as much as a strand node. In libp2p's address manager a transport address the node binds is trusted on sight only when `isPrivate()` says so; otherwise it is `verified: false` until something confirms it, and `getMultiaddrs()` returns only verified addresses (`libp2p/dist/src/address-manager/transport-addresses.js`, and `index.js` → `getAddresses`). Run against libp2p 3.3.11 on a machine with four interfaces, a node listening on `/ip4/0.0.0.0/tcp/0` plus `/ip4/0.0.0.0/tcp/0/ws` reported exactly eight addresses — three private interfaces and loopback, times two transports — matching the eight the reporter saw. A genuinely routable address (`/ip4/93.184.216.34/tcp/<port>/ws`) comes back `isPrivate: false` and `isNetworkAddress: true`, hence `verified: false`: withheld. The confirmation libp2p waits for is AutoNAT's, which needs four independent peers to dial the address back (`REQUIRED_SUCCESSFUL_DIALS = 4` in `@libp2p/autonat`), so in a strand of two or three parties it never arrives.

**A strand node inherits no announce setting at all.** `strandNodeAddrs` deliberately drops both announce fields, because an operator's announce entry names a port and that port is the control node's. The module already carries an accepted-tradeoff NOTE on `StrandNodeAddrs` saying a hosted deployment that wants a strand node reachable at its own published port has no way to say so, with the revisit condition "if a hosted or reverse-proxy deployment ever needs direct-dialable strand nodes". That condition has tripped. Replace the NOTE with the new rule rather than deleting it.

**cadre-host stops at the control node.** The orchestrator hands each child `CADRE_APPEND_ANNOUNCE_ADDRS` for the control node's two fixed ports only, and its comment states that strand nodes "are reached through observed addresses only". Observed addresses are what the joiner cannot supply: it has never connected.

**The formation result passes the list through unfiltered.** `getStrandMultiaddrs` returns the strand node's `getMultiaddrs()` as-is, so loopback goes to a machine in another party. That is the other half of the problem and is fixed by `formation-filters-strand-addrs-at-the-party-boundary`, not here. The dependency runs both ways: with only that ticket landed the joiner gets an empty list instead of a useless one, and with only this ticket landed it gets a working address alongside eight useless ones. Both are wanted.

## What to build

One idea, applied at two points: **a node advertises the address it is actually reachable at, and the operator or the host — not AutoNAT — is what settles that.** Both arms share one new cadre-core module (`public-address.ts` is a fair name) and both apply to the control node and to every strand node, because the withholding is not specific to strands.

**Arm 1 — vouch for a public address the machine's own interface holds.** After a node starts, read the addresses its transports actually bound, keep the ones whose host is a public IP, and confirm each one. Reuse `classifyDialAddress` from `node-claim-payload.ts`, which already answers `public` / `private` / `loopback` / `name` / `relay` / `webrtc`, with `includeTcp: true` since strand nodes speak plain TCP too. This arm needs no configuration, and it alone fixes the reported VPS, which is why it comes first.

**Arm 2 — let the operator or the host declare a public host.** A new `NetworkConfig.publicHosts` field: host-only multiaddr prefixes such as `/dns4/server.example.com` or `/ip4/198.18.7.4`, meaning "this machine is reachable from outside at these hosts, on the same port numbers it binds locally". Naming no port is what makes the field inheritable by every node on the machine, which is exactly what `appendAnnounceAddrs` could not be. Each node expands every entry against the ports its own transports bound — `/dns4/server.example.com` plus a bound `/ip4/.../tcp/54321/ws` gives `/dns4/server.example.com/tcp/54321/ws` — deduplicating by port and transport suffix so several interfaces sharing a port yield one entry, and skipping circuit addresses, whose port belongs to a relay. This arm covers what arm 1 cannot see: a DNS name, and a machine reached at an address no interface of it holds (one-to-one NAT, as on EC2).

### How an address gets published

libp2p has no public API for adding an advertised address after start, and the ports a strand node binds are only known after it binds, so the announce options a node is constructed with cannot carry them. The route that works is `addressManager.confirmObservedAddr`. Verified by running it against libp2p 3.3.11: `node.components.addressManager` is reachable at runtime, and confirming an address the node never observed — a `/dns4/` name included — makes `getMultiaddrs()` return it on the next call.

- For an address the node's own transports bound (arm 1), confirm it as `{ type: 'transport' }`: that is the channel it genuinely belongs to, and doing it that way lifts the withholding rather than inventing an entry.
- For a declared host (arm 2), confirm it as `{ type: 'observed' }`, the channel that accepts an address no transport reports. This is the call the run above exercised.

Two consequences of this route to carry in the code comments. `components` is a field on libp2p's concrete class and not on the `Libp2p` interface that `@libp2p/interface` exports and `types.ts` declares, so reaching it needs a narrow structural type plus a feature check — if a future libp2p drops it, log and continue, which degrades to today's behaviour instead of failing node start. Do not try to have `@optimystic/db-p2p` expose it instead: `../optimystic` is a read-only sibling repository. And confirming an address fires libp2p's own peer-store update, which re-signs the node's self record; FRET forwards that record through the strand, so a vouched address reaches members this node never met rather than only the party that formed with it.

Re-apply both arms periodically — the control-cohort reconcile pass, beside `refreshStrandPeerAddrs`, is the natural place. Re-confirming is idempotent and cheap, and it is insurance against AutoNAT: once a confirmation's lifetime lapses AutoNAT re-tests the address, and eight failed verifications make it call `removeObservedAddr` on it.

### What cadre-host passes

cadre-host already knows the answer and already has a name for it. `NetworkMode` `public` means an interface holds a public IPv4, so "node ports are reachable at their own numbers unless a firewall blocks them" — precisely the licence a strand node's operating-system-assigned port needs. In that mode, pass the host's public host to every child as `CADRE_PUBLIC_HOSTS`; the host-only half of `address-resolver.ts`'s `publicHost` already computes it and should be exported beside `buildPublicAddresses`. In `lan` mode pass nothing: a router forward or a UPnP mapping covers two fixed ports and says nothing about a port the operating system picks, so an entry derived from it would be a dead address. Leave the existing `CADRE_APPEND_ANNOUNCE_ADDRS` as it is.

### Not fixed here, and say so in the docs

A machine behind NAT still cannot be dialed at a strand node's port. Two routes exist and neither is built: a forwarded port range that strand nodes bind inside, and a relay reservation per strand node (`backlog/feat-cadre-host-children-reserve-on-a-relay`). Under carrier-grade NAT only the relay can work. State in `docs/hosting/cadre-host.md` which deployments this change makes joinable from another party and which still need a relay.

The tradeoff arm 1 accepts: a machine whose interface holds a public address behind a firewall that blocks the port now publishes one address that fails to dial. It already publishes several unreachable private ones, relay addresses are ordered ahead of direct ones, and the disclosed list is capped at sixteen, so the cost is one wasted dial attempt. A setting to turn the vouch off was left out rather than adding operator surface for a case nobody has reported. Record the tradeoff under the owning document's limits section.

### A trap for the tests

libp2p's `isPrivateIp` treats `203.0.113.0/24` as private — it is RFC 5737 documentation space — while cadre-host's own `isPublicIpv4` treats it as public. A test that uses a documentation address to stand in for a public one will see libp2p classify it private and will prove the opposite of what it set out to. Use an address that is genuinely routable, such as `93.184.216.34`. Decide while there whether the two classifiers disagreeing is worth a comment at cadre-host's `isPublicIpv4`.

## Tests

Three, at the lowest layer that shows the behaviour. The first is the reproduction.

- A strand node built from a config carrying `publicHosts`, started for real on loopback, has that host with its own bound port among the addresses `getStrandMultiaddrs` returns. This is the bug: today the list holds no address another party can dial.
- The expansion itself, as a unit: a host-only entry against a set of bound addresses gives one entry per port and transport, contributes nothing for a circuit address, and carries a `/ws` suffix through.
- `publicHosts` validation refuses an entry that names a port and one that fails to parse, naming the field — matching how `announce-addrs.ts` and `relayCircuitAddrs` already fail at start rather than at first use.

Do not test that cadre-host sets the environment variable, or that cadre-cli maps it to the config path: the schema and the env table already pin those.

## TODO

- Add `public-address.ts` to cadre-core: the public-transport-address selection for arm 1 and the host expansion for arm 2, both pure, both reusing `classifyDialAddress`.
- Add the narrow structural accessor for `addressManager.confirmObservedAddr`, feature-checked, with the comment explaining why it reaches past `@libp2p/interface` and why db-p2p cannot be asked instead.
- Apply both arms after the control node starts and after each strand node starts, and re-apply them on the control-cohort reconcile pass.
- Add `NetworkConfig.publicHosts` with its validation; carry it into `StrandNodeAddrs`, and replace the accepted-tradeoff NOTE there with the rule that a port-less host is the one announce-shaped setting a strand node does inherit.
- Add `publicHosts` to the cadre-cli config types and schema, `CADRE_PUBLIC_HOSTS` to the env table, and the setting to the cadre-cli README's settings table.
- Export the host-only builder beside `buildPublicAddresses`, and pass `CADRE_PUBLIC_HOSTS` from the orchestrator in `public` network mode only.
- Write the three tests above.
- Update `docs/network/strand-addressing.md` (how a node's own address becomes advertisable, and the new limit for NAT) and `docs/hosting/cadre-host.md` (what each network mode now makes joinable).
