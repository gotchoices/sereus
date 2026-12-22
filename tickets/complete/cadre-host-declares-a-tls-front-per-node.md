description: cadre-host now records, for each node, the name and port the operator's TLS proxy answers on, and the node and its shared conversations announce an address a web page can dial. Reviewed and complete.
prereq: public-reach-names-a-tls-front, joiners-and-claim-codes-keep-the-tls-address
architecture: docs/hosting/cadre-host-nat.md#ports-reached-through-a-tls-front
files: packages/cadre-host/src/nat/tls-front.ts, packages/cadre-host/src/nat/types.ts, packages/cadre-host/src/nat/nat-store.ts, packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/nat/address-resolver.ts, packages/cadre-host/src/nat/reachability.ts, packages/cadre-host/src/nat/reach-watch.ts, packages/cadre-host/src/server/routes/nat.ts, packages/cadre-host/src/orchestrator/host-process-orchestrator.ts, packages/cadre-host/src/hosted/claim-details.ts, docs/hosting/cadre-host-nat.md, docs/hosting/cadre-host-api.md
----
# cadre-host records a TLS front per node

Third of four tickets from gotchoices/sereus#87. `cadre-host-commands-and-page-for-a-tls-front` follows with the command flags, the web page and the README.

A **TLS front** is a reverse proxy the operator runs in front of a node: it answers `wss://<name>:<port>` and passes the WebSocket to one of the node's plain ports.

- A node's entry under `forwards` in `nat.json` takes `wsTls` (control WebSocket port) and `strandTls` (shared strand port), each a `name:port` string. `src/nat/tls-front.ts` is the only parser.
- `PUT /nat/nodes/:nodeId/forward` sets and clears both. It refuses a malformed value, and a `wsTls` another existing node holds.
- The front is added to its port's entry in the node's public reach, at spawn and while the node runs, with or without a known public host. The control port's front also appears in `publicAddrs` and the claim code.
- The NAT status reports both fronts. A node its own ports leave `unreachable` reads `manual` when it has a control front.

## Review findings

**Checked:** the whole implement diff (`ticket(implement): cadre-host-declares-a-tls-front-per-node`) against the original plan; the parser, store, duplicate check, reach, spawn environment, address list, verdict and change signature; the code they meet but did not change (how a child's `/status` reach is read and compared, cadre-core's reach validation, the mapping table's use of `forwards`, the command's and page's advice helpers); every doc the change touched, and a search for others that still described the old behaviour.

**Fixed in this pass (minor):**

- `docs/hosting/cadre-host-nat.md` said two nodes may share a strand front without saying what it costs. A proxy then needs a rule per strand peer id, and a node has another one for every strand it joins. The section now says so and points out that a name or port per node avoids it.
- The same section did not say what happens to a front when its node respawns or is removed. It does now.
- Comments that no longer matched: `NodeVerdict` and `NodeReachability.reason` did not mention a node reached only through its front, the `ReachWatch` description left fronts out of what reaches a running node, and the size note in `nat-service.ts` was out of date (879 lines by `wc -l`).

**The implementer's four choices, all kept:**

- The extra strand sentence on a node reachable only through its front is right, because the node now counts as reachable. Some router advice repeats when UPnP is off, which is only wordy. With no public host known and a strand port that has a route, no strand sentence appears; the reason already says the public address is unknown and how to set one, which is the remedy for the strands too.
- Refusing names that end in a number, and ports with a leading zero, costs no real operator anything.
- A duplicate `wsTls` typed by hand into `nat.json` loads. The API is the supported way in, and the result is one address that leads to the wrong node, which the connection's peer id check rejects.

**Major findings, new tickets:** none. Nothing found gives a wrong result on a path that can run.

**Tripwires:** none added. The one candidate, the size of `nat-service.ts`, already has a `NOTE:` in its class comment.

**Tests:** none added or cut. Each covers a separate rule with real branching, and no defect was found that needed a reproduction.

**Not verified:** no real proxy, browser or `cadre-cli` child was run against this, by the implementer or in this review. The remaining gaps (`cadre-host nat status` does not print fronts, the page's copy of the status type, the README, `docs/platforms/reference-apps.md` and `AddNode.svelte`) are all in the next ticket's list.

**Validation:** cadre-host's whole suite passed (60 files; 525 tests passed, 7 skipped) before the edits above, which change only comments and docs. After them, `yarn lint` with the doc check, cadre-host's typecheck, `check:svelte`, server build and the `src/nat` tests all pass.
