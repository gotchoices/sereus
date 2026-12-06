description: The home-server manager no longer gives up on a hosted node when the machine reboots several times in quick succession — a restart of the manager itself no longer counts against the node's restart budget.
architecture: docs/hosting/cadre-host.md#respawn-keeping-a-hosted-node-up
files: packages/cadre-host/src/hosted/hosted-node-supervisor.ts, packages/cadre-host/src/hosted/__tests__/hosted-node-supervisor.test.ts, docs/hosting/cadre-host.md
----

Implements the fix for [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75): `HostedNodeSupervisor` read a respawn attempt count persisted by a *previous* cadre-host process as if this process had recorded it, so a reboot both finished off a node at the attempt cap (record → `error`, recoverable only by Retry or Reset) and delayed a start by a backoff measured from an attempt that machine no longer had running.

## What changed

**The respawn budget now measures one host process.** `HostedNodeSupervisor` records `hostStartedAtMs` from the injected clock at construction. On the node-is-down branch of `reconcileOne`, ahead of both the give-up check and the backoff check, `clearAttemptsFromPreviousHost` drops an attempt history whose `lastAttemptAt` precedes that time, re-reading the record first (the discipline `refillBudgetIfHealthy` already documents) and reconciling the rest of the pass against the cleared view. A failed `store.put` is logged and the pass continues against the cleared view, because `HostedNodeService.respawn` re-reads the record itself and increments the on-disk count — the node gets one attempt rather than none.

**One deliberate deviation from the ticket's wording.** The ticket says "clears the count"; the code drops the whole `respawn` field instead of zeroing `attempts`. Zeroing alone is not enough: `backoffElapsed` reads `lastAttemptAt` whatever the count, so a record with `attempts: 0` and a stamp from a second before the restart still waits one 5-second base delay, and the second new test fails. Dropping the field is what makes the record reconcile "exactly like a node that has never crashed", which is what the ticket's *Expected behaviour* section asks for. The free function `withoutAttemptHistory` at the bottom of the file carries that reason.

**Boundary is strict `<`.** An attempt stamped at exactly the construction millisecond counts as this host's. An unparsable `lastAttemptAt` is treated as this host's too (it cannot be placed either side of the start, and being wrong the other way erases real attempt history); such a record is not wedged, because `backoffElapsed` already treats an unparsable stamp as eligible.

**Untouched on purpose.** The node-is-running branch (a stale count on a live node is cleared by `refillBudgetIfHealthy` after its 10 minutes, or by the down branch if it dies first), `restart()` (only ever acts on a running node), and the whole give-up path for a node that crash-loops while the host stays up.

## Validation

`yarn workspace @serfab/cadre-host test` — 450 passed, 6 skipped, 55 files. `yarn workspace @serfab/cadre-host typecheck` — clean. `yarn lint` (ESLint + `check-docs`) — clean, 75 Markdown files OK.

Both new tests were confirmed as genuine reproductions: with `attemptsPredateHost` forced to `false`, each fails (`expected [] to deeply equal [<id>]`) and the other 19 tests in the file pass. The temporary patch was reverted; `git diff` is the three files listed above and nothing else.

### Tests added

- `starts a node at the attempt cap whose attempts predate this host process` — a record at `HOSTED_NODE_RESPAWN_MAX_ATTEMPTS` stamped a second before the supervisor's construction, child dead: the pass respawns it (`dock_2`, status still `joined`, `attempts` 1) instead of writing `error`. This is the reported symptom.
- `does not hold a node in a backoff measured from before this host process` — a record with 3 attempts (a 40-second wait) stamped a second before construction: the pass respawns it with the clock not moving, which is what makes a node come back in the startup pass rather than at a later 1-minute sweep. This is the second, unexplained observation in the report.

### Test fixture repaired

`leaves a record removed mid-attempt alone instead of recreating it as error` stamped `lastAttemptAt` at `h.nowMs() - 10 * 60_000`, which is before `START_MS` — under the fix that record reads as a previous host's, its history is dropped, and the give-up path the test exists to exercise is never entered, so the test would pass while asserting nothing. It now advances the harness clock past the healthy window before stamping, which keeps the attempt one short of the cap and well past its backoff, as the comment there describes. Verified it still reaches the give-up path by passing with the clearing disabled.

### The other `lastAttemptAt` fixtures, as the ticket asked

Confirmed unaffected rather than assumed: `refills the attempt budget once a respawned node has stayed up` and `does not undo a claim that lands while the pass is mid-flight` both stamp at `h.nowMs()` with the clock still at `START_MS`, so the stamp is not before construction, and both keep their node running so the down branch is never reached. The `HostedNodeSupervisor.restart` fixture stamps at `START_MS` too, and `restartOnce` does not touch this logic.

## What a reviewer should look at

- **Whether dropping `respawn` outright is the right shape**, versus keeping the field and making `backoffElapsed` ignore a stamp older than `hostStartedAtMs`. Dropping it means `hosted-nodes.json` loses the record of when the previous host last tried — nothing reads that field for anything but the backoff and the refill window, and the UI surfaces `respawn` through `HostedNodeView`, so a reviewer may want to weigh the lost diagnostic.
- **The removed-mid-pass branch.** When the re-read finds no record, the function returns the cleared snapshot and writes nothing (a `put` would resurrect the record). The pass then reaches `attemptRespawn`, whose `service.respawn` throws `not_found`, and the give-up check reads 0 attempts from the missing record, so nothing is written. That is the existing removal ending, reached by a path no test covers directly — the `leaves a record removed mid-attempt alone` test removes the record during the *spawn*, not before the clear.
- **No test covers the failed-`store.put` path** (clear write throws, pass continues against the cleared view). Forcing it needs a store whose `put` fails only on that call; the existing `UnreadableStore` fails `list`, which ends the pass earlier. Judged not worth a bespoke fixture — the branch is a log-and-continue whose only consequence is one attempt counted off the on-disk budget.

## Accepted tradeoff recorded

A host that is itself crash-looping now restarts its nodes once per host start without bound. The ticket calls this the right trade against stranding a node on `error`; it is noted at the code site as a `NOTE: accepted tradeoff` on `clearAttemptsFromPreviousHost` with a revisit condition, and as a bullet in the **Limits and accepted tradeoffs** section of `docs/hosting/cadre-host.md` (project doc rules put accepted tradeoffs in the owning doc's limits section).

## Docs

Three list items next to the existing **Attempts are limited.** bullet in `Respawn (keeping a hosted node up)`, one claim each: the budget measures one host process, a host restart is not a failed respawn, a backoff is not carried across one. The stale `NOTE:` tripwire at the give-up check (whose revisit condition this ticket met) is gone, replaced by the explanation on the new method. `docs/hosting/cadre-host.md` is now ~5,600 words against the 6,000-word gate — a reviewer adding to that document should expect to be near the limit.
