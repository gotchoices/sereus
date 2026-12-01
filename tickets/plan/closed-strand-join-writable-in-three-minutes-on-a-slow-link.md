description: On a phone-shaped slow link, joining an invitation-only strand takes 6–8 minutes before the app can write. The maintainer's target is about 3 minutes. Find where the time goes and cut it.
architecture: docs/strands/membership.md, docs/strands/formation.md, docs/network/deadlines.md
files: packages/cadre-core/src/strand-membership-reconciler.ts (the seat and binding passes), packages/cadre-core/src/strand-first-sync-gate.ts, packages/cadre-core/src/edge-node/strands.ts (`attachStrandWhenWritable`), packages/integration-tests/src/scenarios/joiner-first-commit-over-slow-relay.integration.ts (the busy, frame-capped arm), packages/integration-tests/src/scenarios/strand-workload-on-a-phone-link.integration.ts
----

# A closed-strand join reaches writable in about 3 minutes on the phone-shaped link

## What we measured

On `joiner-first-commit-over-slow-relay`'s third arm (a 20 ms per-frame cap, an event loop 70% busy, process-wide), the time from `addStrand` to writable for a closed-strand joiner was **331–469 s** over eight runs on one idle Windows machine (2026-11-30). Before `joiner-is-seated-before-its-database-is-published` (#65), the same wait was about 2.5–4 minutes, but the joiner's first write then failed. The seat hold added the joiner's `Member` and `MemberPeer` commits, which took 65–195 s, to the wait (`d2ee5df4`).

So a 3-minute target means cutting both the first sync and the seat, not only reverting the hold.

## Maintainer direction (2026-12-01)

"6–8 min seems excessive. Maybe 3 min?" The target is the join's duration on this link, about 180 s to writable. The give-up timeout is a different number: lowering the timeout without making the join faster would turn every slow-link closed join into a reported failure. `blocked/decide-how-long-a-joining-app-keeps-waiting` stays a separate decision, re-sized from whatever this ticket achieves.

## For planning

- **Break down the 331–469 s** by phase, per run: first-sync gate, the reconciler's seat (`Member`), the binding (`MemberPeer`), and anything between them. Use the scenario's existing logging, adding timing lines if needed. Decide from numbers, not from the outline below.
- **Candidates to evaluate, not decisions:**
  - commit `Member` and `MemberPeer` in one transaction, or start the binding before the seat's commit is confirmed;
  - overlap the redemption with the tail of the first sync, instead of strictly after it, where the seat only needs the membership collections;
  - whether the app can be handed the database at the seat (`Member` visible), with the binding allowed to follow, given the admission proof already covers a machine whose binding hasn't replicated;
  - the per-round costs on the slow link that both phases pay (super-majority round trips, retries on the frame cap).
- **Acceptance:** the busy, frame-capped arm reaches writable in about 180 s or less, over several runs, on an idle machine. #65's guarantee holds: the app's first write cannot race the redemption. #69's admission rules are unchanged.
- Hard limits and any shortfall go in the owning doc's "Limits and accepted tradeoffs" section.

Related: sereus#65 (the follow-up comment there says we are working toward about 3 minutes).
