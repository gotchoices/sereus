description: Two end-to-end tests that passed for the 2.0 release now fail every time: a joiner reachable only through a relay never gets the shared workspace's data, and a joiner that restarts after writing alone never delivers those rows to the other member. Something changed since 2.0 broke them, and the release is held until they pass.
files: packages/integration-tests/src/scenarios/webrtc-ice-failure-falls-back-to-relay.integration.ts, packages/integration-tests/src/scenarios/joiner-first-commit-over-slow-relay.integration.ts, packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/strand-formation-protocol.ts, packages/cadre-core/src/strand-formation-manager.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-watcher.ts
repro: verified
----

**Found by the release gate**, `yarn check` at `60ba9235`. Full log: `tickets/.logs/release-gate-2026-12-04.check.log`. Every workspace suite passed. The integration tier had 4 failures in 3 files:
- `strand-chat-participants-converge` was a stale message assertion, already fixed in `05b4531b`.
- The two below **reproduce when run alone** from `C:\` (logs `release-gate-2026-12-04.webrtc-alone.log` and `release-gate-2026-12-04.slow-relay-restart-alone.log`), so they are regressions, not load.

## Arm 1: a relay-only joiner never builds its database

`webrtc-ice-failure-falls-back-to-relay.integration.ts` → "forms the strand over the relay and replicates, with ICE that can never connect". Run alone, it fails every time in about 2 minutes. Its sibling case, "upgrades the relayed strand connections to WebRTC once ICE can connect", passes.

```
StrandAwaitingFirstSyncError: Strand strand-webrtc-… is not writable yet: no machine that can answer for this strand's blocks has been reachable, so this machine could not build the strand's database at all.
Serialized Error: { strandId: 'strand-webrtc-…', waitedMs: 60011, phase: 'awaiting-member' }
```

## Arm 2: rows a joiner committed alone never reach the founder after it restarts

`joiner-first-commit-over-slow-relay.integration.ts`, both restart arms:
- "delivers the rows of a commit made alone once the joiner restarts over its kept storage" (318 s alone);
- the same case "still on the slow link".

Both fail with:

```
Error: Timeout waiting for every row the joiner committed alone is readable on the founder after the joiner restarts after 180000ms
```

Run with `-t "restarts over its kept storage"` to select just these two (about 10 minutes alone).

## Where to look

Both arms passed in earlier runs of this file and of the webrtc file, including the reviews of `seat-decision-publishes-the-database-before-the-bindings` and `catch-up-push-never-runs-during-a-closed-strand-join` on 2026-12-01. Since then, cadre-core changes landed through tickets whose reviews ran cadre-core's own suite but not the integration tier. In order (`git log --format='%h %s' v2.0.0..60ba9235 -- packages/cadre-core/src`):
- `e3b4cecc` closed-strand-admission-proof-retried-on-a-short-ladder (also reordered the proving keys)
- `a464543a` closed-strand-refusal-leaves-no-trace
- `0f9b4baf` closed-strand-in-place-upgrade-from-before-the-allowlist
- `91c9f10d` strand-blob-hold-is-a-node-role
- `84b1acea` strand-blobs-app-api
- `c74403b4` bug-formation-invitation-token-is-predictable-and-written-to-logs
- `099a3ceb` debt-admission-presenter-records-a-peer-not-a-connection (moved the admission dial to `node.dial` + `newStream`)
- `3eb47f31` a-formation-refusal-names-which-inviter-step-is-incomplete
- `6f8355b1` a-staged-invitation-restarts-the-admission-ladder-and-refusals-are-reported
- `7b5869e9` an-always-on-machine-starts-a-new-shared-workspace-when-its-record-arrives
- `b341a497` an-unobtainable-seat-is-no-longer-reported-as-writable
- `bb20af8f` a-strand-that-is-not-writable-says-which-step-it-is-waiting-on
- `4be974d7` an-invitation-reports-whether-another-machine-can-answer-it
- `a7f53035` a-proof-that-arrives-before-its-record-is-held-not-refused
- `efd9f31a` a-redemption-that-arrives-before-its-record-is-held-not-refused

**Bisect Arm 1 first.** It takes 2 minutes per run, so about 4 steps over these commits. Rebuild cadre-core at each step; the stale-build guard refuses otherwise. Then check whether the same commit explains Arm 2 before bisecting that one separately.

Hypotheses worth checking against the culprit, none verified:
- `099a3ceb` changed how the admission dial opens its connection (`runOnLimitedConnection` moved with it), and both arms reach the member over a relayed, possibly limited, connection.
- The two hold tickets keep an admission or formation stream open, which on a relayed connection could hold up the very stream the first sync needs.

The release gate must pass in full (`yarn check`, run from `C:\`) before this ticket completes. The review must run the **integration** files touched above, not cadre-core alone. That gap is how this got past review.
