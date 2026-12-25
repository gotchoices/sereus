description: Our example chat app's tables now keep the signature with each row, so anyone who receives a message can check who signed it, and the guide for app developers shows how to do the same.
architecture: docs/schema-guide.md#audit-columns-and-signature-checks
files: schemas/chat.qsql, docs/schema-guide.md ("Mutation context", "Audit columns and signature checks", "Limits and accepted tradeoffs"), packages/quereus-plugin-sereus/test/e2e/chat-schema.e2e.spec.ts, docs/architecture.md, docs/platforms/reference-apps.md
difficulty: medium
----
# Rows in the reference chat schema carry their own proof

## What changed

**`schemas/chat.qsql`.** Every signature used to be a mutation context value (supplied with the statement, checked on the writing machine, then lost). Now:

- Every table stores `SignerKey` and `Signature`, both not null. `UsedInvitation` stores only `Signature`, because its signer is the row's own `Key`. Only `Message` and `Attachment` still declare context, and only `now`.
- Each table has a `SignatureValid` constraint that reads its own row only, so any reader can repeat it. The authorization constraints keep their names and only decide whether the key may speak for the participant. `UsedInvitation.RedemptionAuthorized` became `SignatureValid`.
- Each digest starts with the table and the purpose and covers every column except the signature and its key. Timestamps are now covered.
- The first invitation signs itself, and the founder redeems it like any other participant. No row is unsigned.
- `Participant.Revision` is 0 on insert and goes up by one with each rename, which refuses a replayed rename.
- A participant redeems exactly one invitation: `UsedInvitation` is keyed on `ParticipantId`, with an index on `Key` (added in review).
- `Participant`, `Attachment` and `Response` have a `NoReplace` constraint against `insert or replace` (added in review).
- The new view `MessageProof` reports `SignatureValid` and `KeyRegistered` for each message.

**`docs/schema-guide.md`.** The example in "Audit columns and signature checks" is replaced and followed by which checks a reader can repeat, what a signature must cover, and how a reader decides that a key may speak for an author. "Mutation context" and "Limits and accepted tradeoffs" each gained the short addition the ticket asked for. The one-line descriptions in the two other documents were updated.

## Differences from the ticket

- **Following keys back must end at an invitation.** The ticket's steps let two keys of one participant that sign each other pass. The guide and the comment on `MessageProof` now say that the keys must lead to the redeemed invitation.
- **A replayed old `Participant` row.** The guide says that the schema refuses it and that a reader can recognize it only after seeing a later revision. A member running modified software can still store one.

## Using it

- To write: `select sign(digest('Chat.Message', 'add', ?, ?, ?, ?), ?, 'ed25519')` over the values as stored, with the timestamp passed through `datetime(?)` first; then insert the row with `SignerKey` and `Signature`.
- To check: `select * from App.MessageProof where Id = ?`.

## Tests

All in `chat-schema.e2e.spec.ts`. One test was added:

- **`verifies a stored row from its columns alone, and fails it when any of them changes`**: seeds a strand, closes it and reopens it on the same storage. Every message, both invitations (booleans) and the attachment (blob) then verify from their columns. The view's own query over a copy of message 0 gives `SignatureValid` false when any one of its six columns is altered, and true for the unaltered copy.

The lifecycle case and the sweep of unauthenticated writes now use the new columns through helpers (`insertSigned`, `joinWith`, `rename`). The lifecycle case also repeats a rename and expects `UpdateValid`. The case of a rename that names the founder's key but was signed with another now expects `SignatureValid`. In the sweep, forged inserts are correctly signed with the attacker's key, so the authorization constraint is what refuses them.

`SIGNED_TABLES` in the spec repeats each digest's column list. If it and the schema disagree about a table, the seed insert for that table is refused.

## Validation

- `@serfab/quereus-plugin-sereus`: unit 124 passed; e2e 30 passed, 1 todo. The two projects were run as separate processes. After the last comment edits to the schema and spec, the chat spec (5) and the guide spec (27) were run again and pass. One guide sentence changed after that, and only the doc check was repeated for it.
- `typecheck` and the full `yarn lint` pass.
- The guide's example was also run by hand in plain Quereus, because the guide spec only plans statements: a signed row was accepted and verified, a signature over the `…Z` form of the timestamp was refused, and the key and signature were 43 and 86 characters.

## Known gaps

- `KeyRegistered` is never asserted false on a stored row. The unregistered-key case is tested only at the write, through `MessageAuthorized`.
- A null key or signature, and a malformed one, were checked only by reading: the columns are not null, and `verify` returns false for anything it cannot parse.
- The altered timestamp in the new test differs in format as well as in value, because `datetime(x, '+1 second')` returns a different text form. It still shows that `Timestamp` is covered.
- No test covers two members redeeming one invitation at once, or registering a first key at once. This is unchanged, and the spec's header says so.
- In the guide's example nothing protects the `author_keys` rows. The text says so and points to `chat.qsql`.

## Tripwires recorded

- `MessageProof` verifies one signature per row read: `NOTE:` on the view.
- No digest names the strand, so a signed row can be copied into another strand that registers the same key: `NOTE:` in the header of `chat.qsql`.

## Review findings

**Checked.** The implement diff before the handoff; every constraint in `chat.qsql` against a dishonest member who holds a registered key, an invitation, or only the stored rows; each digest against its table's columns; the spec; the guide's example and its claims about what a reader can repeat; the other documents that mention the schema; open tickets on the same files. Attack paths the tests did not try were run against the real engine in a throwaway spec, since deleted.

**Found and fixed here**

- **A stored admission row could be written over a renamed participant.** `insert or replace` runs only the insert checks, so `CantDelete`, `UpdateValid` and `Revision` never saw it. Replaying the stored revision 0 row, which any member can read, restored the old name. The handoff and guide said that the schema refuses this. `Participant` now has `NoReplace`. `Attachment` and `Response` have it too, because by reading they had the same gap. The engine already refuses the statement on the other four tables.
- **A participant without a key could be taken over.** Any participant who may invite could redeem a second invitation for someone already seated, then register that person's first key with it. The old schema's rules allowed the same. `UsedInvitation` is now keyed on `ParticipantId`, which makes the second redemption impossible to store and makes step 2 of the guide ("the invitation the participant redeemed") name one row. The comment on seating a participant now says to insert the first key in the same transaction; this was run and works.
- **The guide's delete guard had the same hole.** "Immutable ids and delete guards" now shows a `no_replace` constraint and says why, and the paragraph on revisions links to it.

**Tests.** Two additions, both for the defects above: the lifecycle case tries the second redemption, and the sweep tries to replace the stored rows of every declared table, so a table added later is covered. None were cut: the implementer's one new test covers the property the ticket is about. Its altered-copy query depends on the text of the stored view; that is accepted, because it judges the shipped view and not a copy.

**Filed.** `bug-insert-or-replace-bypasses-update-and-delete-rules` (in `fix/`): the same statement overwrites `Strand.Header`, changing a closed strand to open, and lowers `Strand.AppSchemaVersion`. Both were run. The control schema was only read.

**Tripwires.** None added. The two from the implement stage are in place in `chat.qsql`: the cost of `MessageProof` per row, and digests that do not name the strand.

**Nothing found in** type safety, resource cleanup and error handling in the spec (storage closes on every path, and a failed transaction rethrows), or in `docs/architecture.md` and `docs/platforms/reference-apps.md`, whose one-line descriptions are accurate. The gaps listed above stand; none is worth a test while no app loads this schema.

**Validation.** After the final schema and spec edits: chat spec 5 of 5, plugin unit project 124 of 124 (it includes the guide's examples), `typecheck` and the full `yarn lint` pass. The plugin e2e project passed whole (30, 1 todo).
