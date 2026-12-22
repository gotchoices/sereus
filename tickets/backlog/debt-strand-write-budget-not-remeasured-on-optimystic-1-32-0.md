description: One test checks how much storage work a single row write costs, and the figures it was last checked against came from the previous version of the storage library. The check could not be re-run because a neighbouring project was mid-edit.
architecture: docs/contributing/testing.md
files: packages/cadre-core/test/strand-solo-write-budget.spec.ts
tradeoffs: The spec is two-sided with headroom and runs in the normal test suite, so a figure that moved past its budget announces itself as a red test anyway — a maintainer may reasonably decide the next person to run cadre-core's suite is soon enough, and that a provenance string naming the previous version costs nothing.
----

# `strand-solo-write-budget` has not been measured against Optimystic 1.32.0

## What is unverified

`strand-solo-write-budget` asserts measured storage-operation and block counts for launching a strand and writing a row to an app table, against budgets with headroom. Every figure in it was last measured at Optimystic 1.31.0 on 2026-11-30, and the spec records that run in its own provenance constants. The repository has since moved its floor to Optimystic 1.32.0 (`adopt-optimystic-1-32-0`), and the linked sibling checkout the suites actually run against moved with it, so the figures are unconfirmed against the substrate in use — in either direction.

The two control-side budget specs are in the same position, but they are already claimed: `implement/2-control-extension-row` re-measures `control-start-storage-op-budget` and `control-founding-consult-budget` and sets their new figures as part of its own change. This spec is the one nothing open touches.

## Why it could not be done in place

Both the implement and the review pass of `adopt-optimystic-1-32-0` tried. The stale-build guard aborts every cadre-core run before the first test, because the linked `../quereus` checkout has edits newer than its last build — its own work is in progress there. `tickets/rules/sibling-repos.md` forbids building a sibling from this repository, so nothing was built and no measurement was taken.

**This ticket is runnable as soon as `../quereus` has been built by its owner, and not before.** Promote it to `implement/` then.

## What the work is

Run the spec. It is two-sided with headroom already, so a figure that drifted slightly still passes.

**Do not widen a budget.** If a figure moved, that is a provenance edit — the `BASELINE_UPSTREAM` and `MEASURED_ON` constants and the prose explaining them — not a budget edit. The spec states the convention in its own comments: a constant stays at the run that last *moved* it, so a measurement that comes back unchanged means no edit at all. The review of `adopt-optimystic-1-31-0` already had to undo one re-dating of figures that had not moved; that history is in `complete/adopt-optimystic-1-31-0`.

## Measured on Optimystic 1.35.0 (2026-12-21)

The review of `adopt-optimystic-1-35-0` ran the spec against linked Optimystic 1.35.0 and Quereus 6.4.0: launch 424 operations over 42 blocks, insert 88 over 2, select 0. Every figure equals its recorded baseline, so by the spec's own convention there is nothing to edit. Nothing is left to do here; this ticket can be closed.
