description: The operator of a cadre-host machine can now enter, by command or on the web page, the name and port their TLS proxy answers on for each node, and the README explains how to set the proxy up.
prereq: cadre-host-declares-a-tls-front-per-node
architecture: docs/hosting/cadre-host-nat.md#manual-port-forwarding
files: packages/cadre-host/src/bin/host.ts, packages/cadre-host/src/bin/nat-output.ts, packages/cadre-host/src/nat/reachability.ts, packages/cadre-host/src/__tests__/cli-nat.smoke.test.ts, packages/cadre-host/ui/src/lib/state.svelte.ts, packages/cadre-host/ui/src/lib/reachability.ts, packages/cadre-host/ui/src/components/NodeReachabilityCard.svelte, packages/cadre-host/ui/src/routes/Connectivity.svelte, packages/cadre-host/README.md, packages/reference-app-web/src/AddNode.svelte, docs/hosting/cadre-host-nat.md, docs/platforms/reference-apps.md
difficulty: easy
----
# Commands and page for a TLS front

Last of four tickets from gotchoices/sereus#87. A **TLS front** is a reverse proxy the operator runs that answers `wss` and passes the WebSocket to one of a node's plain ports.

- `cadre-host nat forward` takes `--ws-tls`, `--strand-tls`, `--clear-ws-tls` and `--clear-strand-tls`; `--clear` forgets all four values. `cadre-host nat status` prints a declared proxy under its port.
- The reachability card has a second form, "A TLS proxy answers for this node", with its own save, clear and error state. Neither form sends a value for a field it does not show.
- The README section "Reach a node from a web page over HTTPS" has the steps, with a Caddy example.

## Review findings

Read: the implement diff (`ticket(implement): cadre-host-commands-and-page-for-a-tls-front`), the server's forward route and verdict code, and every mention of carrier-grade NAT and of TLS fronts in the docs, the page and the command output.

**Fixed in this pass**

- The page's badge read "reachable (forwarded by hand)" for a node reached only through its proxy, where nothing is forwarded. It now reads "reachable (set up by hand)".
- A stored proxy whose port is not shown enabled the form's Clear button, which then reported success without clearing it. Clear now considers only the fields shown.
- Saving or clearing forwards sent `ws: null` for a node with no WebSocket port, clearing a stored forward unseen (the gap named in the handoff). The key is now left out, as in the TLS form.
- The README offered a proxy outside a carrier-grade NAT without saying how it reaches the node. It now says a VPN or tunnel is needed, and what to change in the Caddy example when the proxy is on another machine.
- Several texts still said only a relay helps behind carrier-grade NAT: the server's two reason sentences, the command's strand range line, two places on the Connectivity page, the README's strand paragraph, and `cadre-host-nat.md`, `relay.md` and `strand-addressing.md`. All now mention the proxy.
- An over-long comment line in `nat-output.ts` was reflowed, and an orphaned comment above the `ddns` command in `host.ts` removed.

**Checked, nothing to change**

- Flag handling: set-and-clear conflicts, an empty call, and values sent as typed. Validation stays in the server's one parser.
- Tests: the one added test pins the request body, which has real branching. No test was added for the fixes above; they are display text and small form conditions, and the page has no component test setup.
- Resource cleanup and type safety: nothing long-lived was added and there are no loose types.
- "TLS proxy" on the page and "TLS front" in one server sentence: left. The meaning is clear in context.

**Not verified**

- The Caddy example has still not been run: Caddy is not installed and Docker was not running. It was checked by reading only.
- The page changes made in this review were built and type-checked, not opened in a browser.

**Tickets filed:** none; nothing found was too large to fix here. **Tripwires:** none; no finding depended on a future condition.

## Validation

`yarn lint` with the doc check, the cadre-host build, typecheck and `check:svelte`, and reference-app-web `check:svelte` pass. cadre-host's whole suite passes in three shards: 60 files, 526 passed, 7 skipped.
