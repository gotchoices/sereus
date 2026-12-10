import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '@quereus/quereus';
import { fileNodeStorage } from '@optimystic/db-p2p-storage-fs';
import type { NodeStorage } from '@optimystic/db-p2p';
import { EXTENSION_SCHEMA_VERSION_TAG } from '@serfab/quereus-plugin-sereus';
import type { CadreNode } from '../src/cadre-node.js';
import type { ExtensionDefinition } from '../src/extension-manager.js';
import {
	adoptExtensionBundle,
	exportExtensionBundle,
	type ExtensionBundle,
	type ExtensionBundleEntry,
} from '../src/extension-move.js';
import { startSelfOwnerNode } from './self-owner-node-helpers.js';

/**
 * Moving a party's control database extensions into another party of the same owner
 * (docs/cadre/apps.md → "The app's extensions move as rows").
 *
 * Each case pins one behaviour the whole design rests on, over real nodes with real control
 * networks and real file-backed storage — `fileNodeStorage`, not a memory store, because an
 * extension's composition refuses a volatile journal outright, so a memory-backed party cannot run
 * extensions at all.
 *
 *  - **The round trip.** Rows read out of one party arrive in another, under a `Extension` row the
 *    adoption installed there from the carried schema text.
 *  - **The same bundle adopted twice.** The property the resumable move rests on: a crash or a
 *    transient failure between rows is finished by adopting the same bundle again.
 *  - **A row the adopting party already holds**, in both arms: the same content counts as moved,
 *    different content is refused and that party keeps its own row.
 *  - **A `blobref` column.** The one declaration shape that is refused at EXPORT, because the blob
 *    its rows reference is stored outside them and is not carried.
 *
 * Not here: the node-local record and the join's two halves (`edge-node/extension-move.ts`, driven
 * by the edge node's own suites), and the `not-open` arm of the export, which is one branch over a
 * list this layer is handed.
 */

const NOTES: ExtensionDefinition = {
	id: 'notes',
	schemaVersion: 1,
	schema: `
		declare schema notes {
			table Note (
				Id text primary key,
				Body text
			) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = 1);
		}
	`,
};

/** An extension whose rows reference bytes held outside them: refused at export, with nothing carried. */
const ATTACHMENTS: ExtensionDefinition = {
	id: 'attachments',
	schemaVersion: 1,
	schema: `
		declare schema attachments {
			table Attachment (
				Id text primary key,
				Content blobref null
			) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = 1);
		}
	`,
};

/** Hang detectors, not duration assertions. A control genesis is what bounds the slowest step here. */
const CASE_TIMEOUT_MS = 240_000;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup().catch(() => undefined);
	}
});

/**
 * A started party of one machine holding its own owner key, over real files.
 *
 * The directory is removed after the case, best-effort: the stores are never closed (the node's
 * stop releases only what cadre-core opened), so on Windows a removal can lose the race with the
 * storage backend's own handles. A leftover directory under the OS temp area costs nothing.
 */
async function startParty(tag: string): Promise<CadreNode> {
	const dir = await mkdtemp(join(tmpdir(), `${tag}-`));
	const byScope = new Map<string, NodeStorage>();
	const { node } = await startSelfOwnerNode(`${tag}-`, {
		storage: {
			open: async (scope) => {
				let storage = byScope.get(scope);
				if (!storage) {
					storage = fileNodeStorage(join(dir, encodeURIComponent(scope)));
					byScope.set(scope, storage);
				}
				return storage;
			},
		},
	});
	cleanups.push(async () => {
		await node.stop();
		await rm(dir, { recursive: true, force: true });
	});
	return node;
}

/** Install `def` and write `rows` into its one table. */
async function installWithNotes(node: CadreNode, def: ExtensionDefinition, rows: Array<[string, string]>): Promise<Database> {
	const handle = await node.installExtension(def);
	for (const [id, body] of rows) {
		await handle.database.exec(`insert into ${def.id}.Note (Id, Body) values (?, ?)`, [id, body]);
	}
	return handle.database;
}

async function readNotes(database: Database, extensionId = 'notes'): Promise<Array<Record<string, unknown>>> {
	const read: Array<Record<string, unknown>> = [];
	for await (const row of database.eval(`select Id, Body from ${extensionId}.Note order by Id`)) {
		read.push(row);
	}
	return read;
}

/** A bundle from a party that is not the adopting node's, carrying `Note` rows under the `notes` schema. */
function noteBundle(rows: Array<[string, string]>): ExtensionBundle {
	const entry: ExtensionBundleEntry = {
		id: NOTES.id,
		installedVersion: NOTES.schemaVersion,
		schema: NOTES.schema,
		tables: [{ name: 'Note', columns: ['Id', 'Body'], rows }],
	};
	return { v: 1, partyId: `former-party-${Math.random().toString(36).slice(2)}`, exportedAt: Date.now(), extensions: [entry], leftBehind: [] };
}

describe('moving an extension between parties', () => {
	it('carries every row out of one party and into another, installing the extension there', async () => {
		const [left, joined] = await Promise.all([startParty('ext-move-left'), startParty('ext-move-joined')]);
		await installWithNotes(left, NOTES, [['n1', 'first'], ['n2', 'second']]);

		const bundle = await exportExtensionBundle(left);
		expect(bundle.leftBehind, 'an open extension with no blob column is carried whole').toEqual([]);
		expect(bundle.extensions).toEqual([{
			id: 'notes',
			installedVersion: 1,
			schema: NOTES.schema,
			tables: [{ name: 'Note', columns: ['Id', 'Body'], rows: [['n1', 'first'], ['n2', 'second']] }],
		}]);

		const report = await adoptExtensionBundle(joined, bundle);
		expect(report).toEqual({
			fromPartyId: left.partyId,
			leftBehind: [],
			extensions: [{ id: 'notes', state: 'moved', rowsMoved: 2, rowsRefused: 0, rowsFailed: 0 }],
		});
		// The party's own consent for the extension, written by the adoption from the carried text.
		expect(await joined.listExtensions()).toEqual([{ id: 'notes', installedVersion: 1 }]);
		expect(await readNotes((await joined.openExtension(NOTES)).database))
			.toEqual([{ Id: 'n1', Body: 'first' }, { Id: 'n2', Body: 'second' }]);
	}, CASE_TIMEOUT_MS);

	it('adopts the same bundle twice onto one row per key', async () => {
		const joined = await startParty('ext-move-twice');
		const bundle = noteBundle([['n1', 'first'], ['n2', 'second']]);

		const first = await adoptExtensionBundle(joined, bundle);
		const second = await adoptExtensionBundle(joined, bundle);

		expect(first.extensions).toEqual([{ id: 'notes', state: 'moved', rowsMoved: 2, rowsRefused: 0, rowsFailed: 0 }]);
		// Every row is read as already held the second time, which is what a resumed move rests on.
		expect(second).toEqual(first);
		expect(await readNotes((await joined.openExtension(NOTES)).database))
			.toEqual([{ Id: 'n1', Body: 'first' }, { Id: 'n2', Body: 'second' }]);
	}, CASE_TIMEOUT_MS);

	it('keeps its own row where the carried one differs, and counts an identical row as moved', async () => {
		const joined = await startParty('ext-move-conflict');
		const database = await installWithNotes(joined, NOTES, [['n1', 'mine'], ['n2', 'agreed']]);

		const report = await adoptExtensionBundle(joined, noteBundle([['n1', 'theirs'], ['n2', 'agreed'], ['n3', 'new']]));

		expect(report.extensions).toEqual([{ id: 'notes', state: 'moved', rowsMoved: 2, rowsRefused: 1, rowsFailed: 0 }]);
		expect(await readNotes(database), 'the refusal is permanent: this party keeps the row it wrote')
			.toEqual([{ Id: 'n1', Body: 'mine' }, { Id: 'n2', Body: 'agreed' }, { Id: 'n3', Body: 'new' }]);
	}, CASE_TIMEOUT_MS);

	it('refuses at export an extension declaring a blobref column, carrying none of its rows', async () => {
		const left = await startParty('ext-move-blobref');
		const handle = await left.installExtension(ATTACHMENTS);
		await handle.database.exec('insert into attachments.Attachment (Id, Content) values (?, ?)', ['a1', null]);

		const bundle = await exportExtensionBundle(left);

		expect(bundle.extensions, 'nothing of it is carried: a moved row would reference a blob that did not move').toEqual([]);
		expect(bundle.leftBehind).toEqual([{
			id: 'attachments',
			reason: 'undeclarable',
			detail: expect.stringContaining('blobref column Content') as unknown as string,
		}]);
	}, CASE_TIMEOUT_MS);
});
