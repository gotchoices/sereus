description: Someone running a Sereus node from the command line still cannot raise how many other machines it will stay connected to, because the new setting exists only for programmers embedding the library.
prereq: cadre-nodes-take-a-host-set-connection-count
architecture: docs/cadre/node.md#network-options
files: packages/cadre-cli/src/config/schema.ts (the `network` field table), packages/cadre-cli/src/config/types.ts (the `network` block of `CliConfig`), packages/cadre-cli/src/config/env.ts (`ENV_MAPPINGS`), packages/cadre-cli/src/commands/node-network.ts (`resolveNodeNetwork` — read, not changed), packages/cadre-cli/README.md
repro: static
----

# A cadre-cli operator can set the connection counts

Second of three tickets from `fix/cadre-nodes-take-a-host-set-connection-limit` (gotchoices/sereus#83). The first adds `NetworkConfig.connectionCounts` to cadre-core; this one makes it reachable from a `cadre.json` file and from the environment, which is what the reporter's own deployment — 22 peers as Node daemons on one machine — needs. The third carries it to cadre-host and cadre-provider.

## Why a cadre-core field is not enough

cadre-cli reads `cadre.json` through `@serfab/config-check`'s `objectOf`, whose field tables REFUSE any key not listed. The `network` block in `packages/cadre-cli/src/config/schema.ts` lists its keys explicitly, so `network.connectionCounts` written in a config file is rejected as an unknown key until the table carries it. `config/env.ts` refuses any `CADRE_*` variable it does not know on the same terms. So an operator running `cadre start` has no way to raise the count at all; only an embedder writing TypeScript does.

Past the schema there is nothing to wire: `resolveNodeNetwork` in `commands/node-network.ts` spreads the checked block through to the node's network config untouched (`const { webrtc, ...core } = network ?? {}`), so a key accepted by the schema reaches cadre-core by itself.

`repro: static` — read from the three files on master at `a73e16c4`, not run. What would confirm it: write `network: { connectionCounts: { maxConnections: 64 } }` into a `cadre.json` and run any cadre-cli command that loads the config; the start should fail naming the unknown key, with the checker's typo suggestion. The same with `CADRE_MAX_CONNECTIONS` set should fail as an unknown environment variable. The underlying defect the chain fixes is itself verified — see the first ticket.

## What to build

### The config key

Add `connectionCounts` to the `network` field table in `schema.ts` as a nested block of three optional positive integers — `maxConnections`, `inboundConnectionThreshold`, `maxIncomingPendingConnections` — using `objectOf` with `positiveInteger` for each, the way the block's other nested value (`publicPorts`) is a checker of its own. `positiveInteger` matches what db-p2p's `assertConnectionCount` enforces at node construction (a whole number at or above 1), so an operator hears about a bad value from the config checker, naming the key path, rather than from a node that throws at start.

Mirror the block in the `network` section of `CliConfig` in `config/types.ts`, documented the way the neighbouring `linkRoundTripMs` and `cohortQueryTimeoutMs` are: one paragraph saying what it governs and pointing at `NetworkConfig.connectionCounts` in `@serfab/cadre-core` for the full account, not a copy of it.

### The environment variables

Three variables in `ENV_MAPPINGS`, one per count, each `kind: 'number'`:

- `CADRE_MAX_CONNECTIONS` to `network.connectionCounts.maxConnections`
- `CADRE_INBOUND_CONNECTION_THRESHOLD` to `network.connectionCounts.inboundConnectionThreshold`
- `CADRE_MAX_INCOMING_PENDING_CONNECTIONS` to `network.connectionCounts.maxIncomingPendingConnections`

Three plain numeric variables rather than one JSON blob: an operator setting one count should not have to write JSON, and `config-check`'s `setNestedValue` already writes a dotted path of any depth, creating the intermediate block (confirmed in `packages/config-check/src/env.ts`). A JSON variable in the style of `CADRE_PUBLIC_PORTS` would also lose the per-key validation above, since `parseJsonObject` checks shape only.

Note the precedent this departs from: `network.linkRoundTripMs` and `network.cohortQueryTimeoutMs` have config keys but NO variables, and `packages/cadre-cli/README.md` says so in as many words. The counts get variables because cadre-provider configures its containers only through environment variables, so the third ticket in this chain depends on them existing; say that in the README line rather than leaving the inconsistency unexplained.

## The test

No new test. `config-check`'s field tables and `setNestedValue` are already covered by that package's own suite, the per-key check is `positiveInteger` applied by a table, and the path from a checked block to cadre-core is a spread. All of it is wiring and registration, which the project's rules say not to test. If cadre-cli's config suite already has a table-driven case listing every `network` key or every variable name, add the new entries to it — that is maintaining an existing test, not adding one.

## Docs

- `packages/cadre-cli/README.md` — the key and its three variables in the configuration reference table, and an amendment to the line that currently reads "Three more keys have no variable: `network.unauthorizedRelayReservationCap` …, `network.linkRoundTripMs` … and `network.cohortQueryTimeoutMs` …", which is a count that changes.
- No change to `docs/cadre/node.md` or `docs/network/relay.md` beyond what the first ticket does: those documents own the setting's meaning, and the README owns how to set it. Link, do not restate.

## TODO

- Add the `connectionCounts` block to the `network` field table in `packages/cadre-cli/src/config/schema.ts`, with `positiveInteger` for each of the three counts.
- Mirror it in the `network` block of `CliConfig` in `packages/cadre-cli/src/config/types.ts`, with a doc comment that points at `NetworkConfig.connectionCounts` rather than copying it.
- Add the three `ENV_MAPPINGS` entries in `packages/cadre-cli/src/config/env.ts`.
- Update the configuration reference and the "keys with no variable" line in `packages/cadre-cli/README.md`.
- Confirm by reading that `resolveNodeNetwork` needs no change, and say so in the review handoff rather than leaving the reviewer to check.
- Run `yarn workspace @serfab/cadre-cli test`, `yarn lint` and the repo's type check.
