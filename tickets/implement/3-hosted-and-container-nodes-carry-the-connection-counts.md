description: Nodes started for someone by the self-hosted manager or by a hosting provider still cannot be told how many other machines to stay connected to, so an admin running several of them on one machine has no way to stop them turning each other away.
prereq: cadre-cli-operators-set-the-connection-counts
architecture: docs/hosting/cadre-host.md#child-configuration
files: packages/cadre-host/src/orchestrator/host-process-orchestrator.ts (`buildChildConfig`), packages/cadre-host/src/installer/config.ts (`HostConfigFile` and its validator), packages/cadre-host/src/orchestrator/types.ts (`HostProcessConfig`), packages/cadre-provider/src/service/container-env.ts, packages/cadre-provider/src/config/schema.ts, packages/cadre-provider/src/config/types.ts, packages/cadre-host/src/__tests__/orchestrator-extensions.test.ts (the pattern for asserting what lands in a child's cadre.json), packages/cadre-provider/src/service/__tests__/container-env.test.ts, packages/cadre-host/README.md, packages/cadre-provider/README.md, docs/hosting/cadre-host.md, docs/hosting/provider.md
repro: static
----

# Hosted and container nodes carry the connection counts

Third of three tickets from `fix/cadre-nodes-take-a-host-set-connection-limit` (gotchoices/sereus#83). The first adds `NetworkConfig.connectionCounts` to cadre-core; the second gives cadre-cli the config key and the three environment variables. This one makes the setting reachable by the two programs that start nodes on an operator's behalf, which is the case the reporter's own machines are in — several nodes on one host, all reconnecting together.

## Why neither program can pass it today

- **cadre-host** writes each child's `cadre.json` itself, in `buildChildConfig` (`host-process-orchestrator.ts`). That function sets `controlNetwork`, `nodeClass`, `strandFilter`, and for a `server`-class node `storage` — no `network` keys at all. Everything network-shaped a child gets arrives as a per-child environment variable instead (`CADRE_LISTEN_ADDRS`, `CADRE_PUBLIC_HOSTS`, `CADRE_PUBLIC_PORTS`, `CADRE_STRAND_WS_PORT`), and the host strips every inherited `CADRE_*` variable before spawning, so an admin cannot set one from the shell either ([Child configuration](../../docs/hosting/cadre-host.md#child-configuration)). A hosted node therefore runs at Optimystic's 16 whatever the admin writes.
- **cadre-provider** configures each container only through environment variables assembled in `service/container-env.ts`. Once the second ticket adds `CADRE_MAX_CONNECTIONS` and its two siblings, the provider needs only to emit them — and a place in its own config for the operator to state them.

`repro: static` — read from `host-process-orchestrator.ts`, `container-env.ts` and `installer/config.ts` on master at `a73e16c4`. What would confirm it: spawn a hosted node through cadre-host with `CADRE_MAX_CONNECTIONS` set in the host's own environment and read the child's `cadre.json` and its resolved config — the variable is scrubbed and no `network` block is written. The underlying defect the chain fixes is itself verified; see the first ticket.

## The wider gap this is one instance of

`network.linkRoundTripMs` and `network.cohortQueryTimeoutMs` are in the same position: cadre-cli config keys that no hosted or containered node can be given. So the class is "cadre-core network settings do not reach a node someone else starts for you", and the counts are one instance of it. This ticket does NOT try to solve the class — a general route would be a design question about how much of a node's network configuration a host admin owns — but it should leave a route the next setting can follow rather than a one-off. Say in the handoff which shape was chosen and whether a second setting could use it unchanged.

A neighbouring ticket, `feat-cadre-host-and-provider-nodes-carry-strand-reactivity`, looks similar and is NOT the same problem: there the setting's right owner is the PARTY the node joins, which arrives after the admin has configured the host, so it cannot come from `host.config.json` at all. A connection count is squarely the machine operator's setting — it describes the machine's capacity, not the party's wishes — so it can.

## What to build

### cadre-host

One host-wide setting, not a per-hosted-node one. A connection count describes what the MACHINE can carry, and every child on the machine shares it; a per-node override would be a second place to state one capacity.

- Add an optional `connectionCounts` to `HostConfigFile` in `installer/config.ts`, validated by a hand-written `*Problem` function in the style of `extensionSettingsProblem` and `claimAddressSettingsProblem` beside it (that file validates by hand, not through `config-check`). Each of the three counts optional, each a whole number at or above 1, an unknown key refused. Follow the file's existing `CURRENT_VERSION` discipline — check whether adding an optional key needs a version bump there or not, and say which in the handoff.
- Carry it to the orchestrator the way the extension list is carried: a resolver on `HostProcessConfig` read at every spawn, so an edit of `host.config.json` applies to the next node started without restarting the host, and fail-soft on a throw (one malformed host config must not take every hosted node offline) — `resolveExtensions` in `host-process-orchestrator.ts` is the pattern to copy, including its log-and-continue.
- Write it into the child's `cadre.json` from `buildChildConfig`, as `network: { connectionCounts: … }`, omitted entirely when the admin set nothing — the function's existing rule, stated at its `extensions` line, is that a generated config naming a key it does not need invites a reader to think something is configured. Writing the file rather than passing `CADRE_*` variables keeps the choice visible to an admin who reads the child's config, and does not add to the set of variables the scrub has to make exceptions for.

### cadre-provider

- Emit the three variables from `container-env.ts`, each omitted when unset, following the file's existing pattern of a conditional string in the array (`resources.storageQuotaBytes ? … : ''`).
- Add the setting to cadre-provider's own config (`src/config/schema.ts` and `src/config/types.ts`), which uses `@serfab/config-check` as cadre-cli does, so the shape from the second ticket can be reused rather than re-described. Decide and state whether it is a provider-wide default or part of a provision request; provider-wide matches the cadre-host reasoning above (it is the machine's capacity), and a request-level field can be added later if a tenant ever needs one.

### What is NOT in scope

The dedicated relay container (`ops/docker/libp2p-infra`) builds its node with libp2p directly and keeps libp2p's larger default; it is unaffected and takes no new setting here. The two other settings named under "The wider gap" are not plumbed by this ticket.

## The test

cadre-host's `buildChildConfig` already has coverage of what it writes, and `container-env.ts` has `__tests__/container-env.test.ts` asserting the variables it emits. Extend those existing tests with the new key and the new variables — the "omitted when unset" half is the part worth pinning, because it is a decision rather than a passthrough and a regression there writes a key an admin never set. Add no new test file, and do not test the host config validator's per-field messages beyond whatever shape its neighbours' tests already take.

## Docs

- [Child configuration](../../docs/hosting/cadre-host.md#child-configuration) — that a child's `cadre.json` now carries the host's connection counts when the admin set them, and that it is host-wide rather than per node.
- `docs/hosting/provider.md` — the same for containers, as environment variables.
- `packages/cadre-host/README.md` and `packages/cadre-provider/README.md` — the new config key in each program's configuration reference, and the three variables in cadre-provider's.
- Neither document restates what the counts mean; both link to [Network options](../../docs/cadre/node.md#network-options), which owns that after the first ticket.

## TODO

- Add `connectionCounts` to `HostConfigFile` in `packages/cadre-host/src/installer/config.ts` with a hand-written validator in the style of its neighbours, and settle whether `CURRENT_VERSION` needs a bump.
- Add the resolver to `HostProcessConfig` (`packages/cadre-host/src/orchestrator/types.ts`) and read it fail-soft in `host-process-orchestrator.ts`, copying `resolveExtensions`.
- Write `network.connectionCounts` into the child's config from `buildChildConfig`, omitted when unset.
- Emit `CADRE_MAX_CONNECTIONS`, `CADRE_INBOUND_CONNECTION_THRESHOLD` and `CADRE_MAX_INCOMING_PENDING_CONNECTIONS` from `packages/cadre-provider/src/service/container-env.ts`, each omitted when unset.
- Add the setting to cadre-provider's config schema and types, reusing the shape the second ticket defines.
- Extend the existing cadre-host child-config tests and `packages/cadre-provider/src/service/__tests__/container-env.test.ts`; add no new test file.
- Update `docs/hosting/cadre-host.md`, `docs/hosting/provider.md` and both package READMEs.
- Run `yarn workspace @serfab/cadre-host test`, `yarn workspace @serfab/cadre-provider test`, `yarn lint` and the repo's type check.
- In the review handoff, say which shape was chosen for the host-wide route and whether `linkRoundTripMs` could follow it unchanged.
