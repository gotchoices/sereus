description: A web app served over HTTPS can only open encrypted connections to a node. A node can now be told that a TLS proxy answers for one of its ports, so the node and its shared conversations announce the encrypted address.
architecture: docs/network/strand-addressing.md#a-nodes-own-public-address
files: packages/cadre-core/src/public-address.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/public-address.spec.ts, packages/cadre-cli/src/config/schema.ts, packages/cadre-cli/src/config/types.ts, packages/cadre-cli/src/config/env.ts, packages/cadre-cli/src/commands/start.ts, packages/cadre-cli/test/config-validation.spec.ts, packages/cadre-cli/README.md, docs/network/strand-addressing.md, docs/cadre/node.md
difficulty: medium
----
# The public reach can name a TLS front

First of four tickets from gotchoices/sereus#87. `joiners-and-claim-codes-keep-the-tls-address` has landed; `cadre-host-declares-a-tls-front-per-node` and `cadre-host-commands-and-page-for-a-tls-front` build on this one.

A **TLS front** is a reverse proxy the operator runs. It answers `wss://<name>:<port>`, ends the TLS connection, and passes the WebSocket on to a plain `/ws` port of the node with the request path kept.

## What was built

A value in the public port map (`PublicReach.ports`, `network.publicPorts`, `CADRE_PUBLIC_PORTS`) is a bare number as before, or an object:

```ts
interface PortReach {
  port?: number;   // the number `hosts` reach this port at; absent: they do not reach it
  tls?: string[];  // fronts, each `/dns4|dns6|dns/<name>/tcp/<1-65535>`
}
```

- **Announcing.** Each front of a bound WebSocket port gives `<front>/tls/ws`, plus `/http-path/<peer id>` on the shared strand port. This does not depend on `hosts`: the shortcut in `vouchPublicAddrs` that skipped the expansion for an empty host list is gone.
- **Withdrawing.** Nothing new. The addresses are part of the declared set that `confirmedDeclared` remembers.
- **Validating.** `validatePublicReach` returns a bare number for any entry with no front, and refuses an entry naming neither, an unknown key, and a front that is not one DNS name and one TCP port.
- **Comparing.** `samePublicReach` ignores front order. It also treats `{ port: N }` and `N` as equal, so a caller that has not validated its side does not see a false difference.
- **cadre-cli** accepts both forms in the config file and the variable, and prints fronts in its "Public reach set" line, such as `10004 as 30004 (TLS at /dns4/node.example/tcp/443)`.

cadre-provider and cadre-host needed no change and still typecheck.

## Try it

```yaml
network:
  publicPorts:
    4001: 4001
    4002: { port: 4002, tls: [/dns4/node.example/tcp/443] }
```

- With `/ws` bound on 4002, the node announces `/dns4/node.example/tcp/443/tls/ws`, with or without `publicHosts`.
- `PUT /public-reach` with the front removed withdraws that address and leaves the plain one.
- `{ tsl: [...] }`, `{}` and `/ip4/…` fronts stop the start, or answer 400 on the route.

## Tests

In `public-address.spec.ts`:

- **`puts a TLS front on the WebSocket port it is named for, keeping the strand path`**: the address built for a control and a strand port; `tls` without `port`; a front on plain TCP adds nothing; two interfaces on one port give one address.
- **`advertises the front, and nothing else from the declared set`**: a real libp2p node with an empty host list.
- **`advertises the control port at its outside number and TLS front, and replaces both while running`**: the existing `CadreNode` case, extended. Removing the front withdraws its address and keeps the plain one. Its listener changed from plain TCP to `/ws`, because a front needs one.
- **`spells an entry with no TLS front as the bare number, however it was written`**: the canonical form.
- **`refuses an object entry that is not a port and TLS fronts, naming what is wrong with it`**: thirteen refusals.
- **`compares TLS fronts in any order, and an entry in either of its forms`**: equality.

In `config-validation.spec.ts`: one case that accepts a map mixing both forms and reports `network.publicPorts.4002.tls` and `network.publicPorts.4003.tsl` at their own paths.

Results: the full cadre-core suite (2,953 passed, 1 skipped) and cadre-cli suite (315 passed, 1 skipped), both packages' build and typecheck, and `yarn lint`. Also cadre-host's `src/nat` and orchestrator specs and cadre-provider's `container-env` spec. Only comments and docs changed after the two full runs; the affected specs were run again afterwards. The rest of the cadre-host and cadre-provider suites was not run.

## Known gaps

- **No connection was made through a real TLS proxy here.** The planning ticket did that once with a scratch script; the tests stop at what the node advertises. No browser was run.
- **Some bad entries are reported without their source.** `{}` or a malformed front in a config file passes cadre-cli's checker, which looks at shape only, and is refused by cadre-core at start. That message names `network.publicPorts` and the port, but not the file or variable, as for `publicHosts` today.
- **Fronts are compared as written.** `/dns4/a/tcp/443` and `/dns4/a/tcp/443/` count as different, as `hosts` entries do. Validation keeps the operator's spelling, so a value sent and read back still compares equal.
- **By inspection or a one-off run only:** a listener bound as `/tls/ws` or `/wss` gives a single `/tls/ws` (checked once by hand), a non-empty `announceAddrs` still replaces everything, and the 400 answer of `PUT /public-reach`.
- **The printed line has no test.**

## Worth checking in review

- **Documentation was cut to make room.** `strand-addressing.md`, `cadre/node.md` and the cadre-cli README are now each at exactly 6,000 words, the gate's limit. The README gained a paragraph and an example, paid for by shortening the `publicHosts`, `webrtc` and `enableRelay` rows, the WebRTC section and two bullets. Dropped outright: that a node publishes its own interface's public address by itself (still in `strand-addressing.md`), and in `node.md` the reason an outside number can differ (still in the `publicPorts` source comment). The new counts are recorded in `debt-cadre-node-doc-at-its-word-budget`.
- **`expandPublicHostAddrs` kept its name** although it now also returns fronts, which are not public hosts. It is exported, so renaming it was left alone.
