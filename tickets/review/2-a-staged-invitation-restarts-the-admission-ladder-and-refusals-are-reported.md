description: A device handed the credential it needs to join a members-only shared workspace after that workspace has already started now presents it straight away instead of waiting for a restart, and a device that other machines keep turning away now says so.
architecture: docs/strands/admission.md
files: packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/test/strand-admission-protocol.spec.ts, docs/strands/admission.md, docs/api.md, .release-notes.pending.md
difficulty: medium
----

Implemented from the plan ticket of the same slug (gotchoices/sereus#75, endpoints E4 and E6). Build, `yarn lint` and the whole `@serfab/cadre-core` suite are green: **204 files, 2774 passed, 1 skipped** (the skip is pre-existing and unrelated). No scenario or integration run — see "What is not verified".

# What changed

### `StrandAdmissionPresenter` starts whatever it holds (`strand-admission-protocol.ts`)

`start()` no longer mints proofs to decide whether to run: it subscribes to `peer:identify`, arms the sweep, and lets each sweep's and each rung's empty proof list keep it quiet. The old NOTE that named this gap, and named this fix, is replaced by a NOTE stating the cost the change accepts (one listener and one idle sweep timer per closed strand that can never prove).

### A rung that finds no key advances instead of dropping the ladder

`retryLadder` with an empty proof list now arms the next rung rather than returning. It goes through `armNextRung`, so the delay doubles as any other non-granted rung does — the wait for a key to appear is one rung (a minute at most) rather than one sweep (fifteen). It deliberately does **not** count as an attempt for the stall report below, because no peer answered anything.

### Two kicks: `StrandAdmissionPresenter.sweepNow(cause)`

A public method that runs the interval sweep's own path, on the presentation chain, so it supersedes every pending rung exactly as a sweep does and cannot race a sweep in flight. It is a no-op when stopped or before `start()`. Called from:

- `StrandInstanceManager.notifyMembershipInviteStaged`, beside the reconciler re-arm it already did. Both `CadreNode` callers stage into `pendingMembershipInvites` **before** notifying, and `admissionProvingKeys` reads that map lazily, so the kick sees the new invitation.
- `StrandInstanceManager.rekeyParty`, after the reconciler is rebuilt over the re-keyed config. Only on a key that actually changed (`rekeyNeeded` returns `unchanged` otherwise) and only with a live runtime (the `retained` path returns earlier), so a party-key watch pass over an unchanged key sweeps nothing.

**One change the plan did not name, and the reviewer should look at:** `armNextSweep` now clears `this.timer` before arming the next sweep. Without it, every kick left the pending interval timer armed beside the one the kick's own pass arms, and a node would accumulate one extra sweep cadence per kick for the life of the presenter. The plan's "it supersedes every pending rung as a sweep does" did not cover the sweep timer itself.

### The responder's missing refusal log line (`StrandAdmissionService.decide`)

A verified proof that `placeAdmissionProof` declines now logs the strand, the presenting peer and that the proof names a key this machine cannot place. The declined event (the reporter's suggestion) is recorded as an accepted-tradeoff `NOTE:` at that site, and as a "Limits and accepted tradeoffs" item in `docs/strands/admission.md`.

### `strand:admission-stalled`

`{ strandId, peerId, outcome: StrandAdmitOutcome, attempts: number }`, wired presenter → `StrandInstanceManager` (`StartStrandConfig.onAdmissionStalled`) → `CadreNode.emit`, the shape `strand:revoked` and `strand:refusing-party-machine` use. A listener's throw is contained — it fires inside the presentation chain, where an escape would abandon the pass that is arming the rung and so stop the sweep chain.

Reported once per ladder, at the rung whose computed delay first reaches `STRAND_ADMISSION_MAX_RETRY_INTERVAL_MS`. The ladder now carries `AdmitLadderProgress` (`attempts`, last `outcome`) from rung to rung, so every way a ladder is replaced — a grant, a sweep, a reconnect — starts the count again, and the next ladder reports again if it too runs out.

**A deliberate deviation from the plan's arithmetic.** The plan said "the cap is about two minutes and seven attempts". The report fires when the capped rung is **armed** (after the seventh refusal, with the rungs 1+2+4+8+16+32 s behind it — about a minute), not when that capped rung comes **due** (about two minutes). Reporting a minute sooner is strictly better inside the six-minute first-sync window, and it is the same threshold — the ladder has stopped growing. Every piece of prose was written to the measured number (seven offers inside the first minute), so the code and the docs agree; the plan's sentence is the one that does not.

### Docs

- `docs/strands/admission.md`: a new sub-paragraph *A credential that arrives after the machine started*; "What a refusal reports" is now three reports rather than two (the log, the refusing node's event, the refused node's event) and says which way each points; two new "Limits and accepted tradeoffs" items (the unplaceable proof stays a log line; a removed party reports the stall honestly and repeatedly, which is the same situation `strand:rejoin-blocked` names from the other end).
- `docs/api.md`: the event row, beside `strand:refusing-party-machine`.
- `.release-notes.pending.md`: a new section, "A members-only join no longer waits for a restart when its credential arrives late".

# Tests

Three in `packages/cadre-core/test/strand-admission-protocol.spec.ts`, where the plan budgeted two: the plan's single "empty-key-source behaviour" splits over two code paths that fail independently, so it is two tests. Each fails on the pre-change code.

- **`starts quiet with no key to prove with, and presents as soon as one is staged`** — verifies `start()` subscribes and arms a sweep with an empty key source while opening no stream (and that an identify changes nothing), then that `sweepNow` presents and places a grant with no sweep having come due. Also asserts one armed timer afterwards, which is the `armNextSweep` clear above. Before the change `start()` returned early and no timer was armed at all.
- **`advances a ladder whose rung finds no key, and presents on the next rung once one arrives`** — the real window: a joiner presents a staged invitation, is refused, the invitation is spent, and the rung comes due with no key. Verifies the next rung is armed at twice the delay with no stream opened, and that the rung after it presents the party's key once it arrives. Before the change the ladder was dropped and the delays showed the sweep alone.
- **`reports a stalled ladder once, at the rung that reaches the cap`** — climbs a ladder against a judge that is never ready (every answer `unavailable`), verifies exactly one report of `{ peerId, outcome: 'unavailable', attempts: 7 }` at the capped rung, and silence on the next capped rung while presentations continue.

**One shared test helper changed.** `fakeScheduler().fire()` now runs the pending timer with the shortest delay (ties to the one armed first) instead of the first one armed, which is what a real clock does and what lets a test take a ladder rung without the far-off sweep behind it coming due. The four pre-existing presenter tests are unaffected (in each, the first-armed timer was also the soonest) and pass.

# What a reviewer should check

- **The stall report's firing point and the `attempts` it carries.** `armNextRung`'s cap-transition condition (`delayMs === cap && previousMs !== cap`) is what makes it once-per-ladder; `AdmitLadderProgress` carried through `armRung` is what makes the count survive a rung and reset on a replacement. The deviation from the plan's two minutes is above.
- **`sweepNow`'s guard.** `!this.listening` makes it a no-op before `start()` as well as after `stop()`. The manager always starts the presenter immediately after constructing it, so the only reachable case is the stopped one (the reconciler latching done, then a stale invitation being staged).
- **Whether the no-key rung should double or re-arm at the bottom.** It doubles, which caps the wait at a minute but means a ladder deep in its climb waits a minute for a key it may already hold. The bottom rung would retry oftener for a credential that is not there yet. Judged not worth a special case; worth a second opinion.
- **The two kick sites against the paths that reach them.** In particular `rekeyParty`: the kick sits after `armMembershipReconciler` and fires whether or not a reconciler was armed, since the presenter exists on the enforcement gate rather than the reconciler gate.

# What is not verified

- **No scenario or integration run.** The plan ruled one out (`debt-join-through-a-sibling-machine-unscenarioed` owns the end-to-end topology), so the join-on-one-machine-start-on-another path these mechanisms serve is still only covered by unit tests over stubbed libp2p nodes. Nothing here was observed on a real network.
- **The edge cases the plan marked "verified by inspection" were verified by inspection only**: the kick racing a sweep in flight (it goes through `enqueue`), a kick after `stop`, a re-key that changes nothing, an excluded relay peer never reaching the cap (`claim` returns true for an excluded peer, so no ladder exists for it), and a node with enforcement disabled constructing no presenter at all.
- **No app or reference app listens to the new event.** `reference-app-web`'s store subscribes per event and was left alone; the ticket's scope was cadre-core plus docs.
- **Timer-count assertions in the new tests are weaker than they look.** `expect(scheduler.armed()).toBe(1)` inside a `vi.waitFor` can be satisfied by a pass that has not settled yet, so it would not reliably catch a regression that re-stacked sweep timers. The behaviour it guards is small; a reviewer who wants it pinned harder would need a settle signal the presenter does not currently expose.
