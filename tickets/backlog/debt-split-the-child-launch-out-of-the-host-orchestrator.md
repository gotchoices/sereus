description: One file in the self-hosted machine manager now holds two unrelated jobs and keeps growing with every feature; split the part that assembles a node's configuration and environment into its own file.
architecture: docs/hosting/cadre-host.md#child-configuration
files: packages/cadre-host/src/orchestrator/host-process-orchestrator.ts (`scrubbedParentEnv`, `joinEnv`, `childListenAddrs`, `childPortBindings`, `buildChildConfig`, `resolveExtensions`, and `launchChild`'s environment block), packages/cadre-host/src/__tests__/orchestrator-env-scrub.test.ts, packages/cadre-host/src/__tests__/orchestrator-push.test.ts, packages/cadre-host/src/__tests__/orchestrator-extensions.test.ts
tradeoffs: Nothing is wrong with the code — it is one file doing two jobs, not a defect — and a move of this size invalidates nobody's bookmark but does make every open ticket that touches the file conflict with it, so the order matters more than the work.
----

# Split the child-launch assembly out of the host orchestrator

`packages/cadre-host/src/orchestrator/host-process-orchestrator.ts` holds two jobs that share nothing: the bookkeeping of which node processes exist and which ports they hold, and the assembly of what one child is started with — its config file, its environment, its listen addresses. The second has no reference to a handle or an allocator.

A `NOTE:` at the top of the file has said since the port work that the assembly should move "when the next capability lands here". It has now landed twice: the shared strand port, and the extension packages (`cadre-host-enables-extension-packages`). The file measured 1,299 lines at the commit before that ticket and 1,325 after (`wc -l packages/cadre-host/src/orchestrator/host-process-orchestrator.ts`).

## Why now rather than later

Three open tickets each add to this same file, and each would add to the half that should have moved:

- `feat-cadre-host-and-provider-nodes-carry-strand-reactivity` — another key in the generated config.
- `feat-cadre-host-children-reserve-on-a-relay` — another key in the generated config.
- `feat-cadre-host-hosted-node-strand-view` — reads what a child reports.

Doing the split first means each of those is a small change to a small file. Doing it after means three more rounds of the same growth and a bigger move at the end. Doing it *between* two of them means a conflict, so whoever schedules this should put it either before all three or after all three.

## What should come out

One module holding what a child is started with, taking its inputs as arguments rather than reading instance state:

- `scrubbedParentEnv` — the manager's environment with every `CADRE_*` key removed, and the reason that rule is a prefix rather than a list.
- `joinEnv` — the claim secret or the invitation, the only two credentials that reach a child through its environment.
- `childListenAddrs` and `childPortBindings` — the addresses a child binds and the probe set derived from them.
- `buildChildConfig` and the extension resolver beside it — everything written into the child's `cadre.json`: party, node class, strand filter, storage, push credentials, extension packages.
- The environment block `launchChild` assembles, which is the last caller of the four above.

What stays: the handle map, the two port allocators, the persisted state, the PID-liveness rules, the log plumbing, and `launchChild` itself (it spawns a process and stores a handle, which is handle work).

The three test files that cover the moved code — the environment scrub, the push injection and the extension packages — all drive it through `createContainer` and read the child's `cadre.json` from disk. They should keep doing that: they are testing what a child is started with, not which function assembled it, and rewriting them to call the new module directly would be a worse test at a lower layer.

## What this is not

Not a behaviour change. Not a rename of anything a config file, an API response or a document names. If the diff changes what any child is started with, something went wrong.
