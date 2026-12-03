description: Someone joining a private shared workspace through the owner's always-on server can wait 15 minutes to be let in, because when their "I was invited" message is not accepted it is not sent again until a quarter-hour timer fires — long after the app has reported the join as failed. Send it again on a short, growing delay instead, and send the useful one first.
architecture: docs/strands/membership.md#who-the-strands-machines-will-talk-to
files: packages/cadre-core/src/strand-admission-protocol.ts (`StrandAdmissionPresenter` — `sweep`, `presentToPeer`, `presentToTarget`, `stop`, and the two NOTEs above `sweep`), packages/cadre-core/src/strand-instance-manager.ts (`admissionProvingKeys`), packages/cadre-core/test/strand-admission-protocol.spec.ts, docs/strands/membership.md, docs/contributing/topology-coverage.md
repro: verified
difficulty: medium
----

**From [gotchoices/sereus#72](https://github.com/gotchoices/sereus/issues/72)** (sereus-chat, on 2.0.0). Diagnosed in `fix/closed-strand-admission-proof-not-retried-before-the-join-gives-up`; read the issue and its follow-up comment for the reporter's full traces.

## What is wrong

A machine joining a closed strand has no membership row anywhere yet, so the only thing that gets it served is an **admission proof**: a short signed statement, presented over its own protocol, that the machine it dialled records as a 30-minute grant (`docs/strands/membership.md` → "Who the strand's machines will talk to"). `StrandAdmissionPresenter` is what presents it.

The presenter has exactly one cadence: a sweep every `STRAND_ADMISSION_PRESENT_INTERVAL_MS`, which is half the grant lifetime — 15 minutes. **A peer that answered anything other than `granted` is not presented to again until that timer fires.** Two of the three non-granted answers name this gap in a NOTE above `sweep` today, each ending "if a joiner is ever seen waiting on this, retry on a short ladder". Issue #72 is that sighting, in both of its shapes:

- **The reporter's shape.** The joiner's one useful proof came back `unreachable` — the catch-all `presentAdmissionProof` reports for any dial failure, timeout or malformed reply, here most likely a relayed link timing out on the second stream of the sweep. Nothing presented again. The strand stayed `syncing` with no database, the first-sync gate gave up at its 360 s default (`DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS`), and the join finished at about 919 s when the interval sweep presented the same proofs and the peer granted one.
- **The all-in-one-process shape.** The inviter's own always-on machine had deferred its database build (no peer could answer yet), so its membership rows had never been read and it answered `unavailable`. Its deferred build retries every 5 s (`UNREACHABLE_JOIN_RETRY_MS`) and publishing a database starts its enforcer in either branch of `publishDatabase`, so it became able to judge within seconds — **there is no second defect on that side.** The joiner's seat was never committed because nothing presented to it again.

An open strand on the same node joins in about 7 s, so reachability is not the problem.

The second half of the problem is **which proof goes first**. `admissionProvingKeys` offers the party's membership key first and the staged formation invitation second. A joining party has no `Strand.Member` row yet, so its membership-key proof is *guaranteed* to be refused, and the invitation proof — the only one that can place — is queued behind it. On a link where each attempt can spend a whole relayed request budget, that ordering is what put the useful proof in the attempt that failed.

## Reproduced

At the presenter's unit layer, against HEAD: a receiver whose enforcer has never read its membership rows answers `unavailable`; after the launch sweep settles, the only thing the presenter has armed is the 15-minute sweep, and nothing is presented again even once the receiver becomes able to judge. The test to land is the same case with the assertion inverted (below).

## Expected behaviour

A joiner holding a valid invitation is admitted within seconds of a machine that can judge it becoming able to, as on an open strand.

- A peer that answers anything other than `granted` — `refused`, `unavailable`, or an attempt that read as `unreachable` — is presented to again on a **doubling ladder** starting at 1 s and capped at 60 s, for as long as the presenter runs. The ladder is per peer: one peer refusing does not slow another's.
- Each sweep **supersedes** every ladder: the sweep presents to everyone anyway, so its pass cancels the pending ladders and each of its own non-granted outcomes starts a fresh ladder at the bottom rung.
- A **grant clears that peer's ladder.** The sweep is what refreshes a standing grant; the ladder exists only to reach a peer that has not granted yet.
- A **new connection to a peer restarts its ladder** at the bottom rung — a reconnect is the strongest evidence available that whatever made the last attempt fail has changed. An identify-push on the connection already presented over is not a new connection and leaves the ladder alone.
- While a membership invitation is staged, the **invitation proof is presented before** the membership-key proof. Both are still presented, so a seated party holding a stale staged invitation is still admitted — it pays one extra attempt, bounded by one request budget, in a case that only arises between a join landing and its invitation being dropped.

The cap matters: the window the ladder has to land inside is the first-sync gate's 360 s, so the ladder must keep covering that whole window rather than exhausting itself after a couple of minutes.

## Shape of the fix

### The ladder

Mirror `strand-membership-reconciler.ts`'s unfinished-join ladder, which this is the same shape as — `INITIAL_JOIN_RETRY_INTERVAL_MS`, a `nextDelayMs()` that doubles and caps, a timer armed only once the previous step settles. Same vocabulary ("ladder", "rung") so the two read as one pattern.

Per-peer ladder state keyed by peer id, holding: the delay the next retry is armed at; the pending timer; the dial target to retry through; and the id of the connection the last attempt ran over (`IdentifyResult` carries `connection`, and `Connection` carries `id`), which is what tells a reconnect from an identify-push.

Where it hooks in:

- `presentToTarget` already loops the proofs and returns at the first `granted`. It becomes the one place an outcome is turned into ladder state: granted → clear this peer's ladder; otherwise → arm the next rung.
- A ladder retry calls `presentToTarget` **directly**, not through `presentTo`. `presentTo` filters on `claim()`, and the peer is already in the sweep's `presentedTo` set — routing a retry through it would drop every retry silently.
- `sweep` clears the pending ladder timers and resets their rungs alongside the `presentedTo` clear it already does, so the sweep supersedes rather than racing them.
- `presentToPeer` gains the connection-id check. A peer whose ladder records a different connection id gets its ladder reset to the bottom rung and re-armed; otherwise the existing `presentedTo` guard stands.
- `stop()` cancels every pending ladder timer and drops the state, as it already does for the sweep timer.
- Every retry goes through `enqueue`, so the existing serialization holds and two passes still cannot overlap.

Constants exported beside `STRAND_ADMISSION_PRESENT_INTERVAL_MS`. **Name them `..._INTERVAL_MS`, not `..._TIMEOUT_MS`**: `no-restricted-syntax` in `eslint.config.mjs` restricts millisecond literals assigned to names ending `timeout_ms` / `budget_ms` / `deadline_ms`, and a cadence is not a link budget — the same reason `INITIAL_JOIN_RETRY_INTERVAL_MS` needs no disable comment.

A ladder reset on reconnect is a deliberate divergence from `PeerJoinBackfill`, which keeps its backoff across reconnects on the stated grounds that clearing it re-dials an unreachable peer on every reconnect. Say so where the reset is made, with the reason the two differ: a backfill attempt is a whole-store push, an admission attempt is one roughly 1 KiB request→response. Arm at the bottom rung rather than presenting immediately, so a flapping peer costs at most one small stream per second.

### The proof order

`admissionProvingKeys` pushes the staged invitation key first and the party membership key second. Its doc comment and the three places that state the old rationale have to move with it: the comment's own "The membership key comes FIRST" paragraph, `StrandAdmissionPresenterDeps.provingKeys` ("Party membership key first"), and `presentToTarget`'s doc comment ("The party's own membership key is tried first because a seated party's machines are the common case").

The new reason to record: a staged invitation exists only while a join is outstanding, and during a join the membership-key proof is certain to be refused, so ordering by which proof can actually place beats ordering by which party shape is more common. There is no `provingKeys` ordering assertion in the tests to update.

### The NOTEs that are being paid off

The two NOTEs above `sweep` — one for `unavailable`, one for `refused` — are what this ticket resolves. Delete them rather than leaving them to be re-found, and replace them with one NOTE for the cost the ladder introduces: a peer that keeps refusing is now presented to about once a minute instead of once per sweep, for as long as the presenter runs, and the presenter is stopped only when the membership reconciler latches done — so a strand whose reconciler is never armed keeps paying it. State the revisit condition: if that shows up as traffic, stop the ladder at a rung count rather than lengthening the sweep.

## Tests

**One unit test**, in `packages/cadre-core/test/strand-admission-protocol.spec.ts`, beside the existing per-sweep dedupe test. It is the reproduction: a receiver whose `StrandRevocationEnforcer` has not refreshed answers `unavailable`; assert the presenter armed a 1 s retry rather than only the sweep; refresh the enforcer, run the retry, assert the peer is granted and that no further rung is armed for it. Extend the spec's `fakeScheduler` to record each armed delay (it currently records only the callback), or add a second recording scheduler beside it.

That is the whole test bill. The doubling arithmetic and the cap are one `Math.min` and need no test of their own; the proof reordering is a two-line change in a list and nothing branches on it.

**Do not add an integration scenario here.** The end-to-end topology — the inviting phone offline and a stranger joining through the party's always-on machine — is tracked by `debt-join-through-a-sibling-machine-unscenarioed`, whose third arm now names the closed-strand half of it. `docs/contributing/topology-coverage.md` already lists the gap under "Joining through a sibling of the inviter".

## Documentation

`docs/strands/membership.md` → "Who the strand's machines will talk to", the "An admission proof" bullet: it says a machine "offers it to each machine it meets" and stops there. Add that a machine that does not accept the proof is presented to again on a short growing delay until one does, and that a joiner's invitation proof goes first. Keep it to a new short sub-paragraph beside "The two keys that can sign one" rather than growing either existing paragraph — `yarn check:docs` caps a paragraph or list item at 120 words.

Nothing in the doc states the sweep cadence or the key order today, so no existing sentence contradicts the change.

## Note for whoever sequences this

`fix/closed-strand-founded-on-1-25-fails-every-commit-after-upgrade` (sequence 2) lists `strand-admission-protocol.ts` and `admissionProvingKeys` among its files, but its root cause is in `StrandRevocationEnforcer.deriveAdmissionSets` — a different site. This ticket is sequenced ahead of it; expect a small textual overlap in `admissionProvingKeys` and nothing structural.

## TODO

- Add the per-peer ladder state to `StrandAdmissionPresenter`: the next-rung delay, the pending timer, the dial target, and the connection id the last attempt ran over.
- Export the two ladder constants beside `STRAND_ADMISSION_PRESENT_INTERVAL_MS` — 1 s bottom rung, 60 s cap, named `..._INTERVAL_MS`.
- Turn `presentToTarget`'s outcome into ladder state: clear on `granted`, arm the next rung otherwise. Retries call `presentToTarget` directly, through `enqueue`, bypassing `claim()`.
- Make `sweep` cancel pending ladder timers and reset their rungs where it clears `presentedTo`.
- Give `presentToPeer` the connection-id check, so a reconnect resets that peer's ladder to the bottom rung and an identify-push does not.
- Cancel every ladder timer and drop the state in `stop()`.
- Reorder `admissionProvingKeys` to put a staged invitation first, and move the rationale in its own comment, `StrandAdmissionPresenterDeps.provingKeys` and `presentToTarget`.
- Replace the two `sweep` NOTEs with one NOTE for the ladder's steady-state cost and its revisit condition; record the `PeerJoinBackfill` divergence where the reconnect reset is made.
- Add the one unit test, extending the spec's `fakeScheduler` to record armed delays.
- Add the short sub-paragraph to `docs/strands/membership.md` → "Who the strand's machines will talk to".
- Run `yarn workspace @serfab/cadre-core test` and `yarn lint` (which runs `yarn check:docs`).
