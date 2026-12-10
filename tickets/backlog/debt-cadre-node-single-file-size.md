----
description: The main node class in the core library has grown into a single 4,770-line file covering many unrelated jobs, which makes it slow to read, review, and change safely.
files: packages/cadre-core/src/cadre-node.ts
difficulty: hard
tradeoffs: Splitting the central class touches almost every test in the package and risks churn-for-churn's-sake; a maintainer may reasonably prefer to leave it whole until a concrete change is actually made painful by the size.
----

# `cadre-node.ts` has become a catch-all file

`CadreNode` is the library's entry point — the object an embedding app constructs and
drives. Over time nearly every new capability has been added as more methods on that one
class, and the file it lives in is now much larger than anything else in the package.

Measured 2026-08-13 with `wc -l`:

```
4770  packages/cadre-core/src/cadre-node.ts
1273  packages/cadre-core/src/types.ts
 535  packages/cadre-core/src/strand-instance-manager.ts
 187  packages/cadre-core/src/strand-database.ts
```

The next-largest source file is under a third its size, and `types.ts` is a declarations
file rather than logic.

## Why this is worth writing down

Nothing is *broken*. The cost is felt when working on it:

- A reader looking for one behaviour has to scroll past a dozen unrelated ones.
- A reviewer cannot hold the class's invariants in their head, so changes get judged
  locally rather than against the whole object's lifecycle.
- Unrelated concerns share one `this`, so any new field is implicitly reachable from
  every method — the class has no internal boundaries to enforce.

This was noticed while reviewing an unrelated change (the strand-mode retirement, which
*shrank* this file slightly). It is pre-existing, and no single edit caused it.

## Distinct jobs currently living in the file

Listed as observation, not as a proposed split — where to cut is the open question, and
some of these are only a handful of methods:

- Control-network lifecycle: start/stop, genesis, owner keys, self-registration.
- Peer management: adding drones/phones, invitations, revocation, seed bootstrap.
- Strand launch and teardown: `addStrand`, `launchStrand`, cohort-seed resolution.
- Hibernation orchestration: wake, check-in, resume, service-wake windows.
- Strand formation: solicitation, disclosure, open invitations.
- Relay and delegate handling: circuit-relay targets, delegate announcements/grants.
- Push/wake fan-out and device tokens.

## What "done" would look like

Some of those jobs move behind their own module with an explicit interface, and
`CadreNode` becomes the thing that wires them together rather than the thing that
implements them. The public API an embedder sees (`CadreNode`'s methods) should not
change — this is an internal reorganization, not a redesign.

Deciding whether the reorganization is worth its churn — and which seam to cut first —
is the actual open question. A maintainer may well decide the answer is "not yet".

## Evidence: it is still growing

Re-measured 2026-08-15 with `wc -l packages/cadre-core/src/cadre-node.ts`: **5,073** lines,
up from the 4,770 recorded above on 2026-08-13. The growth is one feature —
`merge-strand-peer-addrs-into-strand-peerstore` — landing four more methods
(`connectedSiblingTargets`, `refreshStrandPeerAddrs`, `refreshOneStrandPeerAddrs`,
`mergeStrandPeerAddrs`) plus a constant and a throttle map on the class. They belong with
the relay/delegate-handling group in the list above: all of them are periodic control-mesh
maintenance riding the reconcile pass, and none of them touch `CadreNode`'s public API. If
a first seam is ever cut, that group is now large enough to be a plausible candidate.

## Re-measured 2026-08-18 (review of `control-revocation-reissuable-tombstone`)

`wc -l packages/cadre-core/src/cadre-node.ts` → **5104** lines, up from the 4770 recorded
above on 2026-08-13. The revocation drain/queue work added another self-contained
subsystem (`pendingRevocations`, `noteGuardedDelete`, `drainPendingRevocations`,
`reconstructAuthoredMembership`) as more methods on the same class. Evidence for the
existing ticket, not a new one — the growth rate is the point.

## Re-measured 2026-09-09 (review of `strand-founding-resume-path`)

`wc -l packages/cadre-core/src/cadre-node.ts` → **6075** lines, up from the 5104 recorded
above on 2026-08-18 — roughly +19% in three weeks, and now well past the 4770 the ticket
was opened at. The resume-path work contributed ~230 of that: `foundStrand`,
`adoptPublishedStrand`, and two module-level helpers (`strandRowMismatches`,
`requireMatchingStrandRow`), all of them strand-founding logic landing on the same class
as everything else. They belong with the "strand launch and teardown" group in the list
above, which — with `addStrand`, `launchStrand`, `publishStrand`, `unpublishStrand`,
`foundStrand`, `handleStrandAdded`, `handleStrandRemoved` and cohort-seed resolution — is
now the largest of the seven jobs listed. Evidence for the existing ticket, not a new one.

## Re-measured 2026-09-10 (review of `strand-party-member-key`)

`wc -l` → **6496** `packages/cadre-core/src/cadre-node.ts`, **2803** `packages/cadre-core/src/control-database.ts`. The node file is up from the 6075 recorded above on 2026-09-09; the party-key work contributed ~160 lines as three more methods on the same class (`ensureStrandPartyKey`, `resolveStrandPartyKey`, plus the resolution threaded through `launchStrand`/`addStrand`/`publishStrand`). Again the "strand launch and teardown" group.

Worth noting alongside it: `control-database.ts` is now the package's second-largest source file at 2803 lines, and the same pattern produced it — one class accumulating a method pair per control table (`queryX` / `queryXStampId` / `insertX` / `deleteX`), now nine tables' worth, plus the lock/retry/transaction machinery and the revocation sweep. The measurement table at the top of this ticket (which put the next-largest file at 535 lines) is stale by a wide margin; if a seam is ever cut in `CadreNode`, the per-table writer groups in `ControlDatabase` are the same kind of cut and worth considering in the same pass. Evidence for this ticket, not a new one.

## Re-measured 2026-09-15 (review of `bug-strand-relay-reservation-not-resupervised`)

`wc -l` → **6828** `packages/cadre-core/src/cadre-node.ts`, **1194** `packages/cadre-core/src/strand-instance-manager.ts`. The node file is up from the 6496 recorded above on 2026-09-10; the strand relay-supervisor work added ~70 lines to it (`announceDelegateToRelay` and the `launchStrand` wiring) and ~100 to the manager (`startRelaySupervisors`, `awaitFirstRelayAttempts`, the `relaySupervisors` map and its `releaseRuntime` teardown). The manager is now more than double the 535 lines this ticket opened with, growing by the same mechanism: every per-strand background loop (backfill, membership reconciler, revocation enforcer, now relay supervisors) lands as another map on the same class plus a start site in `buildStrandRuntime` and a stop site in `releaseRuntime`. Evidence for the existing ticket, not a new one — if the split ever happens, a per-strand "runtime components" object with a uniform start/stop would take those four maps with it.

## Re-measured 2026-09-15 (review of `revocation-ledger-marker`)

`wc -l` → **6895** `packages/cadre-core/src/cadre-node.ts`, **2937** `packages/cadre-core/src/control-database.ts`. The node file is up from 6828 earlier the same day; the ledger-marker work added ~60 lines (a process flag, `openRevocationLedgerIfDue`, and one more step in the reconcile pass), again periodic control-mesh maintenance riding `runReconcileControlCohort`. `control-database.ts` gained ~130 lines (`openRevocationLedger`, its guard and conflict classifier). Evidence for this ticket, not a new one.

## Re-measured 2026-09-15 (review of `owner-keeps-dialing-node-it-added`)

`wc -l packages/cadre-core/src/cadre-node.ts` → **7024** lines at the implement commit (6895 at its parent), 7034 after the review's fixes. The dial-target work added ~130 lines: `refreshDialHint`, `retainedDialAddrs`, `retainDialTarget`, a third fallback in `resolveControlDialAddrs`, and their docs, again control-mesh maintenance riding `runReconcileControlCohort`. Evidence for this ticket, not a new one.

## Later measurement (2026-09-27)

`wc -l packages/cadre-core/src/cadre-node.ts` → 7639 lines. The review of cadre-core-remembers-joined-strands added another job to the list above: remembering strands joined from another party (`initializeJoinedStrandStore`, `rememberForeignStrand`, `rememberFormedStrand`, `forgetRevokedJoin`, `forgetJoinedStrand`, about 120 lines). Its storage and per-session view already live in `joined-strand-store.ts`; the record/forget policy is a candidate to move beside them if this split goes ahead.

## Later measurement (2026-09-28)

`wc -l packages/cadre-core/src/cadre-node.ts` → 8218 lines (8131 before `party-wide-joined-strands`). That ticket added the party-wide joined-strand adapter (`createPartyJoinedStrandLedger`, `enrolledOwnerSigningKey`, about 60 lines plus doc comments); the publish/remove/leave policy itself went into `joined-strand-store.ts`.

- Evidence (review of `owner-anchor-derivation`, 2026-10-07): the trusted-owner anchor sync, its apply step and the shared invitation-chain source added about 140 lines to this file; measured `wc -l packages/cadre-core/src/cadre-node.ts` = 9,375.

`wc -l packages/cadre-core/src/strand-instance-manager.ts` → **1978** (2026-10-11, review of `strand-deferred-join-keeps-its-runtime`, which split the database phase out of `buildStrandRuntime` into `buildStrandDatabase` and added the deferred-join retry around it, about +80 lines). Its retry timer map (`unreachableJoinRetries`) would move into the per-strand runtime-components object suggested above along with the other four.

- Evidence (review of `owner-grant-tables`, 2026-10-16): the owner-grant writers, readers, withdrawal and redemption went into `ControlDatabase` as the invitation pair did, with the shared issued-row helpers (`seatIssuedRow`, `withdrawIssuedRow`, `issuedRowLive`, `issuedRowStandings`) keeping the growth to about +250 net lines; measured `wc -l packages/cadre-core/src/control-database.ts` = 5,107 and `packages/cadre-core/src/cadre-node.ts` = 10,218.

- Evidence (review of `client-strand-waits-for-a-serving-machine`, 2026-11-21): measured `wc -l packages/cadre-core/src/strand-instance-manager.ts` = 2,805 and `packages/cadre-core/src/cadre-node.ts` = 12,452. The manager's growth this time was NOT another per-strand map — it was one predicate call in `buildStrandDatabase`'s catch arm and about 60 lines of doc comment explaining which three launches reach the deferred-build retry. That is the shape the size now imposes: the deferred-build retry spans `buildStrandDatabase`, `deferUnreachableJoin`, `retryUnreachableJoin`, `buildJoinDatabaseOrReplica`, `discardDatabaseAttempt` and `releaseRuntime`, none adjacent, so each addition to it pays for a paragraph re-stating the span. A per-strand runtime-components object, as suggested above, would put that whole mechanism in one file where the span is readable instead of described.

- Evidence (review of `joiner-is-seated-before-its-database-is-published`, 2026-11-29): measured `wc -l packages/cadre-core/src/strand-instance-manager.ts` = 3,046 and `packages/cadre-core/src/cadre-node.ts` = 12,553. The manager's +240 this time was a FIFTH state a strand's database can be in — withheld from the app until the membership loop decides the party's seat — carried by one more map (`membershipPublishHolds`) plus the two publish stages and the release path that move handles between it, `firstSyncGates` and `instance.database`. Every reader of "this strand's database" now has to know which of the three holds it, and the class needs three accessors (`liveDatabase`, `loopDatabase`, `instance.database`) to say which readers may see which. That set of states is the per-strand runtime-components object this ticket proposes, written out as maps on one 3,000-line class instead.

- Evidence (review of `strand-nodes-take-their-listen-ports-from-a-configured-block`, 2026-12-07): measured `wc -l packages/cadre-core/src/strand-instance-manager.ts` = 3,965 and `packages/cadre-core/src/cadre-node.ts` = 13,378. The manager's +215 this time is the exact shape this ticket keeps describing: giving each strand node a listen port out of a configured block added **three more per-strand maps** on the same class (`portLedger`, `strandPortsOutOfRange`, `strandBoundPorts`), each with its own lifetime rule — one released by a failed build only, one by `releaseRuntime`, one by neither — plus a write site in `buildStrandRuntime`, a delete site in `releaseRuntime`, a third release path reached from `CadreNode.forgetStrandPeers`, and a reporting method that re-unions two of them with a store. The rules themselves went into a new pure module (`strand-port-block.ts`, 294 lines), which is the right split; what stayed is the bookkeeping, and the review of this ticket found a leak in it that the per-strand runtime-components object this ticket proposes would have made structural rather than a matter of which statement sits inside the `try`. **Re-measure before sizing the work:** `implement/trim-the-strand-port-block` deletes `strand-port-block.ts` and two of those three maps (`portLedger`, `strandPortsOutOfRange`), so this bullet's figures are the high-water mark rather than the current state.

- Evidence (review of `control-extension-row`, 2026-12-09): measured `wc -l packages/cadre-core/src/control-database.ts` = **6,338** and `packages/cadre-core/src/cadre-node.ts` = **13,557**. The control file is up from the 5,107 recorded above on 2026-10-16, and this ticket's +180 is the per-table writer group this ticket already named: one more control table (`Extension`) landing `insertExtension` / `removeExtension` / `queryExtensions` / `readExtensionRowsOrNone` / a comparator on the same class, beside eleven other tables' worth. Two of the four are one line of body each (`removeExtension` delegates to `deleteGuardedRow`, `insertExtension` to `execWrite`) under twenty lines of doc comment apiece, because what a reader needs is which of the shared mechanisms this table takes — and that is what the proposed per-table split would say structurally instead. Evidence for this ticket, not a new one.
