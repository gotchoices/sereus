description: A web app served over HTTPS can only open encrypted (TLS) WebSocket connections, but the nodes cadre-host runs offer only unencrypted ones. Let an operator who runs a TLS proxy declare, per node, the name and port the proxy answers on, so each node and its shared conversations announce an encrypted address a browser can dial.
architecture: docs/hosting/cadre-host-nat.md#what-each-node-is-told-it-is-reachable-at
files: packages/cadre-core/src/public-address.ts, packages/cadre-core/src/strand-shared-ws.ts, packages/cadre-core/src/http-path-transport.ts, packages/cadre-cli/src/config/env.ts, packages/cadre-cli/src/config/schema.ts, packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/nat/types.ts, packages/cadre-host/src/server/routes/nat.ts, packages/cadre-host/src/hosted/claim-details.ts, packages/cadre-host/src/installer/config.ts, packages/cadre-host/src/bin/host.ts, packages/cadre-provider/src/service/container-env.ts, docs/hosting/cadre-host-nat.md, docs/hosting/cadre-host.md, docs/hosting/provider.md, docs/platforms/browser.md, docs/network/strand-addressing.md
----
# Hosted node ports reached through a TLS front

Raised as gotchoices/sereus#87. **Decided 2026-12-15:** the maintainer accepted the proposed mechanism below as written (it was `blocked/decide-how-a-browser-on-an-https-page-reaches-a-hosted-node`). Planning settles the open points under "What this needs" and emits implement tickets; the doc section lands with the implementation, since docs describe the system as built.

## The gap

A browser tab on a page served over HTTPS can open only `wss` (TLS) WebSocket connections to another host; a plain `ws` one is blocked as mixed content (`docs/platforms/browser.md` → "What a tab can dial"). Every node cadre-host runs listens on plain TCP and plain WebSocket, and announces only plain `/ws` addresses: its control WebSocket port, and the one shared strand port (21000–21255) that all its strand nodes answer on, each at `/ws/http-path/<strand peer id>` (`docs/network/strand-addressing.md` → "Where the port comes from").

The reporter made a claim and the control connection work by putting a TLS reverse proxy in front of the node's WebSocket port and setting `claimAddresses.addrs` to `/dns4/node.example/tcp/443/wss`. Two limits remain, and the code confirms both:

- **One node per host.** `claimAddresses.addrs` is host-wide (`src/hosted/claim-details.ts`, and `docs/hosting/cadre-host.md` → "Limits and accepted tradeoffs"). With a proxy on 443 a second node's code carries the first node's address. It also feeds only the claim code: the node itself never announces the `wss` address, so the cadre's other machines learn it from nowhere.
- **No strands.** Nothing can make a strand node announce a `wss` address. Its addresses are built inside the node from its public reach (`PublicReach` in `cadre-core/src/public-address.ts`): port-less hosts plus a map from each bound port to the outside port number. A map entry can renumber a port, but it cannot say "reached through TLS" or "under a different name", so a proxied strand port is always announced as plain `/ws` at the machine's public host.

Nothing in the docs says which of three directions cadre-host should take, and the choice touches cadre-core's reach type, cadre-host's NAT settings and cadre-provider. Hence this decision.

## Accepted mechanism

Add to `docs/hosting/cadre-host-nat.md`, as a new section after "What each node is told it is reachable at":

> ### Ports reached through a TLS front
>
> A browser on an HTTPS page can dial only `wss`. cadre-host does not terminate TLS and holds no certificates. An operator who runs a TLS reverse proxy in front of a node declares, per node and per port, the DNS name and outside port the proxy answers on: one declaration for the node's control WebSocket port, one for its strand port (`cadre-host nat forward <nodeId> --ws-tls <name>:<port> --strand-tls <name>:<port>`, recorded in `nat.json` beside the manual forwards, and on the Connectivity page). The two may name the same name and port when the proxy routes by path, because the control connection uses the path `/` and each strand node its own `/<peer id>`.
>
> A declaration is part of the node's public reach, so it reaches a running node without a restart, exactly as a forward does. The control node announces `/dns4/<name>/tcp/<port>/tls/ws`, and each strand node the same followed by its `/http-path/<peer id>`. The declaration is **added** to the port's existing routes: the plain `/ws` address from UPnP or a manual forward stays, because phones and other native nodes use it and need no proxy. The claim code carries the declared address like any other public one, so `claimAddresses.addrs` is no longer needed for a host with several nodes.
>
> Like a manual forward, a declaration is the operator's assertion and is not verified from inside the network. A wrong one costs an address that fails to dial.

What this needs, for planning to settle (likely one implement ticket per package, chained cadre-core → cadre-cli → cadre-host):

- **cadre-core:** the reach's port map gains, per bound port, optional extra outside routes that carry a host and a TLS flag. `expandPublicHostAddrs` inserts `/tls` before `/ws` for such a route and uses its host. Reading `http-path-transport.ts`, dialing `…/tls/ws/http-path/<peer id>` already works: the path is stripped before the transport's own `/tls/ws` matcher is asked, and the URI builder turns it into `wss://<name>:<port>/<peer id>`. Not run.
- **cadre-host:** the declaration in `nat.json` and `PUT /nat/nodes/:nodeId/forward`, carried into `publicReachFor`, shown in the NAT status. UPnP behaviour does not change: the declaration covers the proxy's port, which the operator forwards to the proxy.
- **cadre-cli:** the `CADRE_PUBLIC_PORTS` value grows to carry the new shape.
- **cadre-provider:** unchanged in this ticket. `docs/hosting/provider.md` → "Limits and accepted tradeoffs" says a provider with a TLS proxy cannot use a declared host, "since the proxy terminates the connection and no port a node bound is where a peer connects". The new reach shape removes that reason, so a provider could later declare `<container>.nodes.example:443` per container. That is a separate feature, filed only when a provider wants it.

Why this one was chosen: it extends the one mechanism a hosted node already uses to learn where it is reachable (the reach, which `cadre-host-nat.md` → "Limits and accepted tradeoffs" → "One mechanism rather than two" deliberately keeps single), covers both arms of the report, keeps certificates and their renewal out of cadre-host, and matches the setup the reporter already runs.

## Alternatives rejected

- **The node terminates TLS itself, given a certificate and key (or one it obtains through the DDNS provider).** The attraction is real: one certificate for the host's DDNS name would cover every node, since each node already has its own port numbers, and no proxy is needed. Rejected as the default because:
  - cadre-host would have to obtain, store, renew and hand certificates to detached children, and push renewals into running ones.
  - A TLS-only port breaks dials by IP address. Phones at home dial the LAN address in the claim code, which no public certificate names, so each port would need a second, TLS-only listener and a second router entry. That undoes the one-entry-per-node property the shared strand port was built for.
  - A host with a public IP and no DNS name cannot get such a certificate at all.

  Revisit if home users without a proxy ask for browser access. The reach shape proposed above would still describe such a listener.
- **A relay reservation per hosted node, on a relay reached over `wss`.** This needs no operator setup, and it covers carrier-grade NAT. A tab dials the node through the relay, and with WebRTC turned on for relayed children (`node-hosts-carry-webrtc`, landed) the connection can move to a direct WebRTC path, which needs no certificate. Rejected as the main answer for this case because the project owner's direction on gotchoices/sereus#80 is that traffic between parties goes direct and a relay is the fallback for machines that cannot get a forwarded port. A relay also means one reservation for every strand node, with the relay's byte limits on any connection whose WebRTC upgrade fails. It remains the route for an operator with no proxy, under `feat-cadre-host-children-reserve-on-a-relay`, whose relay must offer a `/tls/ws` address for a browser to use it (arm added there).
- **Browsers dial `/webrtc-direct`.** A browser can dial a WebRTC-direct address with no certificate authority, and the reference web app already carries the transport. Rejected because a WebRTC-direct listener is one UDP port per libp2p node, so every strand node would need its own router entry again. Reported Safari support is also uncertain, and Safari is the browser the report is about (not checked here).
- **Make `claimAddresses.addrs` per node.** This fixes the claim code for several nodes and nothing else. The node still does not announce the address, and strands are untouched.

## If nothing is done

A browser on an HTTPS page can claim and use one hosted node per host, and only behind an operator's proxy plus `claimAddresses`. It cannot join any strand a hosted node serves, proxy or not. Pages served over plain HTTP from `localhost` or the LAN are unaffected. Native apps are unaffected.

## Reversibility

Moderate. The reach type crosses a process boundary: cadre-host writes it into each child's environment and into `PUT /public-reach`, so changing its shape means updating cadre-core, cadre-cli and cadre-host together. The project has no backward-compatibility constraint yet. The `nat.json` declaration is additive and can be removed without touching existing forwards.

## Related

gotchoices/sereus#80 (strand ports, shipped in 2.2.0), gotchoices/sereus#86 (the browser claim card, which produced the runs behind this report), `feat-cadre-host-children-reserve-on-a-relay` (the relay fallback), `feat-reference-app-web-rents-a-provider-node` (a browser renting from a provider meets the same limit on the provider side).
