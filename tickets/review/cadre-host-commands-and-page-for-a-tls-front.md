description: The operator of a cadre-host machine can now enter, by command or on the web page, the name and port their TLS proxy answers on for each node, and the README explains how to set the proxy up.
prereq: cadre-host-declares-a-tls-front-per-node
architecture: docs/hosting/cadre-host-nat.md#manual-port-forwarding
files: packages/cadre-host/src/bin/host.ts, packages/cadre-host/src/bin/nat-output.ts, packages/cadre-host/src/__tests__/cli-nat.smoke.test.ts, packages/cadre-host/ui/src/lib/state.svelte.ts, packages/cadre-host/ui/src/components/NodeReachabilityCard.svelte, packages/cadre-host/README.md, packages/reference-app-web/src/AddNode.svelte, docs/hosting/cadre-host-nat.md, docs/platforms/reference-apps.md
difficulty: easy
----
# Commands and page for a TLS front

Last of four tickets from gotchoices/sereus#87. A **TLS front** is a reverse proxy the operator runs that answers `wss` and passes the WebSocket to one of a node's plain ports. cadre-host already stored one per port (`wsTls` for the control port, `strandTls` for the strand port); this adds the ways to enter and see them.

## What was built

- **`cadre-host nat forward`** takes `--ws-tls`, `--strand-tls`, `--clear-ws-tls` and `--clear-strand-tls`. `--clear` sends `null` for all four values. Setting and clearing one value together is refused. Values go to the server as typed. The refusal now reads "cadre-host refused the change", since it is not always a forward.
- **`cadre-host nat status`** prints `TLS proxy at <name:port>` under the WebSocket or Strands line when one is declared, and nothing otherwise. The new fields are optional, so an older host's reply still prints.
- **The reachability card** has a second form, "A TLS proxy answers for this node", for every verdict. Each form has its own edited, saving and error state and sends only its own keys. A field that is not shown (no WebSocket port, or no strand port assigned) is left out of the request, so a stored value is never cleared unseen; the command can clear it. The form is absent when the node has neither port. Declared fronts appear in the list of routes.
- **README:** the section "Reach a node from a web page over HTTPS", the command reference, and corrections where the text said nothing works behind carrier-grade NAT or that exact `addrs` are the way to use a proxy. "Forward ports by hand" now clears with `--clear-tcp --clear-ws`, because `--clear` would also drop a proxy.
- The comment in `AddNode.svelte`, `docs/platforms/reference-apps.md` and the TLS front section of `cadre-host-nat.md`.

## Test added

`cli-nat.smoke.test.ts`, `nat forward`: the request carries a front exactly as typed and `null` for a cleared one, with no other keys.

## Validation

- `yarn lint` with the doc check, cadre-host build, typecheck and `check:svelte`, and reference-app-web `check:svelte` pass.
- cadre-host's whole suite passes (60 files; 526 passed, 7 skipped), run as two shards. After it only one sentence in the README's "Limits" changed.
- **The built page was driven in headless Edge** against a stub server, not a real cadre-host. Seen: the form on a `direct` node; a refusal shown in the form with the typing kept; the stored spelling shown after a save; saving one form leaving unsaved text in the other; Clear; the strands field absent with no strand port; no router instruction on a node reachable only through its front.
- The built command was run against the same stub for the status output, a refusal, a set-and-clear conflict and an empty call.

## Gaps to look at

- **The Caddy example was not run.** Caddy is not installed here and Docker was not running. Caddy's documentation confirms that `path /` matches exactly, that a directive with no matcher sorts last, that WebSocket upgrades are passed on, and that the path is unchanged. It implies, but does not state, that the first `reverse_proxy` to match ends handling.
- **Two tabs** were not tried with two real tabs; by reading, the fields follow the stored values until that form is edited.
- **Two words for one thing.** The command and page say "TLS proxy", while the server's reason text says "TLS front", which is the docs' term. The server text was left alone.
- Saving forwards on a node with an unshown WebSocket port still sends `ws: null`, as before.
