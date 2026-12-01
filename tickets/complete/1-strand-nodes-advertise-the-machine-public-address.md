description: A Sereus server on the open internet now tells other parties the address they can actually reach it at, for its own party's network and for every strand it serves, instead of publishing only addresses that work on the machine itself.
architecture: docs/network/strand-addressing.md
files: packages/cadre-core/src/public-address.ts, packages/cadre-core/test/public-address.spec.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-network-config.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-cli/src/config/types.ts, packages/cadre-cli/src/config/schema.ts, packages/cadre-cli/src/config/env.ts, packages/cadre-cli/README.md, packages/cadre-host/src/nat/address-resolver.ts, packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/orchestrator/types.ts, packages/cadre-host/src/orchestrator/host-process-orchestrator.ts, packages/cadre-host/src/bin/host.ts, packages/cadre-host/README.md, docs/network/strand-addressing.md, docs/network/relay.md, docs/cadre/node.md, docs/hosting/cadre-host.md, .release-notes.pending.md
----

# A node advertises the address it is actually reachable at

Landed as `ticket(implement): strand-nodes-advertise-the-machine-public-address`, reviewed in this ticket. Closes the first half of [gotchoices/sereus#71](https://github.com/gotchoices/sereus/issues/71); the second half is `formation-filters-strand-addrs-at-the-party-boundary`, still in `implement/` and untouched here.

## What shipped

libp2p trusts a bound private address on sight and withholds every other one until AutoNAT confirms it, which needs four independent peers to dial the address back and so never happens in a strand of two or three parties. A machine on the open internet therefore published its private and loopback addresses and held back the one that worked. One new cadre-core module, `public-address.ts`, settles reachability from configuration instead, on the control node and on every strand node, at start and again on each control-cohort reconcile pass:

- **A node vouches for its own public address.** A bound address whose host classifies as a public IP is confirmed as-is, with no configuration. This arm alone fixes the reported VPS.
- **`network.publicHosts`** holds host-only multiaddr prefixes naming no port. Each node carries every entry onto each port-and-transport suffix it bound itself, which is what makes the setting inheritable by a strand node whose port the operating system chose — something `announceAddrs` and `appendAnnounceAddrs` can never be, because they name the control node's port.

An address is published by confirming it with libp2p's address manager, the same entry point AutoNAT uses, reached past the declared `Libp2p` interface through a feature-checked structural type. cadre-cli exposes the setting as `network.publicHosts` / `CADRE_PUBLIC_HOSTS`; cadre-host derives it from the host it already knows and passes it to every child, in `public` network mode only.

## Review findings

### What was checked

**The premise, against libp2p 3.x's own source** (`node_modules/libp2p/src/address-manager/`), because the whole mechanism rests on claims about libp2p's internals that no Sereus test can state:

- `TransportAddresses.get` really does set `verified: !isNetworkAddress(ma)` for a non-private bound address, and `getAddresses` really does filter on `verified` — so a public bound address is withheld, as the module says.
- `ObservedAddresses.confirm` inserts an address that was never added, which is what lets a declared host become advertisable at all, and the cap of ten observed addresses applies only to `add` — so the module's note about the cap not applying to a confirmed address is accurate.
- `getAddressesWithMetadata` returns only announce-typed entries while `announceAddrs` is set, so the documented claim that an operator's replacement wins is right. `appendAnnounceAddrs` entries are typed the same way, which is what keeps the control node's mapped ports out of the suffix source a declared host is expanded against — a quiet correctness point the code gets right.

**Idempotence of the repeated vouch.** Re-confirming returns the prior confidence, so libp2p re-signs the node's self record only on a pass that actually changes something. One exception found: an IPv4 declared host is converted to an IP mapping on the first confirm and re-inserted as an observed entry on the second, so there is one extra self-record re-sign on the second pass and a duplicate entry that libp2p's own deduplication removes. It settles from the third pass on and costs nothing; left alone.

**Ordering, which the mechanism depends on twice.** `buildControlNodeOptions` — where `publicHosts` is validated and stored — always runs inside `createControlNode()`, before the vouch in `start()`. db-p2p's `createLibp2pNodeBase` awaits the node's own start before returning, so the transports have bound by the time either vouch reads them.

**That a relay's address is never vouched for as our own.** `classifyDialAddress` answers `relay` for a hopped address, and `portSuffix` refuses anything carrying a destination or a circuit component; a bare circuit search entry yields no suffix either. Both paths confirmed.

**That the setting survives every hand-off.** cadre-cli's `resolveNodeNetwork` spreads the config block rather than copying fields, so `publicHosts` reaches `NetworkConfig` with nothing to forget; the config schema and the env table both carry it. cadre-host's `scrubbedParentEnv` strips every `CADRE_*` key, so a `CADRE_PUBLIC_HOSTS` set on the manager cannot leak into children, and `NatService.publicHosts()` agrees with the existing preference for a DDNS hostname over a detected IP.

**Validation, probed against the real multiaddr library** rather than reasoned about: an entry that names a port, an unparseable IPv4, and the two spellings of an empty address are all refused as the tests claim.

**Nothing else that should have been touched.** cadre-client and cadre-rn carry no announce-shaped configuration. cadre-provider was left out deliberately; its containers hold private addresses, so the self-vouching arm is a no-op there rather than a hazard. Documentation was read in full against the new reality, not taken at the handoff's word.

**Lint, typecheck and tests re-run** after the fixes below: `yarn lint` and `yarn typecheck` clean; cadre-core 2755 passed and 1 skipped, cadre-cli 298 passed and 1 skipped, cadre-host 444 passed and 6 skipped. No pre-existing failures surfaced. `@serfab/cadre-core` needed a rebuild for cadre-host's stale-build guard; that is a local artifact, not a repository change.

**The tests, as code under review.** All six pay for themselves — the reproduction drives a real libp2p stack, and each of the others pins a branch (suffix deduplication, the circuit skip, the plain-TCP option, empty-means-unset, each validation refusal). None restates the implementation or verifies a mock. None cut, none added: the one defect found below is not reproducible with any input the validator accepts, so a test for it would have to assert on a hand-built double of libp2p's address manager.

### Fixed in this pass

- **`vouchPublicAddrs` was all-or-nothing.** It confirmed both lists in two bare loops inside one try, so a single address libp2p refused would have cost every other address in the same call — including the self-vouching arm, which needs no configuration and is the one that fixes the reported deployment. Extracted `confirmEach`, which guards each address on its own and logs the one it skips; it also removes the duplicated loop. No input the validator accepts provokes the throw, which is why this is a fix and not a ticket.
- **`docs/hosting/cadre-host.md` linked to the wrong-named section** — the anchor pointed at "A node's own public address" under the link text "How a strand's nodes find each other".
- **`packages/cadre-cli/README.md` did not say where the setting is wrong to use.** The new paragraph recommended `network.publicHosts` without the condition the whole mechanism rests on: that every port this machine binds is reachable at its own number. A router forward, a UPnP mapping or a container's published-port list covers two fixed ports and not a strand node's, so a declared host in those deployments advertises an address nobody can dial. One clause added.

### Filed

- **`backlog/bug-hosted-node-keeps-stale-declared-hosts`** — cadre-host records and compares one of the two address-shaped values it spawns a child with, so a change that moves only the other (the `network` setting crossing between `lan` and `public`) reaches nothing already running. Filed at the invariant rather than as the one missing comparison, because the record can only ever see what it holds and the next such value would be forgotten the same way. Found here, not caused here: the declared host joined a record that only ever held the mapped addresses.

### Tripwires

None new. The two the implementer parked were read and left as written, both accurate: the expansion count in `public-address.ts` (hosts times suffixes, against a disclosure capped at sixteen — the cap is confirmed in `strand-addr-protocol.ts`), and the documentation-range disagreement between `isPublicIpv4` and libp2p's own private-address test in `cadre-host/src/nat/address-resolver.ts`.

### Considered and left alone

- **`announceAddrsFor` and `publicHostsFor`** in the orchestrator are the same seven-line hook guard twice over. Collapsing them needs a thunk plus a noun to keep the two distinct log lines, which buys little; left as two readable methods.
- **`resolvePublicHosts` accepts an IPv6 zone index on its own**, which is a host component but names no address, and expands into an entry that means nothing. Already covered by the accepted tradeoff recorded in `docs/network/strand-addressing.md` — a declared host is validated as a port-less multiaddr and nothing checks that it reaches this machine.
- **Five new exports from cadre-core's index with no current consumer.** The precedent is `strandNodeAddrs` and `resolveListenAddrs` exported beside them for the same stated reason, and nothing is owed to a published surface yet.
- **The self-vouching arm still has no end-to-end test**, as the handoff said. A test cannot bind a routable address; the behaviour was confirmed by reading libp2p's transport-address bookkeeping instead, recorded above.
- **`cadre-node.ts` size.** Already claimed by `debt-cadre-node-single-file-size`.
