description: Invitations and node claim codes carry only some of a machine's addresses, and the encrypted one a web page needs could be the one left out. The addresses are now ordered so it is kept, without dropping the plain address phones use.
architecture: docs/strands/formation.md#which-machines-an-invitation-names
files: packages/cadre-core/src/invitation-bootstrap.ts, packages/cadre-core/src/node-claim-payload.ts, packages/cadre-core/src/strand-addr-audience.ts, packages/cadre-core/src/strand-formation-protocol.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/test/invitation-bootstrap.spec.ts, packages/cadre-core/test/node-claim-addresses.spec.ts, packages/cadre-core/test/strand-formation-protocol.spec.ts, docs/strands/formation.md, docs/cadre/membership.md, docs/hosting/cadre-host.md
difficulty: medium
----
# Joiners and claim codes keep the TLS address

Second of four tickets from gotchoices/sereus#87. A page served over HTTPS can dial no direct WebSocket address except an encrypted one, `/dns4/<name>/tcp/<port>/tls/ws` (older spelling `/wss`). cadre-core chooses or orders the addresses it hands to someone about to connect in four places, and each could lose that address.

## What was built

- **`dialsOverTls(addr)`** in `node-claim-payload.ts`, next to `classifyDialAddress`. True for `/tls/ws` and `/wss`. For a relayed address it reads only the leg to the first relay. False when the address does not parse. It is not exported from the package index, because nothing outside cadre-core needs it yet.
- **One ranking for both invitation kinds**, `rankByReach(addrs, { includeTcp })` in `invitation-bootstrap.ts`: widest reach first, then TLS, then the given order. `rankForPhone` is that with TCP last. `PHONE_DIAL_RANK` is renamed `REACH_RANK`, since open invitations use it too.
- **Open invitations** now rank each machine's addresses before the cut of four, with plain TCP counted by its host.
- **Claim codes** drop public IPs only when some name is reached without TLS. Names still come first, in the order given.
- **The cross-party strand address list** puts the addresses dialable from anywhere first, then the rest, each group in its given order. The party's own machines get the order they got before. The accepted tradeoff (a joiner arriving through a proxy is still told the private addresses) is a `NOTE:` at `otherPartyAudience`.

## Behaviour to check

- **The minting machine's own addresses are reordered in an open invitation too.** They are never cut when it is named first, so only the order changes. The ticket says "each machine's addresses", and I read that as including it.
- **A device's single slot in an open invitation still uses the phone ranking** (TCP last), as before, plus the TLS tie-break. `formation.md` calls it "its best address for a phone", and an always-on machine is named ahead of it.
- **An address that does not parse** is still never dropped from an open invitation, but now goes last instead of keeping its place. The addresses come from libp2p and from parsed records, so this should not arise.
- **A WebRTC address through a public relay counts as dialable from anywhere** in the cross-party list, so for a joiner on this machine or network it now precedes the private addresses. The joiner merges the list into its libp2p address book, and I did not trace the dial order from there.

## Tests

| Test | Verifies |
|---|---|
| `invitation-bootstrap.spec.ts`, "keeps both public addresses of a hosted node behind a TLS front, and a TCP-only machine, in an open invitation" | The literal list from the ticket: the TLS and the plain public address survive the cut of four; a TCP-only machine is named by its TCP addresses, public first |
| `invitation-bootstrap.spec.ts`, "keeps the TLS address among a sibling's two in a cadre invitation, …" | With a public IP, a plain name and a `/wss` front, the front is one of the two kept; a relayed address whose relay is dialed over TLS stays ahead of a direct TLS one |
| `node-claim-addresses.spec.ts`, "keeps a public IP beside a name reached over TLS, and drops it once a plain name is known too" | Both claim-code cases in the ticket |

**One existing expectation changed.** `strand-formation-protocol.spec.ts`, "discloses only what the joiner could dial, judged by where it dialed in from": a joiner on this machine now gets the public address ahead of the one relayed through `127.0.0.1`. This is the cross-party ordering rule, and it is that rule's only test. No test runs a list longer than sixteen through both the ordering and the cut.

## Docs

`formation.md` has the order sentence, `cadre-host.md` the claim-code rule, and `membership.md` → "The bundle" the TLS tie-break. `docs/network/strand-addressing.md` describes what crosses to another party but not the new order: it is at exactly its 6,000-word limit, so the order is documented only at `strandAddrsForAudience`.

## Tripwire recorded

`NOTE:` at `INVITATION_ADDRS_PER_SIBLING`: in an open invitation, a machine with four public TCP addresses can lose its plain public WebSocket one, because ties other than TLS keep the given order.

## Validation

- `yarn lint`, and cadre-core typecheck and build: pass.
- cadre-core, whole suite in two halves: 233 files, 2,948 passed, 1 skipped.
- cadre-cli `code`, `claim-record`, `status` and `init` specs: 31 passed, 1 skipped. cadre-host `src/hosted`, the hosted-nodes and settings route tests, and `orchestrator-node-identity`: 83 passed.
- Integration scenarios `happy-path`, `strand-creation` and `webrtc-ice-failure-falls-back-to-relay`, picked because they read an invitation's address list: pass. The first two take that list from the test harness; only the third mints it with `createOpenInvitation`.
- **Not run:** the other integration scenarios, and the rest of the cadre-cli and cadre-host suites.
