description: Give the operator of a cadre-host machine a command and a form on the web page to enter the name and port their TLS proxy answers on for each node, and a guide to setting up the proxy.
prereq: cadre-host-declares-a-tls-front-per-node
architecture: docs/hosting/cadre-host-nat.md#manual-port-forwarding
files: packages/cadre-host/src/bin/host.ts, packages/cadre-host/src/bin/nat-output.ts, packages/cadre-host/src/__tests__/cli-nat.smoke.test.ts, packages/cadre-host/ui/src/lib/state.svelte.ts, packages/cadre-host/ui/src/lib/reachability.ts, packages/cadre-host/ui/src/components/NodeReachabilityCard.svelte, packages/cadre-host/README.md, packages/reference-app-web/src/AddNode.svelte, docs/hosting/cadre-host-nat.md, docs/platforms/reference-apps.md
difficulty: easy
----
# Commands and page for a TLS front

Last of four tickets from gotchoices/sereus#87. `cadre-host-declares-a-tls-front-per-node` made cadre-host store, for each node, the `name:port` of a **TLS front**: a reverse proxy that answers `wss` and passes the WebSocket to the node's plain port. `PUT /nat/nodes/:nodeId/forward` takes it as `wsTls` (control port) and `strandTls` (strand port), and `/nat/status` reports both. This ticket is how an operator enters and sees them.

The server owns validation. The command and the page send the text as typed and show the server's message when it refuses; neither parses `name:port` itself.

## The command

`cadre-host nat forward <nodeId>` gains `--ws-tls <name:port>`, `--strand-tls <name:port>`, `--clear-ws-tls` and `--clear-strand-tls`.

- `--clear` now forgets all four values. Update its help text, which says "both".
- Setting and clearing one value in the same call is refused, as for `--tcp` today.
- The "Nothing to change" message lists the new flags.
- The command's description covers proxies as well as router forwards.

`cadre-host nat status` prints, for each node, the front of each port when one is declared, and prints nothing extra otherwise.

## The page

`NodeReachabilityCard.svelte` gets a second collapsible form, "A TLS proxy answers for this node", with one text field for the control port and one for strands. Each label shows the internal port to send traffic to.

- **It is shown for every verdict.** The existing forward form is hidden for `direct` nodes, but a machine on a public IP is a common place to run a proxy.
- **Each form saves only its own keys,** so saving forwards never clears a front, or the reverse. Each has its own "being edited" flag, so a status refresh does not overwrite typing.
- A blank field clears that value. `invalid_config` shows beside the form that was saved.
- The strands field is left out when the node has no strand port assigned, and the control field when it has no WebSocket port.
- The two fronts appear in the card's list of routes when set.

## README

Add "Reach a node from a web page over HTTPS" under "Reachability", covering:

1. Why it is needed, in one sentence.
2. What the proxy must do: hold the certificate for the name, pass WebSocket upgrades on with the path unchanged, and send `/` to the node's WebSocket port and other paths to its strand port. `cadre-host nat status` lists both.
3. One worked example. This Caddy form was not run during planning, so check it against Caddy's documentation or run it:

   ```
   node.example.org {
     @control path /
     reverse_proxy @control 127.0.0.1:10004
     reverse_proxy 127.0.0.1:21000
   }
   ```
4. The command that declares it, with the same name and port for both flags.
5. Each further node needs its own name or port, because every node's control connection uses the path `/`.
6. Never put the proxy in front of a node's health port: forwarded requests would look local there (the cadre-cli README gives the reason).

Also update the `nat forward` reference entry, and the "Choose the addresses in the claim code" section, which presents exact `addrs` as the way to use a reverse proxy.

## Edge cases & interactions

- **An older running host** answers the command with a status that lacks the new fields. `nat-output.ts` treats every field as optional; keep that.
- **A node reachable only through its front** reads `manual`, which the page labels "reachable (forwarded by hand)". The server's reason text explains it. Check that no router-forward instruction appears for it; both instruction helpers act only on `unreachable`.
- **Unknown node id:** the command and the page keep their present messages.
- **The duplicate control front** is refused by the server with the other node's id in the message. Both surfaces show it as is.
- **Two tabs open:** a save in one appears in the other unless that form is being edited. By inspection.

## TODO

- Add the flags, the status lines and the updated help text.
- Mirror the new fields in `state.svelte.ts` and build the form.
- One smoke case in `cli-nat.smoke.test.ts` for the request body the new flags send, including a clear. No component test.
- Write the README section, and finish the doc section's mention of the command and page if the previous ticket left it out.
- Correct the comment in `AddNode.svelte` and the matching passage in `docs/platforms/reference-apps.md`, which both name `claimAddresses.addrs` as the way to get a `wss` address into a code.
- Run `yarn lint`, then cadre-host's build, typecheck, `check:svelte` and tests; the smoke tests need the build first. Look at the page in a browser if one is available, and say in the handoff if it was not.
