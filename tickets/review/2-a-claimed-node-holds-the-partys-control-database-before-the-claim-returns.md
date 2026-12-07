description: Adding an always-on machine to a phone's network now waits until the machine has the network's own settings database, and says plainly when it could not get it, so the machine can save its own records and let guests in even after the phone goes.
architecture: docs/cadre/membership.md#claiming-a-node
files: packages/cadre-core/src/cadre-node.ts (`claimNode`, `catchUpClaimedNode`, `pushControlDatabaseToClaimedNode`, `awaitClaimedNodeIdentified`, `claimCatchUpShortfall`, `claimCatchUpWorthRetrying`, `unrefDelay`), packages/cadre-core/src/control-cohort.ts (`CLAIM_CATCH_UP_BUDGET_MS`), packages/cadre-core/src/types.ts (`ClaimNodeResult`), packages/cadre-core/src/index.ts, packages/cadre-core/src/provider/rent-node.ts, packages/cadre-client/src/sereus/client.ts, packages/reference-app-rn/src/use-cadre.ts, packages/cadre-core/test/cadre-node-claim-catch-up.spec.ts (new), packages/cadre-core/test/cadre-node-dial-past-dead-addresses.spec.ts, packages/cadre-core/test/rent-node.spec.ts, packages/cadre-client/test/sereus/client.spec.ts, packages/integration-tests/src/scenarios/invitation-answerable-right-after-claim.integration.ts (new), docs/cadre/membership.md, docs/cadre/control-replication.md, docs/api.md, docs/hosting/provider.md, docs/strands/formation.md, docs/contributing/topology-coverage.md
difficulty: hard
----

Implemented from `implement/2-a-claimed-node-holds-the-partys-control-database-before-the-claim-returns` ([gotchoices/sereus#79](https://github.com/gotchoices/sereus/issues/79)), which took the second of the reporter's four directions: the claim does not finish until the claimed node holds the claiming machine's control database. The three declined directions and why are in that ticket; nothing here revisits them.

## What changed

**`CadreNode.claimNode` now awaits a catch-up and returns a result.** Everything before the vouch is untouched, and so is the dialing that follows it (the retained dial target, the reconcile kick, `redialClaimedNode`). After those, `claimNode` awaits one new step, `catchUpClaimedNode`:

- wait for the restarted node to identify as serving this party's control database (`identifiedControlPeers`), polled on `CLAIM_RESTART_REDIAL_STEP_MS` steps;
- then `controlBackfill.forceCatchUpPeer(peerId)` — the same primitive `admitRedeemingDevice` awaits for a verified cadre-invite redemption, and for the same stated reason (a run the node's own `peer:identify` started a moment earlier may have been denied, and `catchUpPeer` would answer that in-flight run with an empty result);
- retry while the budget remains, but only for what a retry can fix: a `denied` run, and blocks the node neither accepted nor refused.

`claimNode` returns `ClaimNodeResult` (`holdsControlDatabase`, an `incomplete` reason, and `offered`/`accepted` summed over the attempts). It logs one line either way and `console.warn`s once when the database did not land. **Nothing in the new step throws**: by the time it runs the seed was accepted and the row written, so the claim's three documented failure kinds are past.

`CLAIM_CATCH_UP_BUDGET_MS = 60_000` lives in `control-cohort.ts` beside the two other claim constants, with the two measurements behind it in its comment and a `measured, not derived` lint directive.

**Callers.** `rent-node.ts` carries the result on `RentNodeResult.claim` and logs it. `@serfab/cadre-client`'s `claimNode` keeps its `CadreResult<void>` and logs the incomplete reason through its own logger.

## One change the ticket did not ask for, and why

`@serfab/cadre-client`'s `claimTimeoutMs` default went from 150 s to 210 s. The claim's worst case is now ~115 s of dialling (the per-peer dial budget plus the seed request) plus the 60 s wait, which is outside 150 s. Left at 150 s, a pathological address ordering would make `withTimeout` report `claim-failed` for a claim that had already succeeded — exactly the retry-a-successful-claim failure the ticket's own reasoning rules out. The option's doc comment now names both halves. Its result shape is unchanged.

## Use cases to test, validate, and poke at

**The invariant itself** — `invitation-answerable-right-after-claim.integration.ts`, landed from [PR #81](https://github.com/gotchoices/sereus/pull/81) and now a plain `it` with `ROUNDS` defaulting to 1. A phone founds a closed strand, claims a real cadre-host node, invites at once, polls readiness until answerable, reads its own control block store and stops; a joiner redeems; the node's control store is then read from disk and every block the phone held must be there. Run it with `ROUNDS=3` to repeat. Its header was rewritten to state the invariant and cite this ticket slug for the history; its `it` body and assertions are the reporter's, unchanged.

**The sibling claim scenarios** — `node-claim-by-phone`, `cadre-host-join-by-qr`, `provider-container-claimed-by-phone`. All three await `claimNode`, so all three now include the wait. Their wrong-secret and rival-owner arms fail before the new step runs.

**The carried-forward refusal** — `cadre-node-claim-catch-up.spec.ts`, the one new unit spec. A first run reports a refusal AND a block that got no verdict, so the retry runs; the retry reports every block it offered accepted, because the backfill counts the refused block `alreadyHeld` until the local revision moves. The result must still be `blocks-refused`. This is the branch where the obvious implementation is wrong.

**Worth a reviewer's attention, by inspection only** (each named in the implement ticket's edge-case list, none given a test):

- A `claimNode` on a machine with `controlBackfill: { enabled: false }` returns `no-catch-up` at once, claim successful.
- A node that never comes back gives `never-reconnected` after 60 s, claim successful.
- A second claim of the same node while the first claim's wait runs: `awaitClaimedNodeIdentified` reads only `identifiedControlPeers`, never `claimRedialPeers`, so the second caller waits rather than returning as if the push had happened.
- `stop()` mid-wait: the identify poll ends on `_running`, and the push loop re-checks `_running` after each run before trusting it (see the gaps below).

## Gaps and things I would look at first

- **A refusal reported to a run the claim did not make is invisible to it.** `forceCatchUpPeer` waits out an in-flight `peer:identify` run, and a block that run refused is counted `alreadyHeld` by every later run, so the claim's first attempt reports the store clean with that block absent. On loopback that is the usual shape (`offered=0 accepted=0`, see the measurements below), so the claim's own retry logic is not what is covering this in practice. Parked as a `NOTE:` tripwire at the site in `pushControlDatabaseToClaimedNode` rather than filed: a receiver refuses a control block only on a malformed push or a commit proof it rejects, and the residual case becomes legible through `implement/3-a-control-write-blocked-by-a-missing-block-gets-its-own-refusal`. If a reviewer disagrees that this is conditional, the fix is to have `PeerJoinBackfill` report a peer's remembered refusals.
- **A stop landing just after a clean run reports `push-incomplete` for a node that does hold the database.** The `_running` re-check cannot tell that case from a stopped backfill answering an all-zero result, and it errs toward reporting incomplete. The claim succeeded either way.
- **`push-incomplete`'s meaning was widened by one clause** over the implement ticket's wording: it also covers "this machine stopped before the push settled", rather than adding a sixth reason code for a case an app cannot act on.
- **`docs/strands/formation.md` got a labelled sub-paragraph, not one appended sentence.** The ticket asked for one sentence on the existing "Readiness reports only what is readable on the machine asked" item, but that item is already 114 words against a 120-word gate, so the sentence went into a `**Readable is not held.**` sub-paragraph under the same item. No second item was added, and `yarn check:docs` passes (the document is 5,845 of its 6,000 words).
- **`docs/api.md`'s error table needed no change** — `claimNode` still throws exactly `ClaimRefusedError` and `PeerUnreachableError`. The claim paragraph gained the result; the table is untouched.
- **The reference app surfaces nothing to the user.** `reference-app-rn`'s `claimHostNode` still returns `Promise<void>` and discards the result; only its doc comment was corrected. A reviewer may think that is the wrong place to stop — the backlog ticket `debt-readiness-can-report-answerable-where-a-control-write-cannot-commit` is the readiness-honesty backstop, and nothing here covers the app surface.

## Measurements

- **Wall clock the claim gained: about 4.8 s on loopback.** Measured from `claimNode`'s own debug lines in the new scenario (`DEBUG=sereus:cadre:node`): "accepted the claim" at `07:20:07.395`, "holds this machine's control database (offered=0 accepted=0)" at `07:20:12.161`. `node-claim-by-phone` step 3 ran in 5.2 s and its step 5 (the same owner claiming again, with the node already identified) in 44 ms. Nothing came near the 60 s budget.
- **`ROUNDS=3` found nothing lacking** — 3 of 3 rounds reported "the node lacks 0 of the phone's control blocks", with the joiner forming in 0.5 s, 0.5 s and 3.1 s and zero `Control write abandoned` lines on the node. The phone held 110 control blocks in each round.
- **`offered=0 accepted=0` is the normal result on loopback.** The identify-triggered background run has already pushed the store by the time the claim's own `forceCatchUpPeer` runs, so it finds everything `alreadyHeld`. The value of the wait is that it waits for that run to finish, which is the race the defect was.

## The fast-path explanation: still unconfirmed

The implement ticket asked for the explanation of why readiness answered "answerable" with no gap in some runs — that a control read on the node can be answered by the party's cohort, which while the phone is connected means by the phone, leaving nothing held on the node — to be confirmed or recorded as unconfirmed. **Unconfirmed.** It was not reproduced here, and the fix removes the distinction on the claim path: with the wait in place the node holds the blocks before readiness is ever asked, so a run can no longer show the fast path. Confirming it now would mean reverting the wait and running with `DEBUG=optimystic:coordinator-repo*` on the node. The explanation is recorded as the formation doc's sub-paragraph, stated as the limit it is rather than as a diagnosis.

## Validation run

- `yarn lint` (which includes `yarn check:docs`) and `yarn typecheck` across the monorepo: clean.
- `yarn workspace @serfab/cadre-core test`: 208 files, 2,816 passed, 1 skipped.
- `yarn workspace @serfab/cadre-client test`: 9 files, 86 passed.
- `invitation-answerable-right-after-claim` at the default `ROUNDS` and at `ROUNDS=3`: passed.
- `node-claim-by-phone` (6), `cadre-host-join-by-qr` (6), `provider-container-claimed-by-phone` (8): all passed.
- No pre-existing failures surfaced, so `tickets/.pre-existing-error.md` was not written.
