# cadre-cli HTTP endpoints

The servers a running `cadre start` binds besides libp2p. Ports and binding are in the README under [Ports](README.md#ports).

## Health and status

Served on the health port without a credential.

- `GET /health`, `GET /`: 200 with `{ "status": "healthy" }` while the node runs. 503 with `starting` before that, or `unhealthy` on a node removed from its cadre.
- `GET /ready`: 200 with `{ "ready": true }` while the node runs, else 503.
- `GET /status`: 200 with the status object.

The status object is `HealthStatus` in [`src/server/health.ts`](src/server/health.ts). Under `node`, besides the strand and connection counts, it carries `strandPorts.sharedWsPort`, the one strand port to open, `publicReach` (where the node says it is reachable from outside), the `claim` state (`none`, `awaiting` or `claimed`, with `claimedBy`) and the `invitation`, `ownerGrant` and `removed` records.

## Metrics

`GET /metrics` on the metrics port answers in Prometheus text format: `cadre_node_running`, `cadre_node_uptime_seconds`, and gauges named `cadre_strands_*` (total and by state), `cadre_strand_ports_bound` and `cadre_connections_*` (total, relayed, direct, stuck on a relay, and by transport).

## Seed delivery

`POST /seed` on the health port exists only when `CADRE_SEED_TOKEN` is set. An orchestrator uses it to deliver a seed to a running node.

```bash
curl -X POST http://localhost:8080/seed \
  -H "Authorization: Bearer $CADRE_SEED_TOKEN" -H 'Content-Type: application/json' \
  -d '{"seed":"<encoded seed>"}'
```

It answers 200 with the result of applying the seed, 400 when the seed is malformed or refused, 401 without a matching token, and 413 for a body over 256 KiB. The token decides who may deliver a seed; the seed's signer must still be an owner key the node trusts or has pinned.

## Public reach

`PUT /public-reach` exists only when `CADRE_STARTUP_TOKEN` is set, and only answers a request from this machine; anything else gets a 404. A manager tells the node through it which ports are reachable from outside, and how.

```bash
curl -X PUT http://localhost:8080/public-reach \
  -H "Authorization: Bearer $CADRE_STARTUP_TOKEN" -H 'Content-Type: application/json' \
  -d '{"hosts":["/dns4/home.example.net"],"ports":{"10003":10003,"21000":31000}}'
```

The body replaces the whole value, in `network.publicHosts` and `network.publicPorts`' shapes, and lasts as long as the process; `/status` reports what is in force. The `handlePublicReachRequest` comment in [`src/server/health.ts`](src/server/health.ts) gives each answer.

## Admin channel

`cadre start --admin-port <port>` binds an HTTP server on 127.0.0.1 for the `cadre enroll` commands and cadre-host. Every request carries `Authorization: Bearer <CADRE_STARTUP_TOKEN>`. Answers are `{ "ok": true, "data": … }` or `{ "ok": false, "error": { "code", "message" } }`, with the codes `not_authorized` (401), `bad_request` (400), `confirmation_required` (428), `not_ready` (503: the node is not started, or holds no owner key for a route that signs) and `internal` (500).

The routes, all under `/admin`, are `GET identity`, `GET multiaddrs`, `GET members[/:peerId]`, `DELETE members/:peerId`, `GET authorized-members[/:peerId]`, `POST add-drone`, `GET` and `POST invites`, `DELETE invites/:key`, `GET` and `POST owner-grants`, `DELETE owner-grants/:key`, `GET strands`, `DELETE strands/:id` (a closed strand needs `?confirm=1`) and `PUT invite-addresses`. The `AdminServer` comment in [`src/server/admin-server.ts`](src/server/admin-server.ts) gives each route's purpose, request body and answer.
