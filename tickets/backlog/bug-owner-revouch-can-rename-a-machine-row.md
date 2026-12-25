description: An owner's signed update can change which machine an entry in the party's machine list belongs to, so the original machine disappears from the list with no removal on record.
architecture: docs/cadre/control-schema.md#stamps-and-tombstones
files: schemas/control.qsql (`CadrePeer.AuthorizedUpdate`, the owner branch), packages/cadre-core/src/control-schema.ts (embedded copy, `CONTROL_SCHEMA_VERSION`), packages/cadre-core/test/fixtures/control-schema/, packages/cadre-core/src/control-database.ts (`reauthorizeCadrePeer`, the only writer that takes this branch)
difficulty: easy
repro: verified
severity: edge-case
likelihood: contrived
tradeoffs: Only an owner can do this, and an owner can already remove any machine properly, so a maintainer may prefer to wait for the next change that raises the control schema version.
----
# An owner's re-vouch can change a machine row's `PeerId`

`CadrePeer.AuthorizedUpdate` accepts an update in two ways. In the first, a machine re-publishes its own record, and `new.PeerId = old.PeerId` is required. In the second, an owner signs the row again (a "re-vouch"). That branch pins `StampId`, `PublicKey`, `Multiaddr`, `Sig` and `Profile`, but not `PeerId`. The comment above the constraint says everything a machine does not publish itself is immutable.

## What was measured (2026-12-24)

On a `ControlDatabase` with one owner, on control schema versions 7 and 8, the owner added machine A, then ran `update CadreControl.CadrePeer … set PeerId = X, VouchOwner = …, VouchSig = … where PeerId = A`, signed with the owner's `vouch` digest over X and the row's current stamp. The update was accepted. No row for A was left, and the update files no `Revocation` row.

So A leaves the machine list without the delete check, the `remove` signature or the tombstone that a removal requires. `NoReplace` does not cover this, because it governs inserts.

No cadre-core writer changes `PeerId`; this needs a hand-written statement and an owner's key.

## Expected

An update never changes `PeerId`: a machine row leaves the table only through its delete rules.

## Notes

- Requiring `new.PeerId = old.PeerId` in the owner branch, as the other branch does, is a changed CHECK body: a `catalog-only` change that needs a new control schema version, unless it lands before version 8 ships. No signed digest changes.
- `DeviceToken.AuthorizedUpdate` already pins `PeerId`. The other control tables refuse updates, except `Revocation`, whose `ReissueOnly` pins its key.
