description: On the new version of the SQL engine, every authorized removal in a cadre or a strand is refused — removing a machine owner, revoking a member, rotating a manager or a party key. The engine has a bug that makes the rule "this is a deletion" always read as false, and the fix belongs in the engine, not here.
architecture: docs/cadre/control-schema.md#how-a-row-proves-it-belongs
files: schemas/control.qsql (OwnerKey.Authorized, line 89), schemas/strand.qsql (Member.Authorized line 235, MemberPeer.Authorized line 342, Manager.Authorized line 453), ../quereus/packages/quereus/src/planner/building/constraint-builder.ts (read-only), ../quereus/packages/quereus/src/planner/analysis/scalar-simplify.ts (read-only), ../quereus/packages/quereus/test/logic/43.2-deferred-check-new-on-delete.sqllogic (read-only), tickets/.logs/0-adopt-quereus-6.cadre-core.log
repro: verified
----

# Resolved upstream: Quereus 6.1.1

Quereus fixed this in 6.1.1 (`../quereus` `949f8c134`, "chore: release v6.1.1", 2026-12-09): `constraint-builder.ts` now types a DELETE's NEW image as nullable, so `new.<not-null column> is null` is no longer folded. `../quereus` was rebuilt at 11:20, after its newest src. Nothing changed in sereus; `implement/0-adopt-quereus-6` finishes the validation. The diagnosis below is the record.

# Quereus 6 folds `new.<column> is null` to false inside a delete-time CHECK

**Filed upstream 2026-12-09** as `../quereus/tickets/fix/delete-check-folds-new-is-null-on-not-null-column.md` (uncommitted there; the Quereus owner commits it).

**Blocked category: a dependency outside this repository.** It unblocks when Quereus ships a version in which a CHECK constraint that fires on DELETE reads its NEW row image as NULL for columns the table declares NOT NULL, and `../quereus` is rebuilt at that version. Nothing in sereus needs to change for that: the four affected schema constraints are correct as written. Everything else about adopting Quereus 6 is already done and committed with this ticket; the queued `implement/adopt-quereus-6` finishes the validation once this clears.

## What breaks, in plain terms

A sereus control or strand table decides whether a write is allowed with a single `Authorized` rule that covers both adding a row and removing one. The rule tells the two cases apart by asking "is the row being added empty?" — in SQL, `new.<primary key column> is null`. Quereus supplies an all-NULL NEW row when the write is a deletion, so on a deletion that question is true and the removal branches of the rule get their chance.

Quereus 6 added an optimization: when a column can never be empty, it replaces "is this column empty" with a constant `false` before running the query. The primary key column can never be empty **in a stored row** — but the NEW image of a deletion is not a stored row, it is the all-NULL placeholder. The optimization therefore rewrites every removal branch of every one of those rules to `false`, and the engine refuses the delete at commit with `CHECK constraint failed: Authorized`.

The consequence in the product: an owner cannot remove another owner's key, a manager cannot revoke a member or clear a member's device binding, a manager cannot be rotated out, and a party key cannot be rotated (rotation is add-then-remove). 64 `@serfab/cadre-core` tests across 16 files fail, and every one of them is a removal.

## Reproduction

Verified on 2026-12-09 against `../quereus` at `796a4de9d` (6.1.0). Each case creates a table, inserts a row in autocommit, then deletes it; the constraint fires on the delete only, so "DELETE OK" means the gate read the NEW image as NULL.

```sql
-- 1. REFUSED. Single-column primary key.
create table A (K text primary key, V text null,
  constraint G check on delete (new.K is null));
insert into A values ('a','x');
delete from A where K='a';          -- CHECK constraint failed: G (new.K is null)

-- 2. REFUSED. A member of a composite primary key.
create table B (MK text, PI text, primary key (MK, PI),
  constraint G check on delete (new.MK is null));
insert into B values ('m','p');
delete from B where MK='m';         -- CHECK constraint failed: G (new.MK is null)

-- 3. REFUSED. A plain NOT NULL column, no key involved.
create table C (K integer primary key, S text not null,
  constraint G check on delete (new.S is null));
insert into C values (1,'s');
delete from C where K=1;            -- CHECK constraint failed: G (new.S is null)

-- 4. ACCEPTED. The same gate over a nullable column is not folded.
create table D (K text primary key, V text null,
  constraint G check on delete (new.V is null));
insert into D values ('a','x');
delete from D where K='a';          -- DELETE OK

-- 5. ACCEPTED, and it proves the runtime value really is NULL: a read the
--    fold cannot rewrite agrees that new.K is empty on a delete.
create table E (K text primary key, V text null,
  constraint G check on delete (coalesce(new.K,'S') = 'S'));
insert into E values ('a','x');
delete from E where K='a';          -- DELETE OK

-- 6. REFUSED. The deferred, `on insert, delete` shape sereus actually uses.
create table R (K text primary key);
create table F (K text primary key, V text null,
  constraint G check on insert, delete (
    (old.K is null and exists (select 1 from R where R.K = new.K))
    or (new.K is null and exists (select 1 from R where R.K = old.K))));
insert into R values ('a');
insert into F values ('a','x');
delete from F where K='a';          -- CHECK constraint failed: G
```

Cases 4 and 5 together are the whole argument: the value is NULL at run time, and only the declared-NOT-NULL columns get the wrong answer.

The inverse is worse than a refusal and should be part of any upstream fix: `check on delete (new.K is not null)` **passes** on the same tables, so a rule written that way silently accepts what it meant to refuse. No sereus schema has that shape — every `is not null` test in `schemas/` is over a nullable column, or sits in an insert-only branch — so sereus is red, not unsafe.

## Proposed fix, for the Quereus project

`packages/quereus/src/planner/building/constraint-builder.ts` builds a constraint once per operation (`shouldCheckConstraint` filters on a single `RowOpFlag`, and `operation` then decides which image the unqualified column name resolves to). The OLD image is already forced nullable there, with the comment "OLD values can be NULL (especially for INSERT)". The NEW image is not:

```ts
// The declared nullability is honest here: these checks read the row only
// after NOT NULL has passed (`evaluateRowConstraints`), so `is null` over a
// NOT NULL column may fold.
const newColumnType = columnSchemaToScalarType(tableColumn);
```

That comment is true for INSERT and UPDATE and false for DELETE, where there is no row to have passed NOT NULL — the DELETE path deliberately builds a NEW section of all NULLs. So the NEW image wants the same treatment OLD already gets when `operation === RowOpFlag.DELETE`:

```ts
const newColumnType = columnSchemaToScalarType(
  tableColumn,
  operation === RowOpFlag.DELETE ? { nullable: true } : undefined,
);
```

That keeps the fold's benefit on INSERT and UPDATE, where the row is real, and withdraws the claim exactly where the engine itself supplies NULL. The same type is handed to the `new.<col>` symbol and to the lens write-row correlation `<corr>.<col>` a few lines below, both of which read the same all-NULL image on a DELETE.

Why upstream already believes this is wrong, not intended: Quereus's own `packages/quereus/test/logic/43.2-deferred-check-new-on-delete.sqllogic` is the contract — "The fix expands the DELETE source row to 2N (OLD section = values being removed, NEW section = all NULL)" — and its header says the file exists because of this exact sereus pattern. Its coverage gap is one line: it deliberately uses a nullable non-key column (`rkey text`, with the comment "rkey is intentionally a NON-PK column"), so the fold never touches it. A section of that file over a NOT NULL column would have caught this. The fold's own ticket (`complete/null-test-folds-on-verified-not-null` in `../quereus`) states the standard it is held to — "The fold is exactly as sound as `nullable: false`" — and lists six places where a NOT NULL claim was corrected because a NULL could reach the expression; the delete-time NEW image is a seventh that was missed.

## Alternatives considered and rejected

**Rewrite the six gates in sereus's schemas.** `new.<pk> is null` and `old.<pk> is not null` are equivalent discriminators here — on an INSERT the OLD image is all NULL, on a DELETE the OLD image is the stored row, and none of the four constraints fires on UPDATE (each table carries `NoUpdate check on update (false)` or an `Immutable` equivalent) — and `old.*` is typed nullable in the builder, so no fold reaches it. Rejected on cost: the gates live in `schemas/control.qsql` and `schemas/strand.qsql`, so the change is a new control schema version (currently 5) plus a new strand app-schema version, each with a fixture and a classifier pass (docs/cadre/control-schema.md → "Changing the schema"), paid by every machine in every party — to work around a defect upstream is going to fix in one line. It would also leave a permanent workaround comment in the schema text explaining a bug that no longer exists. If a human decides waiting is not acceptable, this is the fallback, and it does keep every signed digest byte-identical: the gates are not part of any `digest(...)` argument list.

**Pin `../quereus` back to 5.7.x.** Not available: `../optimystic` declares `@quereus/quereus` `^6.1.0`, so sereus would have to pin Optimystic back as well. This is what `blocked/optimystic-sibling-checkout-behind-declared-range` already parked, and that ticket is now superseded (both of its arms are resolved — see the implement ticket).

**Patch `../quereus` from here.** Forbidden by tickets/rules/sibling-repos.md, and it would compile a local-only engine into what every suite here runs against.

## If we do nothing

The tree stays as it is now: everything typechecks, `yarn lint` is clean, and 8 of the 9 workspace suites are green, but 64 cadre-core tests fail and no ticket that touches control or strand removals can be validated. The failures are deterministic and all in one class, so they are recorded in `tickets/.pre-existing-known.md` against this slug and should not be re-triaged per ticket.

## Reversibility

Fully reversible either way. The upstream change is a type annotation with no persisted effect. The sereus fallback is a schema version bump, which is the expensive and hard-to-unwind direction — which is the argument for taking the upstream path first.
