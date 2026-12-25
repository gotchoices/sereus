description: The database layer has a shortcut for "fetch exactly one row by its full primary key" that can silently come back empty on a networked strand; one caller was rewritten to avoid it, but nothing fixes or tracks the shortcut itself, and nobody has checked which other callers still lean on it.
files: ../optimystic/packages/quereus-plugin-optimystic/src/optimystic-module.ts, packages/cadre-core/src/strand-member-registry.ts, packages/cadre-core/src/control-database.ts, packages/cadre-core/src/strand-membership-writer.ts
difficulty: hard
----

> **Question 3 is ANSWERED — read the 2026-09-17 correction below with it.** In 2026-08 a
> secondary-index seek was measured to miss a sibling machine's rows, and the invitation seat
> cap was taken off the index that served it. The engine defect behind that has since been fixed
> upstream and the index is back; the 2026-08 account is kept below because the failure it
> describes is what these lookup shapes can do when the engine is wrong, which is the question
> this ticket exists to settle.
>
> The third numbered question above — added by the review of `formation-unique-token-redesign` —
> said `countFormationUsage` had moved from a scan onto a descent through the
> `FormationUsageByToken` index, that this count enforces an invitation's use limit, and that "no
> miss has been observed on an index seek; the point is that nobody has checked".
>
> Checked. It misses. Measured with optimystic's `index:seek` trace: two machines resolve the SAME
> index collection, their copies of the main table agree, and their copies of the index
> sub-collection differ by exactly one revision, each matching only the entry that machine wrote —
> with `arm=live`, so a refresh ran immediately before the descent and did not close the gap. A
> node therefore counted only its own redemptions, and the cap over-admitted **without bound** on a
> multi-machine party.
>
> The index was removed (`complete/formation-usage-index-tripwire-fired`), returning that read to
> the scan it had before 2026-08-04.
>
> **Corrected 2026-09-17 — the engine defect is FIXED upstream, and the index is back.** It was an
> optimystic defect (their `bug-index-subcollection-sits-one-revision-behind-on-the-sibling`, fixed
> by their `a-commit-over-a-gapped-base-forks-the-block`), not an unfixable property of index seeks.
> Re-measured here with the index restored: both machines' copies of the index sub-collection hold
> the same revision and the same action id, and the scenario that had failed whenever the index was declared since 2026-08-12 passes with it declared.
> `complete/restore-formation-usage-token-index` re-declared `FormationUsageByToken`, so
> `countFormationUsage` is a seek again, and added `control-cross-machine-unique-column` as a
> permanent guard that a `unique` column refuses a value a sibling machine already committed. The
> ticket that carried the full reproduction recipe (`secondary-index-seek-blind-to-sibling-rows`) was
> closed into that work; the measurement is summarised in the 2026-09-17 delta at the top of
> `tickets/.pre-existing-known.md`.
>
> **This does NOT answer question 1, and the two must not be conflated.** Question 1 asks whether
> the full-primary-key point-lookup shortcut is unreliable and whether that is multi-column
> specific. The finding above is about a *secondary index* collection sitting at a stale revision —
> a different collection and a different mechanism from a descent of the main table's own tree.
> Nothing here says anything about single- or multi-column primary-key lookups, and this repo's own
> control measurement points the other way for them: a primary-key descent converges on a sibling
> in the same window where the index seek does not. Questions 1 and 2 remain open exactly as
> written.
>
> **What this ticket should still deliver**, unchanged by all of the above: a statement of which
> lookup shapes are safe on a networked strand, and on what the answer depends. The secondary-index
> arm has an answer with a date on it — a seek CAN serve a stale view of the index collection and
> silently return fewer rows than exist, it did so from 2026-08-04 until the engine fix re-measured on 2026-09-17, and it stopped when
> the engine was fixed — but that is a statement about one bug, not about the shape. Questions 1
> and 2 are still open exactly as written. Note while answering them that every `unique` constraint
> in the control schema is enforced through a secondary index, which is why
> `control-cross-machine-unique-column` now guards that path. (The intermittent writer-side
> failure on those same sub-collections, `strand-unique-index-sync-stale-revision`, closed on
> 2026-09-17 after the upstream sync fixes; it is in `complete/`.)

## Background

When a query puts an equality on **every** primary-key column of a table, the optimystic
virtual-table module reports the predicate as fully handled and serves the read as a single
point lookup — one tree descent for one encoded key — instead of a scan. Because the module
claims the predicate, the SQL engine adds no filter of its own and does not re-check
anything: whatever the descent returns *is* the result.

On a networked strand that descent has been observed to miss — returning **zero rows for a
row that provably exists**. A caller that reads "zero rows" as "absent" then does the wrong
thing.

`member-peer-exists-composite-seek-robustness` (complete) removed one such caller: the
`registerMemberPeer` insert-if-absent guard now filters on the *leading* key column only
(a partial primary-key match, which the module explicitly declines to handle, so it is
served by a scan) and re-compares both key columns in JavaScript. That made **that one
call site** independent of the shortcut. It did not fix the shortcut, and no ticket
anywhere tracks fixing it — the upstream slug the plan stage went looking for
(`optimystic-networked-composite-pk-seek-unreliable`) does not exist on optimystic's board;
every stage folder plus `complete/` was checked.

## Why this is worth a ticket

Two open questions, neither answered by the work that landed:

**1. Is the failure specific to multi-column keys?** The evidence so far says probably yes,
but nobody has confirmed it. The observed failure was on `Strand.MemberPeer`, whose primary
key is two columns, `(MemberKey, PeerId)`. In the *same* networked scenario
(`packages/integration-tests/src/scenarios/strand-membership-closed-strand-e2e.integration.ts`)
single-column primary-key reads — `Strand.Invite where Key = ?`, `Strand.Member where
Key = ?`, `Strand.Manager where MemberKey = ?` — were observed working. A single-column
primary key with an equality also satisfies "every key column has an equality", so it takes
the *same* code path. If the bug is in how a multi-column key is encoded for the descent
(likely, but unverified), single-column lookups are safe; if it is in the descent itself,
they are not.

**2. Which callers still use the shortcut?** A repo-wide grep found **no** remaining
full-*multi*-column primary-key lookups in `packages/` (the only two-column equality,
`FormationUsage where Token = ? and StrandId = ?` in `strand-formation-consent.spec.ts`,
matches no key column at all — that table's key is the single column `UsageStampId` since
`formation-unique-token-redesign` — so it is not a primary-key point lookup and is unaffected by
question 1; since 2026-09-17 its `Token` equality is served by the `FormationUsageByToken`
secondary index rather than a scan, which is question 3's shape, not this one).
Single-column primary-key lookups, however, are ordinary and widespread, e.g.:

- `packages/cadre-core/src/strand-member-registry.ts:164` — `isMemberRegistered` reads
  `select count(1) from Strand.Member where Key = ?`. A miss here reports an existing
  member as unregistered, and the enrollment path re-admits them.
- `packages/cadre-core/src/control-database.ts` — several control-database reads keyed by
  their primary key (`CadreControl.Strand where Id = ?`, `CadrePeer where PeerId = ?`,
  `DeviceToken where PeerId = ?`, `FormationInvite where Token = ?`).
- **Added by review of `bug-chat-resend-after-uncertain-failure-can-store-message-twice` (2026-09-24).** Three new sites, all `select Id from App.Message where Id = ?` on a **strand** table rather than a control one: `chatMessageExists` in `packages/reference-app-web/src/lib/chat-dml.ts` and `messageExists` in `packages/reference-app-rn/src/chat-operations.ts` and `packages/reference-app-ns/src/chat-operations.ts`. Each is the read a chat composer does before re-presenting a message whose first write failed without settling whether it landed. Listed as evidence of how ordinary this shape is, not as a risk to chase: unlike the enrollment sites above, a miss here degrades safely — reading "absent" for a stored message leads to an insert that the primary key refuses, so the user gets an error and presses Send again, and no duplicate row can be stored on either answer. Each site carries a `NOTE:` pointing here.

Whether any of these are actually at risk depends entirely on question 1. That is the point
of the ticket: **decide, once, with evidence** — rather than rewriting call sites one at a
time on suspicion, or leaving a known-unreliable read shape in the hot path unexamined.

**3. Secondary-index seeks are a third shape, and one now sits under an authorization rule.**
Added by review of `formation-unique-token-redesign`. That change declared
`index FormationUsageByToken on FormationUsage (Token)`, so
`ControlDatabase.countFormationUsage` — `select count(1) from FormationUsage where Token = ?` —
is now served by a descent through a *separate* index collection instead of the table scan it
got before, when `Token` was a leading primary-key column with no full-key equality (a shape
the module explicitly declines). No miss has been observed on an index seek; the point is that
nobody has checked, and this particular count is what enforces an invitation's use limit, so an
under-count admits a member the invitation did not pay for. Whatever question 1 concludes about
descents should cover index descents too, not only primary-key ones. The code site carries a
`NOTE:` pointing here.

## What scanning instead costs a machine that stores nothing (added 2026-12-24)

The membership code reads whole tables because it cannot trust a lookup by key. On a machine with `strandCohortMember: false` each of those scans is a set of requests to another machine. In `strand-join-cost-by-size` at 300 members, during one join, `isStrandMember` read all of `Strand.Member` to find one key, and `readStrandRevocationRows` (`strand-revocation-enforcer.ts`) read `MemberPeer`, `Member` and the three invitation tables. I estimate from that run's breakdown that the scans added about 8% to what the join received. The rest of their reads were the tables' change logs, which the join's own writes have to open in any case. So a reliable lookup would help a large strand, but less than Optimystic summarizing its logs (`blocked/report-untrimmed-change-log-makes-every-join-grow`). The enforcer builds sets of every bound machine, so a lookup alone would not remove its scans.

## What "done" looks like

- A reproduction of the miss, isolated enough to say whether it is multi-column-key specific.
  (This is currently hard to reach from sereus: the closed-strand end-to-end scenario fails
  at strand bring-up on the blocked `control-db-convergence-optimystic-p2p` issue, so the
  networked path is not exercisable here until that clears. A reproduction inside optimystic
  itself is likely the faster route.)
- Either a fix in optimystic (the descent or the key encoding), or a documented statement of
  exactly which lookup shapes are safe on a networked strand and which are not.
- If single-column lookups turn out to be affected too, follow-up tickets for the call sites
  above — that would be a live correctness bug in enrollment, not hardening.

## Out of scope

Rewriting call sites pre-emptively. The scan-and-filter-in-JS shape used by
`memberPeerExists` is correct but costs a full table scan; applying it everywhere would be a
real performance regression for a risk that may not exist.
