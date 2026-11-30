description: On a slow, busy phone-like link, a new member of an invitation-only workspace now never becomes able to write within ten minutes, since the change that makes it wait for its own membership record first. Blocks the next release.
architecture: docs/strands/membership.md
files: packages/integration-tests/src/scenarios/joiner-first-commit-over-slow-relay.integration.ts, packages/cadre-core/src/strand-instance-manager.ts (`holdsPublishForMembership`, `releaseMembershipPublishHold`), packages/cadre-core/src/strand-membership-reconciler.ts (`onMembershipDecided`), packages/cadre-core/src/strand-revocation-enforcer.ts
repro: deterministic
----

# A joiner on a slow link is never writable, after the seat hold

Found in release prep for 1.26.0 (2026-11-30). In `joiner-first-commit-over-slow-relay`, the test "delivers the rows of a commit made alone once the joiner restarts over its kept storage" fails in the full `yarn check` and again run alone (5 of the file's 6 tests pass alone):

```
yarn workspace @serfab/integration-tests exec vitest run src/scenarios/joiner-first-commit-over-slow-relay.integration.ts
```

```
StrandAwaitingFirstSyncError: Strand strand-joiner-restart-… is not writable yet … (waited 600069 ms)
```

It fails at the first `B.whenStrandWritable(strandId, { timeoutMs: FIRST_SYNC_MS })`, before any restart: a closed strand formed by bound invitation over a dedicated relay, with a 20 ms per-frame cap and an event loop held 70% busy (`installWsLatency({ delayMs: 20, mode: 'serial' })`, `occupyEventLoop(0.7)`). In the full run, the file's "commits with its rows outliving the joiner, or is refused by name" arm failed the same way, at the same wait.

It passed at the 1.25.0 gate. Since then the joiner's database is held from the app until its membership loop reports `'seated'` or `'unobtainable'` (`joiner-is-seated-before-its-database-is-published`, sereus#65), and closed-strand admission became an allowlist (sereus#69). `docs/strands/membership.md` → "Limits and accepted tradeoffs" accepts that waiting for the seat costs "tens of seconds on a slow link"; ten minutes with no decision is not that.

## Hypotheses to check

- **The redemption never commits.** The founder's machine may refuse the joiner's streams, because the joiner has no binding there yet and its admission proof has not placed. Then the `consumeInvite` commit can never get the founder's approval, and the loop retries forever without reporting a decision. Check whether the joiner presents a proof the founder accepts before its `Member` row exists, and what a joiner that holds only an invitation is meant to prove.
- **A decision is made and not released.** The hold releases on the first `onMembershipDecided`. Check that a pass which seats the party on this link reports `'seated'`, and that the release reaches `publishToApp`.

Whichever it is, a joiner whose seat cannot commit must still get an answer, not an indefinite `'syncing'`.

## TODO

- Reproduce alone with `DEBUG=sereus:cadre:strand-membership-reconciler,sereus:cadre:strand-revocation,sereus:cadre:strand-admission*`; record where the time goes.
- Fix; the file passes alone and in the integration shard. Re-run `strand-workload-on-a-phone-link` (both arms), which is #65's own scenario.
