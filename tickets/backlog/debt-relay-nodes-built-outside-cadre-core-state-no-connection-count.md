description: The shared relay machine that many groups connect through offers room for 500 machines but will only stay connected to a few hundred, so past that point it turns machines away while still advertising free room.
architecture: docs/network/relay.md#what-a-party-run-relay-forwards
files: ops/docker/libp2p-infra/src/main.ts (`RELAY_MAX_RESERVATIONS`, the `connectionManager` block), ops/docker/libp2p-infra/README.md, packages/integration-tests/src/harness/dedicated-relay.ts (`DEFAULT_MAX_RESERVATIONS`, `createRelayNode`), packages/cadre-core/src/relay-server.ts (`relayConnectionFloor` — the rule, already derived for cadre-built nodes)
repro: static
severity: wrong-result
likelihood: unusual
tradeoffs: No deployment has reported a relay anywhere near its connection ceiling, and the fix adds a derivation to a container that deliberately depends on neither cadre package and keeps every shared value in step by hand — so a maintainer may reasonably wait until a relay is actually seen refusing machines, or until the container's libp2p major is caught up.
----

# A relay must not grant more reservation slots than it will hold connections

## The rule, and where it is already kept

A machine that cannot accept incoming connections reserves a slot on a relay, and it holds that slot over an open connection to the relay. So a relay needs a slot **and** a connection per machine it serves. If the two are sized apart, the relay refuses a connection before any relay code runs: the machine never reserves, never earns a circuit address, and the rest of its party cannot reach it — while the relay still reports free slots.

That was gotchoices/sereus#83's second arm, and it is now derived rather than stated for every node cadre-core builds: `relayConnectionFloor` in `packages/cadre-core/src/relay-server.ts` reads the node's resolved `maxReservations` and raises its connection count to match (`cadre-nodes-take-a-host-set-connection-count`).

## Where it is not kept

`ops/docker/libp2p-infra/src/main.ts` — the dedicated relay, the machine parties point `network.relayAddrs` at — builds its libp2p node directly. It sets `reservations.maxReservations` to 500 (`RELAY_MAX_RESERVATIONS`, which an operator can raise further) and its `connectionManager` block sets only `dialTimeout` and `inboundUpgradeTimeout`. No `maxConnections`, so the node keeps libp2p's own default, which is several hundred and in any case not derived from the 500. Past that default this relay behaves exactly as the party-run one did before #83's fix.

This is the component the mismatch matters most on: 500 slots were chosen because a dedicated relay serves many parties at once, so it is the one relay expected to approach its own ceiling.

`repro: static` — read from `main.ts` on master at `3995ff31`, not run. **Do not trust a number from this ticket for the connection ceiling.** The container is deliberately independent of both cadre packages and is a libp2p major behind its clients (`backlog/later/debt-relay-container-is-a-libp2p-major-behind-its-clients`), so whoever picks this up should read the default from the libp2p version in its own lockfile, and can confirm the failure by starting the container with `RELAY_MAX_RESERVATIONS` set below that default and dialing it from more peers than the count — the refusals name `maxConnections exceeded` in the relay's own log.

## What would settle it

The outcome worth having is not a fourth hand-kept constant. It is that **a relay cannot be configured to grant more slots than it will hold connections** — stated once, at each place a relay node is built, as a derivation from the slot count rather than a number beside it. The container reads its slot count from an environment variable, so the derivation has to happen where that variable is parsed, and should leave headroom explicit: a relay's connection count also carries every peer dialing *through* it, because a circuit dial opens a connection to the relay itself (the `NOTE:` at `relayConnectionFloor` records the same residue for party-run relays).

The test harness's relay (`packages/integration-tests/src/harness/dedicated-relay.ts`) mirrors the container's settings on purpose and grants 100 slots, which is under libp2p's default, so it needs no change today — say so in the work rather than leaving the next reader to re-derive it, and keep it mirroring whatever the container ends up with.

Out of scope: how a relay reports that it is full. A relay that refuses a connection reports nothing a party can see, which is the wider gap behind both arms of #83 and is not this ticket's to close.
