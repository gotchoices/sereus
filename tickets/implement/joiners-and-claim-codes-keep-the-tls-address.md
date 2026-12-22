description: Invitations and node claim codes carry only some of a machine's addresses, and the encrypted one a web page needs can be the one left out. Order the addresses so it is kept, without dropping the plain address phones use.
architecture: docs/strands/formation.md#which-machines-an-invitation-names
files: packages/cadre-core/src/invitation-bootstrap.ts, packages/cadre-core/src/node-claim-payload.ts, packages/cadre-core/src/strand-addr-audience.ts, packages/cadre-core/test/invitation-bootstrap.spec.ts, packages/cadre-core/test/node-claim-addresses.spec.ts, docs/strands/formation.md, docs/hosting/cadre-host.md
difficulty: medium
----
# Joiners and claim codes keep the TLS address

Second of four tickets from gotchoices/sereus#87; it does not depend on the first (`public-reach-names-a-tls-front`). That one lets a node announce an encrypted WebSocket address, `/dns4/<name>/tcp/<port>/tls/ws`. A page served over HTTPS can dial no other direct WebSocket address. cadre-core chooses or orders the addresses handed to someone about to connect in the four ways below, and each can lose the address that matters.

## 1. An open strand invitation cuts it

`selectOpenInvitationBootstrap` keeps four addresses of each other machine, in the order the machine published them. libp2p lists bound addresses first, so a hosted node listening on TCP and WebSocket on loopback and one LAN interface fills all four places with addresses no outsider can use. The TLS address, and the plain public one, are both cut. The `NOTE:` at `INVITATION_ADDRS_PER_SIBLING` anticipated this and said to rank the addresses when it was seen.

Rank each machine's addresses by how widely they reach before cutting, for open invitations as well. Unlike a cadre invitation, count plain TCP by its host instead of putting it last: a joiner may be a machine that dials only TCP. `classifyDialAddress` already takes `includeTcp` for this.

## 2. A tie can cut it

`rankForPhone` gives a relayed address, a name and a public IP the same rank and keeps their given order. A cadre invitation keeps two addresses for each other machine, so a node with a public IP, a DNS name and a TLS front can lose the front. Break ties in favour of an address whose dialed leg uses TLS (`/tls/ws` or `/wss`; for a relayed address, the leg to the relay). Any app can dial a TLS address, and some can dial only that.

The minting device's single slot uses the same ranking and follows the same rule.

## 3. A claim code drops the plain address because of it

`selectNodeClaimAddresses` drops public IPs as soon as any DNS name is present, because both "reach the same machine". With a TLS front that no longer holds: the name belongs to a proxy, which may be down or declared wrongly, and the plain address is a separate route. Drop public IPs only when some name is reached **without** TLS. Names still come first.

A node known by a TLS name and a public IP therefore carries both, which makes its code slightly longer. A machine with a plain DNS name is unchanged.

## 4. The cross-party list should lead with addresses that work from anywhere

A connection arriving through a proxy shows the proxy's address, which is usually loopback or on the LAN. `otherPartyAudience` reads that as "this joiner is on my machine or network", so `strandAddrsForAudience` lets the strand node's private and loopback addresses through as well. The list is then cut to sixteen (`MAX_STRAND_ADDRS`), and a machine with many interfaces could lose its TLS address.

For another party, put the addresses dialable from anywhere first, keeping the given order within each group. The party's own machines keep the order they get today.

**Decided: such a joiner is still told the private addresses.** Treating every loopback or LAN connection as remote once a front exists would hide the LAN address from a joiner who really is on that network, and without hairpin routing on the router that joiner could then fail to connect. The cost accepted is a few failed dials for the remote joiner and disclosure of the machine's LAN addresses to someone holding a valid invitation. Record it as a `NOTE: accepted tradeoff` at `otherPartyAudience`, to be revisited if a proxy's connections can be told apart from local ones. `cadre-host-declares-a-tls-front-per-node` records it in the hosting doc.

## Edge cases & interactions

- **Hosted node with loopback and LAN on TCP and WebSocket, a plain public name and a TLS front, as the second machine in an open invitation:** both public addresses survive the cut. Test with a literal address list.
- **A TCP-only machine in an open invitation:** still named by its TCP addresses. Same test or by inspection.
- **Cadre invitation, sibling with public IP, plain name and TLS front:** the TLS address is among the two kept. Test.
- **Relayed address through a `wss` relay next to a direct TLS address:** both count as TLS, so their given order stands, relayed first.
- **WebRTC addresses** stay below every plain relayed one. Existing tests cover it.
- **Claim code with a TLS name and a public IP:** both kept, name first. Test. **With a plain name, a TLS name and a public IP:** the public IP is dropped.
- **`/dns4/…/wss`, the older spelling,** counts as TLS everywhere here.
- **`cadre code` and cadre-host's claim code** both use `selectNodeClaimAddresses` and need no change. An exact address list set by the operator bypasses it.
- **An address that does not parse** keeps its present treatment in each function.

## TODO

- Add one small helper that says whether an address's dialed leg uses TLS, next to `classifyDialAddress`, and use it in all the places above.
- Rank open-invitation addresses by reach with TCP counted, break ties by TLS in both invitation kinds, and update the `NOTE:` comments this makes untrue.
- Change the public-IP rule in `selectNodeClaimAddresses`, including its comment.
- Order the cross-party list and add the `NOTE:`.
- Tests as marked. Existing expectations should change only where a rule above says so; explain any that do in the handoff.
- Docs: one sentence on address order in `docs/strands/formation.md` → "What the inviter puts in the list" (5,874 words of 6,000 by `wc -w`), and the claim-code rule in `docs/hosting/cadre-host.md` → "Which addresses the code carries".
- Run `yarn lint`, cadre-core's typecheck, build and tests, and the cadre-cli and cadre-host tests that read claim codes.
