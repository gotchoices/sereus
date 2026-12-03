description: A private shared workspace that refuses one of its own machines now says so — in the log, and to the app as an event — so the failure can be told apart from an ordinary network outage.
architecture: docs/strands/admission.md#what-a-refusal-reports
files: packages/cadre-core/src/strand-refusal-report.ts (new), packages/cadre-core/src/strand-revocation-enforcer.ts (`authorizeStream`, `reportRefusal`, `isOwnPartyMachine`, `doRefresh`, `samplePeerIds`), packages/cadre-core/src/strand-party-machines.ts (`liveStrandPeerIds`), packages/cadre-core/src/strand-instance-manager.ts (enforcer construction ~line 1200, `StartStrandConfig.onPartyMachineRefused`), packages/cadre-core/src/cadre-node.ts (~line 7902), packages/cadre-core/src/types.ts (`strand:refusing-party-machine`), docs/strands/admission.md (new), docs/strands/membership.md, docs/api.md
----

A closed strand serves a peer only when it holds evidence the peer belongs. The verdict is `StrandRevocationEnforcer.isAdmitted` and the gate that acts on it is `authorizeStream`, wired as `createLibp2pNode({ authorizeInboundStream })`. That gate used to emit nothing at all, and the one line a refresh did emit carried counts with no peer ids — so a machine refusing its own siblings produced byte-for-byte the same user-visible failure as a machine that was offline, with nothing anywhere to tell the two apart. This was the diagnosis gap behind [gotchoices/sereus#73](https://github.com/gotchoices/sereus/issues/73).

Three things now happen. Admission itself is unchanged: who gets served is exactly what it was.

**The snapshot line names the peers.** `doRefresh` logs `N revoked [ids…], M admitted [ids…], K redeemable invite(s)` instead of three counts, bounded at `MAX_LOGGED_PEER_IDS` (10) per set with a `+n more` tail. That is what answers "is this sibling in my admitted set?" from one machine's log, which is the question #73 turns on.

**A refusal is logged at the stream gate.** `authorizeStream` now calls a private `reportRefusal` when `isAdmitted` says no. One line per refusal, carrying the strand id (the enforcer's `label`), the peer id, the protocol, which verdict refused — `in the deny set` or `no claim on the membership rows this machine has read` — and whether this party itself names the peer as a machine of the strand. The report is NOT in `isAdmitted`: the cohort-membership predicate and the block-catch-up push gate call that method in per-peer loops on hot paths, where a report would fire for peers nothing was refused to.

**The app gets an event.** New `CadreNode` event `strand:refusing-party-machine`, payload `{ strandId, peerId, verdict: 'unclaimed' | 'revoked' }`, wired `StrandRevocationEnforcer` → `StrandInstanceManager.onPartyMachineRefused` → `CadreNode.emit` exactly the way `strand:revoked` is. It fires only when the refused peer is one this party's own control database names as a machine of this strand, which is the one refusal an app should present as "still settling" rather than "offline".

## Decisions a reviewer should weigh

**An event, not a status field.** The condition is learned at a refusal, which is edge-triggered; a status field would need the enforcer to keep a per-peer map alive for a reader to aggregate, and an app's reaction (change what the user is told) is a notification, not a steady-state readout. `strand:revoked` is the sibling signal on the same path and the apps already listen there.

**The signal is attributed from `StrandPartyMachines`, so it needs offline mode.** The enforcer takes a synchronous, in-memory `partyStrandPeerIds` dep; `StrandInstanceManager` satisfies it lazily from `this.partyMachines.get(strandId)?.liveStrandPeerIds()`. That tracker is built only for `config.offline && config.partyPeers`. The alternative considered and rejected was an async lookup on refusal, which would let an unproven peer cycling peer ids make this machine read a database — the rule `placeAdmissionProof` keeps. The other alternative, building the tracker for every closed strand, changes six behaviour-bearing readers (the seed-removal watcher, the cohort predicate's removed-machine exclusion, the cohort reachability gate, the commit durability record, the redial loop) and is not observability work. Consequence: both RN and web edge platforms supply an `offlineJournal`, so every app path has the event; `cadre-cli`, `cadre-host` and `cadre-provider` configure no offline mode and get the log line only. Documented as a limit.

**`StrandPartyMachines.liveStrandPeerIds()` is new and includes clients**, unlike `machines()`. A client of the party needs its binding like any other machine and is refused without one, so a refused client is the same problem. It is assigned before the existing change check, which deliberately ignores a client's row because the cohort gate's answer cannot turn on it.

**The de-duplication is a third store of the TTL-with-caps shape.** `strand-refusal-report.ts` is a report-once latch keyed by peer id over `{ verdict, partyMachine }`, 5-minute cool-off (the same magnitude as `DEFAULT_REVOCATION_BACKSTOP_MS`), cap 64, evicting the longest-ago report. The `NOTE:` on `StrandAdmissionGrants` anticipates extracting a shared base at the third such store; the new module's doc argues why this one is not it (no per-key cap, and its read is a latch rather than a verdict) and says a fourth is a better trigger. A reviewer may disagree — that is the one judgement call in the new module.

## The documentation had to be split

`docs/strands/membership.md` was at **5993 of its 6000-word budget** (measured with the gate's own counter; `node scripts/check-docs.mjs` passes at 6000). There was no room for what this ticket had to add, and the project rule for an over-budget document is to split it by topic, not to raise the limit. So `## Who the strand's machines will talk to` and `### What removal does to the network`, plus the seven admission-related items of the limits list, moved verbatim into a new `docs/strands/admission.md` — "Closed-strand admission and refusal" — which gained the new `### What a refusal reports` section and two new limits. Headings kept their exact text, so every citation changed only in its file part: 4 docs, 3 source files, `docs/README.md`, `docs/architecture.md`, and the sibling `fix/` ticket's `architecture:` anchor. membership.md is now 5018 words and admission.md 1394; the gate passes.

This deviates from the ticket's instruction to put the text in membership.md. Say so if you disagree with the split — the content itself is what the ticket asked for, and reverting the split means finding ~130 words of compression in a document whose prose is dense and factual throughout.

## Tests

| Test | What it verifies |
|---|---|
| `packages/cadre-core/test/strand-revocation-enforcer.spec.ts` → "reports a refused machine of its own party once, and does not report a stranger" | A refusal of a peer in `partyStrandPeerIds` calls `onPartyMachineRefused` with `verdict: 'unclaimed'`; a second refusal of the same peer does not report again; a refused peer the party does not name is refused and reported to nobody. |

No other test. The snapshot line's wording is not tested (the ticket says not to), the event's wiring through `StrandInstanceManager` and `CadreNode` is registration the type system already checks, and `StrandRefusalReports`' cap and cool-off have no branch a caller can reach that this test does not already cover for the de-duplication path. If you want more, the honest gap is the one below.

## What to check, and the known gaps

- **Verdict transitions are untested.** A peer refused `unclaimed` and then `revoked` should report twice; a peer refused before the party's machine list reads and again after should report twice. Both are one comparison in `StrandRefusalReports.shouldReport`, and both are stated in its doc, but neither is pinned by a test. This is the cheapest place to add one if a reviewer thinks the de-dup key deserves it.
- **The cool-off is not exercised.** `shouldReport` takes an injectable `now`, so a test is cheap; nothing calls it with one.
- **No real-network proof.** Nothing in `packages/integration-tests` asserts the new log line or the event. `strand-stranger-is-refused.integration.ts` is the scenario a refusal assertion would belong in; adding one was out of this ticket's scope.
- **The two comment-only edits in `packages/integration-tests`** (`harness/strand-machine.ts`, `scenarios/client-survives-party-key-replacement.integration.ts`) are doc-citation repointing. That package's suite was not run — real-network, long, and nothing executable changed there. Repo-wide `yarn typecheck` covers them.

## Would this have answered #73 from the reporter's logs alone?

**Yes, from a fresh build with the namespace on; no, retroactively.** With `sereus:cadre:strand-revocation*` enabled on any one of the reporter's three machines, the snapshot line now names the admitted set — which directly answers the fix ticket's open question ("do the bindings name all three machines' strand peer ids under the live member key?") without asking the reporter to run SQL — and each refusal line names the sibling refused and whether it was unclaimed or denied, which separates mutual refusal from mutual unreachability. That is the whole of the diagnosis gap.

Two caveats worth stating plainly. The reporter was on 2.0.0, which has none of this, so the logs already attached to the issue cannot be re-read for the answer; they still need a build from `master`. And two of their three machines are `cadre-cli`, which configures no offline mode, so those two emit the log line but not the event — the event was never the thing that would have diagnosed #73, the log was.

## Validation run

- `yarn lint` — exit 0 (eslint + `check-docs`: 72 files OK).
- `yarn typecheck` — exit 0, plus the three coverage guards.
- `yarn workspace @serfab/cadre-core build` — exit 0.
- `yarn workspace @serfab/cadre-core test` — 202 files, 2761 passed, 1 skipped, exit 0.
- `yarn check:svelte` — exit 0 (the new event entering `CadreNodeEvents` touches `reference-app-web`).
- **`yarn dep-check` fails, pre-existing and outside this diff.** knip reports 5 unused dependencies (`@libp2p/circuit-relay-v2`, `@libp2p/websockets` in `cadre-rn` and `reference-app-ns`; `@optimystic/db-core` in `reference-app-ns`), 1 unused devDependency (`@libp2p/peer-id` in `reference-app-web`), 1 duplicate export (`reference-app-ns/src/shims/noise-crypto.js`) and 4 configuration hints (`knip.ts` exemptions in `integration-tests` and `cadre-host`) — exit 1. None of those files is touched here, and knip flags none of the new exports. It is a gate (`docs/contributing/gates.md`) that is red at `22d27997`; `tickets/.pre-existing-known.md` has no entry for these findings. Not filed as `.pre-existing-error.md` because that channel is for failing tests, and this needs a dependency-hygiene pass in three other packages rather than a triage of this ticket's work.
