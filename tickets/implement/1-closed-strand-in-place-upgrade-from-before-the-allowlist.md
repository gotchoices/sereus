description: Release 2.0 started requiring each machine of a private shared workspace to hold a record saying it belongs, and older workspaces were never required to have one — so upgrading one in place can stop it accepting any change. Say so in the notes and the documentation, and say how such a workspace recovers.
architecture: docs/strands/admission.md#who-the-strands-machines-will-talk-to
files: .release-notes.pending.md, docs/strands/admission.md, docs/strands/membership.md, packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/test/strand-admission-protocol.spec.ts
repro: static
----

**From [gotchoices/sereus#73](https://github.com/gotchoices/sereus/issues/73)** (Sereus Health, on 2.0.0). This replaces the second `fix/` pass on that report. The first pass eliminated three candidate causes; this one found the cause by diffing v1.25.0 against v2.0.0 and following the launch sequence through. No code defect was found in the recovery path — what is missing is the statement of what an in-place upgrade needs, and the answer to the reporter's question.

## What the reporter sees

A closed strand founded on 1.25.0 — a phone founder plus two cadre-cli nodes of the same party — upgraded to 2.0.0 on all three machines with their stores kept, then restarted. From then on every commit on every machine fails with `Failed to get super-majority: 1/3 approvals (needed 3, 0 rejections)`, for over six minutes and across an app restart, and the app cannot open its database. A cadre founded fresh on 2.0 works normally.

## The cause

**The closed-strand allowlist is new in 2.0.0.** On 1.25.0 a closed strand's machines refused only peers they held positive evidence *against* — the deny set derived from orphaned bindings. `Strand.MemberPeer` rows were written by the membership reconciler, but nothing read them as a condition of service, so a strand could run its whole life with those rows incomplete or absent and behave perfectly. 2.0.0 made the same table the allowlist that gates every protocol a row or a commit travels. The 2.0.0 notes say "Upgrade every machine of a closed strand", which addresses a strand running *mixed* releases; they say nothing about a strand on which every machine is 2.0 but the bindings were never committed. That is the gap the reporter fell into, and it is a real precondition nobody could have known to check: on 1.25 there was no symptom, no log line and no API that said the bindings were missing.

Writing a binding needs a super-majority of the strand's cohort, which on a three-machine strand is unanimous (`ceil(3 × 0.75) = 3`, the arithmetic `control-write-retry.ts` states for the control cohort and the same fraction a strand commits under). A phone that is often asleep is enough to mean no moment existed at which all three machines could commit, and on 1.25 nothing surfaced that.

**Why it did not recover on 2.0.0.** The designed escape for a machine with no binding is the admission proof, signed with the party's membership key, which every machine of the party holds (`CadreControl.StrandPartyKey` replicates in the clear, so no machine's presenter is inert). The sequence on three machines restarted together:

1. Each enforcer starts with an empty snapshot and is not `ready`, so each machine admits every peer. Reads work.
2. Each presenter's launch sweep presents its proof to the other two — which are also not `ready`, so each answers `unavailable` ("come back later"). In 2.0.0 the only thing that would present again was the sweep, half the grant lifetime away: fifteen minutes.
3. Each enforcer finishes its first membership read. The party's `Member` row is there, no bindings are, so each machine becomes `ready` with an empty admitted set and from that moment refuses both siblings on every database protocol. `ready` never goes back.
4. Every commit now needs all three approvals and gets one — its own. The app's database is withheld or its first write fails, which is "the app cannot open its database".
5. A restart restarts the clock at step 1, so the fifteen-minute sweep is never reached.

**Why master already fixes it.** `closed-strand-admission-proof-retried-on-a-short-ladder` (landed after 2.0.0, from [#72](https://github.com/gotchoices/sereus/issues/72)) arms a retry one second after any non-granted outcome, doubling to a minute. Step 2's `unavailable` now comes back a second later, by which time both sides are `ready`, and a membership-key proof places against a snapshot that holds the party's member key — exactly the state `strand-admission-protocol.spec.ts` → "presents again a second after a peer that could not judge yet, and stops once it grants" drives, with a judge holding a member key and no bindings. Mutual grants last thirty minutes, which is far more than the reconciler needs to commit the three bindings durably; once it latches done the presenters stop and the allowlist is the permanent answer.

So the answer to the reporter is: in-place upgrade **is** supported, and their strand heals itself on any build carrying the proof retry ladder. What 2.0.0 lacks is the retry, not the mechanism.

## What to write

The scope is documentation plus one source comment. No behaviour changes here.

**`docs/strands/admission.md` → "Limits and accepted tradeoffs"** gets the upgrade precondition: a closed strand founded before the allowlist was never required to hold a binding for each of its machines, because nothing read them; on a release with the allowlist, a machine with no binding is served only by its proof, and the strand's own writes cannot create the missing bindings until at least one machine is served. Name the recovery (the proof retry ladder) as what makes this self-healing, and state that a strand whose machines all run 2.0.0 exactly — before the ladder — can sit refusing one another until a sweep fires. Say what an operator reads to confirm it: the snapshot line in the `sereus:cadre:strand-revocation` log names the admitted peer ids, so a machine whose own id is absent from every sibling's admitted set is in this state.

**The same document** gets the three-machine fact, which is why the failure is total rather than degraded: a closed strand with three machines commits unanimously, so it tolerates no silent machine at all. One list item with its reason; the arithmetic is already stated in `control-write-retry.ts` and `docs/cadre/control-replication.md`, so link rather than restate.

**`docs/strands/membership.md` → "Binding the party's machines"** should say that the bindings are a precondition of service and not merely a record, and that a party whose machines never found a writable moment together has none — the one sentence a reader needs to connect that section to the allowlist.

**`.release-notes.pending.md`** gets a short section aimed at anyone with a closed strand founded before 2.0: what the allowlist changed, what it now depends on, that a strand with incomplete bindings heals itself on this release, and that export-and-restore is not required. Project policy is "no backwards compat yet" (`AGENTS.md`), and nothing here asks for compatibility code — only for the behaviour to be stated.

**One source comment.** `strand-revocation-enforcer.ts`'s module doc argues the empty-snapshot carve-out ("an empty claim set means 'no evidence', not 'nobody belongs'") and points at the `ready` flag as the answer. That argument stops holding once a read returns no member keys, which is a separate finding filed as `debt-admission-snapshot-latches-ready-on-an-empty-membership-read`; point the module's sentence at that ticket so the next reader does not have to re-derive the limit.

## The reporter's question, to be posted by a human

The fix stage did not post to the issue. Text to post, after a maintainer checks it:

> In-place upgrade is supported, and export-and-restore is not needed. What bit you is that 2.0.0 turned `Strand.MemberPeer` from a record nothing read into the allowlist that gates every read and commit on a closed strand. A strand founded on 1.25 was never required to have committed a binding for each of its machines — on 1.25 nothing read them, so nothing complained — and writing one needs a super-majority, which on a three-machine strand is unanimous. If your three machines never had a moment when all three could commit, the strand has run its whole life without them.
>
> The escape for a machine with no binding is the admission proof it presents to each machine it meets. In 2.0.0 a proof the other side could not yet judge — which is every machine of a strand that restarted together, before it has finished reading its own membership rows — was not presented again for fifteen minutes, so your restarts kept resetting the clock. The next release re-presents it a second later; your strand then admits its own machines within seconds and writes the missing bindings durably, after which it is permanently healthy.
>
> Two reads on any one machine would confirm this is what you are seeing: `select MemberKey, PeerId from Strand.MemberPeer` and `select Key from Strand.Member`. We expect one `Member` row and fewer than three `MemberPeer` rows. If instead all three machines' strand peer ids are there under that one member key, admission is not the refuser and we would like to know — that would be a different fault.
>
> On the detectable-failure ask: a refusal is now logged with the peer and the reason, the snapshot line names the peers a machine admits and denies, and a node offering offline mode emits `strand:refusing-party-machine` when it is refusing a machine its own party names for the strand — the case an app should present as "still settling" rather than as an outage.

If the reporter comes back with all three bindings present, that falsifies the diagnosis above and wants a fresh `fix/` ticket, not an edit to this one — the remaining suspect would be whatever else makes a machine's first membership read return no bindings when the rows exist.

## TODO

- Read the causal chain above before editing anything; the two earlier passes' ruled-out findings are in the completed ticket `closed-strand-refusal-leaves-no-trace` and in this ticket's predecessor, and re-checking them costs budget for nothing.
- Add the upgrade precondition and its recovery to `docs/strands/admission.md` → "Limits and accepted tradeoffs".
- Add the three-machine unanimity item to the same document, linking the arithmetic rather than restating it.
- Add the one sentence to `docs/strands/membership.md` → "Binding the party's machines" that makes the bindings a precondition of service, not only a record.
- Write the `.release-notes.pending.md` section for anyone holding a closed strand founded before 2.0.
- Point the empty-snapshot sentence in `strand-revocation-enforcer.ts`'s module doc at `debt-admission-snapshot-latches-ready-on-an-empty-membership-read`.
- No new test. The behaviour this ticket explains is already pinned by `strand-admission-protocol.spec.ts` → "presents again a second after a peer that could not judge yet, and stops once it grants", whose judge holds a member key and no bindings — the reporter's exact snapshot shape. A three-machine version of it adds symmetry, not branching.
- Check the word budgets (`yarn check:docs`); `admission.md` was 1,394 words and `membership.md` 5,018 of 6,000 when this was written, so there is room, but confirm rather than assume.
- Leave the reporter text above for a human to post; do not post to the issue from the ticket run.
