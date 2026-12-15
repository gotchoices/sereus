description: The cadre-host command-line tool now finds the running host instead of guessing its port, refuses a reply from any other program on that port, and reports whether the host is up rather than only whether an operating-system service is registered.
architecture: docs/hosting/cadre-host.md#local-ui-server
files: packages/cadre-host/src/runtime-record.ts, packages/cadre-host/src/bin/api-target.ts, packages/cadre-host/src/bin/status-output.ts, packages/cadre-host/src/server/service-marker.ts, packages/cadre-host/src/bin/host.ts, packages/cadre-host/src/installer/paths.ts, packages/cadre-host/src/server/index.ts, packages/cadre-host/src/server/events/sse-route.ts, packages/cadre-host/src/index.ts, packages/cadre-host/src/bin/__tests__/api-target.test.ts, packages/cadre-host/src/__tests__/cli-nat.smoke.test.ts, packages/cadre-host/README.md, docs/hosting/cadre-host.md, docs/hosting/cadre-host-api.md, docs/contributing/device-testing.md
difficulty: medium
----
# Review: cadre-host's commands can now find the running host

Implements `implement/cadre-host-commands-cannot-find-the-running-host` (reported as gotchoices/sereus#85 and #88). Both arms are fixed and verified end to end; the deviations from the ticket and the one new defect found along the way are listed under *Judgement calls* and *Known gaps*.

## What changed

**The running host publishes where it listens.** `src/runtime-record.ts` is a new single-file module at `src/` root (`HostRuntimeRecord`, `readRuntimeRecord`, `writeRuntimeRecord`, `clearRuntimeRecord`, `isRuntimeRecordLive`), exported from `src/index.ts`; `runtimeRecordPath(dataDir)` joins `configPath`/`logsDir` in `src/installer/paths.ts`. `cadre-host start` writes `<dataDir>/host.runtime.json` right after the bind resolves and removes it after the listener closes. Every read is tolerant — absent, malformed, wrong-shaped and unreadable all answer `null`.

**One resolver for every command that talks to the host.** `src/bin/api-target.ts` holds `ApiTarget`, `withApiTargetOptions`, `resolveApiTarget`, `liveHostTarget`, `liveRecord`, `resolveDataDir`, `foreignReplyMessage` and `describeSource`. The port comes from `--port`, then `CADRE_HOST_PORT`, then a runtime record whose pid is alive and whose `startedAt` is after the last boot, then `uiPort`, then 8765. `withApiTargetOptions` replaced eleven hand-written `--port`/`--host` pairs and added `--data-dir` to `join`, `node *`, `nat *`, `status` and `ui`; `--port` lost its default value (a default makes "the user typed 8765" indistinguishable from "nothing was given") and `ApiTarget` is threaded through `callApi`, `callJson`, `fetchOrExit`, `getJson`, `postJson`, `putJson` and the four `join` helpers, so no command builds a URL prefix any more.

**A reply that is not cadre-host's is named as such.** `src/server/service-marker.ts` registers one instance-wide `onSend` hook setting `x-cadre-host: <version>`, and `events/sse-route.ts` sets the same header in its `reply.raw.writeHead` because a hijacked reply never reaches the hook. `fetchOrExit` checks for the header's presence before any caller reads a body; without it the client prints what the address actually is, where the data directory's host is listening, and the three ways to redirect the command, then exits 2.

**`status` reports the host, not only the service.** `src/bin/status-output.ts` holds `probeHost` (the one client here that never exits) and the line builders. The command keeps the two service lines, reworded so `install --no-service` does not read as "the host is down", and adds a `Host:` line and a `Nodes:` line.

## How to exercise it

Everything below was run; the figures are measured, not predicted.

### The two reported bugs, end to end

A scratch script put a foreign HTTP server (404, no marker header) on a free port, installed with `--ui-port` that port, started the host — which bound the next one — and ran the commands with no `--port`:

```
(configured port 61204 was in use — bound on 61205 instead)
[record] { "port": 61205, "host": "127.0.0.1", "pid": 13032, "version": "2.4.0", "startedAt": "..." }

$ cadre-host node list   (exit 0)      ← was: `cadre-host returned 404: <nginx 404 page>`, exit 1
$ cadre-host nat status  (exit 0)      ← same
$ cadre-host status      (exit 0)
Service installed: no (nothing registered — after `install --no-service`, run `cadre-host start` yourself)
Service running:   no
Host:              running at http://127.0.0.1:61205 (pid 13032, cadre-host 2.4.0, up 32s)
Nodes:             none (run `cadre-host join` to start one)
```

Pointed at the foreign server on purpose, `nat status --port 61204` exits 2 with "The service at http://127.0.0.1:61204 is not cadre-host (its reply carried no x-cadre-host header)" plus the host's real address, and `status --port 61204` exits 0 with "another program answers at …" and the same address. With the host killed, a command falls through to `uiPort` — which the foreign server holds — and says so, proving the stale record is ignored.

Worth re-running by hand, since no test covers the whole path: the same sequence against a host started with no port collision, and `cadre-host join` on a real install (the claim poll is the one multi-request flow).

### The marker on every kind of reply

A second script started a real host and read the headers of eight replies. All eight carry `x-cadre-host: 2.4.0`: `GET` and `HEAD /api/status` (200), `GET /nope` (the static mount), `GET /api/nope` (404), `GET /` , `GET /api/status` with a foreign `Host` (the origin guard's 403), `DELETE /api/hosted-nodes/nope` (404 envelope), and `GET /api/events` (the hijacked SSE head). **This is the claim with no automated test behind it** — judge whether the SSE path in particular earns one, since it is a second place the header is set and nothing fails if it drifts.

### Automated tests

| Test | What it pins |
|---|---|
| `src/bin/__tests__/api-target.test.ts` (new, 11 cases) | The five sources' order, and the four ways a record is skipped: a dead pid, a `startedAt` before the last boot, unparseable JSON, and a read that fails (a directory in the file's place, standing in for the `EACCES` a LocalSystem-owned file gives). Plus `--host` not suppressing the record's port. |
| `src/__tests__/cli-nat.smoke.test.ts` (one new case) | gotchoices/sereus#85 end to end: a stub reply with no marker header makes the CLI exit 2 and name the address, and no longer reports the foreign body as `cadre-host returned 404`. |
| `src/__tests__/cli-nat.smoke.test.ts` (required edit) | Its stub now sends the header; without that every case in the file fails as a foreign reply. |

No test for the `onSend` hook, `withApiTargetOptions`, or `status`'s printing — wiring and output, per the ticket.

### Gates run

- `yarn workspace @serfab/cadre-host build:server` — clean.
- `yarn workspace @serfab/cadre-host test` — 58 files, 498 passed, 7 skipped.
- `yarn workspace @serfab/cadre-host typecheck` — clean.
- `yarn lint` at the root — clean, `check-docs: 77 Markdown file(s) OK`.
- `@serfab/integration-tests`: `cadre-host-origin-guard`, `cadre-host-sse-events` and `cadre-host-bootstrap` — 10 passed. These three touch the hook's paths; the rest of the integration suite was not run (wall-clock).

No pre-existing failures surfaced; `tickets/.pre-existing-error.md` was not written.

## Judgement calls to check

- **`resolveApiTarget` takes `port?: number`, not the ticket's suggested `port?: string`.** `--port` is parsed by a commander parser (`InvalidArgumentError`, as `nat forward`'s `--tcp` already does), so a typo is commander's own error and the resolver stays non-exiting and non-throwing as required. A string parameter would have forced the resolver either to exit or to silently ignore a bad port.
- **`isRuntimeRecordLive` is a fifth export of `runtime-record.ts`**, beyond the four the ticket names. Liveness is a property of the record, and both the resolver and `status` need it; putting it beside the type keeps `pid-liveness` imported in one place.
- **`status`'s probing and printing live in a new `src/bin/status-output.ts`**, mirroring `nat-output.ts` and `join-output.ts`, rather than in `host.ts` — whose own header comment asks for exactly that split. Net effect on `host.ts`: roughly unchanged in length despite five commands gaining options.
- **`cadre-host ui` still exits 1 with "run `cadre-host install` first" — now when the resolved source is `default`**, i.e. neither a live record nor a readable config said where the UI is. Opening a browser at 8765 on a never-installed machine would be a guess presented as an answer.
- **`--data-dir` is in each command's README heading *and* in the group preamble** beside `--port` and `--host`. The ticket asked for the headings; the preamble is where the other two already live, so both say it.
- **An unusable `CADRE_HOST_PORT` is ignored, not reported.** Resolution must not exit and has nowhere to print. There is a `NOTE:` at the site saying what to do if a silently-ignored typo is ever observed (carry the rejected value on `ApiTarget`).

## Known gaps

- **`status` returns instead of calling `process.exit(0)`, unlike every command around it.** This is not style: on Node 24.2.0 for Windows a `process.exit()` that follows two or three back-to-back `fetch` calls to one origin races the HTTP client's socket teardown and aborts with `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` (exit `0xC0000409`) — *after* printing correct output, so the command looks right and fails anyway. It is reproducible in five lines of plain Node with no cadre-host involved: three sequential fetches to a loopback server, then `process.exit(0)` (5 of 5 runs aborted; with the loop left to drain, 5 of 5 exited 0 in about 175 ms each, so the idle sockets hold nothing open). A `NOTE:` at the site records this. **Two things for the reviewer:** whether the other API commands should drop their `process.exit(0)` too — measured, `cadre-host join --no-qr --no-wait` makes five requests across three runs and exits 0 every time, because its polls are spaced by `sleep`, so there is no reachable defect there today — and whether this deserves a `debt-` ticket to make the whole CLI drain rather than force-exit after HTTP work.
- **On Windows a host that is not stopped from its own console leaves the record behind.** `child.kill('SIGINT')` terminates rather than signalling, so the clean-shutdown path never runs; confirmed in the end-to-end script. The liveness gate covers it (the following commands correctly ignored the stale record), and nothing was done to make `start` refuse a data directory that already has one, as the ticket asked.
- **`status`'s "no other address is recorded" wording is thin when a stale record exists.** After a hard kill, `status` says "no other address is recorded for \<dir\>" — true in the sense that no *live* record does, while a dead one is sitting in the directory. Correct, but a reader holding the file open may find it confusing.
- **A marked host that refuses `GET /api/status` reports as `running` with the status code as its detail**, and node counts as "unknown" when `/api/hosted-nodes` cannot be read. Neither case was exercised against a real host, only designed for.
- **The whole integration suite was not run.** Only the three cadre-host scenarios that touch the server hooks.
