description: Changes to who belongs to a shared workspace, and rotations of a workspace's keys, should report when they have reached the user's other machines, the same way creating a workspace or handing out an invitation does.
architecture: docs/cadre/action-progress.md
files: packages/cadre-core/src/cadre-node.ts (membership invite issuance, party key rotation, `strand:party-key-rotated`), packages/cadre-core/src/strand-membership-reconciler.ts, packages/cadre-core/src/action-progress.ts
tradeoffs: These are mostly made by the library on its own schedule rather than by an app action an app is waiting on, and the existing events (`strand:party-key-rotated`, `strand:party-key-rotation-blocked`) already say when they happen, so the gain is a "held" mark rather than new knowledge.
----

# Membership changes and key rotations as actions

Planning of `feat-action-completion-reported-to-the-app` (from gotchoices/sereus#76) built one stored progress record per app action. It covered founding a strand, invitations, adding a machine, and settings writes. Two kinds were left out:

- **Membership changes on a closed strand:** admitting a party, removing one.
- **Party key rotations.**

Both write to a strand and to the control database through paths the action tracker can attribute. The control side passes `actionId` through `execWrite`. The strand side would need the same kind of block snapshot or commit settlement used for founding.

Start this when an app has a screen that needs "removed, and every one of your machines knows it", for example a "revoke access" confirmation.
