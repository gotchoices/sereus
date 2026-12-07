description: Adding an always-on machine to a phone's network now waits until the machine has the network's own settings database, and says plainly when it could not get it, so the machine can save its own records and let guests in even after the phone goes.
architecture: docs/cadre/membership.md#claiming-a-node
files:
  - packages/cadre-core/src/cadre-node.ts (`claimNode`, `catchUpClaimedNode`, `pushControlDatabaseToClaimedNode`, `awaitClaimedNodeIdentified`, `claimCatchUpShortfall`, `claimCatchUpWorthRetrying`, `unrefDelay`)
  - packages/cadre-core/src/control-cohort.ts (`CLAIM_CATCH_UP_BUDGET_MS`)
  - packages/cadre-core/src/types.ts (`ClaimNodeResult`)
  - packages/cadre-core/src/peer-join-backfill.ts (the `maxChunkBlocks` chunk-failure NOTE)
  - packages/cadre-core/src/provider/rent-node.ts, packages/cadre-core/src/index.ts
  - packages/cadre-client/src/sereus/client.ts, packages/cadre-client/examples/react-native/CadronList.tsx
  - packages/reference-app-rn/src/use-cadre.ts, packages/reference-app-rn/src/add-node-section.tsx, packages/reference-app-rn/src/provider-store-section.tsx
  - packages/cadre-core/test/cadre-node-claim-catch-up.spec.ts (new), packages/cadre-core/test/cadre-node-dial-past-dead-addresses.spec.ts, packages/cadre-core/test/rent-node.spec.ts, packages/cadre-client/test/sereus/client.spec.ts
  - packages/integration-tests/src/scenarios/invitation-answerable-right-after-claim.integration.ts (new)
  - docs/cadre/membership.md, docs/cadre/control-replication.md, docs/api.md, docs/hosting/provider.md, docs/strands/formation.md, docs/contributing/topology-coverage.md, docs/contributing/device-testing.md
----

# What landed

From [gotchoices/sereus#79](https://github.com/gotchoices/sereus/issues/79), which reported that a phone's invitation was refused for a control block only the phone held. `CadreNode.claimNode` no longer reports success at the vouch. After the dialing it already did, it waits for the claimed node to identify as serving the party's control database, then awaits `controlBackfill.forceCatchUpPeer` — the same primitive a verified cadre-invite redemption awaits — retrying while a 60-second budget lasts for what a retry can fix, and returns a `ClaimNodeResult` saying whether the node took the database and why not. The wait is past the claim's commit point, so it never throws and never fails a claim that succeeded; an incomplete catch-up is logged and warned about once. Implemented by `ticket(implement): a-claimed-node-holds-the-partys-control-database-before-the-claim-returns`; `@serfab/cadre-client` carries the reason into its own log and raised its claim bound to 210 s, `rentNode` carries the result on `RentNodeResult.claim`.

The reproduction from [PR #81](https://github.com/gotchoices/sereus/pull/81) landed as `invitation-answerable-right-after-claim.integration.ts`: a phone founds a closed strand, claims a real cadre-host node, invites at once, goes as soon as readiness says answerable, a joiner redeems, and the node's control store is then read from disk — every block the phone held must be there. The three declined directions from the issue are recorded in the implement ticket and were not revisited.

# Review findings

Read the implement commit's diff before its handoff summary, then read `peer-join-backfill.ts`'s push path, `admitRedeemingDevice`, the identify bookkeeping and the link-budget constants the new budget rests on.

## Found and fixed in this pass

- **A capped catch-up run was treated as unretryable, on a comment that states the opposite of what the code it cites does.** `claimCatchUpWorthRetrying` excluded `capped > 0` as "an answer a repeat would reach again", but `peer-join-backfill.ts` documents the reverse at its own `capped` handling: blocks the peer is known to hold are not offered, so a forced run resumes past the prefix already sent and the next run carries the next `maxBlocks`. A control store past that ceiling (10 000 blocks) would therefore have reported `push-incomplete` after one run that a retry inside the budget would have finished. `capped > 0` now retries, and the comment states the real reason. No behaviour change at today's store sizes, where `capped` is always 0.
- **`push-incomplete`'s documented meaning did not cover two of the cases that reach it** — an oversized block, and a run stopped at the block ceiling with the budget gone. `ClaimNodeResult`'s field doc now names them.
- **The new budget's own comment justified 60 s by fitting inside a 150 s client bound that the same commit changed to 210 s.** Corrected, and it now records that the budget is checked *between* the catch-up's attempts (see the one ticket filed below).
- **Four user-facing surfaces still described the pre-change claim.** `reference-app-rn`'s add-node screen told the reader success "means the node accepted the claim, not that a connection is open", and attributed a claim still running at 20 seconds to addresses that are not answering — a sentence shown to the user. Its rental screen said the same and showed "the node restarts once under this cadre; it then connects by itself" for a claim that has already restarted and caught the node up. `docs/contributing/device-testing.md` quoted the old progress line as the expected result of a manual device test. `@serfab/cadre-client`'s example app said a claim "can take up to two minutes" against a 210 s bound. All four now describe what the claim does; the rental screen's alert reads `RentNodeResult.claim`, which nothing read before, so the one surface that *can* tell the user whether the settings landed now does.
- **The scenario logged its joiner's outcome and asserted nothing about it.** A redemption that never got in — the reported symptom of #79, a refusal outlasting 60 seconds of retries — would have been buried in the log of a green run. The round now records an unformed joiner and the test asserts on it. Re-run: the joiner formed in 0.5 s with no refusals, and the node lacked 0 of the phone's 110 control blocks.
- `@serfab/cadre-client`'s claim result was held in an untyped `let` (an evolving `any`); typed as `ClaimNodeResult`.

## Found and filed

- **`backlog/bug-claim-wait-runs-past-its-budget`** — the 60-second budget is checked between the catch-up's attempts, never during one, and a push whose first chunk landed is not abandoned when the rest go unanswered: it spends one dial-plus-response deadline per remaining chunk. Derived from this repository's constants (a ~105-block store is 7 chunks of 16; each chunk's deadline is a 30 s floor plus transfer allowance plus link time, ~40 s at the default declaration), that is about 4 minutes inside one attempt against a stated minute — which can also outlast `@serfab/cadre-client`'s 210 s bound and report `claim-failed` for a claim that succeeded, the exact outcome that bound was raised to prevent. `peer-join-backfill.ts` already carried this as a tripwire whose stated reason for being acceptable was "invisible to a join"; a claim that awaits the push is what changed that fact, which is why it is filed rather than left. Not reproduced on a run: it needs a claimed node that stops answering after its first chunk. The NOTE at the site, the budget's comment, the client option's comment and `docs/cadre/membership.md` → "Limits and accepted tradeoffs" all now say so and cite the slug.

## Parked, not filed

- **A refusal reported to a run the claim did not make stays invisible to it** — the handoff's own first gap, parked as a `NOTE:` tripwire in `pushControlDatabaseToClaimedNode`. Left there: the condition is genuinely conditional (a receiver refuses a control block only on a malformed push or a commit proof it rejects, neither of which arises between two machines of one party), the NOTE names the fix if it is ever seen, and `implement/3-a-control-write-blocked-by-a-missing-block-gets-its-own-refusal` makes the residual case legible.
- **A `stop()` landing just after a clean run reports `push-incomplete` for a node that does hold the database.** Confirmed by reading: the `_running` re-check cannot distinguish that from a stopped backfill's all-zero result, and errs toward reporting incomplete, which is the safe direction. The claim succeeded either way and no caller can act differently. No change.
- **The claim's residual — a wait that timed out is reported once and nothing retries or reports again** — is already the closing paragraph of `backlog/debt-a-machine-added-by-seed-is-never-known-to-hold-the-control-database`, which owns the same exposure on the two seed paths. Not duplicated.
- **`cadre-node.ts` is 13 343 lines** (`wc -l`), which the new 171 lines add to. Claimed by `backlog/debt-cadre-node-single-file-size`; no new arm needed, the addition is in the class the claim belongs to.

## Checked and found nothing

- **The result's verdict against the push primitive's own accounting.** `uncommitted` and `unmaterialized` are correctly left out of the "clean" test: a block whose latest revision is a delete materializes to nothing and is counted `unmaterialized` by design, so counting it would make every party that ever deleted a control block report an incomplete claim.
- **The three edge cases the implement ticket covered by inspection only.** `controlBackfill: { enabled: false }` returns `no-catch-up` before anything is awaited; a node that never comes back gives `never-reconnected`; a second claim during the first claim's wait reads `identifiedControlPeers` and not `claimRedialPeers`, so it waits rather than returning as though the push had happened. All three read as the ticket describes. A `stop()` mid-wait ends the identify poll on `_running` and on the set being cleared.
- **The 15 s redial window against the 60 s identify wait.** Nothing from the claim path dials between them, but the reconcile pass's own redial ladder (15 s, 30 s, 60 s) and the node's dial back as the seed's minter cover it. No gap worth a change.
- **The new unit spec's layer.** It reaches a private method and hands it a `PeerJoinBackfill` double, which the project's testing rules warn about — kept: it uses the double as input data rather than asserting against it, the branch it pins (a refusal carried across the retry) is the one where the obvious implementation is wrong, and reaching into a `CadreNode`'s internals this way is the house pattern in 46 of this package's 205 specs. No test was added or cut beyond the scenario's assertion above.
- **Docs.** Every document the change touched was re-read, plus the ones it should have touched: `docs/api.md`'s error table is right to be unchanged (`claimNode` still throws exactly `ClaimRefusedError` and `PeerUnreachableError`), `docs/platforms/reference-apps.md` describes the approval and the failure mapping and needed nothing, and `docs/strands/formation.md`'s labelled sub-paragraph is the right shape against its 120-word list-item gate. The one stale document found is in the fixed list above.
- **The fast-path explanation remains unconfirmed**, as the handoff says. It cannot be reproduced on the claim path any more — this run's readiness answered answerable 0.2 s after the invite with the node already holding every block — and confirming it would mean reverting the wait. Recorded in the formation doc as the limit it is; not pursued.

# Validation

- `yarn lint` (includes `yarn check:docs`: 75 files OK) and `yarn typecheck` across the monorepo: clean.
- `yarn workspace @serfab/cadre-core test`: 208 files, 2 816 passed, 1 skipped.
- `yarn workspace @serfab/cadre-client test`: 9 files, 86 passed (after `yarn workspace @serfab/cadre-core build`, which its stale-build guard requires once cadre-core's source moves).
- `yarn workspace @serfab/reference-app-rn test`: 20 files, 180 passed.
- `invitation-answerable-right-after-claim`: passed, 20.3 s — joiner formed in 0.5 s, no refusals, 0 of 110 control blocks lacking, 0 `Control write abandoned` lines on the node.
- `node-claim-by-phone`: 6 steps passed (the claim itself 5.3 s; the same owner claiming an already-identified node again 42 ms).
- No pre-existing failures surfaced, so `tickets/.pre-existing-error.md` was not written.
