description: A web app served over HTTPS can only open encrypted connections to a node. Let a node be told that a TLS proxy answers for one of its ports, so the node and its shared conversations announce the encrypted address.
architecture: docs/network/strand-addressing.md#a-nodes-own-public-address
files: packages/cadre-core/src/public-address.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/public-address.spec.ts, packages/cadre-cli/src/config/schema.ts, packages/cadre-cli/src/config/types.ts, packages/cadre-cli/src/config/env.ts, packages/cadre-cli/src/commands/start.ts, packages/cadre-cli/test/config-validation.spec.ts, packages/cadre-cli/README.md, docs/network/strand-addressing.md, docs/cadre/node.md
difficulty: medium
----
# The public reach can name a TLS front

First of four tickets from gotchoices/sereus#87. The others are `joiners-and-claim-codes-keep-the-tls-address`, `cadre-host-declares-a-tls-front-per-node` and `cadre-host-commands-and-page-for-a-tls-front`.

A **TLS front** is a reverse proxy the operator runs. It answers `wss://<name>:<port>`, ends the TLS connection, and passes the WebSocket on to a plain `/ws` port of the node, keeping the request path. The node itself never handles TLS or certificates.

A node learns where it is reachable from its **public reach** (`PublicReach` in `public-address.ts`): port-less hosts, plus a map from each bound port to its outside number. This ticket lets a map entry also name TLS fronts. cadre-cli is included because it validates, prints and forwards the same value, and stops compiling when the type changes.

## The value

```ts
/** How one bound port is reached from outside. A bare number N is short for `{ port: N }`. */
export interface PortReach {
  /** The number `PublicReach.hosts` reach this port at. Absent: those hosts do not reach it. */
  port?: number;
  /** TLS fronts for this port, each a DNS name and a TCP port: `/dns4/node.example/tcp/443`. */
  tls?: string[];
}

export interface PublicReach {
  hosts: string[];
  ports?: Record<number, number | PortReach>;
}
```

`NetworkConfig.publicPorts` in cadre-core and `network.publicPorts` in cadre-cli take the same type. `CADRE_PUBLIC_PORTS` stays one JSON object: `{"10003":10003,"10004":{"port":10004,"tls":["/dns4/node.example/tcp/443"]}}`.

Decisions behind that shape:

- **A union with the bare number** keeps every map written today valid. cadre-provider writes plain numbers and needs no change.
- **`tls` is a list of multiaddr prefixes**, matching how `hosts` is written. There is no TLS on/off flag, because a plain route under a second name has no user.
- **A DNS name only** (`dns4`, `dns6` or `dns`). A certificate normally names a DNS name. libp2p also turns a confirmed public-IPv4 address into an "IP mapping", which is matched on the external IP alone (see the module comment, "Withdrawal is two calls, not one"), so a TLS and a plain address at one IP would be confused with each other. Say this in the field's comment.

## What a node announces

For each bound suffix whose port is a key of the map:

- each host at `port`, exactly as today, when `port` is present;
- each `tls` entry followed by `/tls/ws` and whatever followed the suffix's own WebSocket component. `/ip4/…/tcp/10004/ws` gives `/dns4/node.example/tcp/443/tls/ws`, and `/ip4/…/tcp/21000/ws/http-path/<peer id>` gives `/dns4/node.example/tcp/443/tls/ws/http-path/<peer id>`.

The TLS addresses do not depend on `hosts`. A node with no known public host but a declared front announces the front alone. Today `vouchPublicAddrs` skips the expansion when `hosts` is empty, and that shortcut has to go.

Publishing and withdrawal need no new mechanism. The TLS addresses belong to the declared set that `confirmedDeclared` remembers, so a front that is taken away is withdrawn on the next vouch.

## Checked while planning

A scratch script ran two real libp2p nodes, one of them behind `createSharedStrandWsListener`, with a TLS proxy in front that routed `/` to the control port and every other path to the strand port. A client using `withHttpPathDialing` reached the control node at `…/tls/ws` and the strand node at `…/tls/ws/http-path/<peer id>`, each with the expected peer id. `confirmObservedAddr` published the strand's TLS address and `removeObservedAddr` alone withdrew it. libp2p's browser connection gater does not treat either TLS form as an insecure WebSocket. No real browser was run.

## Validation

`validatePublicReach` stays the one definition of a valid reach, and returns one canonical form so that equal reaches compare equal:

- an entry with a `port` and no `tls` (or an empty `tls`) becomes the bare number;
- an entry naming neither, such as `{}` or `{"tls":[]}`, is refused;
- a key other than `port` or `tls` is refused, naming it, so a misspelling is not silently dropped;
- a `tls` entry must be exactly one DNS component and one `/tcp/<1–65535>`, and the error names the field and the entry.

`samePublicReach` compares the outside number and the `tls` set, ignoring `tls` order. Both cadre-cli and cadre-host decide with it whether to send a reach again, so a wrong "different" would make cadre-host rewrite the value on every pass.

cadre-cli's config checker (`portMap` in `schema.ts`) accepts either form and reports each problem at its own path, such as `network.publicPorts.4002.tls`. It checks shape only; the multiaddr rule stays in cadre-core, as it does for `publicHosts`.

## Edge cases & interactions

- **`hosts` empty, map has `tls`:** the TLS address is announced and nothing else from the declared set. Test.
- **`tls` without `port`:** the hosts are not expanded onto that port, and the front is. Test.
- **`tls` on a port with no WebSocket suffix (plain TCP):** contributes nothing. Same test or by inspection.
- **Several interfaces sharing one port:** one TLS address, not one per interface. The existing deduplication should cover it; by inspection.
- **A listener bound as `/tls/ws` or `/wss`:** the result has a single `/tls/ws`, never two. By inspection.
- **Absent versus empty map:** unchanged. Absent means every bound port at its own number; empty means none.
- **A standalone node that adds a front** must list every port it wants announced, since a present map restricts. Say so in the cadre-cli README.
- **A front removed while the node runs:** its address is withdrawn and the plain one stays. Test, by extending the existing replacement case on a real node.
- **Refused replacement:** `setPublicReach` still throws before anything is stored, and `PUT /public-reach` answers 400 with the value in force unchanged. By inspection.
- **An older running cadre-cli child** refuses the object form with a 400. cadre-host already reports that once per child and the node keeps its last reach. No version handling is wanted.
- **A non-empty `announceAddrs`** still replaces everything, fronts included.

## Documentation

- `docs/network/strand-addressing.md` measures 6,000 words with `wc -w`, and the gate's limit is 6,000. Its "A declared host" item must mention the front without growing the document, so shorten the item it sits in. `docs/cadre/node.md` is close to the limit too; its `publicPorts` row and its refused-configuration list each need a few words. The open ticket for that problem is `debt-cadre-node-doc-at-its-word-budget`; do not do the split here.
- The full behaviour belongs in the source comments of `PortReach` and `publicPorts`, and in the cadre-cli README's `publicPorts` row and the paragraph below that table.

## TODO

- Add `PortReach`, widen `PublicReach.ports` and both `publicPorts` types, and export `PortReach` from the package index.
- Extend `validatePublicReach` and `samePublicReach` as above.
- Produce the TLS addresses in the declared-host expansion, and drop the empty-`hosts` shortcut in `vouchPublicAddrs`.
- Update the module comment of `public-address.ts` where it describes the map and the two arms.
- Accept both forms in cadre-cli's `portMap`, and print fronts in `describePublicReach` (`start.ts`).
- Tests in `public-address.spec.ts` for the cases marked above and for the canonical form and equality; one config case in `config-validation.spec.ts`.
- Update the docs, then run `yarn lint` and both packages' typecheck, build and tests. Run independent checks side by side where that does not overload the machine.
