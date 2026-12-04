description: An app cannot tell when its own always-on machines hold everything it wrote — neither its settings changes nor a whole shared workspace — so it cannot show "safe to close the app". The library should report both, as it already does for individual messages.
architecture: docs/strands/formation.md
files: packages/cadre-core/src/control-database.ts (registers the Optimystic durability plugin but never subscribes to `onCommitDurability` / `onCommitFullyHeld`), packages/cadre-core/src/strand-database.ts (the strand-side subscription to copy), packages/cadre-core/src/cadre-node.ts (events), packages/cadre-client (its stand-in tracking)
tradeoffs: The case that motivated it — knowing when an invitation can be answered without the inviter — already has a direct answer in `whenInvitationAnswerable` (#75 E8). What remains is a general durability indicator, and a strand-wide "every block is held by another cadre machine" status needs a per-block accounting that survives restarts, which is real cost for a convenience the client already approximates.
----

**From [gotchoices/sereus#76](https://github.com/gotchoices/sereus/issues/76)** (sereus-chat). Read the issue for the user story; PR #74's `READY=all-held` arm measured the condition it proposes.

## What is asked

1. **Control-write durability as events.** `ControlDatabase` registers the same Optimystic durability plugin as `StrandDatabase` but never surfaces its `onCommitDurability` / `onCommitFullyHeld`. Proposed: `control:commit-durability` (transaction id, tables written) and `control:commit-held`.
2. **Strand durability as a readable status plus a change event.** "Every block of this strand is held by at least one other machine of my cadre", readable at any time including after a restart, and announced when it changes. Only the library can answer this correctly: an app sees only the commits it watched. It does not see founding or membership commits, a sibling's writes, or anything from before a restart.

## Already covered

The issue's goal of letting an inviter know when it may go offline is served more directly by the readiness probe from #75 E8. `readInvitationReadiness(invitation)` and `whenInvitationAnswerable(invitation)` ask each machine the invitation names whether it can answer a redemption now, and `@serfab/cadre-client`'s helper uses them. The issue itself treats such an affirmation as a refinement over "(1) and (2)". Planning should start by confirming with the reporter whether that answers the inviter case, leaving (1) and (2) as a general durability indicator.

## Meanwhile

The reporter approximates both in `@serfab/cadre-client`: from per-commit `strand:commit-durability` / `strand:commit-held` events tracked from founding, and from the control database's transaction bridge. When this lands, the client switches to it.
