description: A node rented from a hosting provider could not be reached for any of its shared workspaces, because its container published only four fixed ports and the workspaces answer on another. Each container now publishes that one extra port and is told the provider's public name.
architecture: docs/hosting/provider.md#what-the-provider-sees
files: packages/cadre-provider/src/service/docker-orchestrator.ts, packages/cadre-provider/src/service/container-env.ts, packages/cadre-provider/src/service/__tests__/container-env.test.ts, packages/cadre-provider/src/service/__tests__/orchestrator-port-leak.test.ts, docs/hosting/provider.md, packages/cadre-provider/README.md
difficulty: medium
----

# A provider-hosted container publishes its strand WebSocket port

Implemented. `yarn lint` and `yarn workspace @serfab/cadre-provider test` (32 files, 244 tests) pass. The provider arm of issue #80's plan; the child-side setting it feeds (`network.strandWsPort`) landed earlier as `strand-nodes-publish-one-shared-websocket-port`.

## What the code now does

**A fifth published port.** `createContainer` takes one more port from the same `PortAllocator` as the four fixed ones and publishes it at its **own number** — host port equal to container port — with no `HostIp`, so it is reachable on every interface. Host port equal to container port is the point: a strand node derives the address it advertises by expanding its declared host against the port it bound itself, so a translated host port would advertise an address that reaches nothing. `ExposedPorts` and `HostConfig.PortBindings` moved into `exposedPortsFor` / `portBindingsFor`, because the fifth key is per-container and so cannot live in a module constant.

**The container is told where it is.** `NodeEnvSpec` gained `strandWsPort` (emitted as `CADRE_STRAND_WS_PORT`) and `declaredHost` (emitted as `CADRE_PUBLIC_HOSTS`, from `hostComponent(docker.publicHost)` — a port-less `/dns4/…` or `/ip4/…` prefix). Naming no port is what makes a strand node inherit it. With no `docker.publicHost` neither the declared host nor the announce addresses are set and nothing changes.

**The port survives a provider restart.** Containers outlive the provider (`unless-stopped`) and Docker is the only record of their ports, so the number is recorded as the container label `sereus.strand-ws-port` and read back by `rehydratePorts`. `removeContainer` gives it back through the same `settlePortRehydration` wait the port-set release goes through, via one `releaseHeldPorts`. The per-container record is now one `HeldPorts` value (`{ fixed, strandWs }`) rather than a bare port map, so there is one source of truth for what a removal owes the allocator.

**A full range does not fail a create.** `allocateStrandWsPort` catches exhaustion, logs it with the range (the allocator's own message names the range) and returns `undefined`: the container is created with four published ports and no `CADRE_STRAND_WS_PORT`, so its strand nodes each bind a WebSocket port of their own inside the container — unreachable from outside, which is where they are today. Refusing to rent a node over a full port range would be worse.

## Two deliberate departures from the implement ticket — look at these first

**1. The binding sweep did not cover the strand port, contrary to the ticket's reasoning.** The ticket's edge-case list says the strand port "is already reserved by that pass" because `rehydratePorts` reserves host ports from `PortBindings`. It was not: `hostPortsOf` reads only the four *fixed* in-container keys (`${CONTAINER_PORTS[key]}/tcp`), and the strand binding's key is the container's own number. Left as specified, a container whose label was missing or unreadable would have had its strand port handed to the next container, which Docker then refuses to create.

So the reserve side of `rehydratePorts` now uses a new `boundHostPortsOf` — every host port a labelled container binds, whatever in-container port it is bound to — instead of `reservePortSet` over the four keys. That is a strict superset of the old behaviour, and it makes the ticket's stated edge case true: an unreadable label costs the port its *release*, never its reservation. `hostPortsOf` stays, for the release bookkeeping. `reservePortSet` now has no caller in this package (it is still exported from `src/index.ts`); `backlog/dead-code-cleanup-and-knip-gate` is where that gets swept if nothing claims it.

**2. The constructor now holds back the image's four fixed in-container ports.** Not asked for. The strand port is bound *inside* the container as well as on the host, so a configured `docker.portRange` covering 8080, 9090, 4001 or 4002 could hand a container a strand port its own node already binds — and `resolveStrandWsPort` deliberately **fails node start** rather than degrading, so that container would never come up. Two lines in the constructor (`markUsed` over `CONTAINER_PORTS`) make that unrepresentable; `markUsed` ignores a port outside the range, so the default 10000–20000 loses nothing. Judge whether this belongs here or should have been a config refusal instead. Known hole, not covered: if a pre-existing container already holds host port 4001 and is later removed, its release un-reserves that number. Both conditions need a `portRange` that covers the image's ports, which is already a misconfiguration.

## Known gap this ticket leaves open (by design of the chain)

With `docker.publicHost` set, the **control** node expands the declared host against the ports it bound inside the container (4001, 4002), which Docker published at other numbers. So each container now also announces `/dns4/<host>/tcp/4001` and `/dns4/<host>/tcp/4002/ws`, which reach nothing. Consequences worth checking during review:

- `claimAddressesFor` (`service/node-code.ts`) keeps any `/ws` address at the public host, so a **node code now carries a dead address beside the live one** and a claiming phone can spend part of its dial budget on it. Claims still succeed; they can be slower.
- `GET /containers/:id/peer` returns what the node reports, dead entries included.

This is what ticket `provider-tells-its-container-which-ports-are-published` (in `tickets/implement/`, sequence 6.4, which names this ticket as a prereq) exists to fix, with `CADRE_PUBLIC_PORTS`. Parked as a `NOTE:` beside the `CADRE_PUBLIC_HOSTS` line in `container-env.ts` and as a "Limits and accepted tradeoffs" bullet in `docs/hosting/provider.md`, both citing that slug. Flagging it because a release cut between these two tickets ships the slower claim.

## Tests

Two existing files gained expectations; no new spec files.

- `__tests__/orchestrator-port-leak.test.ts` → "confines health and metrics to loopback and publishes the strand port at its own number" (was the loopback test; range widened to five ports): the fifth `PortBindings` entry is `[{ HostPort: '10004' }]` for container port 10004 — proving host port equals container port and no `HostIp` — plus the `ExposedPorts` entry, the `sereus.strand-ws-port` label and the matching `CADRE_STRAND_WS_PORT` in `Env`.
- `__tests__/orchestrator-port-leak.test.ts` → new "reserves a surviving container's strand port, named by its label, and frees it on removal": a survivor holding 10000–10004 with the label; the create's own strand port is the next free number (not the survivor's), and removing the survivor frees all five. This is the restart arm — label → reserve → release — which has real branching and no other coverage.
- `__tests__/container-env.test.ts` → new "what a provider-hosted container is told about where it is", two cases: with `publicHost`, `CADRE_STRAND_WS_PORT=<the published port>` and `CADRE_PUBLIC_HOSTS=/dns4/provider.example.com`; without it, the strand port is still named while `CADRE_PUBLIC_HOSTS` and `CADRE_APPEND_ANNOUNCE_ADDRS` are both absent.
- `__tests__/container-env.test.ts` → `captureOrchestratorEnv` became `captureOrchestratorCreate`, returning the `Env` **and** the strand port read back from the label, so the three "buildNodeEnv matches what DockerOrchestrator actually sends" tests compare against a `buildNodeEnv` call carrying the same port without predicting a number from the range.

Not covered by a test, deliberately: exhaustion (one `catch` at the call site), the unreadable-label branch (a log line), and the release-after-rehydration ordering (unchanged code path, already tested).

## Validating by hand

Port range default is 10000–20000, five ports per container.

1. `cadre-provider start -c provider.yaml` with `docker.publicHost` set, then create a container (`POST /containers`).
2. `docker inspect cadre-<containerId>` → five `PortBindings`; four at translated host ports, the fifth with `HostPort` equal to its own container port and no `HostIp`; `Labels` carries `sereus.strand-ws-port` with that number; `Env` carries `CADRE_STRAND_WS_PORT=<that number>` and `CADRE_PUBLIC_HOSTS=/dns4/<publicHost>`.
3. Restart the provider and create a second container: its strand port differs from the first's. `DELETE` the first, create a third: the freed number is reusable.
4. With `docker.publicHost` unset: no `CADRE_PUBLIC_HOSTS`, no `CADRE_APPEND_ANNOUNCE_ADDRS`, the strand port still published and still named in `Env`.
5. A narrow `docker.portRange` (five ports, one container) then a second create: the second gets four published ports, no strand port, and `DEBUG=cadre:provider:docker` logs the exhaustion with the range.

## Things to weigh in review

- Whether departure 2 (reserving the image's fixed ports in the constructor) belongs in this ticket at all, or whether `docker.portRange` should simply refuse to cover 8080/9090/4001/4002 at config check — the refusal would reject a configuration that works today.
- The unreadable-label branch accepts `1..65535` rather than checking against the allocator's own range, which the implement ticket's wording suggested. The allocator's `markUsed`/`release` are no-ops outside its range, so recording an out-of-range number is harmless; threading the range into a module function bought nothing. Say so if you disagree.
- `packages/integration-tests/src/harness/provider-process-orchestrator.ts` calls `buildNodeEnv({ request, ports, appendAnnounceAddrs })` and passes neither new field, so its real-network scenarios are unchanged. Intentional here; ticket 6.4 asks for a closer look at that harness, since in it the "container" ports *are* the host ports.
- Docs: `docs/hosting/provider.md` gained "What a container is told about where it is" under "What the provider sees", and two Limits bullets (full range; the dead control-node addresses) plus an extension of the TLS-proxy bullet. 3,929 words of the 6,000-word gate. `packages/cadre-provider/README.md` records the fifth port, the label, the full-range behaviour, and corrects "four each … 2,500 containers" to "five each … 2,000 containers".
