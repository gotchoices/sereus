description: Chat messages never conflict with each other, yet every message waits for machines to agree on its place in a sequence. Once the storage layer can keep such records without that step, use it for chat first, and show people whether a message has reached others.
prereq: debt-strand-commit-cost-not-remeasured-since-optimystic-1-8
architecture: docs/schema-guide.md
files: schemas/chat-simple.qsql, test-harness/chat-simple-schema.ts, packages/reference-app-rn/src/chat-strand.ts, packages/reference-app-web/src/lib/chat-strand.ts, packages/reference-app-ns/src/chat-strand.ts, docs/schema-guide.md, docs/strands/writes.md, docs/platforms/reference-apps.md
----

# Chat messages move to set storage

**Blocked, category (b): depends on Optimystic.** It unblocks when Optimystic releases `feat-table-asks-for-set-storage-by-tag` (in its backlog, with the tickets that one needs). Optimystic will build that only if its own measurement, `debt-concurrent-writer-cost-is-unmeasured`, shows a cost worth removing. If the measurement does not, delete this ticket.

## Why chat first

Messages are only ever added, each has an id its author generates, and a wrong display order for a moment does no harm. It is the least risky real use. Membership and control tables are not candidates: their rules depend on rows being absent (`feat-membership-judged-at-a-numbered-epoch`).

## What changes in the schema

`Message` in `chat-simple.qsql` nearly qualifies. It needs:

- a rule that messages cannot be updated or deleted;
- `Participant` rows that cannot be deleted, and whose `Id` cannot change, since a message refers to one. Names and roles may still change;
- the `'set'` profile tag.

This makes "no editing, no deleting" the rule for the reference chat. Confirm that this is acceptable. A later edit feature would add rows ("this replaces that") instead of changing them.

## What changes for the user

- A message shows on the sender's screen at once and on others as it reaches them. Show the difference between saved here and held by others, using the durability report described in `docs/strands/writes.md`.
- A message whose author has not arrived yet stays hidden until they do.
- Messages can appear above ones already on screen. The display order does not change ([Pattern A](../../docs/schema-guide.md#pattern-a-client-timestamp-with-a-deterministic-tiebreak)), but it happens more often. Check that lists do not jump.

## What must be shown to work

- Two parties posting at the same moment both succeed without a retry.
- Parties that posted while apart both see everything after reconnecting. Extend the existing scenario for chat participants.
- The several-writer measurement from the `prereq`, run again on the new storage and compared.

## Documentation

The schema guide gains a section on choosing this storage: what qualifies, what a count means when rows may still be arriving, and when to close a set (`feat-schema-guide-shows-how-to-close-a-set`).
