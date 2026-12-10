description: Every Optimystic package Sereus depends on now has to be at least version 1.32.0, because the older one is built on last year's SQL engine and cannot run beside Sereus.
architecture: docs/contributing/gates.md#declared-dependency-ranges
files: packages/cadre-cli/package.json, packages/cadre-core/package.json, packages/cadre-rn/package.json, packages/integration-tests/package.json, packages/quereus-plugin-sereus/package.json, packages/reference-app-ns/package.json, packages/reference-app-rn/package.json, packages/reference-app-web/package.json, yarn.lock, .release-notes.pending.md, docs/contributing/gates.md, docs/network/deadlines.md
----

# Adopt Optimystic 1.32.0

`^1.31.0` admitted a version Sereus master cannot run with. Optimystic 1.31.0's Quereus plugins declare `@quereus/quereus` `^5.7.1` against Sereus's `^6.1.1`, its `db-p2p` declares `libp2p` `^3.3.11` against this repository's 3.5.4 pin, and it does not export `Libp2pConnectionLimits`, which `cadre-core/src/link-budget.ts` imports.

## What landed

**The floor.** 28 `@optimystic/*` declarations across the eight workspaces that have one, `^1.31.0` to `^1.32.0`: cadre-cli (2), cadre-core (5), cadre-rn (2), integration-tests (5), quereus-plugin-sereus (6), reference-app-ns (3), reference-app-rn (2), reference-app-web (3). The root `resolutions` block is untouched, so every suite here still runs the linked `../optimystic` working copy rather than a published version. `yarn install` rewrote exactly those 28 descriptors in `yarn.lock` and nothing else.

**A release note** for app builders in `.release-notes.pending.md`: the floor moves together with the Quereus `^6.1.1` floor and an app has to move both, because 1.32.0 is the first Optimystic built on Quereus 6 and holding 1.31.0 puts two Quereus majors in one process; an app that pins `libp2p` itself moves to `^3.5.4`; no Sereus API, behaviour or stored data changes.

**Two documentation gaps the adoption exposed**, added in review: the declared-range gate's own limit, and the provenance of the below-cadre deadline tables.

## Review findings

Read the implement diff (`ticket(implement): adopt-optimystic-1-32-0`) before the handoff. The change is 28 declared ranges, the lockfile descriptors that follow them, and a release note; there is no logic to review, so the review went after the two things such a change can get wrong: claims that are not true of the sibling it adopts, and documents that silently stopped describing reality.

### Verified against the sibling checkout and its tags

Every factual claim in the release note and in the handoff was checked at the source rather than taken on trust, because all of them are statements about another repository.

- Linked `../optimystic` is `v1.32.0-6-ga1ad9169`; `db-core`, `db-p2p`, `quereus-plugin-crypto` and `quereus-plugin-optimystic` all carry version `1.32.0`.
- 1.32.0's two Quereus plugins declare `@quereus/quereus` `^6.1.0`; at tag `v1.31.0` both declared `^5.7.1`. So "1.32.0 is the first release built on Quereus 6" holds.
- 1.32.0's `db-p2p` declares `libp2p` `^3.5.4`; at `v1.31.0` it declared `^3.3.11`.
- "A cadre node still holds at most 16 connections, as it did on 1.31.0" holds: `DEFAULT_MAX_CONNECTIONS` in 1.32.0's `connection-monitor.ts` is 16, and `v1.31.0`'s `libp2p-node-base.ts` hard-coded `maxConnections: 16` at the same seam.
- The 28-across-8 count is right, no `^1.31.0` survives anywhere, and the four workspaces that declare no `@optimystic/*` package (cadre-host, cadre-provider, cadre-client, config-check) import none either, so no workspace is left holding an import with no floor.
- The lockfile diff is 28 removed and 28 added descriptor lines and nothing else, and `yarn install --immutable` passes, so the lockfile is in step with the manifests.

### Fixed in this pass

- **The declared-range gate's own limit was undocumented, in the document this ticket anchors to.** The handoff said plainly that `yarn check:dep-ranges` could not see the incompatibility, because it only asks whether a range admits the *linked* version. That is exactly the kind of standing gap `docs/contributing/gates.md` records under "What it cannot catch" for every other gate, and this gate had no bullet for it, so the next person adopting a sibling release had nothing telling them the gate will not catch a floor left behind. Added the bullet, citing this ticket.
- **`docs/network/deadlines.md` asks to be re-checked on exactly this upgrade, and had not been since 1.27.** Its below-cadre tables carry the line "They were read at `@optimystic/*` 1.27 and `p2p-fret` 1.3; after an upgrade of either, check each row at its site." Checked every Optimystic-owned row against the linked 1.32.0 source. The values all still hold: `inboundUpgradeTimeout` 5L never below 10,000, stream hedge 1.5L never below 250, dead-connection delay equal to the request dial, response 3L never below 10,000, transaction budget four request dials, cancel budget one request dial never below 5,000, reconcile pass five per-peer reads, read-repair window 10,000, quiet window 300,000, pend-delivery deferral 2,000, change hold 10,000, sign-collect 5,000, ping handler twice the monitor deadline, and FRET's redial taking the node's `dialTimeout`. Moved the provenance to 1.32 (FRET's half left at 1.3, which this ticket did not upgrade) and corrected two stale "Defined in" cells: the transaction budget is derived in db-p2p `rpc-deadline.ts` and the cancel budget in db-p2p `node-network-transactor.ts`, not in the sibling Quereus plugin, which names neither any more.

### Filed

- **`backlog/bug-party-run-relay-holds-fewer-peers-than-the-slots-it-grants`.** The implement pass noticed that 1.32.0 makes `maxConnections` settable and that Sereus states it nowhere, and declined to file on the grounds that nothing here measures how many connections a cadre node reaches. Pursuing it found a disagreement that needs no measurement: cadre deliberately sizes a party-run relay's reservation store at `PARTY_RELAY_MAX_RESERVATIONS` (128), with a worked example in `relay-server.ts` of ten NAT'd machines serving eleven strands each, while the node granting those slots takes Optimystic's leaf-machine default of 16 connections. A reservation lives only as long as the reserving machine's connection to the relay, so the store's headroom is unreachable and the seventeenth machine is refused at the connection, before any relay logic runs. Both relay-running node kinds are affected: the control node, and a `server`-class machine's strand nodes. Filed at the invariant rather than as a number to raise, because `relay-server.ts` already carries one hand-kept rule about the same store (`unauthorizedRelayReservationCap` below `maxReservations`) and this is the second. `docs/network/relay.md`'s limits list is thorough about that store and says nothing about the connection cap, so no accepted-tradeoff decision was being re-opened. Not the same root cause as `bug-party-run-relay-drops-a-stranger-dialing-through-it`, which is the provisional-admission timer in `membership-connection-gater.ts`.
- **`backlog/debt-strand-write-budget-not-remeasured-on-optimystic-1-32-0`**, for the part of the unfinished step below that nothing open already covers.

### Appended as an arm, not filed

`implement/2-control-extension-row` already claims `control-start-storage-op-budget` and `control-founding-consult-budget` and re-measures both as part of its own change, so a second ticket for them would have duplicated queued work. It gained a note instead: the figures it reads off its run will be the first taken at Optimystic 1.32.0 as well as the first with the new `Extension` trees, so its provenance has to split the two, and the before-change baseline that ticket already asks for is what settles the split.

### The step that could not be done, in either pass

Re-measuring the three storage budgets against 1.32.0 was step 4 of the implement ticket and was handed to this review. It still cannot run. The stale-build guard aborts every cadre-core suite before the first test:

```
Stale build detected: these tests run real compiled output.
  - @quereus/quereus: dist is stale — src was edited after the last build.
```

`../quereus` has seven modified tracked files and its newest source edit is about six and a half hours ahead of its newest build output; its own work is in progress. `tickets/rules/sibling-repos.md` forbids building it from here, and running the specs against a stale build would produce figures attributed to 1.32.0 that were measured against something else, which is worse than no measurement. Nothing was built in a sibling, and no `.pre-existing-error.md` was written: an aborted run whose guard message names its own cause is not a test failure, and dispatching triage at it would point an agent at the sibling those rules protect. The remaining coverage is on the board as described above.

### Checked and deliberately left alone

- **No test added or removed.** A declared-range edit is enforced by `yarn check:dep-ranges`, whose unit suite already covers an unsatisfied range, an unparseable range, a non-`link:` resolution and the passing case. A test asserting that a `package.json` holds a particular version string would restate the gate. Nothing needed cutting either, because the implement pass added no test.
- **The release note's shape.** The file's two existing entries are one-line bullets where this one is a headed multi-paragraph section, and its last paragraph carries three unrelated claims. `.release-notes.pending.md` is a scratch file, excluded from the documentation checks by `EXCLUDED_FILES` in `scripts/check-docs.mjs`, and its content is accurate; rewriting it would be churn on a file that gets rewritten when the release is assembled.
- **`relayed-dial-cost-by-latency.integration.ts`'s comment citing "`libp2p-node-base.ts`'s own `maxConnections` 16".** The constant moved to `connection-monitor.ts` in 1.32.0, but `libp2p-node-base.ts` is still where it is applied as the default, so the comment reads true and was not touched.
- **The hand edit instead of `yarn upgrade:optimystic`.** Correct: that script runs npm-check-updates, which reaches the registry, and the floor wanted here was a version already known from the sibling's tag.
- **No document states an Optimystic version floor numerically**, so nothing beyond the two files above needed the new number.

### Validation

Every command from `C:\Projects\sereus`, re-run in this pass rather than taken from the handoff.

- `yarn install --immutable` — passes; only the pre-existing peer-dependency notices (react-native-quick-crypto, esbuild-loader, the android gradle plugin).
- `yarn check:dep-ranges` — all declared ranges admit their linked workspace version, 10 linked packages.
- `yarn test:dep-ranges` — 9 of 9.
- `yarn typecheck` — every workspace clean, plus the three coverage checks.
- `yarn lint` — clean, run after the two documentation edits (76 Markdown files).
- **Not run:** every suite that boots compiled output, for the reason above; and the reference apps and the full integration suite, which the implement ticket put out of scope for a declared-range change.
