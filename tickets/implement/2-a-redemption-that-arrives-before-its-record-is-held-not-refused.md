description: When someone accepts an invitation to a shared workspace slightly before the records that authorize the join have reached the machine answering, that machine refuses and the joining app has to try again — usually long after the records arrived. The answering machine should instead wait a few seconds for them and let the guest in on the first request.
prereq: a-proof-that-arrives-before-its-record-is-held-not-refused, the-retried-join-gets-its-own-document
architecture: docs/strands/formation.md#the-formation-protocol
files: packages/cadre-core/src/strand-formation-deadlines.ts (`formationDeadlines`, `responderClampReserveMs`, `resolveProvisionTimeoutMs`), packages/cadre-core/src/strand-formation-protocol.ts (`FormationListener.register`, `handleStream`, `runSession`, `FormationListenerOptions`), packages/cadre-core/src/strand-formation-manager.ts (the responder-side seams), packages/cadre-core/src/formation-readiness-protocol.ts (`decideFormationReadiness`, `FormationReadinessReads` — reused as the hold's classifier), packages/cadre-core/src/cadre-node.ts (`formationReadinessReader`, `answerFormationReadiness`, `armStrandWatchStorageTrigger` / `noteControlStorageChanged` — the wake source to reuse), packages/cadre-core/src/link-budget.ts (`recordArrivalHoldMs` from the prereq), packages/cadre-core/src/membership-connection-gater.ts (`PROVISIONAL_ADMISSION_DEADLINE_MS` — read only), a new packages/cadre-core/src/formation-hold.ts, packages/cadre-core/test/strand-formation-deadlines.spec.ts, docs/strands/formation.md, docs/network/deadlines.md, docs/architecture.md, .release-notes.pending.md
difficulty: hard
----

**From the maintainer, on [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75).** The second and larger half of the direction established by `a-proof-that-arrives-before-its-record-is-held-not-refused`, which states the principle in `docs/architecture.md` → "Trust and admission" and writes down the hold figure. Read that ticket first; this one does not restate the principle.

# The problem

An invitation is handed out and the inviting app is then closed, in the expectation that the party's always-on machine will let the guest in. That machine needs four records to answer a members-only redemption, and each of them was written seconds earlier on the inviting phone: the invitation's own row, the strand's control row, this party's membership key for that strand, and a running strand runtime that the strand's control row is what starts. A machine missing any one of them answers the matching retryable code from [the rejection codes](../../docs/strands/formation.md#formation-rejection-codes) and the joiner moves on to the next machine or retries later.

Every one of those round trips costs a full relayed request on a phone's link, and the retry usually lands well after the record did. In the measured cases — issue #72 and the scenario behind PR #74 — the record arrived seconds after the refusal and the join completed minutes later.

# What changes

The responder holds a redemption that is only slightly early, for one bounded allowance per session, and then answers. Five of the refusal codes become holds; the rest are unchanged.

| Code | Why it is "not yet" | Held |
| --- | --- | --- |
| `token-unknown` | The `FormationInvite` row has not replicated to this machine | yes |
| `host-strand-unknown` | A bound invitation's `Strand` row has not replicated here | yes |
| `host-party-key-missing` | This machine holds no `StrandPartyKey` row for the host strand | yes |
| `host-strand-not-running` | The host strand's runtime is not live here: never launched, or still starting | yes |
| `host-strand-unavailable` where the cause is a database still being built | The strand is running here with its database not yet readable | yes (as the `strand-database` gap) |
| `host-strand-invite-refused` | The host strand refused the invitation write, which a cohort still settling does | **no** — see below |
| `token-spent`, `consent-invalid`, `disclosure-*`, `approval-*`, `host-strand-must-be-recreated` | A real "no" | no |
| `busy`, `provisioning-timeout`, `conflict`, `internal` | Not about a missing record | no |

`host-strand-invite-refused` is left alone deliberately: it is the one cause that can only be learnt by attempting the write, so holding before it is impossible, and holding *after* it would mean a second write attempt inside the same session, which is a retry and not a hold. The invitation's own expiry bounds the joiner's retries, and the code is already retryable. Say so in the doc rather than leaving a reader to wonder.

## The mechanism: reuse the readiness walk

`decideFormationReadiness` in `formation-readiness-protocol.ts` already classifies exactly these gaps, in exactly the order a real redemption fails in, from four injected reads and with nothing written and nothing woken. It landed for the `/sereus/formation-ready/1.0.0` probe, where a machine of the party asks a sibling whether it could answer a redemption right now. **The hold is the same question asked by the answering machine of itself**, so it should use the same function and the same reads, not a second copy of the ladder.

The hold is therefore one wrapper, placed between the joiner's consent check and the token check in `FormationListener.runSession`:

- **Consent first.** The hold runs after `isJoinerConsentValid`, never before. That is pure local crypto with no database read, and it means a request with a forged or malformed consent cannot hold a stream at all.
- **Walk readiness.** `answerable` or `spent` → return immediately and let the normal path run. A gap → hold.
- **Wake, re-walk, repeat.** On each wake, walk again. The walk advances naturally through the gaps as records arrive, so one hold covers a session whose token row lands and whose strand row is then still missing.
- **Return at the bound** and let the normal path run anyway. **Nothing about any rejection site changes**: the refusal the joiner receives is produced by the same code as today, with the same code and the same reason. That is the single most important property of this design — the hold adds a wait in front of the existing path and touches none of its branches.

Everything after the wrapper — `validateToken`, `validateDisclosure`, `provisionAsResponder`, `issueStrandMembershipInvite` and their five named refusals — is untouched.

### What wakes a hold

**Not the control table watch.** A table this machine's `Database` has not yet touched hears local commits only, and `CadreControl.FormationInvite` is first read when a row is admitted through it, so on a machine that has never answered a redemption the very first invitation row to replicate in raises no event at all. That is the class `debt-table-watch-misses-a-tables-first-row` owns, and the token gap is squarely inside it.

**Use the control store's own change feed**, the wake source the strand watcher already went around the same hole with: `storageRepo.onAnyCollectionChange`, debounced, as `CadreNode.armStrandWatchStorageTrigger` and `noteControlStorageChanged` do it. Every record this hold waits for arrives as blocks landing in the control store, including the first row of a table, and the strand runtime going live is itself driven by the strand watcher that the same feed wakes. One feed therefore covers all five gaps.

Take a second subscription on that feed rather than generalizing it: the general fix belongs to `debt-table-watch-misses-a-tables-first-row`, and a second instance is evidence for that ticket, not a reason to build its fix here. Cite it in the source comment so the sweep finds this site. A node whose control node exposes no storage repo has no feed — the strand watcher logs exactly that of itself — and such a node simply does not hold; say so in the log once, not per session.

### How long a hold lasts

One allowance per session, `recordArrivalHoldMs` from the prereq ticket — two round trips at the declared link, 7,000 ms at the default — drawn down across whatever gaps the session meets. It covers both the waiting and the readiness walks the hold runs; each walk is the same four control reads a redemption makes, which in steady state touch held blocks and consult nobody. A walk that does consult a cohort can outlast the whole allowance on a cold responder, in which case the hold ends mid-walk and the normal path produces today's refusal. That is the right failure and needs only a sentence in the doc.

### The ladder gains a rung

The hold runs inside the session, so `strand-formation-deadlines.ts` has to budget it. The existing margin cannot absorb it: the joiner's `initiatorAwaitResponseMs` is `provisionWorkMs + provisionGraceMs + responseTravelMarginMs` with nothing spare, so a wait inserted before provisioning would put the responder's reply on the wire after the joiner had given up.

```
holdMs                   = recordArrivalHoldMs(L)                        (2L)
initiatorAwaitResponseMs = holdMs + work + grace + margin                (10 000 + 53L)
sessionMs                = dialMs + initiatorAwaitResponseMs             (14 000 + 59L)
```

At the default declaration the joiner's wait for the result goes from 188,500 ms to 195,500 ms and the whole session from 213,500 ms to 220,500 ms, a 3.3 % increase. The responder's whole path becomes `awaitContact + hold + validation + work + grace` = 199,000 ms, still inside the session.

Two pieces of the clamping arithmetic move with it, and both already have assertions to extend:

- `resolveProvisionTimeoutMs`'s `precedingMs` for the responder becomes `awaitContactMs + holdMs + validationMs`;
- `responderClampReserveMs` subtracts `holdMs` as well, since the responder's own room shrank by that much while the joiner's clock did not move.

Both roles derive the rung from the same declaration, so the strict ordering the module already pins — approval hook < provisioning work < work plus grace < the joiner's await-response < the session — continues to hold by construction, and **no wire field and no public API change is needed.** The one user-visible consequence is that the worst case for a stalled responder grows by one hold per machine the invitation names: `formation.md`'s accepted tradeoff "A stalled responder is reported slowly" needs its numbers refreshed, and so does the "What this costs" paragraph on `formationDeadlines`.

### The constraint nobody will guess: a token hold is on a borrowed connection

This is the part of the design most likely to be lost, so it is stated plainly.

The control node's connection gate keeps the formation stranger window open only while this node holds an unexpired, not-fully-consumed invitation it can see. So the two kinds of hold sit on two different kinds of connection:

- **A token hold is always on a provisionally admitted connection.** If the `FormationInvite` row is not here, the window is closed, the joiner is a stranger the policy cannot place, and its connection carries the provisional deadline — one relayed-request budget, 28,500 ms at the default declaration ([Provisional admission](../../docs/cadre/control-security.md#provisional-admission)). At that deadline the gate asks again and closes the connection unless the node can place the peer by then. **A token hold that outlives that deadline gets its connection cut out from under it**, and the joiner sees an aborted stream instead of a named refusal — strictly worse than today.
- **Every other hold is on a connection admitted outright.** The token check having passed means the row is here, which means the window is open. A connection that was provisional when it opened and whose invitation row then arrived is admitted at the gate's own re-check, so it survives too.

So **clamp the token hold, and only the token hold, to the connection's provisional horizon**: end it no later than one round trip before `connection.timeline.open + relayedRequestBudgetMs(L)`. The listener's handler already receives the connection — it reads `remoteAddrOf(connection)` — so pass the open timestamp through beside the remote address. The gate arms its timer in the gater hook, during the inbound upgrade and so slightly before `timeline.open` is set; the one-round-trip margin covers that skew and the reply's trip back.

Clamp only the token gap, because that is the one gap that *implies* a provisional connection; clamping the others would cut a hold short on a connection that carries no deadline at all.

**Rejected: telling the gate not to cut a connection carrying a live formation session.** It would need a registration from the strand-formation layer into the control-network gater, and it would let any stranger hold a connection past the deadline by opening a formation stream — which is exactly what that deadline bounds. The clamp needs no cross-module wiring and cannot be abused.

### The cap, and what a guesser learns

A formation session already costs a slot out of 100 (`DEFAULT_MAX_CONCURRENT_SESSIONS`), and over that limit the answer is `busy`. A held session holds its slot for the hold as well, and an unknown token is indistinguishable from a guessed one, so add a **separate hold cap, smaller than the session cap** — 32, the same figure the admission handler's stream cap uses, for the same reason. Over the hold cap, do not hold: run the normal path, which answers today's code at once. The point of a second, smaller cap is that a flood of guessed tokens cannot fill the session pool with holds while redemptions that could be answered immediately still need slots.

What a guesser can observe, and why none of it is new:

- **Every gap holds for the same allowance**, so an unknown token held to the bound and then refused takes the same time as one whose strand row never came.
- **A spent token is answered at once** where an unknown one is held. That distinction is already on the wire as `token-spent` against `token-unknown`, so the timing adds nothing, and holding a spent token would be waiting for something that can never happen.
- **Over the hold cap the answer is immediate.** That says something about this node's load, not about any token.

Record these three in `formation.md` → "Limits and accepted tradeoffs".

### The asker's side needs no change

Confirm by inspection and state in the handoff; do not change either:

- `dialFormationByMachine` tries the invitation's machines one at a time and never two at once, so a hold lengthens one machine's session and nothing stacks behind it.
- The pending-join runner's base delay is twice the formation dial deadline, every attempt is a fresh `formStrand`, and at most two background attempts run at once on a machine — so a retry is scheduled after a held attempt returns, never during it.

### A replaced responder

The hold answers from this node's own reads, exactly as the readiness probe does, so an embedder that installed its own responder and usage recorder can have a redemption held on a gap its own recorder would not have reported, or not held on one it would. The consequence is at most one hold's delay and then that recorder's own answer. `formation.md`'s existing accepted tradeoff — "A readiness probe does not consult a replaced formation responder" — covers this verbatim; extend that item by one sentence rather than adding a second one.

## Edge cases & interactions

| Case | How it is handled | How it is verified |
| --- | --- | --- |
| **The connection is cut under a token hold.** | The clamp above: the token hold ends one round trip before the connection's provisional horizon. | One test: with a near horizon the clamp wins over the allowance; with a far one the allowance does. A branch worth pinning. |
| **The record arrives between the walk and the subscription.** | Subscribe to the store feed before the first readiness walk, not after it. | By inspection, stated in a source comment at the site. |
| **A hold races the invitation being spent or withdrawn.** | Each walk re-reads, and `spent` ends the hold at once — the same rule `whenInvitationAnswerable` already follows. | By inspection; the classifier is shared, so the behaviour comes for free. |
| **A hold races the party's key being replaced.** | Each walk re-reads `StrandPartyKey`; a hold that was waiting for the old key resolves on the new one or runs out. | By inspection. |
| **The joiner drops the stream while held.** | The session's `finally` already closes the stream and decrements the session counter; the hold counter needs the same `finally`, and the hold must abort rather than wait out its allowance against a dead stream. | By inspection. The slot accounting is the thing to get right. |
| **The cap under a flood.** | A separate hold cap of 32 under the 100-session cap; over it, the normal path runs at once. | One test: over the hold cap the refusal is immediate and carries today's code. |
| **The node stops with sessions held.** `stop()` unregisters the handler without waiting for sessions. | Unsubscribing the store feed must end every hold, so nothing awaits a wake that will never come and teardown does not stall. | By inspection, plus an assertion that unsubscribing ends live holds. |
| **The host strand can never run here.** A node whose `strandFilter` excludes the host strand holds the full allowance on every redemption and then refuses. | Accepted: the allowance is 7,000 ms and the refusal is today's. Readiness cannot tell "not launched yet" from "will never launch here". | By inspection; one line in the doc's accepted tradeoffs. |
| **A hibernating host strand.** | Readiness counts `waking` as answerable and wakes nothing, so no hold runs and the real path wakes the strand as it does today. | By inspection; the classifier's own doc already states this rule. |
| **An unbound invitation.** | Readiness is answerable as soon as the token row is here, so only the token hold can apply. | By inspection; the classifier already returns `answerable` for `unbound`. |
| **No storage repo on the control node.** | No feed, so no hold; logged once. | By inspection. |
| **A readiness walk that outlasts the whole allowance** on a cold responder whose control reads consult the cohort. | The hold ends and the normal path produces today's refusal. | By inspection; one sentence in the doc. |
| **The joiner's own deadline.** | The rung is added to the joiner's await-response and the session, derived from the same declaration on both sides. | The deadlines spec's ordering assertions, extended. |

## Tests

Four, extending files that already exist. The default is no new test; each of these pins a named piece of the specification on a real branch.

- **The ladder's ordering survives the new rung**, at several declarations — `strand-formation-deadlines.spec.ts` already asserts the strict ordering, so this is the rung added to the existing cases, plus the two clamping formulas.
- **A responder whose strand row is missing holds, and approves once the row arrives.** The behaviour this ticket exists for, at the listener's unit level with a stub readiness walk and a stub wake — `strand-formation-protocol.spec.ts` already drives the listener over an in-memory stream.
- **The token hold is clamped by a near provisional horizon**, and is not by a far one.
- **Over the hold cap the refusal is immediate and carries today's code.**

Do **not** add: a test per held code (the five share one wrapper and one allowance), a test that the wrapper is wired in `cadre-node.ts`, or a test that re-asserts a rejection code the hold does not touch. The end-to-end proof is an arm on `debt-join-through-a-sibling-machine-unscenarioed`.

## Docs

`docs/strands/formation.md` has room only once `the-retried-join-gets-its-own-document` has landed — it is at 5,737 words of a 6,000-word budget today, which is why that ticket is a prereq. Check it with `wc -w docs/strands/formation.md` before writing, and with `yarn check:docs` after.

- `docs/strands/formation.md` → "The formation protocol": a section on the hold — which gaps are held, what wakes one, the allowance, the cap, and the provisional-connection constraint with its clamp. Then in "What the responder checks, in order", one sentence that the hold precedes the token check and follows the consent check.
- `docs/strands/formation.md` → "Formation rejection codes": a sentence that five of these codes are now the answer after a hold rather than at once, and that `host-strand-invite-refused` is not held, with why.
- `docs/strands/formation.md` → "Formation deadlines": the new rung in the table and the refreshed numbers in the nesting-rule paragraph.
- `docs/strands/formation.md` → "Limits and accepted tradeoffs": the three observable-timing items, the `strandFilter` case, the slow readiness walk, and the refreshed numbers in "A stalled responder is reported slowly". Extend the replaced-responder item by one sentence.
- `docs/network/deadlines.md` → "What cadre-core derives" and "Deadlines that cut off and deadlines that contain": the formation ladder's figures move, so the strand-formation row and the formation provisioning-budget row need their numbers refreshed. Add the relationship **the token hold ends inside the connection's provisional-admission horizon** to "Relationships that must hold", saying it is pinned by a test.
- `docs/architecture.md` → "Trust and admission": the principle is already stated there by the prereq; add the formation responder to the list of places it holds.
- `.release-notes.pending.md`: a responder now holds a redemption that is only slightly early for up to two round trips instead of refusing it at once, and the formation session and the joiner's wait for a result each grow by one hold (220.5 s and 195.5 s at the default declaration).

## TODO

**Phase 1 — the ladder**

- Add the `holdMs` rung to `formationDeadlines`, with its derivation and its cost stated on the function as the other rungs are.
- Fold it into `resolveProvisionTimeoutMs`'s responder `precedingMs` and into `responderClampReserveMs`.
- Extend `strand-formation-deadlines.spec.ts` so the ordering assertions cover the new rung at several declarations.

**Phase 2 — the hold**

- New `formation-hold.ts`: the wrapper. One allowance, a readiness walk through `decideFormationReadiness`, a wake seam, the token-gap clamp, and the hold counter and cap. It reaches `formation-readiness-protocol.ts` and `link-budget.ts` and nothing in the protocol, so both the listener and `CadreNode` can import it.
- Add the optional hold hook to `FormationListenerOptions` and call it in `runSession` after `isJoinerConsentValid` and before `validateToken`. Unwired — every mock and transport test — means no hold and today's behaviour, the same posture as `resolveStrandAddrs`.
- Pass the connection's open timestamp through `register`'s handler beside the remote address, and on to the clamp.
- Forward the hook through `StrandFormationManagerOptions` so an embedder can wire or omit it.

**Phase 3 — wiring**

- Wire it in `CadreNode`: the readiness reads it already builds for the probe (`formationReadinessReader`, `answerFormationReadiness`), and a second subscription on the control store's change feed beside `armStrandWatchStorageTrigger`, debounced the same way, dropped in the same teardown. Cite `debt-table-watch-misses-a-tables-first-row` in the comment.
- Keep the new logic in `formation-hold.ts`, not in `cadre-node.ts`: that file is already the subject of `debt-cadre-node-single-file-size`, and `CadreNode`'s part is the wiring alone.

**Phase 4 — proof and prose**

- The three behavioural tests above.
- The doc changes above, checking `wc -w docs/strands/formation.md` before and `yarn check:docs` after.
- `yarn lint` and `yarn workspace @serfab/cadre-core test` in the foreground, with no redirection.
