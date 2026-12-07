description: An inviting app can be told its always-on machine is ready to let a guest in, close, and then every attempt by the guest fails for as long as the app stays closed. The machine is missing a piece of its own settings database that only the departed phone had. The readiness answer must cover what letting the guest in writes, not only what it reads.
architecture: docs/strands/formation.md
files: packages/cadre-core/src/formation-readiness-protocol.ts (`decideFormationReadiness`), packages/cadre-core/src/strand-formation-manager.ts (`provisionAsResponder`, the usage write via `authorizeBoundUsage` / `record()`), packages/cadre-core/src/formation-hold.ts (its note that the `Strand.Invite` write cannot be predicted), packages/cadre-core/src/control-database.ts, ../optimystic db-p2p `coordinator-repo.ts` (`unavailableReasonFor`, `named-by-log`), tickets/backlog/feat-control-write-and-strand-durability-reported-to-the-app.md (#76)
----

**From [gotchoices/sereus#79](https://github.com/gotchoices/sereus/issues/79)** (sereus-chat on 2.1.0). Intermittent and not reproduced on demand: 3 of 29 runs against a VPS, 0 of 30 in-process.

## What happens

The setup: the inviting party is a phone plus a cadre-host 2.1.0 node the phone claimed moments before, on a closed strand. The app waits for `whenInvitationAnswerable` and closes. Every redemption for the next 60 s is then refused `conflict`, and the node logs:

```
⚠ Control write abandoned [formation-usage] after 1/3 attempt(s) (declined): insert failed: Block NQ0F9k… is unavailable (named-by-log): the repo could not determine whether it exists
```

The redemption's usage write into the control database needs a block the node does not hold. `named-by-log` means the node's own log names the block, but its cohort view for that block held only itself, so nobody was asked. The only other holder was the departed phone. The invitation is unusable until the phone returns.

**All three failures took a fast path:** readiness reported "answerable" at 5.6–6.1 s with no gap reported first. Every passing run took 13–14 s and reported `strand-database` or `invitation-record` gaps first. What selects the fast path is unknown.

**A related, deterministic case:** with a 60 ms link, in a scenario where the phone claims a real hosted node and invites at once, the first redemption after "answerable" was refused `host-strand-invite-refused` in 6 of 6 rounds, then succeeded on a retry 3 s later. That case is harmless because the joiner retries, and `formation-hold.ts` already records that the `Strand.Invite` write cannot be predicted by the readiness walk.

## What is needed

1. **Readiness covers the redemption's writes.** The walk checks what a redemption reads. It must also establish that the control blocks the usage write touches are held by this machine, or reachable from it without the inviter. Alternatively the inviting side holds "answerable" until its own control commits since the invitation are held by another machine of the party; that is #76's part 1, control-write durability, now in backlog. Planning picks one and records why. The second fixes the cause (the phone leaving before its writes are replicated), and may make #76 part 1 a prerequisite worth promoting.
2. **A refusal of its own.** A block-unavailable failure of the usage write is not a transient conflict. After `formation-refusal-records-and-names-its-cause`, check what code it now reaches (it may be `internal`, "cannot record consent right now"). Give it a code a joiner can tell apart, and say whether retrying helps.
3. **Explain the fast path,** or record that it could not be pinned down. A readiness answer that skips the gaps every other run reports suggests the probe reached a state whose reads succeed while the blocks behind its writes are absent, possibly a node that just restarted into its party.

The reporter has debug-enabled runs going on the VPS (`optimystic:coordinator-repo*`, `sereus:cadre:formation*`) and offers their claim scenario. Ask for it if planning needs a reproduction.
