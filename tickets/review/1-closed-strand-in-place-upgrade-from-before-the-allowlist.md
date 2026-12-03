description: Release 2.0 started requiring each machine of a private shared workspace to hold a record saying it belongs, and older workspaces were never required to have one — so upgrading one in place can stop it accepting any change. The notes and the documentation now say so, and say how such a workspace recovers.
architecture: docs/strands/admission.md#who-the-strands-machines-will-talk-to
files: .release-notes.pending.md, docs/strands/admission.md, docs/strands/membership.md, packages/cadre-core/src/strand-revocation-enforcer.ts
----

**From [gotchoices/sereus#73](https://github.com/gotchoices/sereus/issues/73)** (Sereus Health, on 2.0.0). Two `fix/` passes preceded this one; the second found the cause by diffing v1.25.0 against v2.0.0 and following the launch sequence through, and found no defect in the recovery path. This ticket wrote down what an in-place upgrade needs and what heals it. **Documentation and one source comment only — no behaviour changed.**

## The fact being documented

2.0.0 made `Strand.MemberPeer` the allowlist that gates every read and every commit on a closed strand. On 1.25.0 the same rows were written by the membership reconciler but nothing read them as a condition of service, so a strand could run its whole life with them incomplete and behave perfectly. Writing a binding needs a super-majority, which on a three-machine strand is every machine, so a party whose phone is often asleep can easily have none.

A machine with no binding is served only by the admission proof it presents. In 2.0.0 a proof the other side could not judge yet — which is every machine of a strand that restarted together, before each has finished its first membership read — was not presented again for fifteen minutes, so a restart reset the clock and the strand sat refusing its own siblings. `closed-strand-admission-proof-retried-on-a-short-ladder` (landed after 2.0.0, from [#72](https://github.com/gotchoices/sereus/issues/72)) re-presents a second later, which is what makes such a strand heal itself on master: both sides are `ready` by then, a member-key proof places against a snapshot holding the party's member key, the 30-minute grants give the reconciler far more time than it needs, and once the bindings commit the allowlist answers permanently.

## What shipped

- **`docs/strands/admission.md` → "Limits and accepted tradeoffs"** gained three items: the upgrade precondition (bindings may be absent because nothing used to read them, and the strand cannot commit them until at least one machine is served); the recovery (the proof's one-second retry, plus the statement that 2.0.0 exactly — allowlist, no retry — refuses its own machines until a sweep fires), with a labelled sub-paragraph naming the operator check; and the three-machine unanimity item, which links `docs/cadre/control-replication.md` → "Unanimity at three machines" rather than restating the arithmetic.
- **`docs/strands/membership.md` → "Binding the party's machines"** gained one sentence: a binding is a precondition of service rather than a record kept after the fact, and a strand that never had a super-majority of its machines awake at one moment holds none at all.
- **`.release-notes.pending.md`** gained a section for anyone holding a closed strand founded before 2.0: what the allowlist changed, what it now depends on, that such a strand repairs itself on this release, and that export-and-restore is not needed.
- **`strand-revocation-enforcer.ts`** module doc: the empty-snapshot carve-out sentence now says where the `ready` argument stops — `doRefresh` latches on any read that did not throw, including one with no member keys — and cites `debt-admission-snapshot-latches-ready-on-an-empty-membership-read`.

## Validation

- `yarn lint` (ESLint over the workspace, then `scripts/check-docs.mjs`): clean. The doc check is what verifies the three new cross-document anchors resolve and that no new paragraph or list item is over the 120-word budget.
- Word budgets after the edits: `admission.md` 1,654 of 6,000; `membership.md` 5,257 of 6,000.
- `yarn workspace @serfab/cadre-core build`: clean.
- `yarn workspace @serfab/cadre-core test --run`: 203 files, 2,763 passed, 1 skipped. No pre-existing failures surfaced, so nothing was written to `tickets/.pre-existing-error.md`.

**No test was added.** The behaviour the documentation explains is already pinned by `packages/cadre-core/test/strand-admission-protocol.spec.ts` → "presents again a second after a peer that could not judge yet, and stops once it grants", whose judge holds a member key and no bindings — the reporter's exact snapshot shape. A three-machine version of that spec would add symmetry, not a branch. The source change is a comment, so it owes none.

## What a reviewer should weigh

- **Two sentences name release 2.0.0 by number, in `admission.md` and in the release notes.** `AGENTS.md` says docs describe the system as it is now and that a fixed problem is history. The judgment made here is that a release in the wild whose strands refuse their own machines is a current operational fact an operator needs, not a story about a past diagnosis — but it is the one place this change sits against that rule, and it is the reviewer's call whether the `admission.md` half should be cut to the release notes alone.
- **The upgrade story is spread across two limits items** rather than one, because a single item carrying the precondition, the recovery, the 2.0.0 exception and the operator check exceeded the 120-word item budget. The alternative considered and rejected was a new `##` section with a one-sentence item pointing at it, which seemed like more structure than the fact warrants.
- **Nothing here was reproduced.** The ticket's `repro:` was `static` throughout: the causal chain was read out of the diff and the launch sequence, not driven in a scenario. A reviewer wanting it exercised end to end would want a three-machine closed-strand scenario that starts every enforcer with a member key and no bindings; that is the symmetry the no-test decision above declined.
- **Not re-checked:** the three candidate causes the first `fix/` pass eliminated (recorded in the completed ticket `closed-strand-refusal-leaves-no-trace` and in this ticket's `fix/` predecessor). Re-deriving them was out of scope.

## Still owed by a human: the reply to the reporter

Nothing was posted to the issue from this run, as the ticket required. The text below is the fix stage's draft, unchanged, for a maintainer to check and post.

> In-place upgrade is supported, and export-and-restore is not needed. What bit you is that 2.0.0 turned `Strand.MemberPeer` from a record nothing read into the allowlist that gates every read and commit on a closed strand. A strand founded on 1.25 was never required to have committed a binding for each of its machines — on 1.25 nothing read them, so nothing complained — and writing one needs a super-majority, which on a three-machine strand is unanimous. If your three machines never had a moment when all three could commit, the strand has run its whole life without them.
>
> The escape for a machine with no binding is the admission proof it presents to each machine it meets. In 2.0.0 a proof the other side could not yet judge — which is every machine of a strand that restarted together, before it has finished reading its own membership rows — was not presented again for fifteen minutes, so your restarts kept resetting the clock. The next release re-presents it a second later; your strand then admits its own machines within seconds and writes the missing bindings durably, after which it is permanently healthy.
>
> Two reads on any one machine would confirm this is what you are seeing: `select MemberKey, PeerId from Strand.MemberPeer` and `select Key from Strand.Member`. We expect one `Member` row and fewer than three `MemberPeer` rows. If instead all three machines' strand peer ids are there under that one member key, admission is not the refuser and we would like to know — that would be a different fault.
>
> On the detectable-failure ask: a refusal is now logged with the peer and the reason, the snapshot line names the peers a machine admits and denies, and a node offering offline mode emits `strand:refusing-party-machine` when it is refusing a machine its own party names for the strand — the case an app should present as "still settling" rather than as an outage.

If the reporter comes back with all three bindings present, that falsifies the diagnosis and wants a fresh `fix/` ticket rather than an edit to this one — the remaining suspect would be whatever else makes a machine's first membership read return no bindings when the rows exist.
