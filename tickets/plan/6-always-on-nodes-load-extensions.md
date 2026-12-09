description: Let the person running an always-on Sereus machine add extra packages to it, so a party's home machine can do jobs that do not belong in Sereus itself, such as sending a person a notification, using the party's private extension tables and the strand activity it sees.
prereq: edge-node-extensions, passive-strand-activity-fanout-detector
architecture: docs/cadre/node.md
files: packages/cadre-cli/src/config/ (config schema, `ENV_MAPPINGS` in env.ts), packages/cadre-cli/src/start-node.ts, packages/cadre-host/src/orchestrator/host-process-orchestrator.ts (`buildChildConfig`), packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/control-protocol-guard.ts (per-stream protocol guard), packages/config-check/, packages/cadre-cli/README.md, packages/cadre-host/README.md, docs/cadre/node.md
----
# Always-on nodes load extension packages

The third part of the control database extensions work (2026-12-08). The `extension-database-composition` through `edge-node-extensions` chain gives a party private extension tables. `passive-strand-activity-fanout-detector` gives an always-on node a signal when strand data arrives. This ticket lets a package run on an always-on node and use both.

The first real package will be a notifier, which tells a person through a service they chose (for example ntfy) that something new arrived in an app. The notifier is **out of scope here**. Prove this ticket with a fixture extension in tests.

## What is wanted

- **Loading is the operator's choice.** cadre-cli reads an `extensions` list from its config file, each entry naming a module and its options. It loads each module at start: a dynamic import, which is the project's one sanctioned use of inline `import()`. A module runs with the host's own trust, like any code the operator installs. Config is checked strictly through `@serfab/config-check`.
- **What an extension does for a party is that party's choice.** A loaded extension acts for a party only while the party's control database has a live `Extension` row for it (from `control-extension-row`). Without one it stays idle and says so in the node's status.
- **A narrow host interface.** An extension gets:
  - its extension `Database`;
  - the strand activity signal, with its strand and origin;
  - a way to register control-network protocols under `/sereus/ext/<id>/…`, reachable only by the party's authorized members through the per-stream protocol guard (docs/cadre/control-security.md → "Per-stream protocol guard");
  - a node-local key/value slot that is never replicated;
  - a logger and an abort signal for stop.

  It gets no owner key, no raw `CadreControl` handle and no strand database it was not given.
- **Interface version.** An extension declares the host interface version it was built for, and the node refuses a mismatch with a clear message.
- **Isolation of failure.** An extension that throws on start or later is logged, reported in status and disabled. It never stops the node or delays its control start. Extensions start after the control database is ready and stop before the node stops.
- **cadre-host.** The host's admin enables packages for every hosted node or per node, and `buildChildConfig` passes the list on. Whether a hosted node acts for its party still depends on that party's `Extension` row.
- **cadre-provider** is out of scope. Note it in the docs as a limit: containers would need the package in the image and a `CADRE_EXTENSIONS` variable.

## Open for planning

- Whether the same host interface also serves an extension package bundled into a phone app, so one package could run on both ends. Recommendation: define the interface in cadre-core, with only the loaders in cadre-cli and cadre-host.
- How a package names its extension id and schema, and who installs the `Extension` row. It is owner-signed, so from the person's app, never from the host.

## Edge cases & interactions

- A module that is missing, fails to import, or exports the wrong shape.
- Two entries claiming the same extension id.
- A party's `Extension` row tombstoned while the extension runs: it must stop acting for that party.
- A node that changes party (claim, removal): extensions follow the node's current party only.
- Protocol ids that collide with core `/sereus/` protocols must be impossible by construction.
- Stop while an extension holds an open stream or a pending outbound request.

## Docs

- docs/cadre/extensions.md (created by `cadre-node-extensions`): a section on node-loaded extensions and the host interface.
- The `extensions` key in the cadre-cli README.
- The admin steps in the cadre-host README.
