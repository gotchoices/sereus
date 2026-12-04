description: When one machine asks another for something — to join, to be let in — slightly before the record that makes the answer "yes" has reached the answering machine, the answering machine refuses and the asker has to come back later. It should instead hold the request briefly and answer it as soon as that record arrives, so that small timing differences between machines stop showing up as failed or slow joins.
architecture: docs/architecture.md#trust-and-admission
files: packages/cadre-core/src/strand-formation-manager.ts (the responder's `'token-unknown'`, `'host-strand-unknown'`, `'host-party-key-missing'`, `'host-strand-not-running'`, `'host-strand-invite-refused'`, `'host-strand-unavailable'` paths), packages/cadre-core/src/strand-formation-protocol.ts (the responder's stream handling and deadlines; the joiner's `dialFormationByMachine`), packages/cadre-core/src/strand-admission-protocol.ts (`StrandAdmissionService.decide`: `'unavailable'` before the first membership read, `'refused'` for a proof that does not place yet; the stream cap), packages/cadre-core/src/strand-revocation-enforcer.ts (snapshot refresh as the "record arrived" signal; `placeAdmissionProof`), packages/cadre-core/src/membership-connection-gater.ts (control-network refusals of a machine whose row has not replicated yet), packages/cadre-core/src/link-budget.ts (`relayedRequestBudgetMs`), docs/architecture.md, docs/strands/formation.md, docs/strands/admission.md, docs/network/deadlines.md
----

**From the maintainer, on [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75).** #75 audited the join path's failure endpoints, and its seven split tickets (all complete) made each "not yet" refusal *named* and retryable: four formation rejection codes, one for each step on the inviting machine; `strand:admission-stalled`; the `phase` on `strand:syncing` and `StrandAwaitingFirstSyncError`. The maintainer's direction now goes one step further. A request that is only slightly early should be **sequenced in, not rejected**: the answering machine waits for the record it is missing and then answers. The asker should not be the one who retries.

## The problem in one picture

Machines replicate records to each other with some delay. A joiner typically talks to the inviting party's always-on machine seconds after the inviting phone wrote the record that authorizes the join. That record might be the `FormationInvite` row, the strand's control row, the party's membership key, or the `Strand.Invite` behind an admission proof. Today the always-on machine answers "not yet" for each of those, and the joiner retries:
- formation on a doubling backoff where it retries at all (one pass for a machine without the owner key; see `backlog/feat-a-join-retries-from-a-machine-that-holds-no-owner-key`);
- admission on the 1 s → 60 s ladder.

Every round trip of "not yet, come back" costs a full relayed request on a phone's link, and the retry usually lands well after the record did. In the measured cases (#72, PR #74's scenario) the record arrived seconds after the refusal and the join completed minutes later.

## The principle to establish

A machine that refuses a request because a record it needs **has not arrived yet** holds the request open instead. It answers as soon as the record arrives, or refuses as today once a bound expires. Only "not yet" is held; "no" still refuses at once.

- **"No" is unchanged.** Examples: a token that is spent or expired, a revoked party, a proof that names another strand or peer.
- **"Not yet" is held.** Examples: an unknown token, strand row, party key or invitation key; no membership read yet; the runtime not live yet.
- **The bound comes from the asker's deadline.** The hold must end, with a reply, inside the deadline the asker is already using for that request (`relayedRequestBudgetMs` at the declared link, or the formation deadlines in `docs/strands/formation.md` → "Formation deadlines"). A hold that outlives the asker's patience is a timeout on the asker's side and is worse than today's named refusal. Planning decides whether the asker's deadline is lengthened, whether the held reply is sent before it expires, or whether the asker states its remaining budget in the request.
- **What wakes a held request.** It must be the event that makes the answer "yes" — a snapshot refresh, a replicated row, a runtime going live — not a poll. The existing change subscriptions (the enforcer's table watch, the strand watcher's record-arrival launch from `an-always-on-machine-starts-a-new-shared-workspace-when-its-record-arrives`) are the candidates.
- **Holding costs the answering machine.** Some held requests are unauthenticated — an unknown token is indistinguishable from a guessed one. So held requests are capped per node, as the admission handler's 32-stream cap already is. Over the cap, refuse with today's named "not yet" code. A hold must also not let a guesser learn anything new: an unknown token held to the bound and then refused must look the same as one held for a record that never came.
- **The named codes stay.** They become the answer when the bound expires or the cap is reached, so #75's outcomes remain what the app sees when sequencing in cannot help.

## Where it applies (inventory to confirm and complete)

- **Formation responder.** `token-unknown` (the `FormationInvite` row has not replicated), `host-strand-unknown`, `host-party-key-missing`, `host-strand-not-running`, `host-strand-invite-refused` where transient, and `host-strand-unavailable`.
- **Admission handler.** `unavailable` before the first membership read, and `refused` for a proof whose key is not yet in the snapshot. The second needs care: today `refused` cannot tell "this key may arrive" from "this key will never place". Holding every unplaced proof for the full bound may be acceptable if capped, or the snapshot may expose enough to distinguish them. Planning decides.
- **Control network.** `membership-connection-gater.ts` and the claim and enrollment paths have the same shape for a machine whose own row has not replicated to the machine it dials. Survey them and include them if they fit; otherwise park them in backlog with the reason.
- **Asker side.** Once the responder holds, the asker's retry ladders (admission ladder, formation backoff) become the fallback rather than the main path. Check they do not now stack a retry on top of a request that is still being held.

## For planning

Write the principle into the owning doc first (`docs/architecture.md` → "Trust and admission" links to it, with the mechanism in `docs/strands/admission.md` and `docs/strands/formation.md`), and add a glossary term only if one is needed. Then split by site into implement tickets, formation responder and admission handler first, each with an `## Edge cases & interactions` section covering:
- the hold racing a revocation;
- a held request whose stream the asker drops;
- the cap under a flood;
- a node stopping with requests held;
- the record arriving between the check and the hold;
- the asker's own deadline.

If the change to the asker's deadline is a public API or wire change that needs a product call, route that one question to `blocked/` with proposed text. Breaking changes are allowed ("no backwards compat yet") and go in `.release-notes.pending.md`.

PR #74's scenario (the inviter's always-on machine answering after the inviter left) and the reporter's offered fault-injection suite ("the inviter leaves after step k") are the natural proofs: with sequencing in, those joins should complete on the first request instead of after a retry.
