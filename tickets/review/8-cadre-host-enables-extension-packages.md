description: Review the change that lets the admin of a self-hosted Sereus machine choose which extra packages its managed nodes load — the same set for all of them, or a different set for one.
architecture: docs/hosting/cadre-host.md
files: packages/cadre-host/src/installer/config.ts (`HostConfigFile.extensions`, `extensionSettingsProblem`, `extensionEntryProblem`), packages/cadre-host/src/server/routes/settings.ts (the write whitelist), packages/cadre-host/src/server/routes/hosted-nodes.ts (`PUT /api/hosted-nodes/:id/extensions`, `extensionsPatchOf`), packages/cadre-host/src/hosted/types.ts (`HostedNode.extensions`), packages/cadre-host/src/hosted/hosted-node-service.ts (`setExtensions`, `spawnRequestFor`), packages/cadre-host/src/orchestrator/types.ts (`HostProcessConfig.extensionsResolver`, `HostedSpawnRequest.extensions`), packages/cadre-host/src/orchestrator/host-process-orchestrator.ts (`buildChildConfig`, `resolveExtensions`), packages/cadre-host/src/bin/host.ts (the resolver wiring), packages/cadre-host/src/__tests__/orchestrator-extensions.test.ts (new), packages/cadre-host/src/server/__tests__/settings-route.test.ts, packages/cadre-host/src/server/__tests__/hosted-nodes-route.test.ts, packages/cadre-host/README.md, docs/hosting/cadre-host.md, docs/hosting/cadre-host-api.md, docs/hosting/provider.md, packages/cadre-provider/README.md, .release-notes.pending.md
difficulty: medium
----

# cadre-host enables extension packages for the nodes it runs

Implemented in `ticket(implement): cadre-host-enables-extension-packages`. Third and last of the three tickets that let an operator add packages to an always-on machine: `node-extension-host` built the host interface and the supervisor in cadre-core, `cadre-cli-loads-extensions` made `cadre start` read an `extensions` list from its config file, and this ticket gives a cadre-host admin a place to say that list and carries it into each generated child config.

## What shipped

**The host-wide key.** `HostConfigFile.extensions` is an optional list of the CLI's own `ExtensionConfig` entries (`{ module, options? }`). Schema stays version 3: the key is optional, `isHostConfigShape` rejects no unknown key, and `updateHostConfig`'s spread carries a key an older build did not know. `readHostConfig` validates it with a new `extensionSettingsProblem`, in the style `claimAddressSettingsProblem` set — the same SHAPE pass cadre-cli's config validator makes over the same list (`module` present and not blank, `options` a mapping or `null`, no other key), so a list the host accepts cannot become a child that fails to start with no admin anywhere near it.

**The per-node value.** `HostedNode.extensions` is optional on the record. Present, it replaces the host-wide list for that node; absent, the node takes the host-wide list. `HostedNodeService.setExtensions` sets or clears it (synchronous read-decide-write, like every other record write in that class), emits `changed`, and 404s an unknown id. It rides along in `HostedNodeView` — it is not secret.

**How it reaches the child.** `buildChildConfig` now takes the `HostedSpawnRequest` rather than the base create request, and writes `cfg.extensions` from `req.extensions` when the request has one, else from `HostProcessConfig.extensionsResolver`, and omits the key when the chosen list is empty. The resolver is read fresh at every spawn (so an admin's edit applies at a node's next spawn without a cadre-host restart) and is fail-soft in `resolveExtensions`: a throw is logged and that child spawns with no packages. `spawnRequestFor` carries the record's list; `bin/host.ts` wires the resolver to `readHostConfig(cfgPath).extensions ?? []` beside `pushResolver`.

**Nothing new reaches the child's environment.** The list goes in `cadre.json` only. `orchestrator-env-scrub.test.ts` was not touched and is green.

**The admin surfaces.** `extensions` is in `WRITABLE_TOP_KEYS` of `PUT /api/settings`, validated and replaced whole. `PUT /api/hosted-nodes/:id/extensions` sets or clears one node's list. No new CLI subcommand and no UI work, as specified; the UI entry stays parked in `backlog/feat-cadre-host-ui-extension-packages`, which already names both routes exactly as built.

## Deviations from the implement ticket — please check each

- **The entry type is `ExtensionConfig`, not `CliExtensionConfig`.** The ticket used a name that does not exist; `ExtensionConfig` is what `cadre-cli`'s `config/types.ts` exports and what `CliConfig.extensions` holds. Imported as a type from `@serfab/cadre-cli`, which cadre-host already depends on and already imports `CliConfig` from, for the stated reason: the generated config is typed against the CLI's schema, so a key the CLI stops accepting is a compile error here.
- **The orchestrator tests are a new `orchestrator-extensions.test.ts`, not additions to `orchestrator.test.ts`.** The exact analogue — a config key injected from a per-spawn resolver — already has its own file (`orchestrator-push.test.ts`), as do the claim secret, the environment scrub and the ports; `orchestrator.test.ts` is a 1,148-line general file. The new file is modelled on the push one line for line.
- **One test was added where the ticket said none: `hosted-nodes-route.test.ts`.** The ticket said nothing should test the record field or the per-node route's persistence. But nothing else in the suite proves `spawnRequestFor` carries the record's list into the spawn request — that is a one-line change that would silently do nothing if dropped — and the body contract below is this ticket's own decision. The test drives the real service over the fake orchestrator (the harness already in that file) and checks set, the list arriving on the next spawn request, clear, the two 400s and the 404. Cut it if you judge it glue; the orchestrator test covers the config layer either way.
- **`PUT /api/hosted-nodes/:id/extensions` requires the `extensions` key.** `{ extensions: [...] }` sets, `{ extensions: null }` clears, and `{}` is `400 invalid_request` rather than a silent clear. The ticket named the first two and was silent on the third.
- **An empty per-node list is a meaningful third state.** `{ extensions: [] }` means this node runs no packages, which is how one node is held out of a host-wide set. It follows from "replaces, does not merge" and is documented in the API doc, the record's comment and the README; it was not spelled out in the ticket.
- **Nothing trims or normalizes `module`.** `claimAddresses.addrs` is trimmed at the settings route, so there was a case for doing the same here; I did not, because cadre-cli's own `nonEmptyString` refuses a blank and preserves the value as written, and one rule across the two writers and the hand-edited file beats a kindness at two of the three. A `module` with stray whitespace therefore fails at the child's start, naming the entry and the file. Worth a second opinion.
- **The ticket's "restarting to apply" instruction could not be followed as written.** It said to name "the existing per-node restart path" in the README. There is no such path for an admin: `HostedNodeSupervisor.restart` exists and is used by the reachability layer, but no route and no CLI command expose it; `node reset` writes a fresh record (a new node that must be claimed again); `/api/nodes` is deliberately read-only; and restarting the cadre-host service re-attaches to the surviving children rather than respawning them. So the README says plainly that a change applies at a node's next start and that nothing restarts one node, `docs/hosting/cadre-host.md` carries it as a limit, and the gap is filed as `backlog/feat-cadre-host-restart-a-hosted-node`. **This is the finding in this diff most worth a second pair of eyes** — if there is an admin-facing restart I missed, three documents and a backlog ticket are wrong.
- **A tripwire's condition tripped, so it became a ticket.** The `NOTE:` at the top of `host-process-orchestrator.ts` said to move the child-environment assembly into its own module "when the next capability lands here". Two have now (the shared strand port, and this). The file measured 1,299 lines at the previous commit and 1,325 now (`wc -l`). I did **not** do the split — it is a large mechanical move this ticket did not ask for, and three open backlog tickets each add to the same file. Filed as `backlog/debt-split-the-child-launch-out-of-the-host-orchestrator`, with the scheduling constraint (before or after those three, never between two), and the `NOTE:` now points at it instead of restating a condition that has already fired.

## Known gaps and what is deliberately untested

- **No test covers `extensionSettingsProblem` reading from `host.config.json`.** The validator is exercised through `PUT /api/settings` (five refusals, each naming its entry and key), and `readHostConfig`'s call site is the same two-line pattern `claimAddresses` already uses, which nothing tests either. If you want the file-read arm pinned, it belongs beside the existing config tests, not in the route test.
- **No test asserts the resolver is synchronous, nor that no `await` sneaks into the allocation window.** That rule is a comment in `HostProcessConfig`, enforced only by the type (`() => readonly ExtensionConfig[]`) and by review. Same standing as `publicReach`.
- **Nothing end-to-end starts a real child with a real package.** The orchestrator tests use the fake CLI entrypoint and read the generated `cadre.json`; whether cadre-cli then loads what it finds there is `cadre-cli-loads-extensions`'s own suite and its by-hand verification against compiled output.
- **The host-wide and per-node lists are never checked against each other at write time.** An admin can set a host-wide list naming a package that is not installed and every node fails to start; that is the specified outcome (the list is a loud setting) and the README says the package has to be installed where cadre-host runs.
- **The UI's `HostedNodeView` mirror (`ui/src/lib/state.svelte.ts`) was not given the field.** It is a hand-kept mirror of "the fields the UI shows" and already omits `respawn`, `dockerId` and `nodeClass`; adding a field no component reads would be dead weight, and the UI ticket is parked. Confirm you agree the mirror should stay selective.
- **`yarn check:published` was not run.** It refuses a dirty tree and its own comment puts it near an hour, so it is not agent-runnable. By inspection: no new export, no new package entry point, and `build-targets.test.ts` passes.
- **`cadre-cli`'s `dist` was stale at HEAD** (the stale-build guard refused to run cadre-host's tests) and I rebuilt it with `yarn workspace @serfab/cadre-cli build`. No cadre-cli source was changed by this ticket, and its own suite is green afterwards (26 files, 313 pass, 1 pre-existing platform skip).

## Use cases to exercise

1. **Host-wide list, by hand.** Put `"extensions": [{ "module": "@example/x", "options": { "k": 1 } }]` in `host.config.json`, then `GET /api/settings` (it comes back) and start a node: `<dataDir>/orchestrator/<id>/cadre.json` carries the same list.
2. **Host-wide list, through the API.** `PUT /api/settings` with the same body; the file is rewritten, the response carries the new config, and nothing restarts. A node already running keeps its old list until it next starts.
3. **An edit between two spawns.** Change the list while a node is down; its next spawn carries the new list. This is the promise the per-spawn resolver exists for.
4. **Per-node override.** `PUT /api/hosted-nodes/<id>/extensions` with `{ "extensions": [...] }`; the record carries it, the node's next spawn uses it *instead of* the host-wide list, and `GET /api/hosted-nodes/<id>` shows it.
5. **Per-node opt-out.** The same route with `{ "extensions": [] }`; that node's generated config names no `extensions` key at all while every other node keeps the host-wide list.
6. **Clearing.** `{ "extensions": null }`; the record loses the field and the node is back on the host-wide list.
7. **Reset drops the per-node list.** Set one, then `POST /api/hosted-nodes/<id>/reset`; the new record has no list and takes the host-wide one. Documented, and the thing most likely to surprise someone.
8. **A malformed host-wide list.** Hand-edit a broken entry into `host.config.json`: `GET /api/settings` answers 500 with the read message, and a node spawned meanwhile starts with no packages rather than failing. Both arms are the existing house behaviour.
9. **A package that is not installed.** Name one; the node fails to start and lands `error` with cadre-cli's message, which the UI already surfaces.
10. **Nothing in the environment.** `docker inspect`-equivalent on a child's environment (or the env-scrub test) shows no extension-related variable; the list is only in `cadre.json`.

## Validation

| Check | Result |
|---|---|
| `yarn lint` (includes `yarn check:docs`) | pass, 77 docs OK |
| `yarn typecheck` (every workspace, plus the three coverage gates) | pass |
| `yarn workspace @serfab/cadre-host test` | 57 files, 485 pass, 7 skipped |
| `yarn workspace @serfab/cadre-cli test` (after the forced rebuild of its `dist`) | 26 files, 313 pass, 1 skipped |

The skips are the pre-existing platform-conditional `it.skipIf` cases (`orchestrator.test.ts`, `code.spec.ts`). No pre-existing failure surfaced, so `tickets/.pre-existing-error.md` was not written.

## Tests added

| Test | What it verifies |
|---|---|
| `orchestrator-extensions.test.ts` → "writes the node's own list, falls back to the host-wide one, and omits the key when there is neither" | The branching rule this ticket adds, in one test: a per-node list replaces the host-wide list, a node with none takes the host-wide list, an empty per-node list leaves the key out, and so does an empty host-wide list. The one place a mistake would silently run the wrong packages on a node. |
| `orchestrator-extensions.test.ts` → "re-reads the host-wide list on every spawn" | The "takes effect at the next spawn" promise: an edit between two spawns reaches the second. |
| `orchestrator-extensions.test.ts` → "spawns with no packages when the resolver throws" | The fail-soft arm: one malformed host config must not take every hosted node offline. |
| `settings-route.test.ts` → "PUT extensions persists the list whole, and refuses a malformed one naming the entry" | The write-whitelist entry and the validator's five refusals (not a list, an entry that is not an object, a blank `module`, a non-mapping `options`, an unknown key), each `invalid_setting` and each naming the entry; and that a refused patch leaves the stored list alone. |
| `hosted-nodes-route.test.ts` → "sets, clears and refuses the extension packages of one node, and the list reaches its next spawn" | The per-node route's body contract (`{extensions}` / `{extensions: null}` / missing key / 404) and the seam nothing else covers: the record's list arrives on the next spawn request, and does not once cleared. |

No test was added for the record field on its own, the README, or the settings store; `HostSettingsStore` is not mocked anywhere.
