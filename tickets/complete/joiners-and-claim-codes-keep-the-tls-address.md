description: Invitations and node claim codes carry only some of a machine's addresses, and the encrypted one a web page needs could be the one left out. The addresses are now ordered so it is kept, without dropping the plain address phones use.
architecture: docs/strands/formation.md#which-machines-an-invitation-names
files: packages/cadre-core/src/invitation-bootstrap.ts, packages/cadre-core/src/node-claim-payload.ts, packages/cadre-core/src/strand-addr-audience.ts, packages/cadre-client/src/address.ts, packages/cadre-client/src/bootstrap.ts, docs/strands/formation.md, docs/cadre/cadre-client.md, docs/hosting/cadre-host.md
difficulty: medium
----
# Joiners and claim codes keep the TLS address

Second of four tickets from gotchoices/sereus#87. A page served over HTTPS can dial no direct WebSocket address except an encrypted one (`/tls/ws`, or `/wss` in the older spelling). Every place that chooses addresses for someone about to connect now keeps that address where it could have been cut.

- **Invitations minted by cadre-core** rank each machine's addresses by reach, then TLS, then the given order, before cutting them. Open invitations count plain TCP by its host; cadre invitations put it last.
- **Invitations planned by cadre-client** (`planBootstrap`, which replaces cadre-core's list in apps) rank by reach, then TLS, then evidence. Added in review.
- **Claim codes** drop public IPs only when some name is reached without TLS.
- **The strand address list sent to another party** puts addresses dialable from anywhere first, so its cap of sixteen cuts the others.

## Review findings

**Checked:** the implement diff, then every consumer of the four lists, every other address cap in cadre-core, cadre-client, cadre-cli, cadre-host and cadre-provider, the three sibling tickets, and the docs and help text describing address choice.

**Fixed in this pass**

- **A fifth place had the same fault.** `planBootstrap` in cadre-client names two addresses in all by default and broke ties by evidence only, so a machine with a public IP, a plain name and a TLS front could lose the front. It now prefers TLS within a reach group. cadre-client's main entry point must not load cadre-core, so `address.ts` has its own small `dialsOverTls`.
- **The reason given for `planBootstrap` was no longer true.** Its comment and `cadre-client.md` said cadre-core keeps the first four addresses in published order, to be revisited once open invitations rank addresses. They now do. The planner is still needed for the person's preferred machines, the shorter cap and leaving out private addresses, so its reason and revisit condition were rewritten.
- **Stale claim-code text:** the `cadre code --all` help, the cadre-cli README and two comments in cadre-host's `claim-details.ts` still gave the old public-IP rule.
- **`strand-addressing.md`** now states the new order; words were swapped so it stays at its 6,000-word limit.

**A choice to know about:** in `planBootstrap`, TLS goes ahead of an address this device is connected on. With two machines and the default cap of two, each is named by its TLS address alone, so a proxy that is down or wrongly declared makes that machine unreachable from the invitation. The other order would leave a web page unable to join from such an invitation at all. One existing cadre-client expectation changed for this.

**Handoff questions settled**

- **WebRTC ahead of private addresses in the cross-party list** has no effect on dialing: `resolveCohortSeed` and `mergeStrandPeerAddrs` both remove a machine's WebRTC addresses unless it has no others.
- **Reordering the minting machine's own addresses** does not cost a joiner extra dial deadlines: the joiner groups the list by machine and dials all of one machine's addresses under a single deadline.

**Tripwires**

- `NOTE:` at `MAX_ADDRS` in `cadre-invite-protocol.ts` (new): a machine publishing more than sixteen addresses can lose its public one there.
- `NOTE:` at `INVITATION_ADDRS_PER_SIBLING` (from implement): four public TCP addresses can displace a plain WebSocket one.

**Tests:** the implementer's three were kept; each pins a case the ticket names. None was added: the cadre-client rule is covered by extending an existing test.

**No findings** in resource cleanup (the code is pure and holds nothing), error handling (an address that does not parse ranks last or is withheld), type safety, or performance (lists are a few dozen entries at most). **No tickets filed:** nothing found was left unfixed apart from the tripwires.

## Validation

- `yarn lint`, builds of cadre-core, cadre-client, cadre-cli and cadre-host, and typecheck of cadre-core and cadre-client: pass.
- cadre-core, whole suite: 233 files, 2,948 passed, 1 skipped. cadre-client, whole suite: 115 passed.
- cadre-cli `code`, `claim-record`, `status` and `init`: 31 passed, 1 skipped. cadre-host `src/hosted`: 65 passed.
- **Not run in review:** the integration scenarios (three passed at implement; cadre-core has changed only in comments since), and the rest of the cadre-cli and cadre-host suites.
