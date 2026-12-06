description: The home-server manager no longer gives up on a hosted node when the machine reboots several times in quick succession — a restart of the manager itself no longer counts against the node's restart budget.
architecture: docs/hosting/cadre-host.md#respawn-keeping-a-hosted-node-up
files: packages/cadre-host/src/hosted/hosted-node-supervisor.ts, packages/cadre-host/src/hosted/__tests__/hosted-node-supervisor.test.ts, docs/hosting/cadre-host.md
----

Fixes [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75). `HostedNodeSupervisor` read a respawn attempt count persisted by a *previous* cadre-host process as if this process had recorded it, so a reboot both finished off a node sitting at the attempt cap (record → `error`, recoverable only by Retry or Reset) and delayed a start by a backoff measured from an attempt that machine no longer had running. Implemented in `ticket(implement): cadre-host-counts-its-own-restart-as-a-failed-respawn`.

## What landed

**The respawn budget measures one host process.** The supervisor records its construction time from the injected clock as the host's start. On the node-is-down branch of `reconcileOne`, ahead of both the give-up check and the backoff check, `clearAttemptsFromPreviousHost` drops an attempt history whose `lastAttemptAt` precedes that time, re-reading the record before the write (the discipline `refillBudgetIfHealthy` already documents) and reconciling the rest of the pass against the cleared view. The whole `respawn` field is dropped rather than its count zeroed, because the backoff check reads `lastAttemptAt` whatever the count — zeroing alone would still hold a just-rebooted node for one base wait.

A failed clear write is logged and the pass continues against the cleared view: `HostedNodeService.respawn` re-reads the record and increments the on-disk count, so the node gets one attempt rather than none.

**The crash-loop path is unchanged.** A node that keeps dying while the host stays up is still given up on after 5 attempts, with the same `error` record, the same stop-but-don't-reclaim of its child, and the same `changed` event.

**Accepted tradeoff:** a host that is itself crash-looping restarts its nodes once per host start without bound. Recorded as a `NOTE:` at `clearAttemptsFromPreviousHost` and as a bullet in **Limits and accepted tradeoffs** in `docs/hosting/cadre-host.md`.

**Docs:** three list items in `Respawn (keeping a hosted node up)` — the budget measures one host process, a host restart is not a failed respawn, a backoff is not carried across one. The stale `NOTE:` tripwire at the give-up check, whose revisit condition this work met, is gone.

## Review findings

Read the implement diff before the handoff summary, then read the whole supervisor, `HostedNodeService.respawn` / `storeRespawnAttempt`, both construction sites, the doc section, and every test in the file.

### Fixed in this pass

**Two fixture comments described a code path the test does not take.** In `leaves a record removed mid-attempt alone instead of recreating it as error`, the comment the implement stage added (and the pre-existing one it echoed) said the setup makes the failure "land straight in the give-up path". It does not: the record is removed mid-spawn, so `attemptRespawn`'s re-read returns 0 attempts, the `attempts >= HOSTED_NODE_RESPAWN_MAX_ATTEMPTS` check never fires and `giveUp` is never called. Verified by making `giveUp` throw on entry — only the two tests whose names say "gives up" failed; this one passed. Both comments now say what the setup actually buys: the failing attempt is the one that would spend the budget, so a record still on disk would be marked `error`, and the point is that neither the attempt write nor the give-up decision may bring a removed one back.

### Parked as a tripwire

**The host-start comparison reads a wall clock on both sides.** On a machine whose clock is corrected forward after boot — no battery-backed RTC, NTP landing after cadre-host starts, which is ordinary for the cheap always-on hardware cadre-host targets — the recorded host start can sit *behind* the previous host's `lastAttemptAt`, the carried-over count is kept as this host's, and the reported behaviour returns. Conditional on that skew, so it is a `NOTE:` in the `attemptsPredateHost` docstring rather than a ticket, and it names the representation that removes the clock from the question: stamp each attempt with an id for the host process that made it and compare identity instead of time.

### Checked and clean

- **Both new tests are genuine reproductions**, verified independently of the handoff: with `attemptsPredateHost` forced to return `false`, exactly those two fail and the other 19 in the file pass.
- **The reviewer question the handoff raised about losing a diagnostic does not apply.** Nothing in `packages/cadre-host/ui` reads `respawn` or `attempts`, and outside tests the only readers anywhere are the supervisor and the service themselves — so dropping the field costs nothing an operator can see, and keeping the field with a stamp-aware `backoffElapsed` would buy nothing in exchange for a second place that reasons about the host boundary.
- **The clear write is load-bearing, not belt-and-braces.** `respawn` computes the new count from its own fresh read of the record, so without the `store.put` the attempt would be written as N+1 rather than 1.
- **The removed-mid-pass branch introduces no new ending.** When the re-read finds no record the function writes nothing and the pass reaches `attemptRespawn`, where `respawn` throws `not_found` and the give-up check reads 0 — exactly the path a record removed between `store.list()` and the down branch already took before this change.
- **The node-is-running branch needs nothing**, as the ticket said: a stale count on a live node is cleared by `refillBudgetIfHealthy` after its 10 minutes, or by the down branch if the node dies first, including after a quick reboot that left the handle alive.
- **`restart()`** only ever acts on a running node and never reads the count.
- **The other `lastAttemptAt` fixtures** (`refills the attempt budget once a respawned node has stayed up`, `does not undo a claim that lands while the pass is mid-flight`, and the `HostedNodeSupervisor.restart` fixture) stamp at or after the harness start, so none reads as a previous host's.
- **The integration harness is unaffected.** `test-cadre-host.ts` builds the supervisor before anything is spawned, so the respawn in `cadre-host-join-by-qr` is stamped after construction and its `attempts` is 1 either way.
- **Doc size:** `docs/hosting/cadre-host.md` measures 5,652 words against the 6,000-word gate. Someone extending that document should expect to be near the limit.

### Considered and declined

- **No test added for the failed clear write.** The branch logs and continues, and its only consequence is one attempt counted off the on-disk budget; forcing it needs a store whose `put` fails on exactly that call. The implement stage's judgment here was right.
- **Not DRYing the three `Date.parse(respawn.lastAttemptAt)` predicates** (`attemptsPredateHost`, `backoffElapsed`, `budgetRefillDue`). Each deliberately gives an unparsable stamp a different answer and each also needs `attempts`; a shared parse helper would save two lines per site while hiding the one decision at each that matters.
- **Three doc bullets rather than one.** They are the mechanism and its two user-visible consequences, and the project's one-claim-per-item rule wants them separate.

### No major findings

Nothing reached the filing bar, so no tickets were filed and the board is unchanged. The one latent weakness found (the clock comparison) is conditional on external clock behaviour and is parked at its site as above.

## Validation

`yarn workspace @serfab/cadre-host test` — 450 passed, 6 skipped, 55 files. `yarn workspace @serfab/cadre-host typecheck` — clean. `yarn lint` (ESLint + `check-docs`) — clean, 75 Markdown files OK. All three re-run after the review's own edits. Every experimental patch was reverted and confirmed identical to `HEAD` before the fixes went in.
