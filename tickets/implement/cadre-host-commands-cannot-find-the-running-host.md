description: The cadre-host command-line tool cannot tell where the running host is listening or whether it is running at all, so when the host had to use another port, commands print another program's error page as if it were cadre-host's, and `cadre-host status` says nothing is running while the host is up.
architecture: docs/hosting/cadre-host.md#local-ui-server
files: packages/cadre-host/src/bin/host.ts, packages/cadre-host/src/bin/api-target.ts, packages/cadre-host/src/runtime-record.ts, packages/cadre-host/src/installer/paths.ts, packages/cadre-host/src/server/index.ts, packages/cadre-host/src/server/events/sse-route.ts, packages/cadre-host/src/bin/ui-access.ts, packages/cadre-host/src/index.ts, packages/cadre-host/src/__tests__/cli-nat.smoke.test.ts, packages/cadre-host/README.md, docs/hosting/cadre-host.md, docs/hosting/cadre-host-api.md, docs/contributing/device-testing.md
difficulty: medium
repro: verified
----
# cadre-host's commands cannot find the running host

Reported as gotchoices/sereus#85 (commands reach the wrong service after the port falls back) and gotchoices/sereus#88 (`status` reports only the OS service). Both come from one missing piece — the running host publishes nothing about itself and the CLI has one hard-coded guess at its port — so this is one ticket with two arms.

The reproduction is in `tickets/.logs/cadre-host-cli-port-repro.log`: with a foreign server holding 127.0.0.1:8765, `start` binds 8766, `node list` and `nat status` print nginx's 404 page as `cadre-host returned 404: …` and exit 1, and `status` prints "Service running: no" while the host is up.

## What the code does today

- `join`, `node *` and `nat *` each declare their own `--port`/`--host` pair with the default `String(DEFAULT_PORT)`, where `DEFAULT_PORT` is `Number(process.env.CADRE_HOST_PORT ?? '8765')` read once at module load (`src/bin/host.ts:70`). Eleven commands then each build their own `http://<host>:<port>` prefix. None reads `host.config.json`, so none follows an install made with `--ui-port`.
- `startListening` (`src/server/server.ts`) binds `uiPort` or one of the next nine ports and returns the bound one. `start` prints it and records it nowhere.
- `status` calls `Installer.status()`, which asks only the OS service manager. All three `ServiceHost.status` implementations (`nssm.ts`, `systemd.ts`, `launchd.ts`) begin with `void ctx` — the service name and unit path are fixed — so the service arm needs no data directory and `--data-dir` would change nothing there.
- `ui` prints `http://127.0.0.1:${cfg.uiPort}`, the configured port, not the bound one.
- `callJson` prints any non-OK reply as `cadre-host returned <status>: <body>` without checking that the reply came from cadre-host.

## The shape of the fix

### 1. The running host records where it listens

A new record at `<dataDir>/host.runtime.json`, written by `start` after the bind succeeds and removed on clean shutdown. It describes the running process, not configuration, so it does not go into `host.config.json`.

```ts
export interface HostRuntimeRecord {
	/** The bound management-API port. May differ from host.config.json's uiPort. */
	port: number;
	/** The loopback host the listener bound. Always 127.0.0.1 today. */
	host: string;
	/** The cadre-host process that bound it. */
	pid: number;
	/** That process's cadre-host version. */
	version: string;
	/** When the listener bound, ISO 8601. */
	startedAt: string;
}
```

Write it the way the package's other state files are written — temp file then `renameSync`, as `nat/nat-store.ts` and `orchestrator/state-store.ts` do — with mode 0600 on POSIX, inside the already-0700 data directory.

### 2. One resolver, used by every command that talks to the host

`join`, `node *`, `nat *`, `status` and `ui` accept `--data-dir` (and `CADRE_HOST_DATA_DIR`) as `start` does, and resolve the port in this order:

1. `--port`
2. `CADRE_HOST_PORT`
3. `host.runtime.json`, when it names a process that is still alive
4. `uiPort` from `host.config.json`
5. 8765

Two consequences for the option declarations: `--port` must lose its default value, because with one the resolver cannot tell "the user typed 8765" from "nothing was given"; and `CADRE_HOST_PORT` moves out of the module-load `DEFAULT_PORT` constant into the resolver, leaving 8765 as the only constant.

A record is live when `isPidAlive(record.pid)` and `Date.parse(record.startedAt) >= bootTimeMs()`, both from `src/orchestrator/pid-liveness.ts` — imported by its own path, as the orchestrator imports it, not through `orchestrator/index.js`. A record written before the last boot names a pid the operating system has since handed to someone else.

Resolution must never exit. Unlike `resolveHostPaths` (the `push` group's helper, which exits when `host.config.json` is absent), a missing config, a missing record, malformed JSON in either, and a read that fails with `EACCES`/`EPERM` all fall through to the next source. The permission case is real: on Windows the service runs as LocalSystem (`bug-cadre-host-windows-service-runs-as-another-account`), so a command run by the installing user may be unable to read a file the service wrote. It falls back to the configured port and says which source it used.

### 3. A reply that is not cadre-host's is named as such

One `onSend` hook on the Fastify instance in `createLocalUiServer` sets a response header naming the service and its version — `x-cadre-host: <packageVersion>`. A probe run for this ticket confirms that a single root-level `onSend` hook reaches an `/api/*` 200, the hand-rolled static mount's 404 (`setNotFoundHandler`, `src/server/static.ts`) and the origin guard's 403, on `GET` and `HEAD`, even when registered after the routes. So the hook is the whole mechanism, and the "ask `GET /api/status` before every command" alternative the fix ticket weighed is not needed.

The one response it cannot reach is `GET /api/events`: `sse-route.ts` calls `reply.hijack()` and writes its own head. Add the header to that `writeHead` call too, so the API document can say every response carries it without an exception.

The client checks the header before reading a reply, in `fetchOrExit`/`callJson`. On a reply without it, it prints that the service at that address is not cadre-host, where the data directory's host is listening (or that none is running), and the three ways to point the command at the right place (`--port`, `--data-dir`, `CADRE_HOST_PORT`), then exits 2 — the code already used for "cannot reach cadre-host". The check is presence-only, so an older or newer host still matches; the version in the value is for the message.

This also covers a `--port` typed wrong and a stale record whose port another program now holds.

### 4. `status` reports the host, not only the OS service

It keeps the two service lines and adds what is answering for this data directory. Illustrative, not required wording:

```
Service installed: no (nothing registered — after `install --no-service`, run `cadre-host start` yourself)
Service running:   no
Host:              running at http://127.0.0.1:8766 (pid 12345, cadre-host 2.4.0, up 3m)
Nodes:             2 joined, 1 unclaimed
```

The host line comes from `GET /api/status`, whose `service` block already carries `{ name: 'cadre-host', version, uptimeSeconds }`. The node counts come from `GET /api/hosted-nodes`, whose records carry the statuses a user recognises (`spawning`, `unclaimed`, `joining`, `joined`, `error`). `/api/status`'s own `nodes` array is the orchestrator's process handles, whose `partyId` stays at a placeholder until a claimed node's next respawn, so it is the wrong list for a line that answers "which cadre nodes does this host run".

Requirements on the output rather than its wording:

- With no record and no answer, the host line says the host is not running, and the command still exits 0. `status` is a report, so it does not use the exiting client helpers: a connection that fails is a result, not an error.
- A reply without the marker header says another program holds that address, and names where cadre-host would be expected instead.
- When no OS service is registered, the service lines must not read as "the host is down" — an `install --no-service` deployment is a supported one.
- Two requests per invocation is acceptable here; `status` is on no hot path.

## Where the code goes

- `src/runtime-record.ts` — `readRuntimeRecord`, `writeRuntimeRecord`, `clearRuntimeRecord`, `HostRuntimeRecord`. A single-file module at `src/` root, as `src/package-version.ts` is. Export it from `src/index.ts` alongside the other subsystems.
- `runtimeRecordPath(dataDir)` in `src/installer/paths.ts`, next to `configPath` and `logsDir`, which own the data directory's layout.
- `src/bin/api-target.ts` — the resolver and the message wording, beside the existing `bin/` helpers `nat-output.ts`, `ui-access.ts` and `join-output.ts`. Keep it free of I/O beyond the two file reads: the wording functions return strings and the caller prints and exits, so the unit test below drives pure functions.

Suggested surface:

```ts
export interface ApiTarget {
	host: string;
	port: number;
	/** Which of the five sources gave the port — used in the messages. */
	source: 'flag' | 'env' | 'runtime-record' | 'config' | 'default';
	/** The data directory the record and the config were read from. */
	dataDir: string;
	/** `http://<host>:<port>`, no trailing slash. */
	base: string;
}

/** Add `--port`, `--host` and `--data-dir` to a command. Replaces eleven copies. */
export function withApiTargetOptions(cmd: Command): Command;

/** Never throws, never exits: every unreadable source falls through to the next. */
export function resolveApiTarget(opts: { port?: string; host?: string; dataDir?: string }): ApiTarget;

/** The message for a reply that carries no `x-cadre-host` header. */
export function foreignReplyMessage(target: ApiTarget, found: ApiTarget | null): string;
```

Thread `ApiTarget` through the HTTP helpers instead of the bare `base` string — `callApi(target, path, method, body, describeError)` and so on, with `getJson`/`postJson`/`putJson` and the `join` helpers (`showClaimAndWait`, `followInvitationJoin`, `waitForClaimDetails`, `waitUntilSettled`) taking the target. That is what lets `fetchOrExit` word the foreign-reply message, and it removes the eleven hand-built URL prefixes. Do not reach for a module-scoped "current target" variable instead.

## Tests

Two, one per behaviour, plus one required edit to an existing spec:

- **Required edit, not a new test.** The stub server in `src/__tests__/cli-nat.smoke.test.ts` must send the `x-cadre-host` header, or every case in that spec starts failing as a foreign reply. Its existing "exits non-zero when the host is not reachable" case stays as it is.
- **The #85 reproduction**, as one more case in that same spec: a stub reply with no marker header makes the CLI exit 2 with a message naming the address. That is the reported bug end to end, at the layer where the bug is visible, and the spec's machinery already exists.
- **The resolution order**, a new unit spec over `resolveApiTarget` with a temporary data directory: `--port` wins; `CADRE_HOST_PORT` next; a record naming this process next; a record naming a dead pid skipped; a record written before the last boot skipped; a record that cannot be parsed or read skipped; then `uiPort`; then 8765. Five sources with a liveness gate is logic worth pinning.

Nothing else earns a test: the `onSend` hook and the option helper are wiring, and `status`'s output is printing.

## Edge cases

- **Stale record.** A host killed without a clean shutdown leaves the file. The liveness and boot-time checks discard it; if the pid was reused by a live process, the marker check catches the wrong reply.
- **Two `start`s on one data directory.** The README says not to do this. The second overwrites the record, and the second bind fails or falls back; the record names whichever wrote last. Do not make this worse than it is today — in particular, do not make `start` refuse to run when a record already exists.
- **`--port` or `--host` given explicitly.** The record is not consulted. The marker check still runs.
- **`--host` without `--port`.** The two resolve independently: a given host does not suppress the record's port.
- **`status` on a machine that was never installed.** No config and no record: service lines plus "not running", exit 0.
- **Related open decision.** `decide-cadre-host-management-api-open-to-other-local-accounts` (blocked) proposes an API token file in the same data directory. Shape `resolveApiTarget` so that a token would be a second field it reads from the directory it already resolves, not a second resolver.

## Docs to update

- `docs/hosting/cadre-host.md` → "Binding and origin policy": the "Port in use" item gains that the bound port is recorded and the commands follow it.
- `docs/hosting/cadre-host-api.md`: the marker header that every response carries, under "Who may call it" or "API surface".
- `packages/cadre-host/README.md`: the `--port` paragraph in the "CLI reference" preamble (it currently tells the reader these commands do not read `host.config.json`); the `### ` headings and prose for `status` and `ui`, and the heading flag lists for `join`, `node *` and `nat *` that gain `--data-dir` — `src/bin/__tests__/cli-reference.test.ts` checks heading presence against the commander tree, so a renamed or missing heading fails the suite; the `CADRE_HOST_DATA_DIR` row of the environment-variable table, now read by more commands; and a `<dataDir>/host.runtime.json` row in "Files it writes".
- `docs/contributing/device-testing.md` line 250: "`join` talks to 8765, or `$CADRE_HOST_PORT`, unless given `--port`" is the old behaviour.

## TODO

### Phase 1 — the record

- [ ] Add `runtimeRecordPath(dataDir)` to `src/installer/paths.ts`.
- [ ] Add `src/runtime-record.ts`: `HostRuntimeRecord`, `readRuntimeRecord` (tolerant — missing, malformed and unreadable all answer `null`), `writeRuntimeRecord` (temp file then rename, 0600 on POSIX), `clearRuntimeRecord`. Export from `src/index.ts`.
- [ ] Write the record in `start` right after `server.start()` resolves, and clear it after `server.stop()` in the shutdown path.

### Phase 2 — the resolver

- [ ] Add `src/bin/api-target.ts` with `ApiTarget`, `withApiTargetOptions`, `resolveApiTarget` and the message builders.
- [ ] Replace the eleven `--port`/`--host` declarations with `withApiTargetOptions`, dropping `--port`'s default value, and add `--data-dir` to `join`, `node *`, `nat *`, `status` and `ui`.
- [ ] Fold `CADRE_HOST_PORT` into the resolver; reduce `DEFAULT_PORT` to the plain 8765 fallback.
- [ ] Thread `ApiTarget` through `callApi`, `callJson`, `fetchOrExit`, `getJson`, `postJson`, `putJson` and the `join` helpers, deleting the hand-built URL prefixes.
- [ ] `ui`: print and open the resolved address, and pass the resolved port to `uiAccessLines`.

### Phase 3 — the marker

- [ ] Add the `onSend` hook setting `x-cadre-host` in `createLocalUiServer`, and the same header in `sse-route.ts`'s `reply.raw.writeHead`.
- [ ] Check the header in the client before reading a reply; on a reply without it, print the foreign-reply message and exit 2.

### Phase 4 — `status`

- [ ] Add the host line, the node counts and the reworded service lines; probe without exiting; keep exit 0 whatever the host's state.

### Phase 5 — tests and docs

- [ ] Send the marker header from `cli-nat.smoke.test.ts`'s stub; add the no-marker case asserting exit 2.
- [ ] Add the `resolveApiTarget` precedence spec.
- [ ] Update the four documents listed above.
- [ ] `yarn workspace @serfab/cadre-host build:server` (the smoke tests spawn `dist/bin/host.js`), then `yarn workspace @serfab/cadre-host test`, `yarn workspace @serfab/cadre-host typecheck`, and `yarn lint` at the root for the doc-size and link checks.
