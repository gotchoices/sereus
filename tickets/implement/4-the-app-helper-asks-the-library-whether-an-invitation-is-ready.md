description: The shared app helper decides whether an invitation is ready to hand out by watching for a sign that is not actually the right one, so it can say "ready" while the machine that must answer still cannot, and can stay silent when everything is fine. Switch it to the direct answer the library now gives.
prereq: an-invitation-reports-whether-another-machine-can-answer-it
architecture: docs/strands/formation.md#which-machines-an-invitation-names
files: packages/cadre-client/src/sereus/invitations.ts (the `held` set, its two listeners, `readiness`, the module's READINESS note), packages/cadre-client/src/model.ts (`InvitationReadiness`, `InvitationsModel.readiness`), packages/cadre-client/src/stores.ts (`invitationReadinessStore`), packages/cadre-client/examples/react-native/InvitationPanel.tsx, packages/cadre-client/ADOPTING.md, packages/cadre-client/README.md, .release-notes.pending.md
difficulty: medium
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoint E8**, the client half. The core half is `an-invitation-reports-whether-another-machine-can-answer-it`; this ticket is what makes an app see the difference.

# The client's readiness signal is a guess, and the module says so

`packages/cadre-client/src/sereus/invitations.ts` decides readiness from a commit of the strand being held by another machine, and its own header carries `WORKAROUND(sereus: a readiness signal for an invitation): read from commit durability`. [PR #74](https://github.com/gotchoices/sereus/pull/74) measured that inference wrong in both directions — "ready" at 147 s while the answering machine's copy was still syncing with no database, and never ready at all for five minutes on a 150 ms link. Against a real always-on node, an inviter that left at this signal's "ready" had all three of its guests refused.

The library now answers the question directly, per invitation, by asking the machines the invitation names. Switch to it and delete the inference.

## What to build

### Readiness comes from the probe

`readiness` takes the **encoded invitation**, not a strand id: the answer is per invitation, because half of it is whether that invitation's record has reached the machine that would answer. `describe` already takes an encoded token, so the surface stays consistent.

Keep the model synchronous, the way the module already handles an asynchronous read behind a synchronous getter: answer from a cache, kick a background ask on the first call for a token, and fire the change signal when the answer lands — exactly the shape `servingOthers` uses for its `StrandPeer` count. Forget the cache when the set of machines changes, which the module already hooks for the serving counts.

`InvitationReadiness` becomes a small record rather than a bare union, because the useful part is why it is not ready: the state (at least one other machine can answer; none named or able; asked and waiting; the invitation is spent or expired) and, when waiting, what the machines asked are missing. An app can then say "your always-on machine has not received the workspace yet" instead of showing a spinner. Both of those are breaking changes to the client's model, which is allowed and goes in the release note.

### What goes away

The `held` set, the `strand:commit-durability` and `strand:commit-held` listeners that feed it, and the `READINESS` paragraph and `WORKAROUND` line in the module header, replaced by two sentences saying the answer comes from the library's probe. The `newStrand` option goes too: it existed only to pick between two guesses, and the probe answers both cases the same way.

`invitationReadinessStore` takes the token and the new record. Its doc currently claims readiness "turns `ready` when a cadron comes to hold the strand" — the new sentence says what actually makes it ready.

### What the docs say

`ADOPTING.md`'s invitations section shows the readiness call beside `withBootstrap`, and its checklist item names the new shape instead of `newStrand`. The React Native example panel renders the new record — it is the one place an app-facing reader sees what the states look like, so it has to show the waiting detail, not only the three labels. `README.md` carries the model's surface and needs the signature change.

## Edge cases & interactions

- **An invitation to a strand this device founded seconds ago.** The honest answer is waiting, with the strand-record gap, until the other machine has it. This is the case the old signal reported as never-ready and the new one has to report as progress. Verified by inspection of the rendered example.
- **A party with no other machine.** No machine can answer, which is a settled answer and not a wait: an app must be able to say "stay online until your guest joins" rather than spin. Verified by a unit test of the mapping from an empty probe result.
- **The probe failing.** The node is not running, or every machine is unreachable. The module's own convention is that a failed background read forgets its cache and retries on the next ask; keep that, and do not turn a failure into "ready". Verified by a unit test with a throwing probe.
- **A spent or expired invitation.** The core probe reports it as its own answer; the client must not show it as waiting, or a person will sit watching an invitation that can never be redeemed. Verified by a unit test.
- **Several tokens at once.** The cache is keyed by token and an app may show two invitations; one token's answer must not be read for another. Verified by the cache's key, and by the unit test above covering two tokens.
- **The change signal firing for every probe result.** The store debounces, but a ladder that polls every two seconds while waiting would re-render that often. The core call owns the poll cadence; the client must not add a second one on top. Verified by inspection.

Three unit tests over the mapping from a probe result to the model's record — the empty party, a throwing probe, and a spent invitation — against a stub of the core call. The client package's existing specs are the place for them. No scenario: the end-to-end behaviour is PR #74's arm, and the core ticket owns the protocol.

## TODO

- Change `readiness` to take the encoded invitation and return the new record, answered from a per-token cache with a background ask and the module's change signal.
- Delete the `held` set, its two listeners, the `newStrand` option, and the header's readiness paragraph and workaround line; write what replaces them.
- Update `InvitationReadiness` and `InvitationsModel` in `model.ts`, and `invitationReadinessStore` with its doc.
- Update the React Native example panel to render the waiting detail.
- Update `ADOPTING.md` (the invitations section and the checklist) and `README.md`.
- Add the three unit tests.
- Record the breaking model change in `.release-notes.pending.md`.
- Run the build, `yarn lint` and the cadre-client test suite.
