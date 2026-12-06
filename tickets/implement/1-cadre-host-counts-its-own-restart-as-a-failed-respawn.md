description: The home-server manager gives up on a hosted node when the machine reboots a few times in quick succession, leaving someone's always-on node stopped until they click Retry. Make the manager's own restart not count against the node's restart budget.
architecture: docs/hosting/cadre-host.md#respawn-keeping-a-hosted-node-up
files: packages/cadre-host/src/hosted/hosted-node-supervisor.ts, packages/cadre-host/src/hosted/__tests__/hosted-node-supervisor.test.ts, docs/hosting/cadre-host.md
repro: verified
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75)**, reported against a cadre-host 2.1.0 node under repeated restarts. The tripwire `NOTE:` already at the site has had its revisit condition met; it is this ticket's starting point and the fix replaces it.

## What is wrong

`HostedNodeSupervisor` respawns a hosted node that dies, on a doubling backoff, up to `HOSTED_NODE_RESPAWN_MAX_ATTEMPTS` (5) consecutive attempts. The count is cleared only after the node has stayed up for `HOSTED_NODE_RESPAWN_HEALTHY_MS` (10 minutes). The count lives on the record in `hosted-nodes.json`, so it outlives the cadre-host process — and nothing distinguishes a count this host process recorded from one a previous host process recorded. Two consequences, both from the same reading of a stale count as if it were current:

**The host's own restart finishes off a node.** A record carrying a spent budget whose last attempt had not yet earned its 10 minutes is checked against the cap by the new host's startup pass, which finds the node down (the machine rebooted, so every child died with it) and gives up: the record goes to `error` with `respawn gave up after 5 attempts: the node did not stay running after its last respawn`, the child is stopped, and only an explicit Retry or Reset brings it back. Nothing the node did was wrong — the attempts were spent before the reboot, and the reboot itself supplied the "did not stay running".

**A carried-over backoff delays a start.** A record with a partly spent budget is held by `backoffElapsed` for `5s * 2^attempts` measured from an attempt the *previous* host process made. The startup pass skips such a node, so it starts at a later 1-minute sweep instead of at startup. This is very likely the second, unexplained observation in the report — one of two nodes back about a minute after cadre-host started, the other about 2.5 minutes. A node whose budget was clean starts in the startup pass; one carrying three attempts waits `5s * 2^3` = 40s from an attempt stamped before the reboot, misses the startup pass, and arrives at the next sweep or the one after. Both symptoms resolve at the one site below, so this is one fix, not two.

Confirmed by running the two cases against the supervisor's own harness: a record at the cap whose `lastAttemptAt` precedes the supervisor's construction goes to `error` and its child is stopped; a record with three attempts stamped one second before the supervisor's construction is left down by the pass.

## Expected behaviour

**The respawn budget measures one host process.** An attempt count recorded before this cadre-host started describes a crash loop the previous host process was watching, and is not evidence about this one. The first reconcile pass that finds such a record with its node down clears the count, and from there the record is treated exactly like a node that has never crashed: respawned immediately, with no carried-over backoff, and that respawn counted as attempt 1 of a full budget.

So:

- A reboot — or several inside the 10-minute healthy window — never pushes a node to `error`. The node starts in the startup pass.
- A node that crashes repeatedly on its own while the host stays up is still given up on after 5 attempts, with the same `error` record, the same stop-but-don't-reclaim of its child, and the same `changed` event. That path must not change.
- A node whose start is wanted is not delayed by a backoff from a previous host process.

A host that is itself crash-looping therefore restarts its nodes once per host start without bound. That is a host-level fault, it is bounded by how often the host restarts, and it is the right tradeoff against stranding a node on `error`; note it at the site.

## Where this lives

One site: `HostedNodeSupervisor.reconcileOne` in `packages/cadre-host/src/hosted/hosted-node-supervisor.ts`, on the branch taken when `orchestrator.isRunning` says the node is down — ahead of both the `attempts >= HOSTED_NODE_RESPAWN_MAX_ATTEMPTS` give-up check and the `backoffElapsed` check, since both read the stale count.

"This host started" is the supervisor's own construction time, taken through the injected `now` so the clock-driven tests can set it. `bin/host.ts` constructs the supervisor once per host process, right after the orchestrator and the service; a comment at the field should say that this is what makes construction time stand in for the host's start, because a supervisor re-created inside one process would wrongly clear live counts.

The write needs the re-read-before-write discipline `refillBudgetIfHealthy` already uses and explains: the record in hand is a snapshot from before the `isRunning` await, and `store.put` replaces a whole row, so a claim or a removal that landed mid-pass must not be undone. The rest of the pass then has to work against the cleared record rather than the snapshot, or the give-up check reads the old count anyway. A failed `store.put` should be logged and the pass should carry on with the cleared view: the service re-reads the record itself when it increments, so the attempt lands on the on-disk count and the node gets one try rather than none.

The running branch needs nothing. A node that is up with a stale count is not in danger — `refillBudgetIfHealthy` clears it after its 10 minutes, and if it dies first the down branch clears it then.

## Notes for the tests

The reproduction belongs in `packages/cadre-host/src/hosted/__tests__/hosted-node-supervisor.test.ts`, which already has the harness for it: `makeHarness` constructs the supervisor against a mutable clock starting at `START_MS`, so a record whose `lastAttemptAt` is before `START_MS` is one a previous host process wrote.

Two behaviours, so two tests: a record at the cap is started instead of given up on, and a record with a partly spent budget is started in the same pass instead of waiting out a backoff from before the restart.

One existing fixture has to move with the behaviour. `leaves a record removed mid-attempt alone instead of recreating it as error` (around line 350) stamps `lastAttemptAt` at `h.nowMs() - 10 * 60_000`, which is before the supervisor's construction — under the fix that record reads as stale, its budget is cleared, and the give-up path the test exists to exercise is never entered. The test would still pass while testing nothing. Advance the harness clock past the healthy window first so the stamp lands at or after `START_MS`, keeping the record one attempt short of the cap and well past its backoff as the comment there describes. Check the other `lastAttemptAt` fixtures (around lines 287, 332 and 425) while you are there; those stamp at `h.nowMs()` and look unaffected, but confirm it in the handoff rather than assuming it.

## TODO

- Record the host process's start time on `HostedNodeSupervisor` from the injected clock at construction, with a comment on why construction time is the host's start.
- Clear a stale attempt count in `reconcileOne` on the node-is-down branch, ahead of the give-up and backoff checks, re-reading the record before the write the way `refillBudgetIfHealthy` does, and reconcile the rest of the pass against the cleared record. Log and continue on a failed write.
- Replace the existing `NOTE:` at the give-up check with the reason the stale count is cleared, and note the accepted tradeoff that a crash-looping host restarts its nodes once per host start.
- Update the `Respawn (keeping a hosted node up)` section of `docs/hosting/cadre-host.md`: the attempt budget is per host process, a host restart is not a failed respawn, and a backoff is not carried across one. One claim per list item, next to the existing **Attempts are limited.** bullet.
- Add the two supervisor tests, and repair the `leaves a record removed mid-attempt alone` fixture so it still reaches the give-up path.
- Run `yarn workspace @serfab/cadre-host test` and `yarn workspace @serfab/cadre-host typecheck`, plus `yarn lint` for the doc check.
