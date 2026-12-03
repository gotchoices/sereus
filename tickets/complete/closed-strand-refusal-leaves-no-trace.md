description: A private shared workspace that refuses one of its own machines now says so — in the log, and to the app as an event — so the failure can be told apart from an ordinary network outage.
architecture: docs/strands/admission.md#what-a-refusal-reports
files: packages/cadre-core/src/strand-refusal-report.ts, packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-party-machines.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/types.ts, docs/strands/admission.md, docs/strands/membership.md, docs/api.md
----

# A closed strand's refusal is now reported

A closed strand serves a peer only when it holds evidence the peer belongs, and a refused stream is indistinguishable from an offline machine: the peer does not answer, so a commit fails for want of approvals exactly as it would in an outage. Nothing anywhere separated the two. This was the diagnosis gap behind [gotchoices/sereus#73](https://github.com/gotchoices/sereus/issues/73).

Admission itself is unchanged — who gets served is exactly what it was. Three things now report.

**The snapshot line names the peers.** `StrandRevocationEnforcer.doRefresh` logs `N revoked [ids…], M admitted [ids…], K redeemable invite(s)` instead of three counts, bounded at ten ids per set with a `+n more` tail. That is what answers "is this sibling in my admitted set?" from one machine's log.

**A refusal is logged at the stream gate.** `authorizeStream` reports when `isAdmitted` says no: one line per refusal, carrying the strand, the peer, the protocol, which verdict refused (`in the deny set`, or no claim on the rows this machine has read) and whether this party itself names the peer as a machine of the strand. Deliberately not in `isAdmitted`, which is also the cohort-membership predicate and the block-catch-up push gate and runs in per-peer loops where nothing is being refused to anyone.

**The app gets an event.** `CadreNode`'s `strand:refusing-party-machine`, payload `{ strandId, peerId, verdict: 'unclaimed' | 'revoked' }`, wired enforcer → `StrandInstanceManager.onPartyMachineRefused` → `CadreNode.emit` the way `strand:revoked` is. It fires only when the refused peer is one this party's own control database names as a machine of the strand — the one refusal an app should present as "still settling" rather than "offline".

`strand-refusal-report.ts` holds the de-duplication: a report-once latch keyed by peer id over `{ verdict, partyMachine }`, five-minute cool-off, cap 64. Without it a peer that keeps dialling is reported once per request, because Optimystic opens a stream per request.

Attribution comes from `StrandPartyMachines.liveStrandPeerIds()`, read synchronously and in memory on each refusal, so an unproven peer can never make this machine read a database. That tracker exists only on a node offering offline mode, so `cadre-cli`, `cadre-host` and `cadre-provider` get the log line and not the event — documented as a limit, and the log was always the thing that would have diagnosed #73.

`docs/strands/membership.md` was at 5,993 of its 6,000-word budget, so the admission material was split out whole into a new `docs/strands/admission.md` (both headings kept their text; membership.md is now 5,018 words and admission.md 1,394).

## Review findings

The implement diff is `ticket(implement): closed-strand-refusal-leaves-no-trace`. Read first, before its handoff.

**Checked and sound.** Admission is genuinely unchanged: `authorizeStream` still returns exactly `isAdmitted`'s answer and reports only on the false branch. The teardown order is safe — `StrandInstanceManager` stops and deletes the party-machine tracker before it stops the enforcer and well before the libp2p node, so a refusal during quiesce attributes to nobody and cannot emit a spurious "still settling" event while the strand is shutting down. `liveStrandPeerIds()` is the right set: `PartyStrandPeers.live` excludes this machine and includes clients, and a client refused for want of a binding is the same problem as any other machine. The grant store is cleared before the node stops, so a grant-only peer refused in that window is logged and not attributed — correct. A throw in the app's handler is caught by `signalEmbedder`. Every moved doc heading's citations resolve in the documents and the source comments.

**Fixed in this pass (minor).**

- **The snapshot line copied the whole peer set on every refresh, with logging off.** `samplePeerIds` spread the set and sliced ten; `debug` evaluates its arguments whether or not the namespace is on, and a wide strand (more bound peers than the cluster holds) refreshes every 30 s. Now iterated to the cap.
- **The "party machines unavailable" log was outside the de-duplication.** `isOwnPartyMachine` runs before the refusal report is consulted, so an accessor that throws would log once per stream — the exact failure `strand-refusal-report.ts` exists to prevent — burying the refusals it was failing to attribute. Latched to once per runtime. Dormant today (the wired accessor is a `Map` lookup), but wrong the moment it runs, so not left as a tripwire.
- **`StrandPartyMachines.read` updated `lastLive` after `stop()`.** The new assignment was placed ahead of a check that also guarded the stop, so a read in flight during teardown kept its result while `last` and `lastRemoved` were deliberately frozen — against `stop()`'s stated contract that a read in flight keeps nothing. The stop check now comes first and the client-row intent is preserved.
- **Stale documentation and board citations the split left behind.** `docs/strands/lifecycle.md` still sent a reader to membership.md's limits for the closed-strand admission limits, which had moved. Four open tickets named the document the sections left: `debt-admission-presenter-records-a-peer-not-a-connection` (whose `architecture:` anchor had stopped resolving altogether), `debt-strand-admission-snapshot-survives-a-restart` (same, plus a body citation), and `fix/closed-strand-founded-on-1-25-fails-every-commit-after-upgrade` (`files:` and a body citation). All repointed. `debt-cadre-node-doc-at-its-word-budget` proposed this exact split as its second arm — that arm has landed, so it is trimmed to the worked example and the remaining `docs/cadre/node.md` arm, with the lesson that the documentation gate does not see the ticket board.

**Filed (major).**

- `debt-ttl-with-caps-store-copied-three-times` — `StrandRefusalReports` is the third class with the same `size`/`clear`/`prune`/`evictAtCap` written out, and the `NOTE:` on `StrandAdmissionGrants` names a third such store as the trigger to extract a shared base. The new module's comment argued it was not the trigger on two grounds that do not hold: with one uniform time-to-live, "longest-ago report" and "soonest expiry" are the same order, and both existing copies already express the per-key cap as `evictAtCap(cap, filter)`, which covers a store with no key dimension. That comment is corrected to point at the ticket, and the `StrandAdmissionGrants` NOTE now says the trigger has tripped. Whether the base is worth having is still the maintainer's call — the ticket says so and says what to write at each site if the answer is no.
- `debt-dependency-check-gate-is-red` — `yarn dep-check` is a declared gate and exits 1 on five unused dependencies, one unused devDependency and four stale `knip.ts` exemptions, in four manifests this diff does not touch (last changed by `chore: release v2.0.0` and by `6f888ae9`). The implement handoff reported it and correctly did not use `.pre-existing-error.md`, which is for failing tests, but no ticket tracked it: `dead-code-cleanup-and-knip-gate` owns only the `warn`-level dead-code findings in the same output, which do not fail the gate. Three of the six need a decision rather than a delete, which is why it is a ticket and not an inline fix.

**Tests.** The implementer's one test is kept: it pins the behaviour the ticket exists for and does not restate the implementation. Two added, both for contracts the handoff named as unverified and both with real branching behind them:

- `strand-revocation-enforcer.spec.ts` → "reports the same machine again once the verdict changes" — drives the real path, a sibling refused `unclaimed` and then, after its binding is orphaned by a key replacement, `revoked`. This is what the public event promises ("once per machine per verdict") and what an app's message to the user turns on.
- `strand-refusal-report.spec.ts` (new) → "reports a standing refusal again once its cool-off has run out" — the one part of the policy no caller can reach, since the enforcer builds the store with the default five minutes and the real clock. A regression that refreshed the timestamp on a suppressed report would silently make a standing refusal report once and never again.

Not added, deliberately: the `partyMachine` arm of the de-duplication key is the same comparison as the verdict arm and is covered by the test above; the cap and its eviction are a resource guard with no caller-visible contract and simple enough to read; and the snapshot line's wording is not a contract.

**Nothing found in these categories.** No tripwires: every conditional concern reached either a fix (all three were wrong the moment their path ran, not "fine until X") or a ticket. No accepted-tradeoff `NOTE:` at any site this pass touched had its revisit condition trip. No source-hygiene finding: `strand-refusal-report.ts` is 141 lines, the comments in it state why rather than narrating statements, and `strand-revocation-enforcer.ts` at 1,202 lines grew 140 and has no size ticket against it.

**Known gaps left open.** No real-network proof: nothing in `packages/integration-tests` asserts the log line or the event, and `strand-stranger-is-refused.integration.ts` is where a refusal assertion would belong. That package's suite was not run here either — real-network, long, and nothing executable in it changed (its two edits are doc-citation repointing, covered by repo-wide `yarn typecheck`). The event reaches only nodes that offer offline mode, which is documented as a limit, not a gap to close.

## Validation

- `yarn lint` — exit 0 (eslint + `check-docs`: 72 files OK).
- `yarn typecheck` — exit 0, plus the three coverage guards (489 test files, 0 allowlisted).
- `yarn workspace @serfab/cadre-core build` — exit 0.
- `yarn workspace @serfab/cadre-core test` — 203 files, 2,763 passed, 1 skipped, exit 0.
- `yarn workspace @serfab/cadre-core exec vitest run` over the four specs touched by the review's own edits — 83 passed.
- `yarn check:svelte` — exit 0 (1,705 files, 0 errors).
- `yarn dep-check` — exit 1, pre-existing and outside this diff; now `debt-dependency-check-gate-is-red`.
