description: One form of write can overwrite a stored row that our database rules say must never change. A member can use it to turn a private shared space into an open one, or to lower a version number that may only rise.
architecture: docs/strands/membership.md
files: schemas/strand.qsql (Header, AppSchemaVersion, and every other table with a rule on update or delete), packages/quereus-plugin-sereus/src/strand-schema.ts (embedded copy), schemas/control.qsql and its embedded copy in packages/cadre-core, schemas/chat.qsql (NoReplace, the pattern already applied), packages/quereus-plugin-sereus/test/e2e/chat-schema.e2e.spec.ts (the sweep that covers it for chat), docs/schema-guide.md ("Immutable ids and delete guards")
difficulty: medium
repro: verified
severity: corruption
likelihood: contrived
----
# `insert or replace` runs no update or delete check

## The defect

In Quereus, `insert or replace` over a row with the same primary key removes the stored row and writes the new one. Only the `check on insert` constraints run. A `check on update` or `check on delete` constraint on the table is never evaluated, so `InsertOnly check on update, delete (false)` does not make a row permanent.

The engine refuses `or replace` at plan time when an insert check reads the table's own live rows, because such a check can be decided only at commit. Tables with a check like that are protected by accident. A check that reads the table only through `committed.` does not trigger the refusal.

## Reproduction

Run on 2026-12-24 with Quereus 6.4.0, one machine, `transactor: 'local'` and file storage, on a strand opened with `connectToStrand`, after inserting a `Header` of type `'c'`:

| Statement | Result |
|---|---|
| `update Strand.Header set Type = 'o'` | refused by `InsertOnly` |
| `insert or replace into Strand.Header (…)` with another `Id`, `Type` `'o'` and another `sAppId` | accepted; the stored row is the new one |
| `update Strand.AppSchemaVersion set Version = 2`, from 5 | refused by `Rises` |
| `insert or replace into Strand.AppSchemaVersion (Version) values (2)`, from 5 | accepted; the stored version is 2 |

`Header.Type` is what the `OnlyClosed` constraints of the membership tables read. What the running software does after the row changes was not tested, and neither was a strand with several machines.

`schemas/control.qsql` was not tested. By reading, it uses the same `NoUpdate`, `NoDelete`, `Immutable`, `InsertOnly` and `RevocationRecorded` rules. Its insert checks require an owner's signature for most tables, which limits who can do this but not what an accepted statement can overwrite. Trying the statement against each table would settle it.

## Expected

For every table in the strand and control schemas, a statement that overwrites a stored row is judged by the rules that govern changing or deleting that row, or is refused.

The rule should hold for the whole class, including tables added later. The chat schema shows one way: a `NoReplace` insert constraint that refuses a key already present in `committed.<table>`, and a test that tries to replace the stored rows of every declared table. A change in Quereus, so that a replaced row runs the table's delete or update checks, would cover app schemas too. That repository is separate and read-only from here.

## Things to know

- `Header` and `AppSchemaVersion` have an empty primary key, so "a key already present" means "any committed row".
- The two `.qsql` files each have an embedded copy that a test compares with the file.
- Check whether an added constraint reaches a strand or control database that already exists, and whether `CONTROL_SCHEMA_VERSION` must change.
- Sereus code uses `insert or replace` on purpose in extension tables (`cadre-task`, the notifier). Those tables are not meant to be permanent.
