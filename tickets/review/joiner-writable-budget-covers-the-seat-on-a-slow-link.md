description: On a deliberately slow, phone-like link a new member of an invitation-only workspace takes about six minutes to become able to write, which was close enough to the limit one test allowed that the test failed on a busy machine. The test's allowance was raised to match what the wait actually costs, and the documentation now says how long it is and what an app should expect.
architecture: docs/strands/membership.md
files: packages/integration-tests/src/scenarios/joiner-first-commit-over-slow-relay.integration.ts, docs/strands/membership.md, docs/strands/formation.md, packages/cadre-core/src/strand-instance-manager.ts
----

# Review: the joiner's writable budget now covers the seat it waits for

No behaviour changed. The deliverable is one test constant, two comment rewrites, two documentation claims and one `NOTE:`. The fix ticket's own investigation (four timed runs, three shortenings checked and closed) is the evidence; this stage re-measured rather than re-investigated.

## What changed

**`packages/integration-tests/src/scenarios/joiner-first-commit-over-slow-relay.integration.ts`**

- `FIRST_SYNC_MS` 600_000 → 1_200_000. Its NOTE now carries the measured range, the decomposition of where the time goes, the three shortenings that were checked and closed (publish hold released early, membership loop against the gated database, merged membership commits), and why the fast arms' own per-test timeouts (900_000 / 1_800_000) are left alone — on loopback and at 100 ms writable lands in seconds, so this constant is never their binding gate.
- The file's doc comment no longer records first sync alone as 147–239 s. It records the wait to writable as measured now, and says the wait covers three things: the first sync, the party's seat, and this machine's binding — the last two added by `joiner-is-seated-before-its-database-is-published`.

**`docs/strands/membership.md` → "Limits and accepted tradeoffs".** "A joiner waits for its seat before it may write" kept its claim and its rejected-alternative reason, but lost the wrong cost figure ("tens of seconds on a slow link"). A second item beside it, "On a congested link that wait is minutes", carries the cost and what it is made of, and links to formation.md for what the app sees. Split into two items because the doc's rule is one claim plus its reason per item.

**`docs/strands/formation.md` → "What the app sees".** The `StrandAwaitingFirstSyncError` item now says that on a congested link that rejection is the expected first answer, not an exception, and that such a joiner should wait on `strand:writable`.

**`packages/cadre-core/src/strand-instance-manager.ts`.** A `NOTE:` on `loopDatabase`, beside the comment that already explains why the first-sync gate's database is excluded: overlapping the seat with the gate's remaining probe reads would gain nothing while Quereus runs one statement at a time per `Database`; revisit if Quereus runs them concurrently.

`DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS` was deliberately not raised — it is an app-facing default whose rejection is retryable and now documented.

## Tests

No new test, and none was owed: nothing here changes behaviour, and the reproduction is the arm whose budget was raised. The arms were re-run instead.

## What was run

`yarn lint` (ESLint plus `check:docs`) — clean. The doc edits are inside the 120-word item budget, and membership.md is back under its 6,000-word document budget (it had ~14 words of headroom, so both items were written tighter than the single item they replace). `tsc --noEmit` on cadre-core — clean; cadre-core rebuilt so the integration suite ran against the edit.

Each slow arm in its own foreground call, writable time from each run's own log in `tickets/.logs/joiner-writable-budget.*.log`:

| arm (`-t`) | result | joiner writable |
| --- | --- | --- |
| `busy event loop$` | pass, 415 s | 356.1 s |
| `kept storage$` | pass, 419 s | 338.2 s |
| `still on the slow link$` | pass, 387 s | 331.2 s |

The three fast arms together (loopback, 100 ms, made-alone): all pass, 32 s of test time; writable at 5.7 s and 8.7 s, which is why their own timeouts still bound them.

`strand-workload-on-a-phone-link`, the seat hold's own scenario: loopback arm passes. Its phone arms are opt-in behind `STRAND_WORKLOAD_PHONE=1`; with that set, the seating arm passes (B writable 324.0 s, seat written on attempt 1 in 19.2 s — the same shape as the table above), and the workload arm ran 8 rounds in 133.1 s with no round failures and converged. Nothing here moved the seat hold.

## Known gaps, honestly

- **One red, and it is not this ticket's**: `strand-workload-on-a-phone-link`'s phone workload arm is declared `it.fails` ("Expected to fail today … when this passes, make it a plain `it`") and in this run nothing failed, so vitest reports the inverted expectation as a failure. Recorded in `tickets/.pre-existing-error.md` for the triage pass. One green run is not grounds for flipping the arm: whether operations fail on that link is a race, so that needs a measured series. A reviewer who re-runs that arm may well see it red (= passing its expectation) instead.
- **The raised budget is justified by seven runs on one machine**, all on 2026-11-30: three in the fix stage's investigation plus the four above (331 s to 469 s). 1_200_000 is about 2.5x the worst of them. A slower box could still exceed it; nothing here makes the wait shorter, and the NOTE says where to look rather than to raise the constant again.
- **The three closed shortenings were verified by reading, not by experiment.** Each rests on Quereus holding its execution mutex for a whole `{ transaction: true }` statement, which `execStrandTransaction` in `strand-membership-writer.ts` documents. A reviewer who doubts the mutex claim should check that comment and the Quereus side; if it is wrong, the `loopDatabase` NOTE and part of the `FIRST_SYNC_MS` NOTE are wrong with it.
- **`docs/strands/membership.md` is 17 words under its document budget.** The next addition to that document will need a split, and this change did not do one.
- **No tripwires were parked beyond the `loopDatabase` NOTE.** The link-budget mechanism that makes each probe read a pull rather than a push is already `blocked/decide-link-deadlines-from-measured-response-time` and was not re-filed.

## How to validate

```
yarn lint
yarn workspace @serfab/integration-tests exec vitest run src/scenarios/joiner-first-commit-over-slow-relay.integration.ts -t 'busy event loop$'
yarn workspace @serfab/integration-tests exec vitest run src/scenarios/joiner-first-commit-over-slow-relay.integration.ts -t 'kept storage$'
yarn workspace @serfab/integration-tests exec vitest run src/scenarios/joiner-first-commit-over-slow-relay.integration.ts -t 'still on the slow link$'
```

One slow arm per call: the file is six arms of up to eight minutes and will not fit one 10-minute idle window. Each arm prints `joiner writable after …`; a run that reaches writable anywhere near 1_200_000 ms is a real regression, not this budget being tight.
