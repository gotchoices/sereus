import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '@quereus/quereus';
import { fileNodeStorage } from '@optimystic/db-p2p-storage-fs';
import type { OpenNodeStorage, OptimysticNode } from '@optimystic/db-p2p';
import { defaultCollectionUri } from '@optimystic/quereus-plugin-optimystic';
import {
	connectToExtension,
	ExtensionSchemaMalformedError,
	ExtensionSchemaVersionError,
	EXTENSION_SCHEMA_VERSION_TAG,
	assertExtensionId,
	isValidExtensionId,
	InvalidExtensionIdError,
	type ExtensionConnection
} from '@serfab/quereus-plugin-sereus';
import { ControlDatabase } from '../src/control-database.js';
import { CONTROL_SCHEMA_NAME } from '../src/control-schema.js';
import { freshKeyPair } from './control-constraint-helpers.js';
import { createControlNode, freshPartyId, scopedWithin } from './control-db-node-helpers.js';

/**
 * A control database **extension**: one party's own named, versioned set of tables, kept as
 * Optimystic collections on the party's control network, in a Quereus `Database` of its own beside
 * the control database and over the same libp2p node, coordinated repo and storage.
 *
 * What this file is evidence for — the design rests on all four, and nothing else in the suite
 * shows any of them:
 *
 *  - **A second optimystic plugin instance can share one control node.** Every `CollectionFactory`
 *    field is per-instance upstream, but nothing proved two instances coexist. The cold case runs
 *    an extension write and read, then reads the control database again, so a registration that
 *    broke either side would fail here.
 *  - **The two databases' collection ids do not collide.** A collection id carries the SCHEMA name
 *    as a path segment, with its casing, and Optimystic compares collection ids as exact strings.
 *    The cold case pins the id shape both sides derive from, which is what makes the reserved-name
 *    list in `extension-id.ts` readable: the control database's segment is `CadreControl`, so the
 *    nearest an extension can come to it is `cadrecontrol`, and that name is reserved.
 *  - **The offline queue works on a control-network database.** The queue is plugin-level and
 *    network-agnostic, and an extension's queue is always on with `allowSoloCommit: false`, so a
 *    write made while the party's other machines are unreachable is journaled rather than committed
 *    alone. A party of one is genuinely alone and commits either way (Optimystic's
 *    `OfflineQueueOptions.allowSoloCommit`), which is what the cold case's write exercises; the
 *    two-machine arm — a write journaled while a sibling is known and unreachable, then committed
 *    when it returns — needs two nodes and belongs to `integration-tests`.
 *  - **A warm reconnect hydrates rather than re-applying.** Same guarantee the control database's
 *    warm start has, and the same failure if it is lost: the apply would re-emit every table.
 *
 * File-backed, not `memoryNodeStorage()`: an extension journals into the control scope's own
 * key-value store, and the plugin refuses a `MemoryKVStore` journal — so a memory-backed party
 * cannot run extensions at all, and this suite could not be written over one.
 */

/** The extension under test: one table, two columns, carrying the version tag. */
const NOTES_ID = 'notes';
const NOTES_VERSION = 1;

/** `within` scoped to this file's failure label: `extension-database control op <label> …`. */
const within = scopedWithin('extension-database');

/**
 * Budgets for the steps that can hang rather than fail. Only hang detectors — nothing here asserts
 * a duration. `GENESIS` is where the product bounds the same step
 * (`DEFAULT_OWNER_GENESIS_TIMEOUT_MS`); `DRAIN` is the one that matters most, because a write the
 * queue decides to hold for a cohort would otherwise stall `whenDrained()` forever.
 */
const START_TIMEOUT_MS = 60_000;
const GENESIS_TIMEOUT_MS = 60_000;
const CONNECT_TIMEOUT_MS = 60_000;
const DRAIN_TIMEOUT_MS = 60_000;

/** A case that drives real control-network commits; the budget above bound the steps inside it. */
const CASE_TIMEOUT_MS = 240_000;

const notesSchema = (version: number = NOTES_VERSION, id: string = NOTES_ID): string => `
	declare schema ${id} {
		table Note (
			Id text primary key,
			Body text
		) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = ${version});
	}
`;

/** Everything one party's machine holds in a case: its control node, control database and storage. */
interface Party {
	readonly partyId: string;
	readonly node: OptimysticNode;
	readonly controlDb: ControlDatabase;
	readonly storage: OpenNodeStorage;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	// Last registered first, each independent: a failed teardown must not strand a node or a
	// temp directory.
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup().catch(() => undefined);
	}
});

/** A fresh temp directory, removed after the case. */
async function tempDir(tag: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), `${tag}-`));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

/**
 * Start a party's control database over file-backed `storage`.
 *
 * `found` inserts the founding owner key, which is also what gives every control table its empty
 * collection — 36 durable commits. Only the case that READS the control database beside an
 * extension needs it; a case whose connect is refused does not, and pays nothing for it.
 */
async function startParty(partyId: string, storage: OpenNodeStorage, { found = false } = {}): Promise<Party> {
	const node = await createControlNode(partyId, storage);
	const controlDb = new ControlDatabase({ partyId, libp2pNode: node, coordinatedRepo: node.coordinatedRepo });
	cleanups.push(async () => {
		// Nested, not sequential: a `close()` that throws must not strand the libp2p node.
		try {
			await controlDb.close();
		} finally {
			await node.stop();
		}
	});
	await within('controlDb.initialize', START_TIMEOUT_MS, () => controlDb.initialize());
	if (found) {
		await within('ensureOwnerKey', GENESIS_TIMEOUT_MS, () => controlDb.ensureOwnerKey(freshKeyPair().publicKey, 'founder'));
	}
	return { partyId, node, controlDb, storage };
}

/**
 * An {@link ExtensionConnection} with the teardown this file drives it by: closing the database and
 * releasing the plugin exactly once, whether the case does it or the cleanup does.
 */
type TestExtension = ExtensionConnection & { release(): Promise<void> };

/** Connect an extension on `party`'s control node, as the node layer above this one will. */
async function connect(
	party: Party,
	schema: string,
	options: { extensionId?: string; schemaVersion?: number } = {}
): Promise<TestExtension> {
	const db = new Database();
	let connection: ExtensionConnection | undefined;
	// Registered BEFORE the connect, so a case whose connect is refused still closes its database.
	// The caller owns `db` and closes it before releasing the plugin (`connectToExtension`).
	const release = async (): Promise<void> => {
		const held = connection;
		connection = undefined;
		await db.close();
		await held?.shutdown();
	};
	cleanups.push(release);
	connection = await within('connectToExtension', CONNECT_TIMEOUT_MS, () => connectToExtension(db, {
		extensionId: options.extensionId ?? NOTES_ID,
		networkName: `control-${party.partyId}`,
		partyId: party.partyId,
		libp2pNode: party.node,
		coordinatedRepo: party.node.coordinatedRepo,
		schema,
		schemaVersion: options.schemaVersion ?? NOTES_VERSION,
		journal: party.storage.kv,
	}));
	return { ...connection, release };
}

/** Every row of `sql` on `db`, as plain objects. */
async function rows(db: Database, sql: string): Promise<Record<string, unknown>[]> {
	const read: Record<string, unknown>[] = [];
	for await (const row of db.eval(sql)) {
		read.push(row as Record<string, unknown>);
	}
	return read;
}

describe('a control database extension', () => {
	it('writes and reads its own tables beside the control database, under collection ids that cannot collide with it', async () => {
		const partyId = freshPartyId('extension-cold');
		const storage = fileNodeStorage(await tempDir('extension-cold'));
		const party = await startParty(partyId, storage, { found: true });
		const notes = await connect(party, notesSchema());

		// `createEmptyCollections` throws unless every declared table's REGISTERED collection id is
		// the one `defaultCollectionUri` derives, so reaching a count here is what makes the id shape
		// asserted below the shape the plugin actually used.
		const committed = await within('createEmptyCollections', GENESIS_TIMEOUT_MS, () => notes.createEmptyCollections());
		expect(committed, 'one tree for the one table: no index, no unique constraint').toBe(1);

		// The shape the reserved-name list in `extension-id.ts` rests on: the SCHEMA name is a path
		// segment, spelled as the schema declares it. The control segment keeps its casing, so an
		// extension id — lowercase by `isValidExtensionId`, and spelled exactly by the declaration —
		// cannot reach it; `cadrecontrol` is reserved because it comes within one letter's casing.
		expect(defaultCollectionUri(NOTES_ID, 'Note')).toBe('tree://default/notes/Note');
		expect(defaultCollectionUri(CONTROL_SCHEMA_NAME, 'OwnerKey')).toBe('tree://default/CadreControl/OwnerKey');

		await within('insert', DRAIN_TIMEOUT_MS, () => notes.database.exec("insert into notes.Note (Id, Body) values ('n1', 'first')"));
		// The queue is entered for the life of the connection, so that commit was acknowledged out of
		// it. A party of one is genuinely alone, so the drain commits rather than waiting for a cohort —
		// which is what an empty `entries()` after the drain says.
		await within('whenDrained', DRAIN_TIMEOUT_MS, () => notes.offline.whenDrained());
		expect(notes.offline.isEntered(), 'the queue is entered at the end of the connect and never left').toBe(true);
		expect(notes.offline.entries(), 'the write settled rather than waiting for a cohort').toEqual([]);
		expect(await rows(notes.database, 'select Id, Body from notes.Note')).toEqual([{ Id: 'n1', Body: 'first' }]);

		// The control database still answers: the second plugin instance did not take its node, its
		// repo or its storage away from it.
		expect((await party.controlDb.getOwnerKeys()).size).toBe(1);
	}, CASE_TIMEOUT_MS);

	it('hydrates a warm reconnect rather than re-applying its schema, and still holds its rows', async () => {
		const partyId = freshPartyId('extension-warm');
		const storage = fileNodeStorage(await tempDir('extension-warm'));
		const party = await startParty(partyId, storage);

		const first = await connect(party, notesSchema());
		await within('createEmptyCollections', GENESIS_TIMEOUT_MS, () => first.createEmptyCollections());
		await within('insert', DRAIN_TIMEOUT_MS, () => first.database.exec("insert into notes.Note (Id, Body) values ('n1', 'before reconnect')"));
		await within('whenDrained', DRAIN_TIMEOUT_MS, () => first.offline.whenDrained());
		await first.release();

		// A second connect, with a fresh `Database` over the same storage. The catalog is per
		// `Database`, so this one is empty until the hydrate fills it; `diff schema` would then list
		// the whole declaration. An empty diff is the hydrate's evidence.
		const second = await connect(party, notesSchema());
		expect(await rows(second.database, `diff schema ${NOTES_ID}`), 'the warm reconnect re-emits nothing').toEqual([]);
		expect(await rows(second.database, 'select Id, Body from notes.Note')).toEqual([{ Id: 'n1', Body: 'before reconnect' }]);
	}, CASE_TIMEOUT_MS);

	it('reopens a schema that declares views and an assertion, which the hydrate does not restore', async () => {
		const party = await startParty(freshPartyId('extension-view'), fileNodeStorage(await tempDir('extension-view')));
		const schema = `
			declare schema ${NOTES_ID} {
				table Note (Id text primary key, Body text) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = ${NOTES_VERSION});
				view Titled as select Id, upper(Body) as Title from Note;
				materialized view Kept as select Id, Body from Note;
				assertion no_blank check (not exists (select 1 from Note where Body = ''));
			}
		`;

		const first = await connect(party, schema);
		await within('createEmptyCollections', GENESIS_TIMEOUT_MS, () => first.createEmptyCollections());
		await within('insert', DRAIN_TIMEOUT_MS, () => first.database.exec("insert into notes.Note (Id, Body) values ('n1', 'kept')"));
		await within('whenDrained', DRAIN_TIMEOUT_MS, () => first.offline.whenDrained());
		await first.release();

		const second = await connect(party, schema);
		expect(await rows(second.database, 'select Id, Title from notes.Titled')).toEqual([{ Id: 'n1', Title: 'KEPT' }]);
		expect(await rows(second.database, 'select Id, Body from notes.Kept')).toEqual([{ Id: 'n1', Body: 'kept' }]);
		await expect(second.database.exec("insert into notes.Note (Id, Body) values ('n2', '')"), 'the assertion still holds')
			.rejects.toThrow(/no_blank/);
	}, CASE_TIMEOUT_MS);

	it('refuses a schema text that is not exactly this extension\'s declaration', async () => {
		const party = await startParty(freshPartyId('extension-schema-text'), fileNodeStorage(await tempDir('extension-schema-text')));

		const cases: ReadonlyArray<{ readonly name: string; readonly schema: string }> = [
			{ name: 'a declaration under another name', schema: notesSchema(NOTES_VERSION, 'memos') },
			// Not a spelling quibble: the catalog's casing is what the vtab files each table under, so
			// a declaration spelling the id differently stores the extension at a second set of
			// collection ids (`refuseForeignSchemaText`).
			{ name: 'a declaration spelling the id in another case', schema: notesSchema(NOTES_VERSION, 'Notes') },
			{ name: 'two declarations', schema: `${notesSchema()}\n${notesSchema(NOTES_VERSION, 'memos')}` },
			{ name: 'the declaration plus its apply', schema: `${notesSchema()}\napply schema ${NOTES_ID};` },
			{ name: 'a statement that declares nothing', schema: 'select 1;' },
		];
		for (const { name, schema } of cases) {
			await expect(connect(party, schema), name).rejects.toThrow(ExtensionSchemaMalformedError);
		}
	}, CASE_TIMEOUT_MS);

	it('refuses a declaration that does not say it is the version the connect was given', async () => {
		const party = await startParty(freshPartyId('extension-version-tag'), fileNodeStorage(await tempDir('extension-version-tag')));

		const untagged = `
			declare schema ${NOTES_ID} {
				table Note (Id text primary key, Body text);
			}
		`;
		const twoTagged = `
			declare schema ${NOTES_ID} {
				table Note (Id text primary key, Body text) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = 1);
				table Tag (Id text primary key, Body text) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = 1);
			}
		`;
		const faults: ReadonlyArray<{ readonly fault: string; readonly schema: string; readonly schemaVersion?: number }> = [
			{ fault: 'untagged', schema: untagged },
			{ fault: 'ambiguous', schema: twoTagged },
			{ fault: 'mismatch', schema: notesSchema(1), schemaVersion: 2 },
		];
		for (const { fault, schema, schemaVersion } of faults) {
			const refusal = await connect(party, schema, { ...(schemaVersion !== undefined && { schemaVersion }) })
				.then(() => null, (err: unknown) => err);
			expect(refusal, fault).toBeInstanceOf(ExtensionSchemaVersionError);
			expect((refusal as ExtensionSchemaVersionError).fault, fault).toBe(fault);
		}
	}, CASE_TIMEOUT_MS);
});

describe('an extension id', () => {
	it('is 2-31 lowercase alphanumerics starting with a letter, and not a reserved name', () => {
		const valid = ['no', 'notes', 'notes2', 'a'.repeat(31)];
		const invalid = [
			'', 'a', 'a'.repeat(32),                                                   // length
			'Notes', 'my_notes', 'my-notes', 'my.notes', '2notes', 'notes!', 'notés',  // charset
			'cadrecontrol', 'strand', 'app', 'main', 'temp', 'default', 'committed', 'optimystic', 'sereus', 'ext',
		];
		expect(valid.filter((id) => !isValidExtensionId(id)), 'these are valid extension ids').toEqual([]);
		expect(invalid.filter(isValidExtensionId), 'these are not valid extension ids').toEqual([]);
		for (const id of invalid) {
			expect(() => assertExtensionId(id), id).toThrow(InvalidExtensionIdError);
		}
	});
});
