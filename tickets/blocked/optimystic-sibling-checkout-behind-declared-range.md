description: This machine's local copies of the Optimystic and Quereus libraries do not match what Sereus is written against, and one of them has not been rebuilt since it was updated. Nothing in this repository can run its tests until somebody who owns those copies decides which version each should sit at and rebuilds it.
files:
  - ../quereus (sibling checkout; `main` at 796a4de9d, version 6.1.0, built 2026-12-01)
  - ../optimystic (sibling checkout; `main` at 0fb2a5b93, version 1.31.0, actively being committed to)
  - package.json (root `resolutions` link `@optimystic/*` and `@quereus/*` to the sibling checkouts)
  - packages/cadre-core/package.json (declares `@quereus/quereus` `^5.7.1`, `@optimystic/db-core` `^1.31.0`)
  - packages/cadre-core/src/link-budget.ts (imports `Libp2pConnectionTimeouts`, which the linked Optimystic calls `Libp2pConnectionLimits`)
  - packages/cadre-core/src/control-write-retry.ts (imports `PeersIncompleteError`, reads `.phase`)
  - scripts/check-dep-ranges.mjs (the gate that reports the declared-range drift)
  - test-harness/build-freshness.ts (the stale-build guard, which is what now refuses every suite)
difficulty: easy
repro: verified
----

# Dependency outside this repo: the `../optimystic` and `../quereus` checkouts are out of step with sereus HEAD

**Blocked category:** a dependency outside this repo. **Unblocks when:** the owner of the sibling checkouts on this machine settles which revision each sits at and rebuilds it — specifically, a `../quereus` whose `dist` is newer than its `src` and whose version the declared ranges admit, and a `../optimystic` that exports the names `packages/cadre-core/src` imports. See "Update 2026-12-08" for the current state, which is no longer the one the rest of this ticket describes.

## Observed 2026-12-09 01:00: both siblings built, and on Quereus 6 our suites start but fail

- **Both siblings are fresh now.** `../optimystic` adopted Quereus 6: its Quereus plugin declares `@quereus/quereus` `^6.1.0`. Its dists were rebuilt at 00:35–00:38, after every src edit. The stale-build guard passes.
- **Quereus 6 is not drop-in for sereus.** `yarn workspace @serfab/cadre-core test` gives 64 failed and 2788 passed, in 16 of 213 files. Log: `tickets/.logs/1-strand-activity-detector.test.log`, until it ages out.
  - Eleven failures throw at commit with `ConstraintError: CHECK constraint failed: Authorized`, and with no other constraint name. The other 53 are assertions downstream of a refused write.
  - So a control-schema `Authorized` check that passes on Quereus 5 fails on 6. The likely suspects are the deferred-check path (`DeferredConstraintQueue`), `committed.<Table>` reads, `context.*` values and `party_id()`. This was not narrowed further.
  - The runner's `.pre-existing-error.md` reported this, and the triage pass that should have filed it was interrupted (`ticket(implement): strand-activity-detector (partial — salvaged …)`), so the finding is recorded here instead.
- **Arm B is unchanged:** `Libp2pConnectionTimeouts` is still absent from `../optimystic`'s `db-p2p`, and the only cadre-core typecheck error is that import.
- **The decision now has a clear default:** adopt Quereus 6 in sereus, because Optimystic has moved and pinning back to 5.7 would mean pinning Optimystic back too. That is a planned ticket: raise the six ranges, find why `Authorized` fails on 6, and take the `Libp2pConnectionLimits` rename.

## Observed 2026-12-09 00:10 by the tending agent

- **Arm A's freshness half has cleared:** `../quereus/packages/quereus/dist` was rebuilt at 2026-12-08 23:54, after its newest `src` (23:15). The major-version half is still open: the linked Quereus is 6.1.0 and sereus declares `^5.7.1`.
- **`../optimystic` is now the stale one:** it has uncommitted edits in `packages/quereus-plugin-optimystic` (`package.json`, `optimystic-module.ts`, `schema/*`), which looks like Quereus 6 adoption in progress. Their dist is older than the edits, so the guard now refuses `@optimystic/quereus-plugin-optimystic`.
- **Arm B is unchanged:** `Libp2pConnectionTimeouts` is still absent from the built `db-p2p`.

**What Arm A now costs, measured 2026-12-09 (`strand-activity-detector` implement and review passes).** `../quereus` has since been rebuilt, so the suites start, and `yarn workspace @serfab/cadre-core test` reports **64 failed / 2,790 passed / 1 skipped across 16 files** on an otherwise green tree. Every throw at commit names the same constraint, `CHECK constraint failed: Authorized`, raised inside the sibling's own `deferred-constraint-queue.ts`; the remaining failures are assertions downstream of that refused write. `packages/cadre-core/test/control-constraint-helpers.ts` already carries a `NOTE:` saying to diagnose exactly this as an engine reporting change and never to widen the accepted-name list to make the suite green. So rebuilding the checkout did not resolve Arm A, it only moved the symptom from "no suite can start" to "the control and strand signature-constraint suites fail" — the decision this ticket parks is unchanged. The full file list and the confirm protocol are the 2026-12-09 delta in `tickets/.pre-existing-known.md`.

## Update 2026-12-08: the checkouts moved, and the block is now the reverse of the original one

Everything from "What fails" down was written when both checkouts were BEHIND what sereus declares. They have since moved past it, and the two gates now fail for different reasons. The decision is the same one — which revision each checkout sits at, and who rebuilds it — so this is a second arm on this ticket rather than a new one. The original arm's facts are kept below as the record of how the first instance was diagnosed.

**Arm A — `../quereus` is at 6.1.0 and has not been rebuilt, so no suite in this repository can start.** The checkout is clean on `main` at `796a4de9d` ("chore: release v6.1.0", 2026-12-07 22:29 -0700) and `packages/quereus/package.json` says `6.1.0`. Its `src` files carry mtimes of 2026-12-08 23:15 — a checkout or pull rewrites mtimes — while the newest file anywhere in its `dist` is from 2026-12-01 11:05. So the stale-build guard refuses, and `tickets/rules/sibling-repos.md` forbids building it from here. Verified in two workspaces, and the guard runs from every suite's `globalSetup`, so it is all of them:

```
$ yarn workspace @serfab/cadre-core exec vitest run test/control-schema-versions.spec.ts
Error: Stale build detected: these tests run real compiled output.
  - @quereus/quereus: dist is stale — src was edited after the last build. It is a linked sibling,
    read-only from this repository: do not build it from here (tickets/rules/sibling-repos.md) …
$ yarn workspace @serfab/quereus-plugin-sereus exec vitest run test/write-errors.spec.ts
(the same refusal)
```

There is a second, larger question folded into this arm: **6.1.0 is a MAJOR version sereus has not adopted.** Six packages declare `@quereus/quereus` `^5.7.1` (`cadre-core`, `integration-tests`, `quereus-plugin-sereus`, and the three reference apps), and `node scripts/check-dep-ranges.mjs` reports all six as "declared range is too old — it excludes the linked workspace version already built and tested here". Rebuilding the checkout as it stands would therefore unblock the suites while running them against a major version nothing in this repository promises to support. Whether to adopt Quereus 6 is its own piece of work and wants its own ticket; it is named here only so the rebuild is not mistaken for the whole answer.

**Arm B — `../optimystic` has renamed a type `packages/cadre-core/src` imports, so `cadre-core` will not typecheck or build.** At sereus HEAD with a clean working tree:

```
$ yarn workspace @serfab/cadre-core typecheck
src/link-budget.ts(205,37): error TS2724: '"@optimystic/db-p2p"' has no exported member named
'Libp2pConnectionTimeouts'. Did you mean 'Libp2pConnectionLimits'?
```

`Libp2pConnectionTimeouts` appears nowhere in that checkout's `src`; `Libp2pConnectionLimits` is declared in `packages/db-p2p/src/connection-monitor.ts` and is what `libp2p-node-base.ts` uses. The other two names `link-budget.ts` imports from the same module, `resolveLinkDeadlines` and `RpcDeadlineDefaults`, do still exist (`packages/db-p2p/src/rpc-deadline.ts`). The declared range is satisfied — the checkout is 1.31.0 and sereus asks for `^1.31.0` — so `check-dep-ranges.mjs` is silent about this one and only the typecheck catches it. `cadre-core` failing to build skips every dependent package's build, as the original arm records.

That checkout is being committed to while this is being written: its HEAD moved from `e0fb066b` (2026-12-08 23:32:52) to `0fb2a5b93` (23:40:41) between two commands of the same session. So the name may move again, which is the reason this arm is a proposal here and not a one-line import rename landed in sereus.

**What still works.** `yarn lint` is green (eslint plus `yarn check:docs`, 76 Markdown files OK). The breakage is confined to the typecheck/build gate and to every test suite.

**Proposed action for this arm.** Recommended, in `../quereus`: decide between moving the checkout back to the newest `5.7.x` and rebuilding — which unblocks every suite today and keeps the declared ranges honest — and adopting Quereus 6 here, which means raising those six ranges to `^6.1.0`, working through whatever the major changed, and filing that as its own ticket. Either way the checkout must end with a `dist` newer than its `src`. Then, in sereus, once `../optimystic` settles: if `Libp2pConnectionLimits` is the intended name, rename the import and the one type reference in `link-budget.ts` (and check `packages/integration-tests/src/scenarios/relayed-dial-cost-by-latency.integration.ts`, which imports the same name). Re-run `node scripts/check-dep-ranges.mjs`, `yarn workspace @serfab/cadre-core typecheck`, and one suite from each of `cadre-core` and `quereus-plugin-sereus` to confirm the guard passes.

**If nothing is done:** no ticket in this repository can be validated. Every agent run that reaches a test command gets the same refusal, so work either halts or lands unverified. `tickets/blocked/1-extension-database-composition.md` is already parked on this ticket for exactly that reason.

**Reversibility:** moving a checkout and rebuilding it is undone by moving it back and rebuilding; the sereus-side import rename is a one-line revert.

## The original arm (2026-11, kept as the record of the first instance)

## What fails

The root `package.json` `resolutions` link every `@optimystic/*` package to `../optimystic/packages/*`, so sereus builds and tests against whatever that checkout last built. That checkout is on `main` at `76239355` ("tickets: garden report, runner stopped to move machines"), where `packages/db-core/package.json` says `1.28.0`. The tree is clean and the commit is an ancestor of `origin/main` (`18a5277d`, release `1.29.1`), 162 commits behind it.

sereus declares `@optimystic/db-core` `^1.29.0` (commit `7f32848a6`, "deps: require Optimystic ^1.29.0"). `v1.29.0` (`0584e74c`) is the first release that exports `PeersIncompleteError` and puts `phase` on it (`packages/db-core/src/transactor/peers-incomplete-error.ts`). sereus has used both since `cd9e4978` (`debt-control-retry-matches-the-transactor-aggregate-by-phase`). The sereus code matches the version it declares. The checkout it is linked to is the problem.

`../quereus` has the same problem on a smaller scale. It is on `main` at `83d52e2f0` (version `5.6.0`) with a clean tree, 7 commits behind `origin/main` (`09871b755`, "chore: release v5.6.1"), and a fast-forward reaches it. sereus declares `@quereus/quereus` `^5.6.1`. No failure has been traced to the quereus gap yet, but it violates the same declared range and should be fixed in the same pass.

Each checkout's `dist` matches its own `src`, so the stale-build guard (`test-harness/build-freshness.ts`, which compares modification times only) passes. `node scripts/check-dep-ranges.mjs` (see `docs/contributing/gates.md` → "Declared dependency ranges") does catch it. It reports 33 declared ranges that do not admit the linked version, all with the note "declared range is newer than the linked workspace — local development is behind what is promised".

Observed at HEAD `768b10f0`:

- `yarn workspace @serfab/cadre-core typecheck`:
  ```
  src/control-write-retry.ts(1,41): error TS2305: Module '"@optimystic/db-core"' has no exported member 'PeersIncompleteError'.
  src/control-write-retry.ts(225,12): error TS2339: Property 'phase' does not exist on type 'Error'.
  src/control-write-retry.ts(252,73): error TS2339: Property 'phase' does not exist on type 'Error'.
  test/control-read-retry.spec.ts, test/control-write-lock.spec.ts, test/control-write-retry.spec.ts: same TS2305
  ```
  `yarn build` fails in `@serfab/cadre-core` the same way, and the dependents are skipped.
- At runtime the import is `undefined`, so `link instanceof PeersIncompleteError` throws `TypeError: Right-hand side of 'instanceof' is not an object` whenever a failed control read or write is classified (`isUncommittedTransactorAggregate`, `reportsIndeterminateCommit`). A member then answers a refusable cadre-invitation redemption with a retryable `internal` refusal instead of its real code. Failing integration scenarios (reported by the `invitations-lead-with-stable-machines` implement run):
  - `enrollment-e2e.integration.ts` › "negative cases › should refuse an expired cadre invitation with invite-spent": `expected CadreInviteUnreachableError … to be an instance of CadreInviteRejectedError`.
  - `cadre-invite-any-member.integration.ts` › "A mints a grant and an invitation, stops; …": the same assertion.
  - `cadre-host-join-by-invitation.integration.ts` › steps 1–2: `Timeout waiting for hosted node … joins or fails after 90000ms`, and step 3 fails as a result. This one was attributed to the same throw without a debug trace.

## Why an agent here does not fix it

Fixing it means changing the sibling repositories' working trees (`git pull --ff-only` plus `yarn build` in each). Triage rules for this repo forbid editing sibling `src/`. The checkout was also left parked when its runner was stopped to move machines, so whether to update it here is the call of whoever runs Optimystic's pipeline. Changing sereus would be wrong. Lowering the declared floors (the gate's "suggested edit") or removing the phase-based classifier would undo `7f32848a6` and `cd9e4978` to match out-of-date checkouts, and `^1.28.0` would advertise a range that cannot run this code.

## Proposed action

Recommended: in `../quereus` and then `../optimystic`, run `git pull --ff-only` on `main` (a fast-forward, since both trees are clean), then `yarn build`. Then re-run `node scripts/check-dep-ranges.mjs` (expect no drift), `yarn workspace @serfab/cadre-core typecheck`, and the three scenarios above from `packages/integration-tests`. The change can be undone by moving the checkouts back.

Alternative considered: pin the sibling to the `v1.29.1` tag instead of `main`. That is not needed, because sereus already tracks Optimystic's head.

If nothing is done: the `cadre-core` build stays red on this machine, every dependent package's build is skipped, and every scenario that classifies a failed control operation reports a misleading error.

## Why the drift was misdiagnosed

The report that found this read it as a code defect because the stale-build guard passed. The range gate above already answers the question in one command. Whoever triages a missing-export or `instanceof` error from an `@optimystic/*` or `@quereus/*` import should run it before reading the code.
