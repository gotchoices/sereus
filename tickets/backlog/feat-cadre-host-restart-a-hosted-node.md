description: Give the admin of a self-hosted Sereus machine a way to restart one of its nodes, so a setting they have just changed takes effect without waiting for a reboot.
architecture: docs/hosting/cadre-host.md
files: packages/cadre-host/src/hosted/hosted-node-supervisor.ts (`restart`, already there and already used by the reachability layer), packages/cadre-host/src/server/routes/hosted-nodes.ts (where the route would go), packages/cadre-host/src/bin/host.ts (the `node` command group), docs/hosting/cadre-host-api.md, packages/cadre-host/README.md
tradeoffs: Nothing is broken without it — the settings in question are rare to change and a reboot or the node's next crash applies them — and a Restart button next to Remove and Reset on a page whose other actions are destructive is an easy thing for an admin to press by mistake.
----

# Restart one hosted node

Two of a hosted node's settings are read as the node is started and never again: the push credentials, and the extension packages `cadre-host-enables-extension-packages` added. Today an admin who changes either has no way to make it take effect.

The ways a node starts again are all wrong for this. Reset writes a fresh record, so the node is a *new* node that its cadre has to claim again. Removing and re-adding is the same thing with more steps. Restarting the cadre-host service re-attaches to the children that are still running rather than respawning them, deliberately — that is what lets a node keep serving its cadre through a service update. So the honest answer in the README is "wait for the machine's next reboot", which is not an answer for someone who has just typed a package name and wants to see whether it works.

## What is wanted

An action that stops one node's child process and starts it again as the same node: same identity key, same ports, same record, same claim. The node's status does not change, and the restart does not count against the respawn budget that decides when the host gives up on a crash-looping node.

The capability already exists in the host and is used: the reachability layer restarts the one child it cannot otherwise tell where it is reachable. What is missing is a way for a person to ask for it — a management-API route beside the existing per-node actions, and a `cadre-host node` subcommand that calls it. A button on a node's page would follow, with the UI work parked in `feat-cadre-host-ui-extension-packages`.

## What it has to get right

- **A restart is not a crash.** It must not spend the record's respawn attempts, or an admin who restarts a node a few times would push it to `error`.
- **One at a time.** Respawns of one node already share a queue; a restart has to join it rather than racing a supervisor pass.
- **Only a node that is expected to be running.** A record in `error` is a node the host gave up on, and Retry or Reset is the action for it.
- **It is a deliberate interruption, and should read as one.** The node is off its cadre for the seconds the child takes to come back, so the CLI and any future button should say so rather than presenting it beside Remove as though they were the same kind of thing.

## Why a person might decline it

See `tradeoffs:` above. There is also a narrower option worth weighing: no restart action at all, and instead a note on each per-spawn setting saying when it will apply. That is what ships today.
