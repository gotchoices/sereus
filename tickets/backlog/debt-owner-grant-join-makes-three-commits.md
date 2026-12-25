description: When a new device joins a party with an owner grant, for example to recover after a lost phone, the member that lets it in saves to the network three times in a row while the person waits. One save would be enough.
architecture: docs/cadre/owner-keys.md#joining-with-a-grant
files: packages/cadre-core/src/cadre-node.ts (`joinWithOwnerGrant`, `redeemOwnerGrant`), packages/cadre-core/src/owner-grant-protocol.ts (`OwnerGrantRedeemRequest`, `OwnerGrantAccepted`, `OwnerGrantHandler.redeemAdmitted`), packages/cadre-core/src/cadre-invite-protocol.ts (`CadreInviteHandler.redeemAdmitted`), packages/cadre-core/src/member-redemption.ts, packages/cadre-core/src/control-database.ts (`redeemOwnerGrant`, `insertCadrePeer`, `redeemCadreInvite`), schemas/control.qsql (`OwnerKey`, `OwnerGrantUsage`, `CadrePeer`; read only), packages/integration-tests/src/scenarios/message-cost-accounting.integration.ts (case `grant` counts the commits)
difficulty: medium
tradeoffs: A device does this once in its life, so the saving is two commits per device, and it adds a field to a wire protocol together with a fallback for members on an older release; joining works today, only slower.
----
# Joining with an owner grant commits three times where once would do

## What happens now

`CadreNode.joinWithOwnerGrant` makes a device both an owner and a machine of a party. The device signs everything before it dials, then makes two requests to a member, one after the other. The member writes three transactions, all in the party's control database:

1. `OwnerKey` and `OwnerGrantUsage`: the device's owner key is seated and one use of the grant is recorded.
2. `CadreInvite`: the member stores the invitation the device signed for itself (its "self-invitation").
3. `CadreInviteUsage` and `CadrePeer`: the invitation is used and the device is admitted as a machine.

Counted 2026-12-25 with `message-cost-accounting`, case `grant` (sereus `bc989c5e`, Optimystic linked at `2d75fd2d`): three commits in each of three runs, all made by the accepting member, each needing the group of three machines and each started after the one before had returned. The call returns only after the third.

**Now 3, could be 1.** One uncontended commit was measured at up to 3.9 round trips with two parties and 8.0 with four (the comment on `COMMIT_ROUND_TRIPS` in `packages/cadre-core/src/link-budget.ts`; those were strand inserts). The second request's own exchange would go as well.

## Why one commit is possible

No schema change is needed. An owner may vouch for a machine directly, without an invitation, and the check on `CadrePeer` that allows it reads the live `OwnerKey` table, so it accepts an owner key inserted earlier in the same transaction. This was tried on 2026-12-25 against the real control schema on a single node, in a throwaway spec that was not kept:

| Rows in one transaction | Result | Commits for the whole join |
| --- | --- | --- |
| `OwnerKey`, `OwnerGrantUsage`, and `CadrePeer` vouched by the new owner key | accepted | 1 |
| `OwnerKey`, `OwnerGrantUsage`, and the self-invitation's `CadreInvite` | accepted | 2 |
| `CadreInvite` with its own `CadreInviteUsage` and `CadrePeer` | refused by `Authorized`, which wants the invitation already committed | not possible |

The first row is the one to aim for: the device signs a vouch for its own peer id with its new owner key, in the same approval that signs the grant request, and sends it along. The self-invitation is then not needed, and no `CadreInvite` row is left behind after it was used once.

## Expected behaviour

- A device that joins with a grant ends up with the same standing as today: a live owner key and a machine row that every member accepts, or neither. With one transaction the state in between, an owner key whose device was not admitted, no longer arises from a failure between the two requests.
- The person is still asked to approve once, before anything is dialled.
- A member on an older release ignores the added part of the request and seats only the key. The device can tell this from the reply, and finishes with the self-invitation as it does now.
- A retry after a lost reply still spends no second use, and still gets the device admitted when the first attempt saved nothing.
- A key that is already an owner still joins its device without spending a use of the grant.
- A holder that redeems a grant without wanting to be a machine (`redeemOwnerGrant`) sees no change. That is one commit already.

## Questions the planner must settle

- The machine row would be vouched by an owner directly rather than admitted through an invitation. The two kinds of row are read differently by the membership checks, and when the vouching owner key is removed later. Confirm that a device whose row is vouched by its own owner key is treated properly in both, `removeOwner` in particular.
- Whether the device's signed address record can be written with the row, or follows in the device's own publish as for a machine added by seed (`debt-seeded-machine-row-revouched-before-it-publishes` describes what that costs).
