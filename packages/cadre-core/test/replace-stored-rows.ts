import { expect } from 'vitest';
import type { Database, SqlValue, TableSchema } from '@quereus/quereus';

/**
 * The part of an `insert or replace` sweep that does not depend on which schema is swept. The
 * caller stores at least one row in every table first; how it does so is the schema's own business.
 */

export type Row = Record<string, SqlValue>;

/** The column names of each unique key of `table`, the primary key first (empty for a singleton table). */
export function uniqueKeys(table: TableSchema): string[][] {
	const names = (columns: readonly number[]): string[] => columns.map((column) => table.columns[column]!.name);
	return [
		names(table.primaryKeyDefinition.map((key) => key.index)),
		...(table.uniqueConstraints ?? []).map((unique) => names(unique.columns)),
	];
}

export function tablesOf(db: Database, schemaName: string): TableSchema[] {
	return [...db.schemaManager.getSchema(schemaName)!.getAllTables()];
}

/** Write one row with no signature: every context variable is null, or empty text where null is refused. */
export async function insertUnsigned(db: Database, verb: 'insert' | 'insert or replace', table: TableSchema, row: Row): Promise<void> {
	const context = (table.mutationContext ?? []).map(({ name, notNull }) => `${name} = ${notNull ? "''" : 'null'}`).join(', ');
	await db.exec(
		`${verb} into ${table.schemaName}.${table.name} (${Object.keys(row).join(', ')})
			${context === '' ? '' : `with context ${context}`}
			values (${Object.keys(row).map(() => '?').join(', ')})`,
		Object.values(row),
	);
}

async function storedRows(db: Database, tables: readonly TableSchema[]): Promise<Record<string, Row[]>> {
	const stored: Record<string, Row[]> = {};
	for (const { schemaName, name } of tables) {
		stored[name] = [];
		for await (const row of db.eval(`select * from ${schemaName}.${name}`)) {
			stored[name].push(row);
		}
	}
	return stored;
}

/** `row` with the columns of the table's other unique keys changed, so the two conflict on `key` alone. */
function sharingOnly(key: readonly string[], table: TableSchema, row: Row): Row {
	const otherKeys = new Set(uniqueKeys(table).flat().filter((column) => !key.includes(column)));
	return Object.fromEntries(Object.entries(row).map(([name, value]) =>
		[name, otherKeys.has(name) ? `new ${table.name}.${name}` : value]));
}

/**
 * Attempt to replace a stored row of every table of `schemaName`, once per unique key. Each attempt
 * must be refused by the table's `NoReplace` rule or by the engine, and must leave every row as it was.
 * The attempts are unsigned, so they break the signature rules too; `NoReplace` is the one reported
 * because each table declares it first.
 */
export async function expectNoStoredRowReplaceable(db: Database, schemaName: string): Promise<void> {
	const tables = tablesOf(db, schemaName);
	const before = await storedRows(db, tables);
	expect(tables.map(({ name }) => name).filter((name) => before[name]!.length === 0), 'tables with no stored row to replace').toEqual([]);

	for (const table of tables) {
		for (const key of uniqueKeys(table)) {
			await expect(
				insertUnsigned(db, 'insert or replace', table, sharingOnly(key, table, before[table.name]![0]!)),
				`replacing a stored ${table.name} row by (${key.join(', ')})`,
			).rejects.toThrow(/CHECK constraint failed: NoReplace\b|cannot insert with 'or replace'/);
		}
	}
	expect(await storedRows(db, tables)).toEqual(before);
}
