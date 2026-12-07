description: When a phone adds an always-on machine to its network, the machine can end up without part of the network's own settings database, which until then only the phone held — and then it can save nothing of its own, and can let no guest in, until the phone comes back. Adding the machine should not report success until the machine has that data, and should say so plainly when it could not get it.
architecture: docs/cadre/membership.md#claiming-a-node
files: packages/cadre-core/src/cadre-node.ts (`claimNode`, `redialClaimedNode`, `admitRedeemingDevice` as the model to copy, `identifiedControlPeers`), packages/cadre-core/src/control-cohort.ts (`CONTROL_COHORT_REDIAL_MS`, `CLAIM_RESTART_REDIAL_STEP_MS`), packages/cadre-core/src/peer-join-backfill.ts (`forceCatchUpPeer`, `PeerJoinBackfillResult`), packages/cadre-core/src/types.ts (the new result type), packages/cadre-core/src/provider/rent-node.ts, packages/cadre-client/src/sereus/client.ts (`claimNode`, `claimTimeoutMs`), packages/integration-tests/src/scenarios/invitation-answerable-right-after-claim.integration.ts (new, from PR #81), docs/cadre/membership.md, docs/cadre/control-replication.md, docs/strands/formation.md, docs/api.md, docs/hosting/provider.md, docs/contributing/topology-coverage.md
difficulty: hard
----

**From [gotchoices/sereus#79](https://github.com/gotchoices/sereus/issues/79)**, planned from `plan/2-answerable-invitation-refused-for-a-control-block-only-the-inviter-held`. The plan ticket's anchor was `docs/strands/formation.md` because that is where the failure was reported; the cause is in the claim, so the anchor follows it. The formation doc is still edited here, for one sentence.

## The defect, in plain terms

A phone founds a party, then claims an always-on machine (a cadre-host node, or a provider-hosted one through `rentNode`). Before any other machine existed, the phone gave every control table an empty starting collection — about 105 small blocks, written while the phone was alone, so the phone is their only holder (`ControlDatabase.commitEmptyControlCollections`, and `docs/cadre/control-replication.md` → "Every control table has a collection from genesis").

The claimed node gets those blocks only afterwards and only in the background: this repository's catch-up push (`peer-join-backfill.ts`) and Optimystic's own under-replication drain both run on their own schedules, and `claimNode` waits for neither. The phone then closes. Any control table the node has neither read nor received is now unwritable there: the write's own read of the collection fails, because the only other holder is gone.

Measured by the reporter in-process: with the phone leaving 3 s after the claim, the node's own `[self-record-update]` and `[strand-peer-insert]` control writes were abandoned in 5 of 6 rounds, with `Block … is unavailable (named-by-log)`. With the phone staying 40 s, nothing was missing in 2 of 2 rounds. Against a VPS the table that happened to be missing was `FormationUsage`, so every attempt by a guest to redeem the phone's invitation was refused for 60 s (4 of 54 runs).

So this is not a formation defect. It is "a machine admitted to a party can be left without the party's control database", and formation is only where a user notices.

## The decision, and the three directions not taken

The reporter listed four directions. **This ticket takes the second: the claim does not finish until the claimed node holds the claiming machine's control database.** Why that one:

- It makes the bad state unreachable rather than reported. Every other direction leaves a machine that is in the party and cannot write to it.
- The codebase already does exactly this one rung over: when a device redeems a cadre invitation, the answering member pushes its whole control store to the device and **waits for the push** before the admission writes (`CadreNode.admitRedeemingDevice`, `MemberRedemptionHandlerOptions.admitDevice`). The claim is the one admission path with no such wait. This ticket adds the missing half, with the same primitive.
- `rentNode` reaches `claimNode`, so provider-hosted nodes are covered by the same change.

Declined:

- **Readiness requires the collections a redemption writes to be held locally.** Fixes only the guest's path; the node's own control writes stay broken, which is 5 of 6 rounds of the measurement above. Readiness honesty is still worth having as a backstop and is parked in `backlog/debt-readiness-can-report-answerable-where-a-control-write-cannot-commit`.
- **The inviting side holds "answerable" until its own commits are held elsewhere** (part 1 of [#76](https://github.com/gotchoices/sereus/issues/76), `backlog/feat-control-write-and-strand-durability-reported-to-the-app`). Wrong invariant for this failure: the blocks at issue were committed at genesis, before the node existed, so they are not "commits since the invitation". It would also gate "answerable" on the durability of every commit, which is a much larger and slower gate, and it still answers the question on the phone instead of fixing the node.
- **Push the control database's genesis collections ahead of strand blocks.** The drain that orders them is Optimystic's (`../optimystic/packages/db-p2p/src/repo/under-replication-drain.ts`), and sibling repositories are read-only here (`tickets/rules/sibling-repos.md`). Reordering this repository's own catch-up instead would shrink the window and leave the race, which is what this ticket removes.

The fourth direction — a refusal code of its own for a write a missing block blocked — is independent and is `implement/3-a-control-write-blocked-by-a-missing-block-gets-its-own-refusal`. It is what makes the residual case legible, so it is worth landing whether or not this one does; neither waits on the other.

## Why readiness answered "answerable" with no gap first

The plan ticket asked for the fast path to be explained or recorded as unexplained. The explanation planning reached, **not reproduced on demand**:

The readiness walk is a set of reads, and a control read on the node can be answered by the party's cohort — which, while the phone is still connected, means by the phone. A read answered that way leaves nothing held on the node. So "answerable" has never meant "this machine holds what it needs"; it means "this machine could read what it needs", which the formation doc already states as a limit ("Readiness reports only what is readable on the machine asked"). The fast path is the walk passing on reads the phone served; the slow path is the walk passing only once blocks had physically landed, which is why those runs reported `strand-database` or `invitation-record` gaps first and took 13–14 s instead of 5.6.

What would confirm it: a run with `DEBUG=optimystic:coordinator-repo*` on the node showing the walk's reads resolving through a cohort consult rather than locally, in a round that then fails the usage write. The reporter has such runs going on the VPS and offered their claim scenario. **Do not block on this**; the fix removes the distinction for a claimed node either way. Record the outcome in the handoff: confirmed, or still unconfirmed.

Out of scope, and deliberately: the second, deterministic case the plan ticket named — a first redemption refused `host-strand-invite-refused` that succeeds on a retry 3 s later. The joiner retries and forms, and `formation-hold.ts` already records that the `Strand.Invite` write cannot be predicted by the readiness walk. Nothing here changes it.

## The change

### `claimNode` waits, bounded, and never fails a claim that succeeded

`claimNode` today ends with the vouch, retains the dial target, and kicks two things without awaiting them: a reconcile pass, and `redialClaimedNode` (which redials once a second for `CONTROL_COHORT_REDIAL_MS`, 15 s, and ends when the node identifies as serving this party's control database). Leave all of that exactly as it is — the dialing behaviour is right — and add one awaited step after it:

1. **Wait for the node to come back.** The node restarts into the party right after it acknowledges, and refuses connections until its control database is built, so the wait is for `identifiedControlPeers` to contain its peer id. Poll on `CLAIM_RESTART_REDIAL_STEP_MS` steps, up to the new budget below, and stop early if this node stops.
2. **Push and wait for it.** `controlBackfill.forceCatchUpPeer(peerId)` — not `catchUpPeer`, for the reason `admitRedeemingDevice` already states: a run the node's own `peer:identify` started a moment earlier may have been denied, and `catchUpPeer` would answer that in-flight run with an empty result. `forceCatchUpPeer` never rejects.
3. **Retry only what a retry can fix,** while the budget remains: a `denied` result (the authorized-member snapshot had not yet refreshed past the vouch) and an incomplete one (a chunk's transport failed). Not a refusal — see the edge cases.

A new budget in `control-cohort.ts`, beside the two claim constants already there:

```ts
/**
 * How long `CadreNode.claimNode` waits, after the node acknowledges, for it to restart into the
 * party and take this machine's control database (ms).
 */
export const CLAIM_CATCH_UP_BUDGET_MS = 60_000;
```

60 s, with its reasoning written into that comment: `node-claim-by-phone.integration.ts` sees the owner hold an outbound control connection to the restarted node inside its 30 s bound on loopback, and the push of about 105 control blocks crosses as 16-block chunks (`DEFAULT_PEER_JOIN_BACKFILL.maxChunkBlocks`) each on its own `peerJoinPushBudget` deadline. 60 s leaves headroom on a slower declared link while staying inside `@serfab/cadre-client`'s 150 s `claimTimeoutMs` alongside the claim exchange itself. State the measurement, not a guess.

**The claim's three documented failure kinds do not change.** By the time this step runs the seed was accepted and the row written; the claim succeeded. A catch-up that times out or fails is reported, never thrown.

### `claimNode` returns what happened

`claimNode` returns `void` today. Give it a result (a new exported type in `types.ts`; `AGENTS.md`: no backwards compatibility to keep):

```ts
/** What `CadreNode.claimNode` established about the node it claimed. */
export interface ClaimNodeResult {
  /** True once the claimed node reported holding every control block this machine offered it. */
  holdsControlDatabase: boolean;
  /**
   * Why not, when `holdsControlDatabase` is false:
   * - `never-reconnected` — the node did not identify as serving this party inside the budget.
   * - `push-denied` — this node's own member gate refused the push for the whole budget.
   * - `blocks-refused` — the node reported blocks it would not persist.
   * - `push-incomplete` — blocks were offered that the node neither accepted nor refused.
   * - `no-catch-up` — this machine runs no control catch-up (`controlBackfill: { enabled: false }`).
   */
  incomplete?: 'never-reconnected' | 'push-denied' | 'blocks-refused' | 'push-incomplete' | 'no-catch-up';
  /** Control blocks offered to the node, and the number it reported persisting. */
  offered: number;
  accepted: number;
}
```

`holdsControlDatabase` is `!denied && accepted === offered && capped === 0 && oversized.length === 0` and no attempt reported a refusal. One `log` line either way, and one `console.warn` when it is false — the bar `CadreNode.warnIfAnnounceAddrsDiscardRelay` states is met: an operator reading it can act (keep the app open, or check the node), and on a phone no event surface reaches a user who could.

`@serfab/cadre-client`'s `claimNode` keeps its `CadreResult<void>` — the claim did happen, and failing it would make an app retry a claim that succeeded — and logs the incomplete reason through its own logger. `rentNode` (`packages/cadre-core/src/provider/rent-node.ts`) passes the result through or logs it; its `claiming` progress step is now the longer one, which `docs/hosting/provider.md` already warns apps about and should now say why.

## Edge cases & interactions

Each names how it is covered, because naming one is not the same as testing it.

- **A refusal is not retryable, and a retry would hide it.** `PeerJoinBackfill` remembers a block the peer refused and does not offer it again until the local revision moves, counting it as `alreadyHeld` on the next run — so a second `forceCatchUpPeer` after a refusal reports `accepted === offered` with the block still absent. The retry loop must therefore carry a refusal forward across attempts: once any attempt reports a non-empty `rejected`, the result is `blocks-refused` whatever later attempts say. **Verified by a unit spec** in `packages/cadre-core/test/` over a `PeerJoinBackfill` double returning `rejected` then clean — this is the one branch where the obvious implementation is wrong, so it earns a test.
- **The member gate refuses the first push.** The vouch's `CadrePeer` insert is what makes the node an authorized member, and the backfill consults the gate at push time; a run can start before the snapshot refresh. Covered by the retry on `denied`. By inspection, plus the scenario, which exercises the real ordering.
- **The node never comes back.** `never-reconnected` after the budget, claim still successful. By inspection.
- **A second claim of the same node while the first is still waiting.** `redialClaimedNode` returns at once for a peer already looping (`claimRedialPeers`); the new wait must not inherit that, or the second caller gets an unwaited claim. Make the identify wait independent of that set. By inspection.
- **`claimNode` on a machine with no control catch-up.** `CadreNodeConfig.controlBackfill` can disable it, and `admitRedeemingDevice` already has this branch. `no-catch-up`, logged once, claim successful. By inspection.
- **This node stops mid-wait.** The wait must end on `_running` going false rather than holding `stop()` for up to 60 s. By inspection — the existing `redialClaimedNodeStep` already reads `_running` and is the shape to copy.
- **Control commits the phone makes after the catch-up.** The node is in the control cohort by then, so they replicate as part of the commit round, and the catch-up's commit-driven trigger re-offers what the node did not sign. This is what makes the invitation's own row and the strand row reach the node after the claim. Verified by the scenario, which publishes the invitation after the claim and then compares the two stores.
- **A `rentNode` whose provider container is slow.** `rentNode` already waits up to 120 s for the node code before `claimNode`; the claim's own wait is added to that, and `rentNode` adds no deadline of its own. Record the new total in `docs/hosting/provider.md` rather than changing it.
- **Three sibling claim scenarios must stay green unchanged.** `node-claim-by-phone`, `cadre-host-join-by-qr` and `provider-container-claimed-by-phone` all await `claimNode`; their wrong-secret and rival-owner arms fail before this step runs. Verified by running them.

## The regression scenario

[PR #81](https://github.com/gotchoices/sereus/pull/81) (branch `answerable-after-claim-regression`) is one new file, `packages/integration-tests/src/scenarios/invitation-answerable-right-after-claim.integration.ts`, and it is the reproduction: a phone founds a closed strand, claims a real cadre-host node, invites at once, polls `readInvitationReadiness` until answerable, reads its own control block store and stops; a joiner redeems; then the node's control store is read from disk and **every control block the phone held must be there, at the phone's revision or later**. Every harness helper it imports exists on `master`.

Land that file, then:

- Make it a plain `it`. It is `it.runIf(process.env.ANSWERABLE_AFTER_CLAIM === '1')` only because on 2.1.0 the loopback race is lost about 1 round in 3 to 9, which is too intermittent to assert; once the invariant is enforced rather than raced, every round must find nothing lacking.
- Default `ROUNDS` to 1 rather than 3, keeping the `ROUNDS=` override. The suite is not gated and runs its files one at a time, and the reason for several rounds was to catch a race that no longer exists. Run it once with `ROUNDS=3` before handing off and report what it found.
- Rewrite its header comment to describe the invariant and where the claim enforces it, not the 2.1.0 race. Per `AGENTS.md`, cite the ticket slug for the history and stop.
- Register it in `docs/contributing/topology-coverage.md`, which is the one place scenario files are listed.

Keep PR #81's own `it` body and assertions; they are the reporter's and they are right.

## Documentation

One home per fact, and no retelling of the diagnosis:

- `docs/cadre/membership.md` → "The owner's side" and "Reconnecting after the restart": the claim waits for the restarted node to take the party's control database and reports whether it did; name the budget and what a failure means for the caller.
- `docs/cadre/control-replication.md` → "Catching up a new machine": the claim is the second place that awaits this push, beside a verified cadre-invite redemption.
- `docs/api.md` (the claim paragraph; say so in the handoff if the error table needs no change): `claimNode`'s result.
- `docs/hosting/provider.md`: the `claiming` step now includes the wait.
- `docs/strands/formation.md` → "Limits and accepted tradeoffs", the existing "Readiness reports only what is readable on the machine asked" item: extend it by one sentence saying a read can be answered by another machine of the party, so an answerable machine is not thereby holding the blocks its own writes need, and name the claim's wait as what keeps a newly claimed machine out of that state. Do not add a second item; that document is size-gated (`yarn check:docs`).

## TODO

- Read gotchoices/sereus#79, including its 2026-12-07 comment, and PR #81's description, if anything above is unclear.
- Add `CLAIM_CATCH_UP_BUDGET_MS` to `control-cohort.ts` with the measurement behind it in its comment.
- Add `ClaimNodeResult` to `types.ts` and export it from the package barrel as its neighbours are.
- Add the awaited catch-up step to `CadreNode`: wait for the claimed node to identify, then `forceCatchUpPeer` with the retry rules above, never throwing out of `claimNode`.
- Change `claimNode` to return `ClaimNodeResult`; log once, and `console.warn` when the database did not land.
- Update `@serfab/cadre-client`'s `claimNode` to log the incomplete reason; leave its result shape alone.
- Update `rent-node.ts` for the new return value.
- Add the unit spec for the carried-forward refusal.
- Land PR #81's scenario, make it a plain `it`, default `ROUNDS` to 1, rewrite its header, register it in the topology coverage map.
- `yarn lint`, `yarn typecheck`, then `yarn workspace @serfab/cadre-core test`.
- Run the new scenario (once at the default, once with `ROUNDS=3`) plus `node-claim-by-phone`, `cadre-host-join-by-qr` and `provider-container-claimed-by-phone`. Foreground, no redirection; add `| tee tickets/.logs/<slug>.test.log` only if you need to grep the output afterwards.
- Update the five documents above and run `yarn check:docs`.
- In the review handoff: the measured wall clock the claim gained, whether `ROUNDS=3` found anything lacking, and whether the fast-path explanation was confirmed or is still unconfirmed.
