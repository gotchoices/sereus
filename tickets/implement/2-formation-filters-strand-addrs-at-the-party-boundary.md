description: When a Sereus machine helps someone from another party join a shared workspace, it tells them its own loopback and home-network addresses, which that person's machine can never reach and wastes minutes failing to dial. Send only addresses the other side could plausibly use.
architecture: docs/network/strand-addressing.md
files: packages/cadre-core/src/cadre-node.ts (`getStrandMultiaddrs` at 8611, the `resolveStrandAddrs` hook at 11872, the `getStrandMultiaddrs` hook at 1720), packages/cadre-core/src/strand-formation-protocol.ts (`strandAddrsFor` at 644, the stream handler at 474 whose connection argument is currently unused), packages/cadre-core/src/strand-addr-protocol.ts, packages/cadre-core/src/strand-solicitation.ts, packages/cadre-core/src/node-claim-payload.ts (`classifyDialAddress` and `selectNodeClaimAddresses`, the policy to reuse), docs/network/strand-addressing.md
difficulty: medium
repro: verified
----

# Formation hands loopback across a party boundary

Part of [gotchoices/sereus#71](https://github.com/gotchoices/sereus/issues/71). The sibling of `strand-nodes-advertise-the-machine-public-address`: that ticket makes a machine publish an address another party can dial, this one stops it publishing the addresses no other party can.

## What is wrong

`getStrandMultiaddrs` in `cadre-node.ts` returns the strand node's `getMultiaddrs()`, bound to the node's own peer id and ordered relayed-first, and nothing else. Two consumers read it and they have very different audiences:

- the strand-address protocol, which answers the party's **own other machines** — often on the same network, so a private address is exactly right there;
- the formation result's `strandAddrs`, which goes to a machine in **another party**, anywhere on the internet.

The second gets the first's list. On the reported VPS that was eight entries, all loopback or private-interface, and the joiner spent its dial budget on every one. Confirmed by running a node with the same listen entries: libp2p advertises loopback and every private interface on sight, so a list taken straight from `getMultiaddrs()` is dominated by them. `/ip4/127.0.0.1/...` sent to a machine in another party is never right in any deployment — it names the recipient's own loopback.

## What to build

**Give `getStrandMultiaddrs` an audience, and decide what crosses by what the recipient's own address says about where it is.** The policy already exists in this repository for the analogous case of a phone claiming a node: `selectNodeClaimAddresses` in `node-claim-payload.ts` drops loopback outright and keeps a private address only when it matches the machine's own LAN address. Reuse its classifier (`classifyDialAddress`, with `includeTcp: true`) rather than writing a second one.

The audience is either the party's own machines, where today's list is correct and nothing changes, or another party, where:

- a loopback address is always dropped;
- a private address is dropped unless there is evidence the two machines share a network;
- `public`, `name`, `relay` and `webrtc` addresses always pass.

The evidence is the recipient's own address on the connection the request arrived over. The formation responder has it already and discards it: its stream handler takes a connection argument named `_connection`, and a libp2p connection carries `remoteAddr`. If that address is itself loopback or private, the two machines are on one network and private addresses are worth sending. If it is public, they are not.

Decide and write down what a relayed connection means here, because it is the case most likely to be wrong. A `/p2p-circuit` remote address carries the relay's host, not the peer's, so by itself it is no evidence of a shared network. Treating it as none is the safe reading; the risk is that it also describes the local test setups, where two parties reach each other through a relay on loopback. Treat a circuit address as evidence only when the relay hop's own host is loopback or private, which keeps a local relay local and a public relay public.

Before changing the rule, check which existing scenarios form cross-party and over what: `packages/integration-tests/src/scenarios/strand-formation-cross-party-seed.integration.ts` and the other formation scenarios run every party on loopback, so the rule must keep sending loopback when the recipient is itself on loopback or those scenarios lose their only usable address. That is the main risk in this ticket and it is what the rule above is shaped around.

When a filter empties the list, log what was dropped and why, and send the field absent — an absent and an empty `strandAddrs` already mean the same thing to the initiator. An empty list is not a formation failure; the consent row is the commitment and the addresses are an optimization.

## Tests

One behaviour, one test, at the formation protocol's own layer: the `strandAddrs` an approving result discloses holds no loopback and no private entry when the joiner's connection comes from a public address, and still holds them when it comes from loopback. Both halves belong in one test file — the second half is what stops the fix breaking every local scenario.

Do not add a test for the strand-address protocol's own answer: its behaviour is unchanged, and the audience it passes is a constant the types already fix.

## TODO

- Export the address classifier from `node-claim-payload.ts` for reuse, or move it beside the policy if that reads better; do not duplicate it.
- Add the audience to `getStrandMultiaddrs` and to the two hooks that reach it, so a caller cannot pick the wrong one by omission.
- Give the formation responder the connection's remote address and derive the shared-network evidence from it, including the relay-hop rule above.
- Check `strand-solicitation.ts`, which relays a formation result's `strandAddrs` onward, for anything that needs to change with it.
- Write the one test, and run the cross-party formation scenarios before handing off.
- Update `docs/network/strand-addressing.md` → "Another party's nodes: addresses carried by formation" with the rule about what crosses a party boundary, and record under the document's limits section that a joiner behind a relay is told only public and relayed addresses even when it happens to share a network.
