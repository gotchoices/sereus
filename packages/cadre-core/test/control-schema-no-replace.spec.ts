import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Database, registerPlugin } from '@quereus/quereus';
import type { SqlValue, TableSchema } from '@quereus/quereus';
import cryptoPlugin from '@optimystic/quereus-plugin-crypto/plugin';
import { registerPartyIdFunction } from '../src/control-database.js';
import { APPLY_CONTROL_SCHEMA, CONTROL_SCHEMA_DECLARATION, CONTROL_SCHEMA_NAME } from '../src/control-schema.js';
import { pendingControlSchemaChanges } from '../src/control-schema-version.js';
import { expectNoStoredRowReplaceable, insertUnsigned, tablesOf, uniqueKeys, type Row } from './replace-stored-rows.js';

/**
 * No table of the control schema lets `insert or replace` remove a stored row, whichever unique
 * key the new row shares with it. The tables and their keys are read from the applied schema, so
 * a table or a `unique` column added later is covered without an edit here.
 *
 * Runs on Quereus's in-memory tables, whose rows are seeded unsigned: the schema's CHECKs are
 * dropped, one row is stored per table, and applying the declaration again restores them.
 * `control-ownerkey-self-authorization.spec.ts` covers a validly signed replacement on a real
 * control database.
 */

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

describe('insert or replace over the control schema', () => {
	let db: Database;

	beforeAll(async () => {
		db = new Database();
		await registerPlugin(db, cryptoPlugin);
		registerPartyIdFunction(db, 'no-replace-party');
		await db.exec(CONTROL_SCHEMA_DECLARATION);
		await db.exec(APPLY_CONTROL_SCHEMA);
		const tables = tablesOf(db, CONTROL_SCHEMA_NAME);

		for (const { name, checkConstraints } of tables) {
			for (const check of checkConstraints) {
				await db.exec(`alter table ${CONTROL_SCHEMA_NAME}.${name} drop constraint ${check.name!}`);
			}
		}
		for (const table of tables) {
			await insertUnsigned(db, 'insert', table, storedRow(table));
		}
		// Withdrawn, with the row still stored: a tombstone here must not open the row to replacement.
		const revocation = tables.find(({ name }) => name === 'Revocation')!;
		for (const table of ['CadreInvite', 'OwnerGrant']) {
			await insertUnsigned(db, 'insert', revocation, { ...storedRow(revocation), TableName: table, RowKey: `${table}.Key`, StampId: `${table}.StampId` });
		}
		await db.exec(APPLY_CONTROL_SCHEMA);
		expect(await pendingControlSchemaChanges(db), 'every CHECK is back').toEqual([]);
	});

	afterAll(async () => {
		await db.close();
	});

	it('refuses to replace a stored row of any table, by its primary key or by any other unique key', async () => {
		await expectNoStoredRowReplaceable(db, CONTROL_SCHEMA_NAME);
	});
});
