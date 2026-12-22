/**
 * schema-version-guard.ts — whether a declared schema may be applied to the store a Quereus
 * `Database` has already hydrated, for any schema that records its version as a table tag.
 *
 * `apply schema <name>` runs whatever DDL makes the hydrated catalog equal the declared schema,
 * and that apply is how a store written under an older version of that schema is migrated in
 * place: when the difference between consecutive versions is limited to statements the optimystic
 * module applies to a table's catalog record without rewriting a row, running the diff from a
 * store at version K to this build's declaration runs each version's changes from K+1 up to the
 * build's, in order. This module decides, from the stored version and the pending DDL and before
 * any of it runs, whether the apply may go ahead, and reports the reason when it may not. Each
 * caller supplies its own error, because the remedy is the caller's to describe.
 *
 * Two schemas are guarded this way, and share every rule here:
 *  - the control schema (cadre-core's `control-schema-version.ts`), whose store is a party's
 *    control database;
 *  - a control database extension (`extension-schema-version.ts`), whose store is the same one.
 *
 * The same change classifier ({@link classifySchemaChange}) is what a schema's own edit-time
 * check runs over each pair of consecutive versions, so a schema edit that no store could be
 * migrated across fails when it is made rather than on a user's device. cadre-core's
 * `control-schema-versions.spec.ts` is that check for the control schema; an extension author
 * runs the same classifier over their own fixtures, which is why it is exported.
 *
 * The stored tag is the version of the last start that applied the schema to the store: the
 * apply's `alter table <VersionTable> set tags (…)` persists since Optimystic 1.16.0, so after a
 * migrating start the store records that build's version. A store additively upgraded by a build
 * from before that still reads the version it was created under, which is harmless: the diff is
 * computed from the catalog, not from the number, and the number only has to tell a store that
 * a newer release migrated from one this build can migrate.
 */

import { Parser, type Database, type SchemaManager, type SqlValue, type TableSchema } from '@quereus/quereus';
import type { AlterTableStmt, ColumnDef, DropStmt, Statement } from '@quereus/quereus/parser';

/**
 * A guarded schema: its name, where its version lives, and the oldest store this build will
 * migrate rather than refuse.
 */
export interface GuardedSchema {
	/** The schema name, as `declare schema <name>` writes it. Quereus compares schema names without regard to case. */
	readonly schemaName: string;
	/** The table whose tags carry {@link versionTag}, in the declaration and in every store. */
	readonly versionTable: string;
	/** The tag that records the version. */
	readonly versionTag: string;
	/**
	 * The oldest version a store may record and still be migrated in place. A store below it is
	 * refused `before-migrations` and must be recreated.
	 */
	readonly baselineVersion: number;
}

/**
 * Why a warm store is refused, in the order the check decides them:
 *  - `newer-release`: the store records a version above this build's, so a newer release has
 *    migrated it (this machine before a downgrade, or another machine sharing its catalog
 *    lineage); this machine is the one to update.
 *  - `before-migrations`: the store records a version below {@link GuardedSchema.baselineVersion};
 *    it cannot be migrated and must be recreated.
 *  - `not-migratable`: a pending statement would rewrite or discard rows. Reachable only from a
 *    development or hand-made store, since a schema's edit-time check refuses such a version.
 */
export type StoreIncompatibility = 'newer-release' | 'before-migrations' | 'not-migratable';

/** Why {@link refuseIncompatibleStore} refused a store, as the caller's error is built from. */
export interface StoreIncompatibilityReport {
	readonly reason: StoreIncompatibility;
	/** The version the store records: the one its last migrating start declared; 0 = before versions were recorded. */
	readonly storeVersion: number;
	/** The version this build declares. */
	readonly buildVersion: number;
	/** The DDL the apply would have run, from `diff schema`; for diagnostics, not for parsing. */
	readonly pendingDdl: readonly string[];
}

/**
 * Throw what `makeError` builds when the declared schema must not be applied to the hydrated
 * store; return having run nothing otherwise, and the apply then migrates the store. Needs
 * `declare schema <schemaName>` to have run, and runs only `diff schema`, which executes no DDL.
 *
 * A cold store (the hydrated catalog lists no table of the schema) passes without a diff: the
 * apply creates everything. A warm store is refused for the first {@link StoreIncompatibility}
 * that holds:
 *  - its version is above the build's: even a diff that only adds (the newer release no longer
 *    declares something this build does) would put back what that release removed, and the newer
 *    release would then refuse its own store;
 *  - its version is below the baseline, whatever the diff;
 *  - any pending statement is `unmigratable` ({@link classifySchemaChange}).
 *
 * Every `additive` and `catalog-only` change passes, so a store from an older migratable
 * release warm-starts and the apply brings it to this build's version. A store that is both
 * older than the baseline and not migratable reports `before-migrations`, the reason whose
 * remedy is the one that works.
 */
export async function refuseIncompatibleStore(
	db: Database,
	schema: GuardedSchema,
	makeError: (report: StoreIncompatibilityReport) => Error
): Promise<void> {
	if (!isWarmStore(db, schema.schemaName)) {
		return;
	}
	const storeVersion = storedSchemaVersion(db, schema);
	const buildVersion = declaredSchemaVersion(db, schema);
	const pending = await pendingSchemaChanges(db, schema.schemaName);
	const reason = incompatibilityOf(schema, storeVersion, buildVersion, pending);
	if (reason !== undefined) {
		throw makeError({ reason, storeVersion, buildVersion, pendingDdl: pending.map((change) => change.ddl) });
	}
}

/** The first {@link StoreIncompatibility} that holds for a warm store, or undefined when the apply may migrate it. */
function incompatibilityOf(
	schema: GuardedSchema,
	storeVersion: number,
	buildVersion: number,
	pending: readonly PendingSchemaChange[]
): StoreIncompatibility | undefined {
	if (storeVersion > buildVersion) {
		return 'newer-release';
	}
	if (storeVersion < schema.baselineVersion) {
		return 'before-migrations';
	}
	return pending.some((change) => change.kind === 'unmigratable') ? 'not-migratable' : undefined;
}

/**
 * Whether the hydrated catalog lists at least one table of `schemaName`, i.e. the store was
 * written before. Exported because a composition may need the same answer before it declares
 * anything — `connectToExtension` refuses a COLD apply, and a cold store is this, negated.
 */
export function isWarmStore(db: Database, schemaName: string): boolean {
	const schema = db.schemaManager.getSchema(schemaName);
	return schema !== undefined && !schema.getAllTables().next().done;
}

/** The version the declared schema carries on its version table; 0 when it carries none. */
export function declaredSchemaVersion(db: Database, schema: GuardedSchema): number {
	return declaredVersionTables(db, schema.schemaName, schema.versionTag).get(schema.versionTable.toLowerCase()) ?? 0;
}

/**
 * The version every table the DECLARED schema carries {@link GuardedSchema.versionTag} on records,
 * keyed by the table's lowercased name (Quereus compares table names without regard to case).
 *
 * Empty when the declaration carries the tag nowhere. A tag holding 0 is read as carrying none,
 * because 0 is this module's "no version recorded" throughout (see {@link schemaVersionOf}); no
 * schema declares version 0, so nothing is lost. More than one entry is a schema an extension
 * author wrote wrong — the version has to have one home, or two tables could disagree about what
 * the store runs — which is why this answers every match rather than the first.
 */
export function declaredVersionTables(db: Database, schemaName: string, versionTag: string): Map<string, number> {
	const declared = db.declaredSchemaManager.getDeclaredSchema(schemaName);
	const tagged = new Map<string, number>();
	for (const item of declared?.items ?? []) {
		if (item.type !== 'declaredTable') {
			continue;
		}
		const name = item.tableStmt.table.name;
		const version = schemaVersionOf(item.tableStmt.tags, name, versionTag);
		if (version > 0) {
			tagged.set(name.toLowerCase(), version);
		}
	}
	return tagged;
}

/** The version the hydrated store's version table records; 0 when it records none. */
function storedSchemaVersion(db: Database, schema: GuardedSchema): number {
	const stored = db.schemaManager.getTable(schema.schemaName, schema.versionTable);
	return schemaVersionOf(stored?.tags, schema.versionTable, schema.versionTag);
}

/**
 * The schema version a table's tags record: 0 when the tag is absent, which is what every store
 * written before versions were recorded holds.
 */
function schemaVersionOf(
	tags: Readonly<Record<string, SqlValue>> | undefined,
	table: string,
	versionTag: string
): number {
	const value = tags?.[versionTag];
	if (value === undefined || value === null) {
		return 0;
	}
	const version = typeof value === 'bigint' ? Number(value) : value;
	if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) {
		throw new Error(`The ${table} tag ${versionTag} holds ${String(value)}, not a schema version`);
	}
	return version;
}

/**
 * How applying one `diff schema` statement to a warm store treats its rows, from most to least
 * migratable (docs/cadre/control-schema.md → "Schema versions and migrations"):
 *  - `additive`: a new table, index, view, materialized view or assertion, or a table tag change,
 *    which is applied without touching a stored row;
 *  - `catalog-only`: a change applied to the catalog without rewriting a row: to a table's record,
 *    by the optimystic module (since Optimystic 1.16.0), or to a view or an assertion, which have
 *    no stored record;
 *  - `unmigratable`: everything else, which rewrites or discards rows.
 */
export type SchemaChangeKind = 'additive' | 'catalog-only' | 'unmigratable';

const CHANGE_KINDS: readonly SchemaChangeKind[] = ['additive', 'catalog-only', 'unmigratable'];

/** One row of `diff schema <name>`, classified. */
export interface PendingSchemaChange {
	readonly ddl: string;
	/** The least migratable kind among the row's statements. */
	readonly kind: SchemaChangeKind;
}

/**
 * The DDL `apply schema <schemaName>` would run now, one entry per `diff schema` row, each
 * classified against the catalog `db` holds. Needs `declare schema <schemaName>` to have run.
 */
export async function pendingSchemaChanges(db: Database, schemaName: string): Promise<PendingSchemaChange[]> {
	const changes: PendingSchemaChange[] = [];
	for await (const row of db.eval(`diff schema ${schemaName}`)) {
		const ddl = row.ddl as string;
		const kinds = new Parser().parseAll(ddl).map((statement) => classifySchemaChange(statement, db.schemaManager, schemaName));
		changes.push({ ddl, kind: leastMigratable(kinds) });
	}
	return changes;
}

/** The least migratable of `kinds`; `additive` when there are none. */
function leastMigratable(kinds: readonly SchemaChangeKind[]): SchemaChangeKind {
	return CHANGE_KINDS[Math.max(0, ...kinds.map((kind) => CHANGE_KINDS.indexOf(kind)))];
}

/**
 * The {@link SchemaChangeKind} of one statement `diff schema` emits. A name the statement drops is
 * resolved against `catalog`, the one the statement would run against: the hydrated store's at
 * runtime. `schemaName` is the schema an unqualified name in the statement belongs to.
 */
export function classifySchemaChange(statement: Statement, catalog: SchemaManager, schemaName: string): SchemaChangeKind {
	switch (statement.type) {
		case 'createTable':
			return 'additive';
		// NOTE: a `unique index` over an existing table fails the apply on a store whose rows
		// already repeat the key, which an edit-time check's empty tables cannot show. If a version
		// adds one to a table that holds rows, prove the stored rows are unique on it.
		case 'createIndex':
			return 'additive';
		// The hydrate restores tables and indexes only, so every warm start emits a create for each
		// view, materialized view and assertion the schema declares, changed or not. A materialized
		// view's rows are derived, and live in this process's memory: the optimystic module cannot
		// host them. Its create reads the source tables, so unlike the other two it fails the apply
		// when a source row's block is neither on this machine nor reachable.
		// NOTE: creating an assertion does not test the stored rows. On a store whose rows break it
		// the apply succeeds, and every later commit to a table it reads is refused. If a version
		// adds one over a table that holds rows, prove the rows satisfy it.
		case 'createView':
		case 'createMaterializedView':
		case 'createAssertion':
			return 'additive';
		// Both only ever set tags.
		case 'alterView':
		case 'alterIndex':
			return 'catalog-only';
		case 'drop':
			return dropsNoStoredRow(statement) ? 'catalog-only' : 'unmigratable';
		case 'alterTable':
			return classifyTableAlteration(statement, catalog, schemaName);
		default:
			return 'unmigratable';
	}
}

/**
 * Whether the dropped object holds no stored row.
 *
 * NOTE: `diff schema` writes the removal of a materialized view as `drop table`, and a changed one
 * as `alter table … set maintained`, so both read as `unmigratable`. Only an edit-time check over
 * in-memory databases sees either: a hydrated catalog holds no materialized view to change. If an
 * author needs that check to pass, look the table up and accept one that is maintained.
 */
function dropsNoStoredRow({ objectType }: DropStmt): boolean {
	return objectType === 'index' || objectType === 'view' || objectType === 'assertion';
}

function classifyTableAlteration({ table, action }: AlterTableStmt, catalog: SchemaManager, schemaName: string): SchemaChangeKind {
	const stored = (): TableSchema | undefined => catalog.getTable(table.schema ?? schemaName, table.name);
	switch (action.type) {
		case 'setTags':
			return 'additive';
		// NOTE: Quereus checks stored rows against an added CHECK, so one that a stored row fails
		// fails the apply on that store; an edit-time check diffs empty tables and cannot see it.
		// If a version adds a CHECK over existing columns, prove the rows hold it.
		case 'addConstraint':
			return action.constraint.type === 'check' ? 'catalog-only' : 'unmigratable';
		case 'dropConstraint':
			return hasCheckConstraint(stored(), action.name) ? 'catalog-only' : 'unmigratable';
		case 'addColumn':
			return isPlainNullableColumn(action.column) ? 'catalog-only' : 'unmigratable';
		case 'dropColumn':
			return isUnkeyedColumn(stored(), action.name) ? 'catalog-only' : 'unmigratable';
		default:
			return 'unmigratable';
	}
}

function hasCheckConstraint(table: TableSchema | undefined, name: string): boolean {
	return table?.checkConstraints.some((check) => check.name?.toLowerCase() === name.toLowerCase()) ?? false;
}

/**
 * Whether existing rows can read null for the column: declared `null` and nothing else (no
 * default, generated expression or other column constraint). The `null` must be explicit,
 * because Quereus makes a column not null unless it says otherwise.
 */
function isPlainNullableColumn(column: ColumnDef): boolean {
	return column.constraints.length > 0 && column.constraints.every((constraint) => constraint.type === 'null');
}

/**
 * Whether the table has the column and no index, unique constraint or primary key covers it.
 *
 * NOTE: judged against the catalog before the apply, so a column whose covering index the same
 * diff drops (`diff schema` emits the `drop index` first) still counts as covered. Conservative;
 * if a version needs that change, judge the diff as a sequence.
 */
function isUnkeyedColumn(table: TableSchema | undefined, name: string): boolean {
	const column = table?.columnIndexMap.get(name.toLowerCase());
	if (table === undefined || column === undefined) {
		return false;
	}
	return !table.primaryKeyDefinition.some((key) => key.index === column)
		&& !(table.indexes ?? []).some((index) => index.columns.some((indexed) => indexed.index === column))
		&& !(table.uniqueConstraints ?? []).some((unique) => unique.columns.includes(column));
}
