description: An admin running several Sereus nodes on one machine can now tell them all how many other machines to stay connected to, whether the nodes are started by the self-hosted manager or by a hosting provider, instead of that setting being reachable only from a node's own command line.
architecture: docs/hosting/cadre-host.md#child-configuration
files:
  - packages/cadre-host/src/installer/config.ts (`connectionCounts` key, `CONNECTION_COUNT_KEYS`, `connectionCountsProblem`, `HostNetworkSettings`, `hostNetworkSettings`)
  - packages/cadre-host/src/orchestrator/types.ts (`HostProcessConfig.hostNetworkResolver`), packages/cadre-host/src/orchestrator/host-process-orchestrator.ts (`resolveHostNetwork`, `buildChildConfig`)
  - packages/cadre-host/src/bin/host.ts (the resolver wiring, and one `NOTE:` on the three per-spawn parses)
  - packages/cadre-host/src/installer/index.ts + packages/cadre-host/src/index.ts (the exported surface)
  - packages/cadre-provider/src/config/types.ts (`ConnectionCounts` mirror, `DockerConfig.connectionCounts`), packages/cadre-provider/src/config/schema.ts (its checker table)
  - packages/cadre-provider/src/service/container-env.ts (`CONNECTION_COUNT_ENV`, `connectionCountEnv`), packages/cadre-provider/src/service/docker-orchestrator.ts (one spec field)
  - packages/cadre-host/src/installer/__tests__/config.test.ts, packages/cadre-host/src/__tests__/orchestrator-extensions.test.ts, packages/cadre-provider/src/service/__tests__/container-env.test.ts
  - docs/hosting/cadre-host.md ("Child configuration"), docs/hosting/cadre-host-api.md (the write-whitelist's closing rule), docs/hosting/provider.md ("The connection counts a container is given")
  - packages/cadre-host/README.md, packages/cadre-provider/README.md, packages/cadre-provider/example.provider.yaml
----

# What landed

Third and last of three tickets from `fix/cadre-nodes-take-a-host-set-connection-limit` ([gotchoices/sereus#83](https://github.com/gotchoices/sereus/issues/83)). The first added `NetworkConfig.connectionCounts` to cadre-core; the second gave cadre-cli the config key and three `CADRE_*` variables. This one makes the setting reachable by the two programs that start nodes for an operator.

Both take it as **one machine-wide value**, not a per-node or per-tenant one: the counts describe what the machine can carry and every node on it draws on the same capacity.

**cadre-host.** `connectionCounts` in `host.config.json`, checked by `connectionCountsProblem` in the style of its neighbours (each count optional and independent, each a whole number of 1 or more, an unknown key refused by name, the keys a total map over the child key they fill). The route to the child is a route rather than a one-off: `HostProcessConfig.hostNetworkResolver` answers a whole `HostNetworkSettings` block — the keys of a child's `network` block that the machine's operator owns — `buildChildConfig` writes whatever it returns as `cfg.network`, and `hostNetworkSettings(cfg)` is the one place a `host.config.json` key is mapped to a child's. Read fresh at every spawn and fail-soft, exactly as the extension list is, so an edit applies at a node's next spawn with no cadre-host restart and one malformed host config leaves a node on the network defaults instead of taking every hosted node offline. Nothing is written when the admin stated nothing, and `connectionCounts: {}` counts as nothing. Written into the child's `cadre.json` rather than its environment, so an admin reading that file can see it and the `CADRE_*` scrub needs no new exception. `CURRENT_VERSION` was deliberately not bumped: an optional key is compatible in both directions, as `extensions` was.

**cadre-provider.** `docker.connectionCounts`, provider-wide, in the block that already holds what every container is given. Deliberately not part of a provision request: a tenant does not know the machine's capacity. The type is a local mirror of cadre-core's rather than an import, because the package carries no cadre-core dependency on purpose (the same note the push credentials carry). `container-env.ts` emits `CADRE_MAX_CONNECTIONS`, `CADRE_INBOUND_CONNECTION_THRESHOLD` and `CADRE_MAX_INCOMING_PENDING_CONNECTIONS` from a total map over that mirror, each omitted when the provider did not state it, and `DockerOrchestrator` passes the block into the spec.

For a second machine-wide network setting, cadre-host's route generalizes — a key with its check, the key named in `HostNetworkSettings`, one spread line in `hostNetworkSettings`, and nothing in the orchestrator or `bin/host.ts` — while cadre-provider needs no route: there, each setting is a config key plus a line in the variable map, and the binding constraint is upstream (a cadre-core setting reaches a container only once cadre-cli gives it a variable). `linkRoundTripMs` would fit cadre-host's mechanism unchanged, but *whether a host admin owns it at all* is an open design question (it is a declaration about the link that every machine of a party should state the same way), and this ticket does not answer it.

`ops/docker/libp2p-infra` is untouched, as scoped: the dedicated relay container builds its node with libp2p directly.

# Review findings

## Checked

Read the implement diff (`ticket(implement): hosted-and-container-nodes-carry-the-connection-counts`) before the handoff summary.

**That `cfg.network` has one writer.** `buildChildConfig`'s new `cfg.network = network` would clobber the reach keys if the orchestrator set them there. It does not: listen addresses, public hosts, the port map and the strand port all reach a child as `CADRE_*` variables from `launchChild`, and `cfg.network` has no other assignment. The `HostNetworkSettings` doc comment's reason for being a named list rather than the whole block is therefore accurate, and the constraint it states (an admin writing a reach key into `host.config.json` would be overridden with no word) is stated where the next editor would have to edit.

**That an edit really does apply at the next spawn.** A respawn goes back through `createContainer` → `buildChildConfig`, which rewrites `cadre.json`, so the per-spawn read is not defeated by a cached config. The orchestrator test mutates the resolver's answer between two creates, which is that coverage.

**That nothing on the manager can beat the file.** `scrubbedParentEnv` strips the whole `CADRE_` prefix rather than a list of known keys, so the three variables ticket 2 added cannot leak from the manager's own environment into a child and override the block written for it.

**That no container escapes the counts.** `buildNodeEnv` has exactly one production call site (`DockerOrchestrator.createContainer`); recovery and image upgrade route through the same create. `packages/integration-tests`' `provider-process-orchestrator` builds its own `NodeEnvSpec` and holds no `DockerConfig`, so it is not a mirror that drifted.

**The provider's config path, by running it** against the built `dist`: a stated count lands in `docker.connectionCounts`; `0`, `"64"`, `2.5` and a `maxConnection` typo each fail naming `docker.connectionCounts.<count>` and the file (the typo with a did-you-mean); `connectionCounts:` with nothing under it reads as absent, which is what `example.provider.yaml`'s commented block relies on. `buildNodeEnv` emits a variable for each count stated and none for one left out.

**The management API, against the handoff's claim.** `PUT /api/settings` refuses `connectionCounts` as an unknown setting (`WRITABLE_TOP_KEYS`) and `GET` returns it with the rest of the file, as stated.

**The counts object reaching a child by reference**, which the implementer asked for a second look at: safe. `readHostConfig` parses the file afresh on every spawn and `buildChildConfig` serializes the result immediately, so no two children share an object and nothing mutates one.

**Gates.** `yarn typecheck`, `yarn lint` (ESLint + `yarn check:docs`), `yarn workspace @serfab/cadre-host test` (59 files, 504 passed, 7 pre-existing skips) and `yarn workspace @serfab/cadre-provider test` (32 files, 248 passed) all pass after this pass's edits. No pre-existing failure surfaced.

## Found and fixed in this pass

- **`docs/hosting/cadre-host-api.md` told an admin to restart for this setting.** The write-whitelist section closed with "Every other key, `uiPort` and `dataDir` included, is changed by editing the file **and restarting**" — which is now wrong for `connectionCounts`, and was already loose for `push`: both are read fresh on every hosted-node spawn. An admin following it would restart cadre-host, taking every hosted node offline, to apply a setting that needed no restart. The sentence now separates the keys that need a restart from the two that do not. This is the doc that owns the whitelist and the change should have touched it.
- **The one mapping point was not exported.** `HostNetworkSettings`, `ConnectionCountSettings` and `readHostConfig` are all on the package's public surface, but `hostNetworkSettings` — the function the resolver type exists for — was not, so an embedder wiring their own `HostProcessOrchestrator` could name the return type and not the thing that produces it, and would re-derive the mapping the comment calls "the one place". Exported from `installer/index.ts` and `src/index.ts` beside `readHostConfig`.
- **One cast removed.** `!Number.isSafeInteger(count) || (count as number) < 1` is now `typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1`, which needs no `as`.

## Tests

The handoff declined a test for the host's validator because "its neighbours have none either". That is not so — the `extensions` and `claimAddresses` checkers are covered through `PUT /api/settings` in `server/__tests__/settings-route.test.ts`, and `connectionCounts` is deliberately not writable there. So both halves of the host's config layer had **no** coverage: the checker that is the only thing between a bad file and a node that dies partway through starting, and `hostNetworkSettings`, whose sole caller is `bin/host.ts`. Two tests added to `installer/__tests__/config.test.ts`, the file that owns `readHostConfig`:

- *turns the stated connection counts into a child network block, and nothing into nothing* — the file→child mapping, including the empty-block drop, which only `hostNetworkSettings` decides (the orchestrator's own guard would otherwise write `"network": {}`).
- *refuses a connection count that is not a whole number of 1 or more, naming it and the file* — a table of `0`, `"64"`, `2.5`, an unknown count name and a non-object.

The implementer's three tests were weighed and kept. The provider pair matches the shape the `defaultResources` tests in that file already use. The host's "resolver throws" test is structurally a clone of the extension one, but it pins a stated guarantee on a real branch that nothing else reaches, and the failure it prevents — every hosted node failing to spawn — is severe enough to be worth one fake-CLI spawn. Nothing was cut.

## Tripwire parked

`packages/cadre-host/src/bin/host.ts`, at the resolver wiring: each of the three resolvers parses `host.config.json` on its own, so one spawn reads the file up to three times. Independent reads are what keeps one resolver's failure from costing the others, so this is right today; the `NOTE:` says to read the file once per spawn and share the parse if a fourth resolver joins them or spawns ever become frequent.

## Considered and left alone

- **The default `16` is now restated in four operator-facing places** (`docs/hosting/cadre-host.md`, both package READMEs, `example.provider.yaml`) besides the `docs/cadre/node.md` table that owns it. Kept: every site links to that table for what the counts mean, the number itself is the reason the setting exists at all, and cadre-cli's README set this precedent in the previous ticket of the chain.
- **No UI and no command for either setting.** Out of scope as the handoff says; `backlog/feat-cadre-host-ui-extension-packages` is the same shape of wish for the neighbouring key and is where a page for this one would belong.
- **The provider's hand mirror of `ConnectionCounts`** cannot be compile-checked against cadre-core's, since the package avoids that dependency on purpose. The failure mode is safe (the provider refuses a count it has not mirrored) and the keep-in-sync note is at the declaration.

## Not found

**No major findings, and no tickets filed.** Nothing in the diff is a latent defect, and nothing reached the filing bar: there is no class-level invariant missing here that a type, a property test or a boundary assertion would retire — the two config layers are each already held to a total map over the key they fill, which is the invariant that keeps them from drifting as Optimystic's count set changes.

**Nothing blocked.**

# Use cases still unexercised

No real node was started with either program, which was the implement stage's stated gap and is still the gap: there is no Docker here, and the hosted-node path needs a real `cadre-cli` child. What is covered is the file and the environment the two programs produce — a real spawn with a fake CLI for the host, a real `DockerOrchestrator` against a fake dockerode for the provider, and the provider's real config loader run by hand. That a node then honours `network.connectionCounts` is what the first two tickets established at the cadre-core and cadre-cli layers.
