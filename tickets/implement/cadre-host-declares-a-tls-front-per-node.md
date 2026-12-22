description: Let the operator of a cadre-host machine record, for each node, the name and port their TLS proxy answers on, so the node and its shared conversations announce an address a web page can dial.
prereq: public-reach-names-a-tls-front, joiners-and-claim-codes-keep-the-tls-address
architecture: docs/hosting/cadre-host-nat.md#what-each-node-is-told-it-is-reachable-at
files: packages/cadre-host/src/nat/types.ts, packages/cadre-host/src/nat/nat-store.ts, packages/cadre-host/src/nat/nat-service.ts, packages/cadre-host/src/nat/address-resolver.ts, packages/cadre-host/src/nat/reachability.ts, packages/cadre-host/src/server/routes/nat.ts, packages/cadre-host/src/orchestrator/host-process-orchestrator.ts, packages/cadre-host/src/orchestrator/types.ts, packages/cadre-host/src/hosted/claim-details.ts, docs/hosting/cadre-host-nat.md, docs/hosting/cadre-host-api.md, docs/hosting/cadre-host.md, docs/hosting/provider.md, docs/platforms/browser.md
difficulty: medium
----
# cadre-host records a TLS front per node

Third of four tickets from gotchoices/sereus#87. The maintainer accepted the mechanism on 2026-12-15. This ticket covers the setting, the API, the reach, the status and the docs. `cadre-host-commands-and-page-for-a-tls-front` adds the command flags and the web page.

A **TLS front** is a reverse proxy the operator runs in front of a node: it answers `wss://<name>:<port>` and passes the WebSocket to one of the node's plain ports. cadre-host does not terminate TLS and holds no certificates. A node has two ports worth fronting: its control WebSocket port, and the one shared port all its strands answer on. The control connection uses the path `/` and each strand node uses `/<peer id>`, so one name and port can serve both if the proxy routes by path.

## The setting

Stored in `nat.json` in the node's `forwards` entry, beside `tcp` and `ws`:

```ts
interface ManualForward {
  tcp?: number;
  ws?: number;
  /** `name:port` of the TLS front for the control WebSocket port. */
  wsTls?: string;
  /** `name:port` of the TLS front for the shared strand port. */
  strandTls?: string;
}
```

`PUT /nat/nodes/:nodeId/forward` takes the same two keys: a string sets one, `null` clears it, an absent key leaves it alone. The value is one string everywhere (file, API, status), so a single parser in `src/nat/` serves the CLI and the page too. It returns a name and a port, or nothing:

- the port is required, 1 to 65535;
- the name passes `isDnsHostname` and is not an IPv4 literal, which that function accepts today;
- the stored form is trimmed and lower-cased.

A bad value from the API is `400 invalid_config` naming the field. A bad value in `nat.json` is the same `storage_error` other malformed fields give.

**Two nodes may not declare the same `wsTls`.** Control connections all use the path `/`, so a proxy cannot tell the nodes apart and one address would always reach the wrong node. Refuse the second with `invalid_config`, naming the node that holds it, and compare only against nodes that still exist. The same `strandTls` on two nodes is allowed, because strand paths differ.

## What it changes

- **The reach.** `publicReachFor` adds the front to the entry for that port as `tls: ['/dns4/<name>/tcp/<port>']`, beside the outside number if the port has one. `hosts` is filled only when some entry has an outside number. With no host known but a front declared, the reach is `{ hosts: [], ports: { 10004: { tls: [...] } } }`. It is the empty reach only when nothing at all is reachable.
- **The spawn environment.** `publicReachEnv` sets `CADRE_PUBLIC_PORTS` whenever the map has entries and `CADRE_PUBLIC_HOSTS` whenever there are hosts. The rule that the two are set together or not at all no longer holds; correct it in the comments and the doc.
- **The running node.** `putForward` already ends in a pass that compares reaches and writes the difference to the child. Nothing restarts.
- **The claim code and `publicAddrs`.** `publicAddressesFor` and the status list gain `/dns4/<name>/tcp/<port>/tls/ws` for the control port. The spelling must match what the node announces, or the code would carry the address twice.
- **The status.** `NodeReachability` gains `wsTls` and `strandTls` (string or null). Add both to the change signature, or a changed strand front would not reach the page.
- **UPnP and manual forwards** are unchanged. The front is added to a port's other routes.

## The verdict

- **A node the ordinary rules call `unreachable` that has a `wsTls` front** (and a WebSocket port) reads `manual`. Its `reason` says it is reached from outside only through the front, names it, and then gives the ordinary explanation for its own ports. The front is an operator's assertion like a manual forward, and is believed under carrier-grade NAT for the same reason: the proxy may be on a machine outside. The host roll-up then follows from its existing rules.
- **Any other verdict** is unchanged.
- **The strand sentence:** with a `strandTls` front, a strand port the router has not opened is no longer a shortfall. A port the node has not bound, or a node with no strand port, still is, because the proxy has nothing behind it.

## Edge cases & interactions

- **No public host known, front declared:** reach, environment and claim code all carry the front. Test `publicReachFor`, and the environment in `orchestrator-env-scrub.test.ts`.
- **Carrier-grade NAT detected:** the UPnP routes stay out and both fronts stay in, the strand one included. It is a per-node statement, unlike the host-wide strand range. Test.
- **Public mode:** the port keeps its direct number and gains the front.
- **A front for a port the node lacks** (no WebSocket port, or no strand port assigned): stored and shown, not in the reach.
- **The node bound a different strand port than assigned:** the map entry matches no bound port, so nothing is announced. By inspection.
- **Clearing one of four keys** leaves the others; clearing the last removes the entry. Extend the store test.
- **Removing a node** drops its fronts with its forwards. **A respawn** keeps them.
- **A `nat.json` from before this change** loads with no fronts.
- **`claimAddresses.addrs`** still replaces the whole list when set. It is no longer the way to serve several nodes behind a proxy: update the `NOTE:` in `claim-details.ts` and the limits item in `cadre-host.md`.
- **An older running cadre-cli child** refuses the new form with 400, which `ReachWatch` already reports once. Make its message mention the TLS front among the things to check.

## Documentation

Add "Ports reached through a TLS front" to `docs/hosting/cadre-host-nat.md`, after "What each node is told it is reachable at". The accepted text:

> A browser on an HTTPS page can dial only `wss`. cadre-host does not terminate TLS and holds no certificates. An operator who runs a TLS reverse proxy in front of a node declares, per node and per port, the DNS name and outside port the proxy answers on: one declaration for the node's control WebSocket port, one for its strand port (`cadre-host nat forward <nodeId> --ws-tls <name>:<port> --strand-tls <name>:<port>`, recorded in `nat.json` beside the manual forwards, and on the Connectivity page). The two may name the same name and port when the proxy routes by path, because the control connection uses the path `/` and each strand node its own `/<peer id>`.
>
> A declaration is part of the node's public reach, so it reaches a running node without a restart, exactly as a forward does. The control node announces `/dns4/<name>/tcp/<port>/tls/ws`, and each strand node the same followed by its `/http-path/<peer id>`. The declaration is **added** to the port's existing routes: the plain `/ws` address from UPnP or a manual forward stays, because phones and other native nodes use it and need no proxy. The claim code carries the declared address like any other public one, so `claimAddresses.addrs` is no longer needed for a host with several nodes.
>
> Like a manual forward, a declaration is the operator's assertion and is not verified from inside the network. A wrong one costs an address that fails to dial.

The gate allows 120 words per paragraph, so split the first one. The command and page it names arrive with the next ticket; leave that parenthesis to it if this one lands alone.

Also:

- **Limits in the same doc.** (1) Every connection through a front has the proxy's address, so all of them share one allowance of `inboundConnectionThreshold`, libp2p's limit on new connections per second from one address; an operator with many browser users raises it under `connectionCounts` in `host.config.json`. (2) Such connections look local, so a joiner from another party is also told the machine's private strand addresses.
- **The rest of the doc:** the reachability table, "What each network mode makes joinable", and the sentences saying a host without a port, or a port without a host, is an empty reach.
- **`cadre-host-api.md`:** the forward route's body and refusals.
- **`provider.md`:** the item saying the provider runs no TLS proxy gives as a reason that a declared host cannot describe one. The reach now can. Say the provider has no setting for it, and keep the rest.
- **`browser.md`:** under "What a tab can dial", one sentence pointing to the new section.

## TODO

- Add the parser, the two fields, their storage and the duplicate check.
- Carry fronts through `publicReachFor`, `publicReachEnv`, the public addresses, the verdict and the status.
- Update the `ReachWatch` message and the comments named above.
- Tests: parser cases, the store, the marked reach cases, and the verdict with a front (own ports unreachable; strand port unopened).
- Write the docs. Point `feat-cadre-host-children-reserve-on-a-relay`'s mention of this work at the new doc section if it still names a ticket.
- Run `yarn lint` and cadre-host's typecheck, build and tests. Run independent checks side by side where that does not overload the machine.
