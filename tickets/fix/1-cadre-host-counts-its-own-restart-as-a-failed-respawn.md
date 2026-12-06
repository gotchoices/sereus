description: The home-server manager restarts a hosted node that keeps crashing at most five times before giving up on it, but it also counts its own restart (a reboot of the machine, say) as one of those five. A few reboots close together would leave someone's always-on node stopped until they click Retry.
files: packages/cadre-host/src/hosted/hosted-node-supervisor.ts (the attempt-cap check before `giveUp`, its NOTE about a host restart, `HOSTED_NODE_RESPAWN_MAX_ATTEMPTS`, `respawn.lastAttemptAt`), docs/hosting/cadre-host.md
repro: static
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75)** (sereus-chat, testing a cadre-host 2.1.0 node through restarts). Reported from reading the code after a reboot test that passed. They did not see a node given up on.

## What happens

`HostedNodeSupervisor` respawns a hosted node that dies, on a doubling backoff, up to `HOSTED_NODE_RESPAWN_MAX_ATTEMPTS` (5). The attempt count is reset only after the node has stayed up for a healthy stretch (10 minutes). When cadre-host itself starts, a node record that is still mid-count is checked against the cap, and the host's own restart is treated as one more respawn. So a machine rebooted a few times within those 10 minutes gives up on its nodes and marks them `error`. They stay stopped until someone clicks Retry in the UI or calls the management API.

The site already carries a tripwire for this:

```
// NOTE: a record at the cap whose last respawn was still up but not yet
// refilled when the host went down is given up on host restart rather than
// tried once more; if that is ever seen, skip this check when the host
// started after `respawn.lastAttemptAt`.
```

The reporter's reboot test is that condition being met in practice. Treat the NOTE's revisit condition as tripped.

## Expected

A host restart is not a failed respawn. When cadre-host starts after a node's last recorded attempt, it starts the node without counting that start against the cap and without giving up. The cap still stops a node that crashes on its own, repeatedly, while the host stays up. Replace the NOTE with a sentence saying why the check is skipped.

A test at the supervisor's own layer, with an injected clock and a record at the cap whose `lastAttemptAt` precedes the host's start, is the reproduction: today it gives up, after the fix it starts the node.

## Also reported, not in scope

After one reboot, one of two hosted nodes came back about 2.5 minutes after cadre-host started, against 1 minute for the other, and the reporter does not know why. If the supervisor's start-up path shows an obvious reason (nodes started in sequence, a backoff carried across the restart), note it in the handoff; otherwise leave it until there is a log.
