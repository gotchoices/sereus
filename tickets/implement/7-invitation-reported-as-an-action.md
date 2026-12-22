description: Make "this invitation is ready to hand out" one more stored action, remembered across restarts, and stop calling a machine ready when it could read everything a guest needs but could not save the guest's acceptance.
prereq: strand-founding-reported-as-an-action
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/cadre-node.ts (`publishFormationInvite`, `foundStrand`'s `formationInvite`, `readInvitationReadiness`, `whenInvitationAnswerable`, `localFormationReadiness`, `armFormationHold`), packages/cadre-core/src/formation-readiness-protocol.ts (`decideFormationReadiness`, `FormationReadinessReads`, `awaitFormationReadiness`, `nextFormationReadyPoll`, `InvitationNotAnswerableError`), packages/cadre-core/src/formation-hold.ts, packages/cadre-core/src/control-database.ts (`createEmptyCollections`: the genesis collections), packages/cadre-core/src/peer-join-backfill.ts (`readOffer`: local `getMetadata`), packages/cadre-core/src/types.ts (`FormationReadinessGap`), packages/cadre-core/test/formation-readiness-protocol.spec.ts, docs/strands/formation.md, docs/cadre/action-progress.md, docs/api.md, packages/cadre-client/src/sereus/invitations.ts, packages/cadre-client/src/model.ts, docs/cadre/cadre-client.md
----

# Invitations, reported as actions

## The action

`invitation:<secretTag(token)>`, target `answerable`. It begins in `publishFormationInvite` and in `foundStrand` when `config.formationInvite` is set. Both write the `FormationInvite` row, which is what makes a token redeemable. `createOpenInvitation` only mints the envelope and does not begin it. The stored record keeps what the probe needs: the encoded invitation's bootstrap peer ids and the token (the token is already stored in the clear in the replicated `FormationInvite` row, so storing it locally exposes nothing new), plus the expiry.

- **`local`**: the row's write commits. Pass the action id through `execWrite`'s `actionId`; in `foundStrand` it is the same transaction as the founding rows, so attribute it to both actions.
- **`held`**: the attributed control blocks are settled (by `control-commit-durability-and-attribution` and `block-holdings-probe`).
- **`answerable`**: some named machine other than this one answers `answerable` to `readInvitationReadiness`. The `awaiting` gaps are the other machines' readiness gaps, each with its `peerId`, plus `machine-unreachable` per unreachable machine. `ActionGap` gains `{ gap: FormationReadinessGap; peerId: string }`.

Order: `answerable` implies `held` in practice, but the tracker must accept `answerable` while `held` is still pending. A probe can succeed before this device's settlement signal arrives. When that happens, set `held` too (a machine that answered from its own reads holds the rows), and drop the awaited blocks of this action only.

**Terminal outcomes:**
- `finished` at `answerable`.
- `expired` with reason `spent` on a `spent` answer.
- `expired` with reason `expired` at the expiry time. Check at each probe and at load; no timer.

## The tracker drives the probe

- **When it probes:** for each unfinished invitation action, the node runs the probe itself, whether or not an app is listening. That is what makes the answer survive a restart and lets an app that reopens see "ready" without asking.
- **How often:**
  - Use the existing ladder (`nextFormationReadyPoll`: 2 s doubling to 15 s) for the first 2 minutes after the action begins or the node starts.
  - After that, keep doubling up to a 5-minute cap until expiry.
  - Reset to the first step on `control:connected`, and when one of the invitation's named machines identifies.
  - At most one probe round per action at a time, and at most 8 actions probing at once.
- `awaitFormationReadiness` / `whenInvitationAnswerable` are **removed**. `whenActionReaches(id, 'answerable', { budgetMs })` replaces them, and `ActionNotReachedError` replaces `InvitationNotAnswerableError`. No backwards compatibility is required. Keep `readInvitationReadiness` as the one-shot probe primitive; it stays public for tools that want a fresh answer.
- Add `invitationActionId(invitation): string` so an app holding an invitation can find its action. That matters for an invitation published before the app kept the id.

## The write-side gap (from the merged readiness debt)

Readiness asks only what a machine can read, and a read can be served by another machine. #79's failure was a machine that read everything, passed, and then could not record the guest's consent. The cause was that it never held the control database's genesis blocks: the empty starting collections `createEmptyCollections` writes before any other machine exists, with exactly one holder until the catch-up push lands. Later control blocks are written to a cohort and have more than one holder. So the class of block that can be readable but not held is the genesis set.

Add a seventh gap, `control-database`: this machine does not hold, in its own raw storage, every genesis block of the control database. Check with `getMetadata(blockId)` on the control scope's raw storage, as `peer-join-backfill`'s `readOffer` does; this is a local read only. Derive the genesis block ids the same way `createEmptyCollections` names them; if they are not derivable without a walk, compute them once at control-database init and cache them. Add a read `holdsControlGenesis(): boolean` to `FormationReadinessReads`.

**Position in the walk:** after `invitation-record` and `spent` (a dead invitation reports `spent`, whatever this machine holds), before `strand-record`. A redemption's first write is in the control database.

**The hold** (`formation-hold.ts`) uses the same walk, and the new gap is one it can usefully wait out: blocks landing in the control store wake it (`onAnyCollectionChange`). The walk stays free of writes and of waking anything.

## Edge cases & interactions

- **An invitation whose bootstrap names only this machine.** No other machine can answer. The gap is `no-other-machine`, `pursuing: false`. This matches cadre-client's current `no-cadron`.
- **A named machine that was removed from the cadre.** It answers `unreachable` forever. When every other named machine is gone, the gaps say so. The action stays unfinished until expiry, which is accurate.
- **The responder is an older node that does not know the seventh gap.** Old nodes are not supported (no backwards compatibility). A reply with an unknown gap name is treated as malformed and maps to `unavailable`. Verify in the codec.
- **The genesis check on the founding phone itself.** The founder always holds them, and this machine's own answer is excluded from `answerable` anyway.
- **An app dismisses the action.** Probing stops. Verify by inspection.
- **Many unexpired invitations after a restart.** Bounded by the concurrency limit of 8; the rest wait their turn.
- **The same walk is touched by** `backlog/bug-approval-key-the-hook-signs-with-is-not-held`, which concerns the `approval-key` gap. Leave that gap's logic alone. Insert the new gap so that the bug's fix only has to change its own step.

## Tests

- **Decision spec:** extend `formation-readiness-protocol.spec.ts` for `control-database`: its position relative to `spent` and `strand-record`, and the hold treating it as holdable.
- **Integration:** the inviter publishes an invitation, the always-on machine answers, and the action reaches `answerable`. Then restart the inviter with the always-on machine up: the record reads `finished` at once from the store, with no probe needed. Then a second invitation published while the always-on machine is down: it stays unfinished across the inviter's restart and reaches `answerable` when the machine returns, through the resumed ladder.
- **Delete** tests that only exercised `whenInvitationAnswerable`'s own ladder.

## cadre-client

Move the cadre-client invitation readiness helper onto the action. Delete the per-token probe cache in `packages/cadre-client/src/sereus/invitations.ts`, because the tracker now probes and stores the answer. `readiness(token)` maps the action found by `invitationActionId`, keeping the `InvitationReadiness` shape chat uses:

| action | `InvitationReadiness.state` |
|---|---|
| `reached === 'answerable'` | `ready` |
| outcome `expired`, reason `spent` | `spent` |
| gap `no-other-machine` | `no-cadron` |
| otherwise | `waiting`, `missing` = the gap names, deduplicated |

The "any answer but `waiting` is final for the session" rule goes away. `invitationReadinessStore` keeps working, and chat depends on it. An invitation published by another machine of the cadre has no action here: `readiness` reads `waiting` with no gaps, and the doc says so. Rewrite the client's readiness tests as one case per table row. Rewrite `docs/cadre/cadre-client.md` → "### Ready to hand out" as a link plus the table, and fix its "five things" to seven.

## Docs

`docs/strands/formation.md` is at its cap. Shrink "### Whether a named machine can answer yet" to the gap table (with the new row) plus a link to `docs/cadre/action-progress.md` → "## Invitations". Put the ladder, persistence and outcomes in that new section. Update the `docs/api.md` readiness bullets, and remove `whenInvitationAnswerable` and `InvitationNotAnswerableError` there. Fix the source comments citing "Whether a named machine can answer yet" (cadre-node.ts, types.ts, the spec) to point where the moved text now lives.

## TODO

- Begin the action at both row-writing sites, with attribution; stored probe inputs; `invitationActionId`.
- Tracker-driven probe ladder with reset triggers and a concurrency limit; outcomes.
- Remove `whenInvitationAnswerable`, `awaitFormationReadiness` and `InvitationNotAnswerableError`; update callers in cadre-core, the integration tests and the reference apps.
- The `control-database` gap: the genesis id set, `holdsControlGenesis`, walk position, hold.
- The cadre-client readiness helper over the action.
- Specs, integration, docs, citations; lint, build, tests.

## Note from `control-commit-durability-and-attribution`

- A write can be attributed to one action only: `ControlWriteOptions.actionId` and `ControlDatabase.currentAction` hold a single id. The founding transaction that also writes a `FormationInvite` has to count toward two (`strand-founding` and `invitation`), so widen both to a list, along with `ControlWriteProgress.count`.
- A commit another machine already holds leaves the action at `local` with nothing awaited. Whatever drives the action must take it to `held`.


## Note from `strand-founding-reported-as-an-action`

- `CadreNode.seatFoundingRows` is where `foundStrand` names the action its rows count toward, on three `insertFoundingRows` calls. The invitation's action has to be named on the same three.
- Begin an action before the write it counts, because the commit is counted as it lands. `ActionProgressTracker.withdraw(id)` forgets one whose write was refused. `CadreNode.publishFoundingStrand` shows the pattern.
