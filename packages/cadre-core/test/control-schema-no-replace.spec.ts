import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Database, registerPlugin } from '@quereus/quereus';
import type { SqlValue, TableSchema } from '@quereus/quereus';
import cryptoPlugin from '@optimystic/quereus-plugin-crypto/plugin';
import { registerPartyIdFunction } from '../src/control-database.js';
import { APPLY_CONTROL_SCHEMA, CONTROL_SCHEMA_DECLARATION, CONTROL_SCHEMA_NAME } from '../src/control-schema.js';
import { pendingControlSchemaChanges } from '../src/control-schema-version.js';

/**
 * No table of the control schema lets `insert or replace` remove a stored row, whichever unique
 * key the new row shares with it. The tables and their keys are read from the applied schema, so
 * a table or a `unique` column added later is covered without an edit here.
 *
 * Runs on Quereus's in-memory tables, whose rows are seeded unsigned: the schema's CHECKs are
 * dropped, one row is stored per table, and applying the declaration again restores them. The
 * replacements are unsigned too, so each also breaks its table's signature rule; `NoReplace` is
 * the one reported because each table declares it first. `control-ownerkey-self-authorization.spec.ts`
 * covers a validly signed replacement on a real control database.
 */

type Row = Record<string, SqlValue>;

/** A column's value is `<table>.<column>` unless a rule tested against stored rows needs another. */
const SEEDED: Readonly<Record<string, SqlValue>> = {
	'Strand.Type': 'c',
	'JoinedStrand.Type': 'c',
	'FormationUsage.StrandId': 'Strand.Id',
	'FormationUsage.StrandStampId': 'Strand.StampId',
	'CadreInviteUsage.PeerId': 'CadrePeer.PeerId',
	'CadreInviteUsage.PeerStampId': 'CadrePeer.StampId',
	'CadreInviteUsage.PeerKey': 'CadrePeer.PublicKey',
	'CadrePeer.PublicKey': 'CadrePeer.PublicKey',
	'OwnerGrantUsage.SeatedKey': 'OwnerKey.Key',
	'OwnerGrantUsage.SeatedStampId': 'OwnerKey.StampId',
};

/** The column names of each unique key of `table`, the primary key first. */
function uniqueKeys(table: TableSchema): string[][] {
	const names = (columns: readonly number[]): string[] => columns.map((column) => table.columns[column]!.name);
	return [
		names(table.primaryKeyDefinition.map((key) => key.index)),
		...(table.uniqueConstraints ?? []).map((unique) => names(unique.columns)),
	];
}

const isText = (table: TableSchema, column: string): boolean =>
	table.columns.find(({ name }) => name === column)!.logicalType.name.toLowerCase() === 'text';

/** The stored row of `table`: a nullable column outside every unique key is null unless {@link SEEDED} names it. */
function storedRow(table: TableSchema): Row {
	const keyed = new Set(uniqueKeys(table).flat());
	return Object.fromEntries(table.columns.map(({ name, notNull }) => {
		const id = `${table.name}.${name}`;
		if (id in SEEDED) return [name, SEEDED[id]!];
		if (!notNull && !keyed.has(name)) return [name, null];
		return [name, isText(table, name) ? id : 0];
	}));
}

/** A row that shares only `key` with the stored `row`. */
const replacementOf = (table: TableSchema, row: Row, key: readonly string[]): Row =>
	Object.fromEntries(Object.entries(row).map(([name, value]) =>
		[name, key.includes(name) || !isText(table, name) ? value : `new ${table.name}.${name}`]));

describe('insert or replace over the control schema', () => {
	let db: Database;
	let tables: TableSchema[];

	const insert = (verb: string, table: TableSchema, row: Row): Promise<void> => {
		const context = (table.mutationContext ?? []).map(({ name }) => `${name} = null`).join(', ');
		return db.exec(
			`${verb} into ${CONTROL_SCHEMA_NAME}.${table.name} (${Object.keys(row).join(', ')})
				${context === '' ? '' : `with context ${context}`}
				values (${Object.keys(row).map(() => '?').join(', ')})`,
			Object.values(row),
		);
	};

	/** Every stored row by table. */
	async function storedRows(): Promise<Record<string, Row[]>> {
		const stored: Record<string, Row[]> = {};
		for (const { name } of tables) {
			stored[name] = [];
			for await (const row of db.eval(`select * from ${CONTROL_SCHEMA_NAME}.${name}`)) {
				stored[name].push(row);
			}
		}
		return stored;
	}

	beforeAll(async () => {
		db = new Database();
		await registerPlugin(db, cryptoPlugin);
		registerPartyIdFunction(db, 'no-replace-party');
		await db.exec(CONTROL_SCHEMA_DECLARATION);
		await db.exec(APPLY_CONTROL_SCHEMA);
		tables = [...db.schemaManager.getSchema(CONTROL_SCHEMA_NAME)!.getAllTables()];

		for (const { name, checkConstraints } of tables) {
			for (const check of checkConstraints) {
				await db.exec(`alter table ${CONTROL_SCHEMA_NAME}.${name} drop constraint ${check.name!}`);
			}
		}
		for (const table of tables) {
			await insert('insert', table, storedRow(table));
		}
		// Withdrawn, with the row still stored: a tombstone here must not open the row to replacement.
		const revocation = tables.find(({ name }) => name === 'Revocation')!;
		for (const table of ['CadreInvite', 'OwnerGrant']) {
			await insert('insert', revocation, { ...storedRow(revocation), TableName: table, RowKey: `${table}.Key`, StampId: `${table}.StampId` });
		}
		await db.exec(APPLY_CONTROL_SCHEMA);
		expect(await pendingControlSchemaChanges(db), 'every CHECK is back').toEqual([]);
	});

	afterAll(async () => {
		await db.close();
	});

	it('refuses to replace a stored row of any table, by its primary key or by any other unique key', async () => {
		const before = await storedRows();
		for (const table of tables) {
			const [stored] = before[table.name]!;
			for (const key of uniqueKeys(table)) {
				await expect(
					insert('insert or replace', table, replacementOf(table, stored!, key)),
					`replacing a stored ${table.name} row by ${key.join(', ')}`,
				).rejects.toThrow(/CHECK constraint failed: NoReplace\b|cannot insert with 'or replace'/);
			}
		}
		expect(await storedRows()).toEqual(before);
	});
});
