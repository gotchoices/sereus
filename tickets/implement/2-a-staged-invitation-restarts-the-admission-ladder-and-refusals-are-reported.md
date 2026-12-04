description: A device that is handed the credential it needs to be admitted to a members-only shared workspace after that workspace has already started does not present it until the next restart, so the join stalls. And when other machines keep refusing the device, nothing anywhere says so.
architecture: docs/strands/admission.md
files: packages/cadre-core/src/strand-admission-protocol.ts (`StrandAdmissionService.decide`, `StrandAdmissionPresenter.start`, `retryLadder`, `armNextRung`), packages/cadre-core/src/strand-instance-manager.ts (`startAdmissionExchange`, `notifyMembershipInviteStaged`, `rekeyParty`), packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/types.ts (`CadreNodeEvents`), packages/cadre-core/src/index.ts, packages/cadre-core/test/strand-admission-protocol.spec.ts, docs/strands/admission.md, docs/api.md, .release-notes.pending.md
difficulty: medium
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoints E4 and E6.** The reporter read the join path on master at `2e17d993`; `closed-strand-admission-proof-retried-on-a-short-ladder` and `debt-admission-presenter-records-a-peer-not-a-connection` landed around that commit, so the presenter below is the current one, re-read for this plan.

# A key that arrives after launch is never presented, and a standing refusal is reported nowhere

A machine joining a closed strand is served by the strand's other machines only while it presents an admission proof: it holds no membership binding they can see yet. `StrandAdmissionPresenter` does the presenting, on a per-peer retry ladder from one second doubling to one minute, plus a sweep every fifteen minutes.

**E6, a behaviour bug, in three parts.**

- **Inertness is decided once, at launch.** `start()` mints the proofs once and returns without subscribing or arming anything when the machine holds no provable key. Its own NOTE names the consequence and the fix: a machine that launches with neither the party's membership key nor a staged invitation "presents nothing until its next launch or wake", and "if a joiner is ever seen waiting on that, start unconditionally and let each sweep's empty key list keep the presenter quiet". A joiner has now been seen waiting on it.
- **Staging an invitation re-arms the wrong loop.** `notifyMembershipInviteStaged` re-arms the membership reconciler and nothing else, so an invitation staged after launch — the normal case when a closed strand is joined on one owner machine and started on another — is not presented until a relaunch. The same gap exists for the party's key arriving by replication, which goes through `rekeyParty`.
- **A ladder rung that finds no key drops itself.** `retryLadder` logs "ladder stalled until the next sweep" and returns, so the stall is up to fifteen minutes even once the two kicks above exist.

**E4, a reporting gap, in two parts.** `StrandAdmissionService.decide` logs every refusal it makes except the one that matters: a proof that verifies but cannot be placed returns `'refused'` with no line at all, and that is the common case for a joiner whose invitation has not replicated to the responder yet. On the joiner's side every outcome is log-only, so a join stuck because every machine keeps refusing the proof looks exactly like a slow link.

## What to build

### The presenter starts whatever it holds

Drop the inertness decision from `start()`: subscribe, arm the sweep, and let each sweep's and each rung's empty proof list keep it quiet. Replace the NOTE with what is true afterwards, and state the cost the NOTE already priced — one `peer:identify` listener and one timer per closed strand that can never prove.

### A rung with no key re-arms instead of stalling

`retryLadder` with an empty proof list arms the next rung rather than returning, so the wait for a key to appear is one rung (at most a minute) and not one sweep. Keep the log line; it is the only trace of the state.

### Two kicks

A public method on the presenter that runs a sweep now — the same path the interval sweep takes, so it supersedes every pending rung as a sweep does. Called from `notifyMembershipInviteStaged`, beside the reconciler re-arm it already does, and from `rekeyParty` when the retained config's key actually changed. Both are quiet no-ops when no presenter is registered, matching the shape `notifyMembershipInviteStaged` already has.

### The missing responder log line

One line in `decide` when `placeAdmissionProof` declines a verified proof, naming the strand, the presenting peer and that the proof names a key this machine cannot place. That is the line that would have diagnosed the field failure behind this report.

**No event on the responder**, against the reporter's suggestion. A refused foreign proof is the normal state during every join — the invitation row has not replicated yet — so an event would fire on the happy path and would need the same report-once latch `strand-refusal-report.ts` holds for the party-machine case. The log line closes the diagnosis gap; the event would add surface for a non-event. Record that as the tradeoff, at the site.

### The joiner reports a standing refusal

`'strand:admission-stalled': { strandId: string; peerId: string; outcome: StrandAdmitOutcome; attempts: number }` — this machine's proof has not been granted by that peer after that many attempts. Emitted when a peer's ladder reaches its cap, which is a self-sizing threshold: the rungs double from one second to one minute, so the cap is about two minutes and seven attempts of refusal. Once per peer per ladder: a grant, a sweep and a reconnect all replace the ladder, and the next one reports again if it too runs out.

Its doc has to say which direction it points. `strand:refusing-party-machine` is this node refusing somebody else; this is somebody else not admitting this node. Wired presenter → `StrandInstanceManager` → `CadreNode.emit`, the shape `strand:revoked` and `strand:refusing-party-machine` already use.

## Edge cases & interactions

- **A machine that can never prove.** A storage replica, or a machine with no membership key, now runs a listener and a timer and presents nothing. Every sweep mints an empty list and returns. This is the cost the change accepts; a sweep that presented an empty list to every peer would be the regression. Verified by a unit test: a presenter whose key source is empty opens no streams.
- **A key that appears between two rungs.** The point of the change. Verified by a unit test: an empty key source that becomes non-empty leads to a presentation within one rung, with no sweep in between.
- **The kick racing a sweep in flight.** Every presenter path runs on one serialized chain, and a sweep clears the ladders it supersedes. A kick must go through that chain, not around it. Verified by inspection; the chain is the presenter's existing invariant and the one thing a new public method can break.
- **A kick after `stop`.** The presenter is stopped when the membership reconciler latches done, and `notifyMembershipInviteStaged` can fire after that for a party already seated holding a stale invitation. The kick must be a no-op on a stopped presenter, exactly as `sweep` and `armNextRung` already are. Verified by inspection.
- **A re-key that changes nothing.** `rekeyParty` answers `'unchanged'` for an identical key; the kick must not fire there, or every party-key watch run sweeps every closed strand. Verified by inspection of the return values.
- **A peer excluded from presentation.** The strand's relays are excluded and hold no ladder, so they can never reach the cap and never produce an event. Verified by inspection.
- **The event on a machine whose proof is correctly refused.** A removed party's machine will reach the cap on every peer and report once each. That is honest and is the same situation `strand:rejoin-blocked` reports from the other end; the two must not be made to contradict each other, so the documentation names both. Verified by inspection.
- **A node with admission enforcement disabled.** It neither judges nor presents, and `enabled: false` stays a complete opt-out. The presenter is only constructed behind an armed enforcer and that gate does not move. Verified by inspection.

Two unit tests, both in `strand-admission-protocol.spec.ts`, which already drives the presenter: the empty-key-source behaviour above, and the cap producing one report per ladder. No scenario — `debt-join-through-a-sibling-machine-unscenarioed` owns the end-to-end topology these mechanisms serve, and a scenario here would re-test the ladder that spec already drives.

## TODO

- Make `start()` unconditional and rewrite the inertness NOTE to what is then true.
- Arm the next rung when a ladder rung finds no proving key.
- Add the public sweep-now method and call it from `notifyMembershipInviteStaged` and from `rekeyParty` on a changed key.
- Add the missing refusal log line to `StrandAdmissionService.decide`, with the declined-event tradeoff recorded as a `NOTE:` at the site.
- Add `strand:admission-stalled`, reported from the ladder cap once per ladder, wired through the manager to the node.
- Extend the presenter spec with the two tests above.
- Update `docs/strands/admission.md` (the presenter's behaviour, the new event, and how it differs from the refusal event) and `docs/api.md`; record the new event in `.release-notes.pending.md`.
- Run the build, `yarn lint` and the cadre-core test suite.
