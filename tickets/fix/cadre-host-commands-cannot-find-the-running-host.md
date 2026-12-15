description: The cadre-host command-line tool cannot tell where the running host is listening or whether it is running at all, so when the host had to use another port, commands print another program's error page as if it were cadre-host's, and `cadre-host status` says nothing is running while the host is up.
architecture: docs/hosting/cadre-host.md#local-ui-server
files: packages/cadre-host/src/bin/host.ts, packages/cadre-host/src/server/server.ts, packages/cadre-host/src/server/index.ts, packages/cadre-host/src/server/routes/status.ts, packages/cadre-host/src/installer/index.ts, packages/cadre-host/src/installer/paths.ts, packages/cadre-host/src/orchestrator/pid-liveness.ts, packages/cadre-host/README.md, docs/hosting/cadre-host.md, docs/hosting/cadre-host-api.md, docs/contributing/device-testing.md
repro: verified
----
# cadre-host's commands cannot find the running host

Reported as gotchoices/sereus#85 (commands reach the wrong service after the port falls back) and gotchoices/sereus#88 (`status` reports only the OS service). Both come from one missing piece, so this is one ticket with two arms.

## The root cause

The running host publishes nothing about itself. `cadre-host start` binds the management API on `uiPort` or, when that is taken, on one of the next nine ports (`startListening` in `src/server/server.ts`), prints the port once, and records it nowhere. The commands that talk to it have no way to learn it:

- `join`, `node *` and `nat *` take the port from `--port`, else `CADRE_HOST_PORT`, else 8765 (`DEFAULT_PORT` in `src/bin/host.ts`). They do not read `host.config.json`, so they do not even follow an install made with `--ui-port`; the README states this under "CLI reference".
- `status` asks only the OS service manager (`Installer.status` in `src/installer/index.ts`), whose context is always built from the platform's default data directory. It has no `--data-dir` and no `--port`, and never contacts the API.
- `ui` reads `uiPort` from the config, not the port that was bound.
- The HTTP client (`callJson` / `fetchOrExit` in `src/bin/host.ts`) prints any non-OK reply as `cadre-host returned <status>: <body>`, without checking that the reply came from cadre-host.

So the one code site is the CLI's way of finding the host: one resolver used by every command that talks to the running host, fed by a record the host writes when it binds.

## Reproduction (verified)

On Windows, from `master` (`dist` built after the last `cadre-host` source change), with a plain Node HTTP server on `127.0.0.1:8765` answering every request with nginx's 404 page, using `install --non-interactive --no-service --no-upnp --no-browser --data-dir <tmp>` then `start --data-dir <tmp>`. Log: `tickets/.logs/cadre-host-cli-port-repro.log`.

```
cadre-host starting (dataDir=…, uiPort=8765)
(configured port 8765 was in use — bound on 8766 instead)
cadre-host local UI: http://127.0.0.1:8766

$ cadre-host node list            (exit 1)
cadre-host returned 404: <html><head><title>404 Not Found</title>…nginx/1.31.2…

$ cadre-host nat status           (exit 1)
cadre-host returned 404: <html>…nginx/1.31.2…

$ cadre-host status               (exit 0)
Service installed: no
Service running:   no

$ cadre-host node list --port 8766   (exit 0)
Hosted nodes: none. Run `cadre-host join` to start one.
```

The reports' Linux runs show the same output, so the behaviour is not platform-specific.

## Expected behaviour (recommended)

**The running host records where it listens.** After the bind succeeds, `start` writes a small file in the data directory (for example `<dataDir>/host.runtime.json`) with the bound port, the process id, the version and the start time, written privately like the rest of the data directory. A clean shutdown removes it. It is a statement about the running process, not configuration, so it does not go into `host.config.json`.

**Every command that talks to the host resolves the address the same way, in one function.** `join`, `node *`, `nat *`, `status` and `ui` accept `--data-dir` (and `CADRE_HOST_DATA_DIR`, as `start` does) and pick the port in this order: `--port`; `CADRE_HOST_PORT`; the runtime record, when its process is still alive (`isPidAlive` in `src/orchestrator/pid-liveness.ts`); `uiPort` from `host.config.json`; 8765. The eleven copies of the `--port`/`--host` option pair in `host.ts` (`grep -c "option('--port <port>'" src/bin/host.ts`) become one helper.

**A reply that is not cadre-host's is named as such.** The server marks every response it sends as its own (for example a response header carrying the name and version, added by one hook in `createLocalUiServer`). The client checks for it before reading a reply, and on a reply without it prints that the service at that address is not cadre-host, where the data directory's host is listening (or that none is running), and the options to fix it (`--port`, `--data-dir`, `CADRE_HOST_PORT`). It exits 2, the code it already uses for "cannot reach cadre-host". This also covers a `--port` typed wrong and a stale record whose port another program now holds.

**Arm for #88: `status` reports the host, not only the OS service.** It keeps the two service lines and adds whether a host is answering for this data directory: the address, process id, version and uptime from `GET /api/status` (whose body already names the service as `cadre-host`), and the hosted nodes it reports, counted by status, since the command's own description promises "the cadre nodes it manages". With no record and no answer it says the host is not running. When no OS service is registered, the service lines say so in words that do not read as "the host is down".

### Alternatives the report offered, and why not alone

- **`start` refuses to fall back** when the port is taken. Rejected as the fix: `docs/hosting/cadre-host.md` → "Binding and origin policy" specifies the fallback, an OS service whose port is taken would stay down until someone edits the config, and commands would still ignore an install made with `--ui-port`.
- **Only detect the foreign reply.** Kept as one part of the fix, but on its own it tells the user the port is wrong without telling them the right one.
- **Ask `GET /api/status` before every command** instead of checking a marker on each reply. Works, costs a second request per command, and does not cover a reply from a route that runs later in the same command. The marker is the cheaper check; the fix stage may choose the probe if a hook turns out awkward.

## Edge cases & interactions

- **Stale record.** A host killed without a clean shutdown leaves the file. The process check discards it; if the process id was reused by another program, the reply check catches it.
- **Two `start`s on one data directory.** The README says not to do this. The second overwrites the record; the second bind fails or falls back, and the record names the one that wrote last. It should not make this worse than today.
- **`--port` or `--host` given explicitly.** The record is not consulted; the reply check still runs.
- **Who can read the record.** The data directory is private to the account that runs the host. On Windows the service runs as LocalSystem (`bug-cadre-host-windows-service-runs-as-another-account`), so a command run by the installing user may not be able to read a file the service wrote. The command must then fall back to the config port and say why, not fail on a permission error.
- **Related open decision.** `decide-cadre-host-management-api-open-to-other-local-accounts` (blocked) proposes an API token file in the data directory that the CLI reads. If accepted, it uses the same data-directory resolution added here; design the resolver so the token is a second field it reads, not a second resolver.

## Docs to update with the fix

`docs/hosting/cadre-host.md` → "Binding and origin policy" (the "Port in use" item: the bound port is recorded and the commands follow it); `packages/cadre-host/README.md` → "CLI reference" (the `--port` paragraph, `status`, `ui`), the environment-variable table (`CADRE_HOST_DATA_DIR` read by more commands), and "Files it writes" (the runtime record); `docs/hosting/cadre-host-api.md` if the reply marker is a header every route sends; `docs/contributing/device-testing.md` (the paragraph saying `join` talks to 8765 unless given `--port`).
