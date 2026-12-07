description: A machine that turns a guest away because part of its own network's settings database cannot be read there now says so with a refusal of its own, instead of reusing the code it sends for a passing hiccup. Three documentation tables and the five app wording lists match.
architecture: docs/strands/formation.md#formation-rejection-codes
files: packages/cadre-core/src/member-redemption.ts, packages/cadre-core/src/strand-formation-rejection.ts, packages/cadre-core/src/cadre-invite-protocol.ts, packages/cadre-core/src/owner-grant-protocol.ts, packages/cadre-core/test/member-redemption-write-refusal.spec.ts, packages/cadre-core/test/strand-formation-protocol.spec.ts, packages/reference-app-rn/src/join-failure.ts, packages/reference-app-rn/src/owner-keys.ts, packages/reference-app-ns/src/join-failure.ts, packages/reference-app-web/src/lib/join-flow.ts, packages/reference-app-web/src/lib/owner-grants.ts, docs/strands/formation.md, docs/cadre/membership.md, docs/cadre/owner-keys.md
----

Landed from [gotchoices/sereus#79](https://github.com/gotchoices/sereus/issues/79), implemented in `ticket(implement): a-control-write-blocked-by-a-missing-block-gets-its-own-refusal` and reviewed in this ticket.

## What shipped

A redemption's write into the control database reads the collection it writes to. On a machine that cannot produce an answer for one of those blocks — nothing here holds it and its holder cannot be asked, or the records are here and cannot be reassembled — that read fails with Optimystic's `BlockUnavailableError`, and the refusal the asker used to receive said either "the write failed transiently" or "internal error". Both were untrue.

`writeFailureRefusal` in `member-redemption.ts` — the one function all three redemption protocols classify a control-write failure with (the strand-formation responder, cadre invitations, owner grants) — now answers a third code, **`control-data-unreachable`**, for exactly the block-unavailability reasons no retry at this machine can improve on (`named-by-log`, `claimed-elsewhere`, `unmaterializable`). The two reasons a retry can improve on (`peers-unreachable`, `cohort-unreachable`) keep answering `conflict`, because the write loop's own classifier claims them first; the new test pins that order, which is the load-bearing part of the change.

The code is retryable in all three protocols, because retryable on the wire means "the asker's next machine", which is the move that can work. A final code would make a joiner give up on a party whose other machines can answer.

Also landed: one row in each of the three rejection-code tables (`docs/strands/formation.md`, `docs/cadre/membership.md`, `docs/cadre/owner-keys.md`), and a line in each of the five reference-app wording maps, which are total by design so a new code fails typecheck until it has words.

## Review findings

### Read and run

- The implement diff against the plan: one classifier site, three code unions and their retryable tables, three doc rows, five app wording lines. No per-protocol logic was added, which is right — the same failure reaches all three.
- **The reason split is exhaustive and non-overlapping.** `BlockUnavailableReason` upstream has exactly five members; `isCohortUnreachableRead` (the set `reportsUnreachableCohort` claims) holds two of them; the new code takes the other three. Nothing is left unclassified and nothing is claimed twice.
- **The branch order.** `isRetriableControlWriteFailure` runs three vetoes before any claim, so a chain a veto declined falls through to the new test even when the block reason was one a retry could improve on. The implementer parked that as a tripwire; it is still only a wording inaccuracy (all three codes are retryable, and each redemption is keyed by the holder's usage stamp, so no retry writes a second row), and the `NOTE:` now names all three vetoes rather than two of them.
- **Totality across the repo.** Grepped every structure keyed on the three unions: the four retryable tables and the five app wording maps are all that exist. `cadre-cli`, `cadre-host`, `cadre-provider`, `cadre-client` and `cadre-rn` print a code beside its reason rather than mapping it, so they needed nothing. `packages/cadre-rn/README.md` names an illustrative pair of codes, not a table, and was left alone. No app-side map is keyed on the formation code union at all.
- **Retryable means the next machine in all three protocols**, formation included (`shouldTryNextMachine`, `dialFormationByMachine`): a retryable refusal hands over to the next machine of the inviting party and only a final one ends the call. So `true` is the entry that matches the reason given for it.
- **The hold cannot turn this state into a longer wait.** `FormationHold.walk` swallows a throw from its own reads and lets the normal path answer, so a machine in this state still reaches the write and answers the new code rather than holding for its whole allowance.
- **The operator record the formation doc claims is real.** `refuseProvisioning` writes one `console.warn` per refused session naming the code and the underlying failure, so adding `control-data-unreachable` to that doc's "learnt only by attempting the write" list is accurate.
- **Membership-invite issuance cannot be mislabelled by the new wording.** Every throw from `issueBoundMembershipInvite` is caught and named there (`host-strand-not-running`, `host-party-key-missing`, `host-strand-invite-refused`, `host-strand-must-be-recreated`, `host-strand-unavailable`), so a host-strand-database failure never reaches `writeFailureRefusal` to be called a control-database one.
- `yarn lint` (the doc check included: 75 files OK, every new table cell inside the 50-word budget), `yarn typecheck`, `yarn workspace @serfab/cadre-core test` (209 files, 2818 passed, 1 pre-existing skip), and the three reference-app suites whose wording maps changed (`reference-app-rn` 180, `reference-app-ns` 72, `reference-app-web` 11) all pass. No pre-existing failure surfaced, so `tickets/.pre-existing-error.md` was not written. The integration scenarios the implement stage ran were not re-run: this pass changed no behaviour, only comments and refusal text, and no scenario asserts on either.

### Fixed in this pass

- **The new refusal's words were untrue for one of the three reasons it covers.** Every sentence — the shared wire reason, the three per-protocol union comments, the three doc cells and the five app lines — said the machine "lacks part of the control database and the machine holding it cannot be asked". That is the `named-by-log` and `claimed-elsewhere` shape; for `unmaterializable` the records are *here* and cannot be reassembled, so the sentence was false and the advice it gave a user ("try again when that machine is online") pointed at a machine that is not the problem. This ticket exists because the old two sentences were untrue, so shipping a new one untrue for a third of its cases repeats the defect in miniature. All of them now say the database "cannot be read on this machine", which is true for all three reasons, and the doc cells and the union comments name both shapes. The specific upstream reason still reaches an operator verbatim through the refusal's own log line, which is where mechanism detail belongs.
- **The `NOTE:` on the vetoed-chain tripwire named two of the write classifier's three vetoes.** Broadened to name all three (possibly-stored write, indeterminate commit, full cohort), since all three land in the same bucket with the same consequence.

### Tripwires

- **Only a failure that reaches `writeFailureRefusal` gets the new code; the reads *before* the write still answer `internal` for the same unavailable block** — `MemberRedemptionHandler.readHeld`, whose throw the handler answers with the protocol's fixed `internal` refusal, and the formation responder's own token read in `StrandFormationManager.validateToken`. Behaviour is unaffected (both are retryable, so the asker still moves to the next machine); only the words are generic, and the reported failure was in the write. Parked as a `NOTE:` at the shared reason constant in `member-redemption.ts`, naming both sites and saying to give each a classifier rather than widening this one if a machine in this state is ever seen refusing there.

### Considered and left alone

- **Moving `reportsUnavailableBlock` beside `reportsUnreachableCohort` and `reportsCohortOutOfSpace` in `control-retry.ts`.** Those two live there because *both* retry classifiers share them, and that comment says so; this one has a single consumer and is not a retry classifier. Left where its caller is.
- **Making the branch order-independent** (test `BlockUnavailableError` *and* not a cohort-unreachable read, so the two branches no longer depend on running in sequence). It would only partly retire the vetoed-chain tripwire, the order is both commented and pinned by a test, and rewriting working tested code for that is churn.
- **`causeChain(error)` is walked twice** on a failure — once inside the retriable check, once for the new test. A failure path, over a chain of a handful of links.

### Tests

Both of the implement stage's new tests were kept: they pin which block reasons a retry can improve on, which is the specification here, and they are the pair that breaks if the two branches are ever reordered. No test was added — nothing else in the change branches: the three code unions and their retryable tables and the five app wording maps are `Record`s over their unions, so a missing entry is a type error, and the doc tables are checked by `yarn check:docs`. No test was cut.

### No tickets filed

Nothing crossed the filing bar. The one conditional concern is the tripwire above, which is knowledge rather than queued work, and the two wording defects were small enough to fix in this pass. The gap the implement handoff was honest about — no scenario exercises the new code over the wire — stays open deliberately: reaching it means standing up a node with a deliberately unreplicated control collection and cutting off its holder, the state `implement/2-a-claimed-node-holds-the-partys-control-database-before-the-claim-returns` removes the main route into, and what would be covered is plumbing a total `Record` already enforces.
