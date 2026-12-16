description: An admin running several Sereus nodes on one machine can now tell them all how many other machines to stay connected to, whether the nodes are started by the self-hosted manager or by a hosting provider, instead of that setting being reachable only from a node's own command line.
prereq: cadre-cli-operators-set-the-connection-counts
architecture: docs/hosting/cadre-host.md#child-configuration
files: packages/cadre-host/src/installer/config.ts, packages/cadre-host/src/installer/index.ts, packages/cadre-host/src/index.ts, packages/cadre-host/src/orchestrator/types.ts, packages/cadre-host/src/orchestrator/host-process-orchestrator.ts, packages/cadre-host/src/bin/host.ts, packages/cadre-host/src/__tests__/orchestrator-extensions.test.ts, packages/cadre-provider/src/config/types.ts, packages/cadre-provider/src/config/schema.ts, packages/cadre-provider/src/index.ts, packages/cadre-provider/src/service/container-env.ts, packages/cadre-provider/src/service/docker-orchestrator.ts, packages/cadre-provider/src/service/__tests__/container-env.test.ts, packages/cadre-provider/example.provider.yaml, docs/hosting/cadre-host.md, docs/hosting/provider.md, packages/cadre-host/README.md, packages/cadre-provider/README.md
difficulty: medium
----

Third and last of three tickets from `fix/cadre-nodes-take-a-host-set-connection-limit` ([gotchoices/sereus#83](https://github.com/gotchoices/sereus/issues/83)). The first added `NetworkConfig.connectionCounts` to cadre-core; the second gave cadre-cli the config key and three `CADRE_*` variables. This one makes the setting reachable by the two programs that start nodes for an operator — cadre-host, which writes each child's config file, and cadre-provider, which configures each container through its environment.

# What landed

Both programs take the setting as **one machine-wide value**, not a per-node or per-tenant one: the counts describe what the machine can carry and every node on it draws on the same capacity, so a second place to state one capacity would be a second place to get it wrong.

## cadre-host

- **The config key.** `connectionCounts` in `host.config.json` (`installer/config.ts`), checked by a hand-written `connectionCountsProblem` in the style of its neighbours: each of the three counts optional and independent, each a whole number of 1 or more, an unknown key refused by name. The keys it may carry are a total map (`CONNECTION_COUNT_KEYS`) over the type of the child key it fills, as `EXTENSION_ENTRY_KEYS` is, so a count Optimystic adds or drops stops compiling here rather than being quietly refused. The function is module-private: unlike its two neighbours it has no caller outside the file (see *The management API was left alone* below).
- **`CURRENT_VERSION` was not bumped, and should not be.** The version is a forward guard against an incompatible *layout*. An optional key is compatible in both directions: an older build reading a file that has it ignores it (`readHostConfig` refuses no unknown top-level key), and this build reading a file without it sees the key absent, which is the documented "unset" default. The precedent is exact — `extensions` was added to this same interface with no bump (`ticket(implement): cadre-host-enables-extension-packages`), while the last bump, to 3, was a layout change.
- **The route to the child, built as a route rather than a one-off.** `HostProcessConfig.hostNetworkResolver` answers a whole `HostNetworkSettings` block — `Pick<CliConfig['network'], 'connectionCounts'>`, the keys of a child's `network` block that the machine's operator owns — and `buildChildConfig` writes whatever it returns as `cfg.network`. `hostNetworkSettings(cfg)` in `installer/config.ts` is the one place a `host.config.json` key is mapped to a child's, and `bin/host.ts` calls it per spawn.
- **Read at every spawn, fail-soft.** `resolveHostNetwork` copies `resolveExtensions` exactly, log-and-continue included, so an edit of `host.config.json` applies at a node's next spawn with no cadre-host restart, and one malformed host config leaves a node on the network defaults instead of taking every hosted node offline.
- **Omitted when nothing is set.** No `network` key is written when the admin stated nothing, and `connectionCounts: {}` in the file counts as nothing — `hostNetworkSettings` drops an empty block. A generated config that names a key it does not need tells its reader something is configured.
- **Written into the file, not the environment.** The choice is visible to an admin reading a child's `cadre.json`, and the `CADRE_*` scrub (`docs/hosting/cadre-host.md` → "Child configuration") needs no new exception.

## cadre-provider

- **The config key** is `docker.connectionCounts` — provider-wide, in the block that already holds what every container on this machine is given (`publicHost`, `defaultResources`). Deliberately *not* part of a provision request: a tenant does not know the machine's capacity. A request-level field can be added later if one is ever wanted.
- **The type is a local mirror,** not an import. cadre-provider has no cadre-core dependency on purpose (`src/config/types.ts` says why for the push credentials; `src/server/invitation-validation.ts` says it again), so `ConnectionCounts` is re-declared beside `PushCredentials` under the same keep-in-sync note. This is the one place the ticket's "reuse the shape the second ticket defines" could not be followed literally — reusing it would have meant a dependency the package is written to avoid.
- **The variables.** `container-env.ts` emits `CADRE_MAX_CONNECTIONS`, `CADRE_INBOUND_CONNECTION_THRESHOLD` and `CADRE_MAX_INCOMING_PENDING_CONNECTIONS` from a total map over the mirror, each omitted when the provider did not state it. `DockerOrchestrator` passes `this.config.connectionCounts` into the spec.
- **The checker** is `positiveInteger`, the same one cadre-cli's validator holds the same three keys to, so a figure the provider accepts is one the container's node accepts.

# The shape chosen, and whether a second setting can follow it

The ticket asked for this explicitly. **cadre-host's route generalizes; cadre-provider's does not need to.**

For cadre-host, the next machine-wide network setting costs three local edits and nothing structural: a key on `HostConfigFile` with its `*Problem` check, the key named in the `Pick` that is `HostNetworkSettings`, and one spread line in `hostNetworkSettings`. `HostProcessConfig`, `HostProcessOrchestrator` and `bin/host.ts` are untouched, because they carry the block rather than the setting. `linkRoundTripMs` would fit that unchanged.

Two things a reader should not over-read in that claim:

- **The mechanism fits; the ownership question is still open.** `linkRoundTripMs` is a declaration about the LINK that every machine of a party should state the same way (`docs/network/deadlines.md`), so whether a host admin owns it at all is exactly the design question the wider class needs answered. This ticket makes that cheap to implement once answered, not answered.
- **The block is deliberately a named list, not the whole `network` block.** The orchestrator sets the reach keys (listen addresses, public hosts, the port map, the strand port) per child from the ports it allocated, and cadre-cli lets a variable beat a file value — so an admin who wrote `listenAddrs` in `host.config.json` would have it silently overridden. The reason is in the `HostNetworkSettings` doc comment, where whoever adds the next key meets it.

For cadre-provider there is no route to build: every setting is one config key plus one line in `CONNECTION_COUNT_ENV`-shaped mapping, and the binding constraint is upstream — a cadre-core network setting can reach a container only once cadre-cli gives it a `CADRE_*` variable, which `linkRoundTripMs` and `cohortQueryTimeoutMs` do not have.

# Use cases to test and validate

**cadre-host, by hand.** Write `"connectionCounts": { "maxConnections": 64 }` into `host.config.json`, add a node, and read `<dataDir>/orchestrator/<id>/cadre.json` — it should carry `"network": { "connectionCounts": { "maxConnections": 64 } }` and nothing else new. Then remove the key and add another node: that child's config should have no `network` key at all. Edit the file between two spawns without restarting cadre-host: the second node takes the new value. Write a bad value (`0`, `"64"`, `maxConnection`) and restart: `cadre-host start` should fail naming the count and the file; every hosted node's spawn also fails soft if the file goes bad while the host runs (the node starts on the defaults and the failure is in the `cadre:host:orchestrator` debug log).

**cadre-provider, by hand.** Set `docker.connectionCounts` and create a container; `docker inspect` should show the three variables, with a count left out appearing nowhere. A bad value should fail `cadre-provider check` naming `docker.connectionCounts.<count>`.

**What was not run, and is the honest gap.** No real node was started with either program. The ticket's `repro: static` confirmation step — spawn a hosted node and read its resolved config — was not performed: there is no Docker here, and the hosted-node path needs a real `cadre-cli` child. What the tests do cover is the file and the environment the two programs produce (a real spawn with a fake CLI for the host, a real `DockerOrchestrator` against a fake dockerode for the provider). That the node then honours `network.connectionCounts` is what the first two tickets established at the cadre-core and cadre-cli layers.

# Tests

Three, all in existing files; no new test file.

- `packages/cadre-host/src/__tests__/orchestrator-extensions.test.ts` → *writes the counts the admin stated, and no network key when the admin stated none*. Pins the decision half of `buildChildConfig`'s new lines: that an unset setting writes nothing. Reads the `cadre.json` of a real spawn.
- Same file → *spawns on the network defaults (and does not fail the spawn) when the resolver throws*. Pins the stated guarantee that one malformed host config does not take every hosted node offline, for the new resolver rather than the extension one.
- `packages/cadre-provider/src/service/__tests__/container-env.test.ts` → *sets a variable for each count stated and none for a count left out*, and *carries `docker.connectionCounts` into the container it creates*. The first is the per-count omission decision; the second exists because the spec field is optional, so a create path that forgot to pass it would compile, type-check and pass every unit test while leaving every container on the defaults.

The file header of `orchestrator-extensions.test.ts` was rewritten to say it now covers both host-wide inputs to a child's `cadre.json`; the file was not renamed.

**No test for the host's validator messages** (its neighbours have none either) and **none for the provider's field table** — `config-validation.test.ts` states that policy in its own header: the tables are compile-checked against the config type and the checkers are one-liners.

# Decisions a reviewer should weigh

- **The management API was left alone.** `PUT /api/settings` refuses `connectionCounts` as an unknown setting, exactly as it refuses `push`; `GET /api/settings` returns it, because it returns the whole file. The admin edits `host.config.json`, which both READMEs and `docs/hosting/cadre-host.md` say. Adding it to the write whitelist would also mean a Settings page field, and neither was asked for. The host UI's hand copy of `HostConfigFile` (`ui/src/lib/state.svelte.ts`) does not name the key — it does not name `extensions` either.
- **No `PROVIDER_*` variable** for `docker.connectionCounts`. The README's list of settings that have no variable was extended to say so.
- **The host's own check is stricter than db-p2p's above 2^53** (`Number.isSafeInteger` against db-p2p's `Number.isInteger`), which is the same divergence ticket 2's review recorded for cadre-cli; the direction that matters holds — nothing accepted here is refused downstream.
- **The counts object reaches the child's config by reference** from the freshly parsed `host.config.json`. A fresh parse per spawn means nothing is shared between children, but it is worth a second look.
- **`ops/docker/libp2p-infra` is untouched**, as the ticket scoped: the dedicated relay container builds its node with libp2p directly and keeps libp2p's larger default.

# Tripwires

None parked. Nothing here is fine now and becomes work on a condition — the one constraint a future editor must not trip (stating a reach key in `host.config.json`) is wrong today, not conditionally, and is stated at the `HostNetworkSettings` definition they would have to edit.

# Docs

`docs/hosting/cadre-host.md` → "Child configuration" (host-wide, in the child's config file, read per spawn) and `docs/hosting/provider.md` → a new "The connection counts a container is given" (the three variables, provider-wide, fixed at create). Both link to `docs/cadre/node.md` → "Network options", which owns what the counts mean, and neither restates it. Both package READMEs gained a configuration-reference row and a short section; `example.provider.yaml` gained the commented block, since its `docker` block names every other key in that block.

# Gates

`yarn workspace @serfab/cadre-host test` (59 files, 502 passed, 7 pre-existing skips), `yarn workspace @serfab/cadre-provider test` (32 files, 248 passed), `yarn lint` and `yarn typecheck` all pass. No pre-existing failure surfaced, so `tickets/.pre-existing-error.md` was not written. The host suite needed `@serfab/cadre-cli` and `@serfab/cadre-provider` rebuilt first — the stale-build guard flagged cadre-cli's dist from the previous ticket in this chain, not from this one.
