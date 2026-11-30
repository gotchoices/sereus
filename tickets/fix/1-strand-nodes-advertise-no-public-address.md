description: A Sereus server on the public internet can't be joined by someone from another party when the inviter is offline, because the server's per-workspace connections tell the newcomer only private and loopback addresses. Top priority: it blocks effective use of Sereus.
architecture: docs/network/strand-addressing.md
files: packages/cadre-core/src/strand-network-config.ts (`strandNodeAddrs`), packages/cadre-core/src/cadre-node.ts (`getStrandMultiaddrs`, its callers in formation and solicitation), packages/cadre-core/src/strand-formation-manager.ts, packages/cadre-core/src/strand-formation-protocol.ts, packages/cadre-host/src/orchestrator/host-process-orchestrator.ts (the child env block, `CADRE_APPEND_ANNOUNCE_ADDRS`), packages/cadre-host/src/nat/address-resolver.ts, packages/cadre-cli/src/config/env.ts (`CADRE_APPEND_ANNOUNCE_ADDRS`), docs/network/strand-addressing.md, docs/hosting/cadre-host.md
repro: static
----

# A strand node advertises no public address, so another party cannot join through a public cadron

Reported as [gotchoices/sereus#71](https://github.com/gotchoices/sereus/issues/71) (kjeib), with a trace and a working manual dial. The maintainer has made this the top priority: it blocks the case invitation bootstrap lists exist for, an always-on cadron answering while the inviter is offline.

## What happens

A cadre-host node on a VPS with a public address (`203.0.113.10`, DNS `server.example.com`, no firewall) answers an invitation from another party. Formation succeeds at once. But `FormStrandResult.strandAddrs` carries only the strand node's loopback and private-interface addresses on its OS-assigned ports (8 of them, TCP and WS). The joiner dials each one, every dial fails, and its strand stays `starting` with no peers. In the app: a 7-minute wait, then `database not available (status: syncing)`. A plain libp2p dial to `/dns4/server.example.com/tcp/<strand ws port>/ws/p2p/<strand peer>` from another network connects in 173 ms.

A joiner in the **same** party is not affected, because the cadron dials out to it through the joiner's relay reservation. Loopback and single-LAN tests cannot see this: every advertised address works there.

## Causes, as reported (verify each)

1. **`strandNodeAddrs` passes no announce fields.** The control node's `appendAnnounceAddrs` never reaches a strand node. Its doc says so.
2. **cadre-host stops at the control node.** It gives each child `CADRE_APPEND_ANNOUNCE_ADDRS` for the control node's two fixed ports only. Its comment says strand nodes "are reached through observed addresses only".
3. **libp2p withholds the interface's public address.** In libp2p's address manager a transport address is `verified: !isNetworkAddress(addr)`. Loopback and private addresses are advertised at once; a public one only after AutoNAT confirms it, which a small network rarely does. The usable address is held back and the unusable ones are advertised.
4. **The formation result passes the list unfiltered.** `getStrandMultiaddrs` returns the strand node's `getMultiaddrs()`; loopback goes to a machine in another party.
5. **The joiner has no fallback.** The strand-addr RPC answers own-party callers only, and the relay does not serve it.

## Expected behaviour

A joiner in another party, given a public cadron's strand addresses, can dial at least one of them. The reporter's options, for the fix pass to weigh (one or a combination):

- **Carry the host's public reachability to strand nodes.** Where cadre-host's per-node reachability verdict is a direct public address with open ports, announce each strand node at the public host with its own bound port (`/dns4/server.example.com/tcp/<bound port>/ws`). Behind a NAT with forwarding or UPnP, a configured strand port range that the host maps does the same. Ephemeral strand ports behind a NAT need that range; say what happens without it.
- **Let the operator vouch for a public address.** Confirm a public interface address, or a declared one, at start (libp2p `confirmObservedAddr` or an announce entry) instead of waiting for AutoNAT. This applies to the control node too.
- **Filter what crosses a party boundary.** Never hand loopback to another machine. Hand private addresses to another party only with evidence that they share a network.

A relay is **not** the fix here: `backlog/feat-cadre-host-children-reserve-on-a-relay` is right for carrier-grade NAT, but it puts a third party on the data path to a machine that is directly reachable.

The reporter's wider points (nothing records which address worked, no same-network preference, the operator's reachability having no home in the cadre schema) are out of scope. Park them in `backlog/` as `feat-` tickets if the fix does not cover them.

## Reproduction

The bug needs a responder whose interfaces carry only private addresses while it is reached at a different, public one. Options: a scenario that gives the cadron's strand node only addresses another party cannot reach, and checks that what formation returns contains a dialable one. `backlog/debt-join-through-a-sibling-machine-unscenarioed` covers the missing end-to-end scenario. The reporter's opt-in canary runs against any real cadre-host node: gotchoices/sereus-chat `packages/core/src/sereus/join-through-remote-cadron.test.ts` with `REMOTE_NODE_CODE_FILE`.

## TODO

- Confirm causes 1–4 in code; confirm what `getMultiaddrs()` returns for a strand node built from `strandNodeAddrs` on a host with a public interface.
- Decide the fix; output implement ticket(s) with the tests that pay for themselves (at least: formation never hands loopback across a party boundary, and a public cadron's strand addresses include its public host).
- Update `docs/network/strand-addressing.md` and `docs/hosting/cadre-host.md`.
