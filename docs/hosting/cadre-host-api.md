# cadre-host management API

This document is the reference for the HTTP API that `cadre-host start` serves on loopback: the routes with their response shapes and error codes, the Server-Sent Events stream, and the settings a caller may write. The `cadre-host` CLI and the web UI are both clients of it. It is for anyone writing another client or changing a route.

Related: [cadre-host design](cadre-host.md) · [cadre-host package README](../../packages/cadre-host/README.md) · [Provider-hosted nodes](provider.md)

## Who may call it

The listener binds `127.0.0.1` and asks for no credentials. It refuses a request with `403 forbidden_origin` unless the `Host` header, and the `Origin` header when present, name loopback ([Binding and origin policy](cadre-host.md#binding-and-origin-policy)). [No login](cadre-host.md#no-login) gives the reason there is no password.

Every response carries `x-cadre-host: <version>`, including errors, the static mount's 404 and the origin guard's 403. A loopback port is reserved to nobody, so a client that expected cadre-host may reach whatever else holds that port; the header is how a client tells, and `cadre-host`'s own commands refuse a reply without it. Check for the header's presence, not its value: the version is there for a client's message, and a client that matched on it would break against every other release.

## API surface

`/api/hosted-nodes`, `/api/nodes` and `/api/settings` wrap a success as `{ ok: true, data }`. `/api/status`, `/nat/*` and `/update/*` return the bare object. Every error is `{ ok: false, error: { code, message } }`; `src/server/error-handler.ts` maps each code to an HTTP status. A request that declares a JSON content type and sends no body is treated as having no body.

| Method and path | Purpose | Errors |
|---|---|---|
| `GET /api/hosted-nodes` | Every hosted node, without secrets | |
| `POST /api/hosted-nodes` | Start a node waiting to be claimed (no body) or one that redeems `{ invitation }`; 201 | 400 `invalid_request`; 409 `invalid_state` or 404 if removed while starting; 500 `orchestrator_error`, `storage_error` |
| `GET /api/hosted-nodes/:id` | One hosted node | 404 `not_found` |
| `GET /api/hosted-nodes/:id/claim` | `{ payload, peerId, multiaddrs, reachability }` | 404; 409 `invalid_state` unless `unclaimed`; 503 `node_unavailable` |
| `DELETE /api/hosted-nodes/:id` | Remove the node; 204 | 404 |
| `POST /api/hosted-nodes/:id/reset` | Remove the node and start a fresh one; 201 | 404; 500 `orchestrator_error` |
| `POST /api/hosted-nodes/:id/retry` | Start an invitation node again | 404; 409 `invalid_state` unless retryable |
| `PUT /api/hosted-nodes/:id/extensions` | Set this node's extension packages: `{ extensions }`, or `{ extensions: null }` for the host-wide list | 404 `not_found`; 400 `invalid_request` |
| `GET /api/status` | Version, uptime, process handles, NAT status, update state | |
| `GET /api/nodes`, `/api/nodes/:id` | Process handles; one handle with statistics | 404 |
| `GET /api/nodes/:id/logs?lines=N` | End of the node's log (default 200 lines, at most 2000) | 404 |
| `GET`, `PUT /api/settings` | Read `host.config.json`; write the whitelisted keys | 400 `invalid_setting` |
| `GET /api/events` | Server-Sent Events stream | |
| `GET /nat/status`, `POST /nat/test` | The NAT status; `POST` runs the probes first | |
| `GET /nat/providers` | The DDNS providers and their fields | |
| `PUT /nat/ddns` | Set a provider: `{ providerId, hostname, config }` | 400 `invalid_config`, `ddns_provider_unknown`, `ddns_credentials_missing` |
| `PUT /nat/settings` | Change `network`, `upnpEnabled`, `strandRangeForwarded` or `ddns` | 400 `invalid_config` |
| `PUT /nat/nodes/:nodeId/forward` | Record forwards and [TLS fronts](cadre-host-nat.md#ports-reached-through-a-tls-front): `{ tcp?, ws?, wsTls?, strandTls? }` | 404 `unknown_node`; 400 `invalid_config` |
| `GET /update` | The update state, the running version and how it is installed (`install.kind`: `global`, `folder` or `unsupported`) | |
| `POST /update/check` | Look up the latest release now and return the same as `GET /update`; never applies | 502 `check_failed`; 500 `signature_invalid` |
| `POST /update/apply` | Install the latest release the way this host was installed, then restart | 400 `no_update_available`, `min_previous_version`, `unsupported_install`, `not_writable`; 409 `apply_in_progress`; 500 `apply_failed`, `rollback_failed` |
| `GET`, `PUT /update/settings` | Read or change `autoApply` and `manifestUrl` | |

`/api/nodes` is read-only because the supervisor would undo a stop issued outside `/api/hosted-nodes`. A handle's `partyId` stays at the placeholder `unclaimed` until the node's first respawn after its claim; the hosted-node record carries the real party. The claim route answers 503 until the child reports an address.

In the forward route, `tcp` and `ws` are outside port numbers, and `wsTls` and `strandTls` are `name:port` strings, stored lower-cased. `null` clears a value and an absent key leaves it alone. The refusal is `invalid_config` for a port outside 1–65535, for a front that is not a DNS name with a port, and for a `wsTls` that another node already holds; the message names the field or that node. The NAT status reports both fronts per node, as a string or null.

The extensions route **replaces** that node's list rather than merging with the host-wide one, and an empty list means the node runs no packages at all ([Extension packages](cadre-host.md#extension-packages)). It applies at the node's next spawn, not at once. The list belongs to the hosted-node record, so `POST /api/hosted-nodes/:id/reset` — which writes a fresh record — drops it and the new node takes the host-wide list.

## Server-Sent Events

`GET /api/events` sends these events. The UI re-reads the relevant route when one arrives.

| Event | Sent when | Carries |
|---|---|---|
| `node-state-changed` | A child process starts or stops | `nodeId`, `status` |
| `hosted-nodes-changed` | A hosted node was added, claimed, joined by invitation, removed, or otherwise changed | `kind`, `nodeId` |
| `connectivity-changed` | NAT settings or a forward changed, reachability was re-tested, or the NAT status changed by itself | `directReachability` |
| `update-available` | A newer release is seen, or an update was applied | `version` |

The stream sends a comment line every 15 seconds so that proxies do not close an idle connection.

## Write-whitelist for `/api/settings`

`GET /api/settings` returns the whole `host.config.json`. `PUT` accepts only these keys, and any other key is `400 invalid_setting`.

| Key | Effect |
|---|---|
| `upnpEnabled` | Applied to the running `NatService` at once |
| `updates.autoApply` | Applied to the running `UpdateService` |
| `updates.manifestUrl` | Applied to the running `UpdateService`; the environment variable still takes precedence |
| `claimAddresses` | Replaced whole and validated; used by the next claim code |
| `extensions` | Replaced whole and validated; read at each hosted node's next spawn, and nothing is restarted to apply it |

Every other key is changed by editing the file. `uiPort` and `dataDir` take effect at the next cadre-host restart; `push` and `connectionCounts` are read fresh on every hosted-node spawn, so an edit of either applies at a node's next spawn with nothing restarted. The file format is version 3 (`src/installer/config.ts`), and a file of another version is refused on read.

## Limits and accepted tradeoffs

- **The management API is open to every local account,** including the claim route that returns a claim secret. (ticket `decide-cadre-host-management-api-open-to-other-local-accounts`)
