description: Show app developers how to record "these are exactly the entries that count", for things like ending a vote or closing registration, so that late or missing entries cannot quietly change a result.
prereq: feat-chat-schema-stores-its-signatures
architecture: docs/schema-guide.md
files: docs/schema-guide.md, docs/concepts.md (glossary), schemas/strand.qsql (the `Manager` "seal", which already uses the word for something else)
tradeoffs: No reference app needs it yet, so it would be a pattern without a user in this repository. VoteTorrent is the known case.
----

# A schema pattern for closing a set of rows

## The use case

Members add rows at any time: votes, registrations, expense claims. At some point someone with authority must say "registration is closed, and these are the ones that count". After that, the result must not change, and anyone must be able to check it.

A timestamp does not do this. A row stamped before the deadline can arrive after it, and its time is only the writer's claim.

## The pattern

Ordinary tables and constraints are enough:

- **A closing row** per question, keyed by the question, so that there can be only one. It holds a digest of the rows that count.
- **The rows that count**, listed by id.
- **Signatures** on the closing row, one row each, with the required number stored as data and enforced by whatever reads the result.
- **Views** that follow from these: *counted* (listed), *late* (valid but not listed), and *disputed* (two claims where one was allowed).

What each app must decide, and the pattern must make it state: who may close, how many signatures are needed, what a late row means, and whether a conflict excludes both rows or picks one.

## What the guide should say

- "Received" and "counted" are different, and a user should be able to see both. A saved vote may still miss the close.
- A key or `unique` belongs where agreement is wanted: on the closing row, not on the claims.
- The digest needs a stated order and encoding, or two machines will compute different ones.
- Listing the ids lets anyone find which row they lack. A digest alone only shows that something is missing.
- What the person closing must do first to avoid leaving rows out.

The pattern works on today's tables. It becomes necessary if a table is moved to storage where rows arrive in any order (`strand-chat-messages-use-set-storage`).

Choose the term with care. "Seal" already means a strand whose managers have all gone, in `schemas/strand.qsql`.

## Expected result

A guide section with a small voting example that runs under the guide's existing checks, and glossary entries for any new terms.
