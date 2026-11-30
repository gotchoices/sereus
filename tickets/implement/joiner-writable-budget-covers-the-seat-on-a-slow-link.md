description: On a deliberately slow, busy phone-like link, a new member of an invitation-only workspace takes about six to eight minutes to become able to write — close enough to the ten minutes one test allows that the test fails when the machine is busy. Measuring showed the time is spent as designed, so the test's allowance and the documentation's claims about how long that wait is both need to match what it actually costs.
architecture: docs/strands/membership.md
files: packages/integration-tests/src/scenarios/joiner-first-commit-over-slow-relay.integration.ts (`FIRST_SYNC_MS` and its NOTE, the file's doc comment), docs/strands/membership.md ("Limits and accepted tradeoffs", the item "A joiner waits for its seat before it may write"), docs/strands/formation.md ("Joining: no writes before the first sync" → "What the app sees"), packages/cadre-core/src/strand-instance-manager.ts (`loopDatabase`, one comment only)
difficulty: easy
repro: verified
----

# The joiner's writable budget does not cover the seat it now waits for

## What was found

`joiner-first-commit-over-slow-relay`'s restart arm failed its first `whenStrandWritable` at `FIRST_SYNC_MS` (600 s) during release prep. The red itself did not come back: the arm passed in four runs alone. What was measured instead is how long that wait really is, and the two hypotheses the fix ticket carried are both **wrong** — neither needs further investigation:

- **The redemption does commit.** The joiner's admission proof under its invitation key is granted by the founder about 20 s after the strand launches (the proof under the party's own membership key is refused first, as it must be — the party has no `Member` row yet — and the presenter's second proof places). `consumeInvite` then commits.
- **The decision does reach the app.** `decide('seated')` → the pass's `finally` → `releaseMembershipPublishHold` → `publishToApp` fired in every run, in the same millisecond as the pass ended.

There is no hang and no missing answer. The joiner's path to writable is a strictly serialized chain of network work, and it now costs close enough to what the arm allows that a busy machine goes over.

## Where the time goes

Four runs of the failing arm alone on an otherwise idle box, 2026-11-30, under the arm's own conditions (20 ms per-frame cap, event loop 70% busy). Logs in `tickets/.logs/joiner-not-writable.repro{1..4}.log`; run 4 carries the full decomposition because it was run with `DEBUG=sereus:cadre:timing` as well.

| phase | run 2 | run 3 | run 4 |
| --- | --- | --- | --- |
| first build attempt, refused `cohort-unreachable` | 19 s | 19 s | 19 s |
| `strandDatabase.initialize` on the retry | — | — | 48 s |
| first-sync probe (one tree-refreshing read per table) | — | — | 215 s |
| launch → first-sync gate opens, total | 252 s | 272 s | 282 s |
| `Member` + `ConsumedInvite` commit | 35 s | 167 s | 38 s |
| own `MemberPeer` commit | 48 s | 28 s | 27 s |
| sibling reconcile + control `StrandPeer` publish | — | 0.02 s | 0.02 s |
| **joiner writable** | **355 s** | **469 s** | **353 s** |

Run 1 measured 357 s. So four of four passed, and the worst was 469 s against a 600 s budget — a 1.3x margin, which a loaded box spends. That is the failure: a budget too close to the work, not a stall.

The file's doc comment records first sync as 147 s to 239 s over seven runs on 2026-11-21. That figure is the third arm's, but the join it measures is the same shape on the same link as the restart arm's, and it predates `joiner-is-seated-before-its-database-is-published` (landed 2026-11-29), under which the same wait also covers the party's seat and this machine's binding. Those two commits are the 65 s to 195 s the table shows; the first-sync part of the chain is unchanged in kind, and the launch-to-gate figures above (252–282 s) sit modestly above that 2026-11-21 range, which is machine and load, not a second regression.

## Why none of it can be moved off the critical path

Three plausible shortenings were checked and each is closed:

- **Release the hold as soon as the seat is decided, before the binding commit.** Gains nothing. A membership write is one `db.exec(…, { transaction: true })`, which holds Quereus's execution mutex for its whole duration (`execStrandTransaction` in `strand-membership-writer.ts` says so and says why), so an app write issued during it would simply block behind it for the same seconds. It would also undo what `joiner-is-seated-before-its-database-is-published` was for — `addStrand` resolving means the join is finished, not started.
- **Run the membership loop against the gated database once the `Strand` tables are held, overlapping the seat with the remaining `App`-table probes.** The probe order would allow it (`writableTables` reads the `Strand` tables before the `App` ones, and writing a table whose collection is fetched is exactly what the gate permits), but the same execution mutex means a probe read and a membership write cannot run at once. The total is unchanged, so there is nothing to overlap.
- **Merge the two membership commits into one.** Declined by design, with an accepted-tradeoff `NOTE:` at the site in `strand-membership-reconciler.ts` (`attempt`) whose revisit condition — Optimystic offering an all-or-nothing multi-collection commit — has not tripped.

The per-read cost itself is the mechanism `blocked/decide-link-deadlines-from-measured-response-time` describes and the maintainer has already accepted a rule for: requests are abandoned at deadlines counted in declared round trips while their answers sit in the send queue, and each re-send lengthens that queue. This run shows it directly — the joiner's peer-join block catch-up gave up three times in a row ("dial budget 21500ms, response budget 13000ms"), so instead of taking the founder's push in one go the joiner pulled every collection one read at a time, which is the 215 s probe. The gate's serialized reads are themselves an accepted tradeoff with its own `NOTE:` (a committed read would not refresh a tree it has never synced, and would open the gate onto a fork).

So **no cadre-core behaviour change is called for**. Do not go looking for one. The one cadre-core edit worth making is a comment: the overlap idea above is the one a future reader will have at `StrandInstanceManager.loopDatabase`, whose comment already explains why the first-sync gate's database is excluded from what the loops read. Add a `NOTE:` there saying that overlapping the seat with the remaining probes would gain nothing while Quereus serializes statements on one `Database`, and that the condition to revisit on is Quereus running them concurrently.

## What to change

**The arm's budget.** `FIRST_SYNC_MS` 600_000 → 1_200_000, which is about 2.5x the worst measured run, the margin the constant's own comment claims. Rewrite its NOTE to carry the decomposition above rather than the first-sync range alone, and to say what was checked and closed, so the next reader who times out here does not repeat these four runs. The constant is read by every arm; on the loopback, 100 ms and made-alone arms writable lands in seconds, so each arm's own per-test timeout (900_000 or 1_800_000) still bounds it first and needs no change — say so in the NOTE rather than raising them.

**The file's doc comment.** The sentence recording first sync as 147–239 s is now describing a different wait from the one the arm measures. Replace it with the measured figures and make clear the wait covers the sync, the seat and this machine's binding.

**`docs/strands/membership.md` → "Limits and accepted tradeoffs".** The item "A joiner waits for its seat before it may write" claims the redemption costs "under a second on a local network, tens of seconds on a slow link". The slow-link half is wrong by an order of magnitude: on the measured link the seat and binding commits cost 65 s to 195 s, on top of a first sync of 250 s to 280 s. Correct it, keep it to one claim plus its reason as the doc's rules require, and name what the cost is made of rather than restating the table. A second item, or a labelled sub-paragraph, is the right shape if one item cannot carry both the cost and its consequence.

**That consequence, which no doc states today**: on such a link the whole wait exceeds `DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS` (6 minutes), so a closed-strand joiner's `addStrand` is expected to reject once with the retryable `StrandAwaitingFirstSyncError` before the strand becomes writable, and `strand:writable` is what the app should be waiting on. `docs/strands/formation.md` → "What the app sees" already says one budget covers both reasons the database can be withheld and that the remedy is the same; it should also say that on a congested link a closed-strand join is expected to need it.

**Do not raise `DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS`.** It is an app-facing default, the rejection it produces is retryable and documented, and lengthening it would only delay the app's first "not yet". If a maintainer wants it raised anyway, that is a decision for `blocked/`, not this ticket.

## Tests

No new test. Nothing here changes behaviour: the deliverable is a test budget, a scenario doc comment, two documentation claims and one source comment. The reproduction already exists as the arm itself.

## Validating this

The whole file is six arms, each up to eight minutes, so it cannot be run in one foreground call inside the 10-minute idle limit. Run the affected arms one at a time, each in its own call — `-t` is a regular expression:

```
yarn workspace @serfab/integration-tests exec vitest run src/scenarios/joiner-first-commit-over-slow-relay.integration.ts -t 'kept storage$'
yarn workspace @serfab/integration-tests exec vitest run src/scenarios/joiner-first-commit-over-slow-relay.integration.ts -t 'still on the slow link$'
yarn workspace @serfab/integration-tests exec vitest run src/scenarios/joiner-first-commit-over-slow-relay.integration.ts -t 'busy event loop$'
```

The loopback, 100 ms and made-alone arms are unaffected by the budget and run in well under a minute each; take them together in one more call if you want the file green end to end.

## TODO

- Raise `FIRST_SYNC_MS` to 1_200_000 and rewrite its NOTE with the decomposition, what was checked and closed, and why the faster arms' own test timeouts are left alone.
- Update the scenario's doc comment so the recorded figure is the post-seat-hold wait and says what it is made of.
- Correct the "A joiner waits for its seat before it may write" limit in `docs/strands/membership.md`, and add the retryable-rejection consequence where `docs/strands/formation.md` → "What the app sees" owns it.
- Add the overlap `NOTE:` at `StrandInstanceManager.loopDatabase`, beside the comment that excludes the gated database.
- `yarn lint` (ESLint plus `check:docs`) — the doc edits are inside a word-and-paragraph budget.
- Run the three slow arms above, each in its own foreground call, and record each one's writable time in the handoff.
- Run `strand-workload-on-a-phone-link` (both arms), which is the seat hold's own scenario, to confirm nothing here moved it.
