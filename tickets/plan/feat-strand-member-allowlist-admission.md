----
description: Anyone who learns an invitation-only workspace's id and one of its machines' addresses can read and write it today, because its machines refuse removed people but admit strangers. Flip the default: admit only machines bound to a current participant.
architecture: docs/strands/membership.md
files: packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/strand-membership-writer.ts, packages/cadre-core/src/delegate-admission.ts, docs/strands/membership.md, docs/strands/keys.md
tradeoffs: Deny-by-default is unforgiving of replication lag — a legitimate new machine is refused until its binding replicates to the machine it dials, which turns an eventual-consistency delay into a visible connection failure; the current denylist-only posture never locks out a legitimate member.
----

# Closed-strand admission should be an allowlist, not just a denylist

Requested as [gotchoices/sereus#69](https://github.com/gotchoices/sereus/issues/69). The prereq this ticket waited on, `strand-node-binds-member-peer`, has landed.

## Reported: a stranger reads and writes a closed strand (sereus#69)

The reporter (Sereus 1.25.0, Optimystic 1.30.0, Node) founded a closed strand on a phone-like node, claimed one cadre-cli node, stopped the phone, then called `connectToStrand` from a fresh `Database` with only the strand id, the node's strand address and the app's schema (public, since it ships in the app). The stranger read all four rows, **inserted a row into an `App` table that committed on the node**, and a second fresh stranger read that row back. The script is in the issue.

So the bar for a stranger is the strand id (carried in every invitation) and one serving machine's address. The use case behind the report is a private health record a person shares with professionals they can later remove; a closed strand gives the membership and the removal, but not the privacy.

**Writes are an arm of this ticket, not a separate one.** Membership gates nothing on an app's own tables: no commit check asks whether the writer's machine is bound to a live member, and the schema has no input to check it with. Refusing an unbound peer at the connection and stream hooks refuses its pends and commits too, so the plan must cover writes explicitly:

- Confirm the allowlist closes the reported write: every protocol a stranger could commit through (`/cluster`, `/repo`, and any other strand protocol the node serves) is behind the same per-stream judge, which fails closed where the connection gate fails open.
- Decide whether a commit-time check is also needed. Any admission carve-out this design keeps (a provisional grace for a not-yet-replicated binding, a joiner holding an unspent invitation) admits a peer that has no binding. A cohort member that validates each commit against the writer's live binding would keep such a peer from writing app rows while it is only allowed to sync. If the design keeps no carve-out that admits writes, say so and skip the check.
- Encryption with the read secret is not this ticket; it is option A of `blocked/decide-what-the-closed-strand-read-secret-is-for`.

**Reproduction to keep.** One integration scenario, the shape of the reporter's script: a closed strand served by one node, a stranger with the id and address, expected result: the stranger's connect or read fails and its insert does not commit. Its open-strand twin (`TYPE=o`) must still succeed.

`docs/strands/membership.md` → "Limits and accepted tradeoffs" names this as the deferred half of the durable-attestation design: the **revocation** half exists (a strand machine refuses machines whose `Strand.MemberPeer` binding is orphaned by its member's removal — `strand-revocation-enforcer.ts`), but admission is still open — a strand transport peer id that appears with *no* binding at all is served. The only gate on an unknown peer today is the 30-minute in-memory relay delegate grant, which admits a connection and attests nothing.

With `strand-node-binds-member-peer` landed, production closed strands have the data an allowlist needs: every machine of every party writes a signed `MemberPeer(MemberKey, PeerId)` row, joined to a live `Strand.Member` row. This ticket is the flip: at the same hooks the revocation gate already holds (connection, stream, dial, relay-reservation), a **closed** strand refuses a peer id with no live-membered binding, instead of only refusing known-orphaned ones.

Constraints the design must respect, inherited from the revocation work and the schema:

- A `MemberPeer` row alone is not proof of membership — the join to a live `Member` row is mandatory (schema NOTE: bindings outlive members).
- Deny only on evidence held locally, but for an allowlist that inverts the safe direction: a machine that has not yet replicated a *new* machine's binding would refuse a legitimate member. The design has to decide the grace posture for unknown peers (bounded provisional admission like the relay's unauthorized-reservation budget, retry-until-replicated, or hard deny) — this is the core open question.
- A joiner mid-join is a chicken-and-egg case: it must sync the strand to write its own binding, but an allowlist would refuse it before it can. The pending-formation-invitation window needs an explicit admission story. That same window is already a live defect on the *denylist* side — a removed party handed a fresh invitation can never redeem it (`backlog/bug-removed-party-cannot-redeem-its-way-back`, verified end to end). Note that the *first* blocker there is not admission at all but a join loop that has already stopped; the admission dead end is real and sits immediately behind it, which is why the two are worth designing together rather than assuming this hook is the only thing in the way. Design one admission story for "a peer holding a valid unspent invitation" and both cases fall out of it; solving them separately would put two different carve-outs in the same hooks.
- Open strands have no member rows by schema and must keep working unchanged.

## Evidence: a removed machine with a modified client (from `machine-removal-rotates-party-member-key`, 2026-11-03)

Rotating the party's member key when a machine is removed makes that machine's recorded strand identity dead: its `MemberPeer` binding is orphaned and the deny-list gate refuses the peer id it was registered under. It does nothing about an unrecorded identity. The removed machine still holds the strand's read secret, so a modified client presenting a fresh strand peer id has no binding, is admitted as a stranger by the deny-list posture, and reads every new block. Only this allowlist refuses it. One more reason to weigh the replication-lag cost against, not a new ticket.
