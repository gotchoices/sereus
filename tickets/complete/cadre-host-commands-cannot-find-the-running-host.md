description: The cadre-host command-line tool now finds the running host instead of guessing its port, refuses a reply from any other program on that port, and reports whether the host is up rather than only whether an operating-system service is registered.
architecture: docs/hosting/cadre-host.md#local-ui-server
files: packages/cadre-host/src/runtime-record.ts, packages/cadre-host/src/bin/api-target.ts, packages/cadre-host/src/bin/status-output.ts, packages/cadre-host/src/server/service-marker.ts, packages/cadre-host/src/bin/host.ts, packages/cadre-host/src/installer/paths.ts, packages/cadre-host/src/server/index.ts, packages/cadre-host/src/server/events/sse-route.ts, packages/cadre-host/src/index.ts, packages/cadre-host/src/bin/__tests__/api-target.test.ts, packages/cadre-host/src/__tests__/runtime-record.test.ts, packages/cadre-host/src/__tests__/cli-nat.smoke.test.ts, packages/cadre-host/src/server/__tests__/server.smoke.test.ts, packages/cadre-host/src/server/__tests__/sse-route.test.ts, packages/cadre-host/README.md, docs/hosting/cadre-host.md, docs/hosting/cadre-host-api.md, docs/contributing/device-testing.md
----
# Complete: cadre-host's commands can find the running host

Fixes gotchoices/sereus#85 (commands reached whatever else held the configured port and printed its error page as cadre-host's) and gotchoices/sereus#88 (`status` reported only the operating-system service, so an `install --no-service` deployment read as "nothing is running"). Built in `ticket(implement): cadre-host-commands-cannot-find-the-running-host`, reviewed and amended here.

## What shipped

**The running host publishes where it listens.** `src/runtime-record.ts` reads, writes, clears and liveness-checks `<dataDir>/host.runtime.json` — the bound port, loopback host, pid, version and start time. `cadre-host start` writes it once the listener has bound and removes it on a clean shutdown. The record is a hint, not state the host depends on: every read falls back to the next source, and a host that cannot write it says so and serves anyway.

**One resolver for every command that talks to the host.** `src/bin/api-target.ts` resolves `--port`, then `CADRE_HOST_PORT`, then a runtime record whose pid is alive and whose start time is after the last boot, then `uiPort` from `host.config.json`, then 8765 — and reports which source it used. `withApiTargetOptions` replaced eleven hand-written `--port`/`--host` pairs and added `--data-dir` to `join`, `node *`, `nat *`, `status` and `ui`; `--port` lost its default value, because a default makes "the user typed 8765" indistinguishable from "nothing was given". `ApiTarget` is threaded through every HTTP helper, so no command builds a URL prefix.

**A reply that is not cadre-host's is named as such.** One instance-wide `onSend` hook sets `x-cadre-host: <version>` on every reply, and the SSE route sets it in its own `writeHead` because a hijacked reply never reaches the hook. The client checks for the header's presence before any caller reads a body; without it it prints what the address actually is, where the data directory's host is listening, and the three ways to redirect the command, then exits 2.

**`status` reports the host, not only the service.** The two service lines are reworded so `install --no-service` does not read as "the host is down", and a `Host:` line and a `Nodes:` line say what is actually answering. It exits 0 whatever the host's state.

Measured end to end during review, with a foreign server on the configured port and the host bound on the next one: `node list`, `nat status`, `status` and `ui` all reached the host with no `--port`; `nat status --port <foreign>` exited 2 naming the real address; `status --port <foreign>` exited 0 and said another program answers there.

## Review findings

The implement diff was read in full before the handoff summary, and the behaviour exercised against a real host rather than only read.

### Fixed in this pass

- **A data directory whose record could not be written took the whole host down.** `writeRuntimeRecord` sat inside `start`'s `try`, so a failure reached the outer `catch` and exited 1 *after* the listener had bound. Reproduced with a directory in `host.runtime.json`'s place: `start failed: EPERM … rename`, and nothing answered on the port. The realistic path is a user running `cadre-host start` beside the Windows service, where the record belongs to LocalSystem and cannot be replaced — the README documents that people do this. The write is now wrapped: it reports the failure, says where commands will look instead, and keeps serving. Re-verified after the fix: HTTP 200 with the marker on the bound port.
- **A failed write left `host.runtime.json.tmp` behind.** Seen on disk in the reproduction above. `writeRuntimeRecord` now removes the temp file before rethrowing, so a failure leaves nothing the next `start` has to recognise.
- **A stopping host deleted a still-running host's record.** Two `start`s on one data directory is documented (if discouraged); the second overwrites the record with its own, and the first's clean shutdown then removed it, leaving the commands with no record for a host that was still listening. `clearRuntimeRecord(dataDir, pid)` now removes the record only while it still names the caller.
- **`status` printed a false reason.** When a marked host refused `GET /api/status`, `probeHost` returned early and the `Nodes:` line said "the host did not answer `GET /api/hosted-nodes`" — a route it had never asked. The nodes route is now asked in that case too, which is both honest and better information: a host that fails one route may answer the other. Exercised against a stub that 500s on `/api/status` and serves `/api/hosted-nodes`; it now prints the real counts beside `GET /api/status returned 500`. This is the path the handoff flagged as designed but never run.
- **A duplicated port parser.** `parseApiPort` was byte-identical to the `parsePortArg` already in `host.ts`. One exported `parsePortOption` now serves `--port` and `nat forward`'s `--tcp`/`--ws`.

### Tests

The implementer's two were kept: the resolution-order spec pins five sources and a two-part liveness gate, which is the logic this ticket added, and the `cli-nat.smoke.test.ts` case is the reported bug end to end. Nothing was cut. Added, each for something the review found unverified:

- **The marker contract.** `docs/hosting/cadre-host-api.md` promises the header on *every* response — routes, the hand-rolled static mount's 404, the origin guard's 403 — and that promise rested on a manual probe alone. One case in `server/__tests__/server.smoke.test.ts` covers five route kinds, `HEAD`, and the 403; one assertion in the existing SSE spec covers the second site, which is where the header would silently drift. Both were confirmed to fail when the thing they pin is removed.
- **`clearRuntimeRecord`'s pid gate** — `src/__tests__/runtime-record.test.ts`, for the defect above. It is a public export whose whole contract is "only removes your own record", and one read is all that enforces it.

### Checked and left alone

- Resolution order, liveness gate, foreign-reply wording, `status`'s lines and all four documents match the ticket; the docs were read against the code rather than taken on trust.
- **`status` returning rather than `process.exit(0)`.** The handoff left two questions here. Both are answered no: the other API commands should not drop their `process.exit(0)` (`join` makes five requests spaced by `sleep` and exits 0), and this does not deserve a `debt-` ticket, because there is no reachable defect — the `NOTE:` at the site is the right record for a platform bug nothing in the CLI can fix. The related worry that an unconsumed response body would hold the process open was measured and is not real: an unread 5 MB body from a separate server process still let the client exit in 55 ms.
- **`resolveApiTarget` taking `port?: number` rather than the ticket's `port?: string`.** The commander parser is the better split — a string parameter would have forced the resolver to exit or to swallow a typo.
- **`host.ts` at 1,253 lines** (1,212 before). The file's own `NOTE:` already records the split to make when a command group grows; `status`'s probing and printing correctly went to a new `bin/status-output.ts` rather than into it.
- **"no other address is recorded" when a dead record sits in the directory.** The handoff called this thin; it is accurate as written, because only a live record is an address.

### Parked as a tripwire, not a ticket

`isRuntimeRecordLive`'s boot-time gate uses `Date.now() - os.uptime() * 1000`, which is approximate: `os.uptime()` truncates to whole seconds, and a clock correction after boot moves the figure. A record written within about a second of boot, or before a forward clock step, can be judged stale. The cost is falling back to the configured port — where these commands looked before the record existed — never a wrong port, so it is conditional, not a defect. A `NOTE:` at the site says what to do (store `os.uptime()` in the record and compare that) if a host that binds that early is ever seen ignoring its own record.

### Tickets filed

None. Everything found was either fixed here or is genuinely conditional; nothing rose to a class-level invariant or an unserved current-release anchor.

### Handoff correction

The handoff's "Known gaps" entry saying nothing was done "to make `start` refuse a data directory that already has one, as the ticket asked" has it backwards. The implement ticket's Edge cases said the opposite — "do not make `start` refuse to run when a record already exists". Not doing it was correct.

## Gates

- `yarn workspace @serfab/cadre-host build` — clean (full build, not just `build:server`; the integration suite's stale-build guard needs the UI bundle too).
- `yarn workspace @serfab/cadre-host typecheck` — clean.
- `yarn workspace @serfab/cadre-host test` — 59 files, 500 passed, 7 skipped.
- `yarn lint` at the root — clean, `check-docs: 77 Markdown file(s) OK`.
- `@serfab/integration-tests`: `cadre-host-origin-guard`, `cadre-host-sse-events`, `cadre-host-bootstrap` — 10 passed. The rest of the integration suite was not run (wall-clock), as in implement.

No pre-existing failures surfaced; `tickets/.pre-existing-error.md` was not written.

## Known limits

- **On Windows a host that is not stopped from its own console leaves its record behind.** `child.kill('SIGINT')` terminates rather than signalling, so the clean-shutdown path never runs. The liveness gate is what catches it, and it was observed working.
- **A `CADRE_HOST_PORT` that does not name a port is ignored, not reported.** Resolution must not exit and has nowhere to print; a `NOTE:` at the site says to carry the rejected value on `ApiTarget` if a silently-ignored typo is ever seen in practice.
- **The runtime record is a hint.** A host that cannot write it serves anyway, and the commands fall back to `uiPort`; recorded under "Limits and accepted tradeoffs" in `docs/hosting/cadre-host.md`.
