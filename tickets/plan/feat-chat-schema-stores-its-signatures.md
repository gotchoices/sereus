description: Our example chat app checks a signature when a message is saved and then throws the signature away, so nobody who receives the message can check it. Keep the signature with the message, and show app developers how to do the same.
architecture: docs/schema-guide.md#audit-columns-and-signature-checks
files: schemas/chat.qsql, docs/schema-guide.md ("Mutation context", "Audit columns and signature checks", "Limits and accepted tradeoffs"), packages/quereus-plugin-sereus/test/e2e/chat-schema.e2e.spec.ts, schemas/control.qsql (`Revocation.SignerKey` and `SignerSig`, the existing pattern)
----

# Rows that need trust carry their own proof

## The gap

In `schemas/chat.qsql`, every signature arrives as mutation context: a value passed with the statement and not stored in the row. The writer's machine checks it and it is gone. A machine that later receives the row cannot repeat the check.

That matters because only the writing machine runs these checks today (`decide-whether-cluster-members-revalidate-writes`). A member running modified software can store a message under another member's name. With the signature in the row, any reader can detect it. That holds whatever is decided about re-checking.

`schemas/control.qsql` already does this in several tables. Its readers verify `SignerKey` and `SignerSig` against owners they trust.

## Requirements

- Each signed table in `chat.qsql` stores the signature and the public key that made it. The check requires the stored values to be the ones verified.
- The signature covers every column that matters, including the timestamp, which the message digest leaves out today. Bind the table and purpose into the digest, as `strand.qsql` does, so that a signature for one table cannot be reused in another.
- A query, or a view, shows which messages verify. It uses stored columns only.
- The key's right to speak for a participant is a separate question from whether the signature is good. Say how a reader decides it (`ParticipantKey`).

## The rule to document

In the schema guide: **a check can be repeated by a reader only if everything it uses is in the row, or in other rows the reader has.** Context values are gone after the write. For each context value, an author should decide whether to store it.

Include the case of a check against the current time. A reader cannot repeat it as of the original moment. It can only confirm what the writer stated, unless someone else signed the time.

## Edge cases

- A row whose signer's key is later withdrawn. The signature is still good; whether the row counts is the application's decision.
- Storing a key and a signature on each row makes it larger. Say by how much in the guide.
- Tables whose key and signature columns make existing stored rows invalid. There is no backwards compatibility to keep, but the drift tests that copy these schemas must follow.
- `chat-simple.qsql` leaves cryptography out on purpose. Leave it alone.

## Tests that pay for themselves

In the existing chat schema spec: a stored row verifies from its columns alone, and changing any covered column makes it fail.
