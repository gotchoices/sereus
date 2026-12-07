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

## Update: the cause, from the reporter (#79, 2026-12-07 comment) and PR #81

The missing block is **`default/cadrecontrol/FormationUsage`'s root leaf (`TL`, rev 1)**: an empty collection the phone committed at genesis (`commitEmptyControlCollections`). That was the fourth failure in 54 VPS runs, captured with the phone's control blocks dumped as it left. It took the fast path again: answerable at 5.6 s, with no gap ever reported.

**Mechanism (measured in-process by PR #81):**

- **A just-claimed node gets the phone's existing control blocks only through the phone's `under-replication-drain`.** They are pushed in genesis order (`OwnerKey`, `ValidationKey`, `Strand`, … `FormationInvite`, `FormationUsage`, `CadreInvite`, `CadreInviteUsage`, `OwnerGrant`, `OwnerGrantUsage`), interleaved with the new strand's blocks. `FormationUsage` is around block 70 of about 105.
- **The drain runs in passes:** a 5 s debounce after a connection, at most 64 blocks a pass, at least 15 s between passes. It stops when the phone stops.
- **Readiness does not wait for it.** At "answerable", the node lacked a run of trailing genesis collections in some rounds. On loopback the cut fell after `FormationUsage`, so joins still worked. Over the VPS link it fell before `FormationUsage`.
- **The same applies to the node's own control writes.** With the phone leaving 3 s after the claim, the node's `[self-record-update]` and `[strand-peer-insert]` writes were abandoned as `named-by-log` unavailable in 5 of 6 rounds. With the phone staying 40 s, nothing was missing in 2 of 2 rounds.

**So the defect is broader than readiness:** any control table a just-claimed node has neither read nor received when the phone leaves is unwritable there until the phone returns. Readiness is where it surfaces for a joiner.

**Directions the reporter lists** (for planning to weigh, not decided):

- **Readiness** requires the collections a redemption writes (`FormationUsage` and its index trees) to be held locally.
- **The claim, or the first sync after it, carries the genesis empty collections:** about 105 small fixed blocks, so a claimed node never depends on the drain for them. This fixes the class, not only the redemption path.
- **The drain pushes the control database's genesis collections first,** ahead of strand blocks.
- **Block-unavailable gets its own refusal code,** independent of the above.

**Proof:** PR #81 adds `invitation-answerable-right-after-claim.integration.ts`, which asserts that at "answerable" the node holds every control block the phone holds. It is opt-in (`ANSWERABLE_AFTER_CLAIM=1`) because loopback usually wins the race, failing in about 1 round in 3 to 9. After the fix it should pass every round and become a plain `it`. Each implement ticket's review must run it.
