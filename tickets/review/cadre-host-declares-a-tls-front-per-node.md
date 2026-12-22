description: cadre-host now records, for each node, the name and port the operator's TLS proxy answers on, and the node and its shared conversations announce an address a web page can dial. Review the setting, its API, what each node is told, the status and the docs.
prereq: public-reach-names-a-tls-front, joiners-and-claim-codes-keep-the-tls-address
architecture: docs/hosting/cadre-host-nat.md#ports-reached-through-a-tls-front
files: packages/cadre-host/src/nat/tls-front.ts, packages/cadre-host/src/nat/types.ts, packages/cadre-host/src/nat/nat-store.ts, packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/nat/address-resolver.ts, packages/cadre-host/src/nat/reachability.ts, packages/cadre-host/src/nat/reach-watch.ts, packages/cadre-host/src/server/routes/nat.ts, packages/cadre-host/src/orchestrator/host-process-orchestrator.ts, packages/cadre-host/src/orchestrator/types.ts, packages/cadre-host/src/hosted/claim-details.ts, docs/hosting/cadre-host-nat.md, docs/hosting/cadre-host-api.md, docs/hosting/cadre-host.md, docs/hosting/provider.md, docs/platforms/browser.md
difficulty: medium
----
# cadre-host records a TLS front per node

Third of four tickets from gotchoices/sereus#87. `cadre-host-commands-and-page-for-a-tls-front` follows with the command flags, the web page and the README.

A **TLS front** is a reverse proxy the operator runs in front of a node: it answers `wss://<name>:<port>` and passes the WebSocket to one of the node's plain ports. cadre-host stores where it answers and tells the node, which announces it.

## What was built

- **The setting.** A node's entry under `forwards` in `nat.json` takes `wsTls` (control WebSocket port) and `strandTls` (shared strand port), each a `name:port` string. `src/nat/tls-front.ts` is the only parser; the stored form is trimmed and lower-cased.
- **The API.** `PUT /nat/nodes/:nodeId/forward` takes both keys: a string sets, `null` clears, an absent key leaves alone. A bad value is `400 invalid_config` naming the field. A `wsTls` that another existing node holds is refused with that node's id. A shared `strandTls` is allowed.
- **The reach.** `publicReachFor` puts the front on its port's entry, beside the outside number when there is one. Hosts are named only when some port has an outside number, so a machine with no known public host can still give a map of fronts alone.
- **The spawn environment.** `CADRE_PUBLIC_HOSTS` and `CADRE_PUBLIC_PORTS` are each set when they have content, no longer only as a pair.
- **Addresses and status.** `publicAddrs` and the claim code gain `/dns4/<name>/tcp/<port>/tls/ws` for the control port. `NodeReachability` gains `wsTls` and `strandTls`, both in the change signature.
- **The verdict.** A node its own ports leave `unreachable` reads `manual` when it has a `wsTls` front and a WebSocket port. A `strandTls` front removes the sentence about a strand port the router has not opened, but not the ones about a port the node has not bound or was never assigned.

## Choices to check

- **The strand sentence on a node reachable only through its front.** The plan said the reason names the front and then explains the node's own ports. I also append the strand sentence when the strands are not reachable, because the node now counts as reachable and nothing else would say its strands are not. With UPnP off the text then repeats some router advice.
- **Names ending in a number are refused**, not only full IPv4 literals: `node.1:443` is refused too, because a browser reads such a host as an IPv4 address.
- **A port with a leading zero** (`:0443`) is refused, not normalised.
- **A duplicate `wsTls` written by hand into `nat.json`** loads without complaint. Only the API checks for it, because the store does not know which nodes exist.

## Tests added

| Test | What it verifies |
|---|---|
| `tls-front.test.ts` | The parser: the accepted form, and each refused form |
| `nat-store.test.ts`, "setForward sets, clears and removes each value…" (extended) | Clearing one of the four keys leaves the others; clearing the last removes the entry |
| `nat-store.test.ts`, "refuses a file whose TLS front…" | A bad value in `nat.json` is `storage_error` |
| `nat-service.test.ts`, "with no host to declare…" | Reach, claim-code addresses, status and verdict with a front and no public host; the stored spelling |
| `nat-service.test.ts`, "under carrier-grade NAT keeps both TLS fronts…" | Both fronts stay in, UPnP numbers stay out, the host reads `reachable` |
| `nat-service.test.ts`, "in public mode adds a TLS front…" | The direct number and the front together |
| `nat-service.test.ts`, "refuses a malformed TLS front…" | The refusals, the shared strand front, and a removed node no longer counting as a holder |
| `reachability.test.ts`, two cases | The verdict and reason with a front; which strand shortfalls a strand front answers |
| `orchestrator-env-scrub.test.ts`, "sets the port map without the hosts…" | The map reaches the child alone |

## Validation

- cadre-host's whole suite, run after the build in two halves: 60 files passed, 525 tests passed, 7 skipped.
- ESLint over the repository, `check:docs`, cadre-host's typecheck, build and `check:svelte`, and the three root test-wiring checks all pass.
- A one-off script against the built packages, not kept: cadre-core accepts the reach cadre-host produces, and the control address it announces from it is identical to the one cadre-host puts in the claim code.

## Known gaps

- **Not run end to end.** No real proxy, browser or `cadre-cli` child was used. That a running child takes a changed front rests on the existing reach-correction path, which was not changed.
- **By inspection only:** a node that bound another strand port than assigned, a front kept across a respawn, and the change signature.
- **`cadre-host nat status` does not print fronts yet**, though the message for a child that refuses its reach now points there. The next ticket adds the lines. The doc section leaves out the command and page for the same reason.
- **A shared `strandTls` is accepted without comment**, but it works only if the operator's proxy can tell which node each strand peer id belongs to.
- **Left to the next ticket:** the README, the page's mirror of the status type, and two mentions of `claimAddresses.addrs` as the way to get a `wss` address into a code (`docs/platforms/reference-apps.md` and `AddNode.svelte`).
