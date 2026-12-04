import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Database } from '@quereus/quereus';
import { fileNodeStorage } from '@optimystic/db-p2p-storage-fs';
import type { OpenNodeStorage } from '@optimystic/db-p2p';
import { connectToStrand } from '../../src/connect.js';
import { parseBlobRef } from '../../src/index.js';
import type { SereusPluginResult } from '../../src/types.js';

/**
 * A `blobref` column end to end: an app declares one, puts the bytes through the connection's
 * `blobs` service, and reads them back — over the `local` transactor on a real directory of file
 * storage, which is the lowest layer that reproduces "an app has no supported way to hand us the
 * bytes or read them back". The first exercise of a declared `blobref` column anywhere in this
 * repository.
 *
 * What is NOT here: which spellings the column accepts (upstream's `blobref-column.spec.ts` owns
 * the type's rule), the pin discipline (upstream's `blob-pins-*.spec.ts`), and the two-commit
 * pattern over two real machines (upstream's `two-node-blob-reference.integration.spec.ts`). What
 * no upstream test can settle is whether SEREUS's own wiring reaches those parts: the type
 * registration on a strand connection, the service passed through to the result, the storage this
 * connection was given carrying the pieces across a restart, and `blob_paths: 'verify'` meeting a
 * piece store that can reach files.
 *
 * Every session closes the storage it opened, which is what makes the reopen below a real one —
 * `fileNodeStorage` hands every holder of one directory the SAME stores, so a session that left
 * its storage open would hand the next one its own unflushed writes (see the same note on
 * `local-transactor.e2e.spec.ts`).
 */

const TEST_SCHEMA = 'table Attachment (Id text primary key, Content blobref null)';

/**
 * 1 MiB, so the blob is cut into several 256 KiB pieces plus the list piece naming them: a
 * single-piece payload would never exercise the native import's cut or `readToFile`'s join, which
 * is where the reference of a path put could differ from a stream put's. Deterministic, so a
 * failure is reproducible.
 */
const PAYLOAD = Uint8Array.from({ length: 1024 * 1024 }, (_unused, i) => (i * 31 + 7) & 0xff);

async function* bytes(payload: Uint8Array): AsyncIterable<Uint8Array> {
	yield payload;
}

/** Byte equality without vitest's element-by-element diff of a megabyte. */
function expectSameBytes(actual: Uint8Array, expected: Uint8Array, what: string): void {
	expect(actual.length, `${what}: length`).toBe(expected.length);
	expect(Buffer.compare(Buffer.from(actual), Buffer.from(expected)), `${what}: bytes`).toBe(0);
}

async function collect(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
	const parts: Uint8Array[] = [];
	for await (const chunk of chunks) {
		parts.push(chunk);
	}
	const total = parts.reduce((n, part) => n + part.length, 0);
	const joined = new Uint8Array(total);
	let at = 0;
	for (const part of parts) {
		joined.set(part, at);
		at += part.length;
	}
	return joined;
}

async function contentOf(db: Database, id: string): Promise<string | null> {
	const rows: Array<{ Content: string | null }> = [];
	for await (const row of db.eval('select Content from App.Attachment where Id = ?', [id])) {
		rows.push(row as { Content: string | null });
	}
	expect(rows).toHaveLength(1);
	return rows[0].Content;
}

describe('connectToStrand (blobref column e2e)', () => {
	let caseDir: string;
	let storageDir: string;
	/** The app's own files, kept out of {@link storageDir}: the block store walks that directory. */
	let fileDir: string;
	let db: Database | null = null;
	let result: SereusPluginResult | null = null;
	let storage: OpenNodeStorage | null = null;

	beforeEach(async () => {
		caseDir = path.join(os.tmpdir(), 'sereus-plugin-e2e', randomUUID());
		storageDir = path.join(caseDir, 'storage');
		fileDir = path.join(caseDir, 'files');
		await fs.mkdir(storageDir, { recursive: true });
		await fs.mkdir(fileDir, { recursive: true });
	});

	afterEach(async () => {
		try {
			if (result) {
				await result.shutdown();
				result = null;
			}
		} catch (err) {
			console.error('shutdown error in afterEach:', err);
		}
		try {
			if (db) {
				db.close();
				db = null;
			}
		} catch (err) {
			console.error('db.close error in afterEach:', err);
		}
		try {
			if (storage) {
				await storage.close();
				storage = null;
			}
		} catch (err) {
			console.error('storage.close error in afterEach:', err);
		}
		await fs.rm(caseDir, { recursive: true, force: true });
	});

	it('puts a value, holds its reference in a blobref column and reads the bytes back', async () => {
		const strandId = randomUUID();
		storage = fileNodeStorage(storageDir);
		db = new Database();
		result = await connectToStrand(db, {
			strandId,
			transactor: 'local',
			storage,
			schema: TEST_SCHEMA,
			schemaVersion: 1,
		});

		// Outside any transaction, which is the shape an app uses: the pin is held for the plugin's
		// unstaged holding period and handed over to the commit that references it.
		const put = await result.blobs.put(bytes(PAYLOAD));
		expect(put.size).toBe(PAYLOAD.length);

		await db.exec(`insert into App.Attachment (Id, Content) values (?, ?)`, ['one', put.ref]);

		const stored = await contentOf(db, 'one');
		expect(stored).toBe(put.ref);

		expectSameBytes(await collect(result.blobs.read(parseBlobRef(stored!))), PAYLOAD, 'the bytes read back');

		const stat = await result.blobs.stat(put.ref);
		expect(stat.locality).toBe('here');
	});

	it('keeps the bytes across a reopen of the same storage path', async () => {
		const strandId = randomUUID();
		let reference: string;

		// First session: put, reference the blob from a row, shut everything down.
		{
			const storage1 = fileNodeStorage(storageDir);
			const db1 = new Database();
			const r1 = await connectToStrand(db1, {
				strandId,
				transactor: 'local',
				storage: storage1,
				schema: TEST_SCHEMA,
				schemaVersion: 1,
			});
			try {
				const put = await r1.blobs.put(bytes(PAYLOAD));
				reference = put.ref;
				await db1.exec(`insert into App.Attachment (Id, Content) values (?, ?)`, ['kept', put.ref]);
			} finally {
				await r1.shutdown();
				db1.close();
				await storage1.close();
			}
		}

		// Second session: a fresh set of stores over the same directory, same strand.
		storage = fileNodeStorage(storageDir);
		db = new Database();
		result = await connectToStrand(db, {
			strandId,
			transactor: 'local',
			storage,
			schema: TEST_SCHEMA,
			schemaVersion: 1,
		});

		expect(await contentOf(db, 'kept')).toBe(reference);
		// The half the storage adoption claimed: the pieces are in the directory this connection was
		// given, not in a memory store this process built beside it.
		expectSameBytes(await collect(result.blobs.read(parseBlobRef(reference))), PAYLOAD, 'the bytes after reopen');
	});

	it('puts and reads by file path, giving the same reference a stream put gives', async () => {
		const strandId = randomUUID();
		storage = fileNodeStorage(storageDir);
		db = new Database();
		result = await connectToStrand(db, {
			strandId,
			transactor: 'local',
			storage,
			schema: TEST_SCHEMA,
			schemaVersion: 1,
		});

		// `blob_paths: 'verify'` reaching a `FilePieceStore`, which is the only piece store in either
		// repository that can cut and join files. Absent here means the mode never arrived, or the
		// connection's blob service was built over something else.
		const paths = await result.blobs.pathAccess();
		expect(paths, 'file storage should offer path access under blob_paths: verify').toBeDefined();
		expect(paths!.mode).toBe('verify');

		const source = path.join(fileDir, 'attachment.bin');
		await fs.writeFile(source, PAYLOAD);

		const started = Date.now();
		const fromFile = await paths!.putFile(source);
		const elapsedMs = Date.now() - started;

		// The property that matters: a host can move between the two forms freely. It is also the one
		// assertion that would catch the import mode or the service's piece size being wired wrongly,
		// since a different cut or a different digest gives a different reference for the same bytes.
		const fromStream = await result.blobs.put(bytes(PAYLOAD));
		expect(fromFile.ref).toBe(fromStream.ref);
		expect(fromFile.size).toBe(PAYLOAD.length);

		await db.exec(`insert into App.Attachment (Id, Content) values (?, ?)`, ['by-path', fromFile.ref]);
		expect(await contentOf(db, 'by-path')).toBe(fromFile.ref);

		const target = path.join(fileDir, 'read-back.bin');
		await paths!.readToFile(fromFile.ref, target);
		expectSameBytes(new Uint8Array(await fs.readFile(target)), PAYLOAD, 'the bytes written out');

		// Not an assertion: the only figure this repository has for the native path, and what a
		// later `verify`-against-`trust` measurement would be compared with.
		console.log('putFile of %d bytes under blob_paths=verify: %dms', PAYLOAD.length, elapsedMs);
	});

	it('refuses a column value that is not a well-formed reference', async () => {
		const strandId = randomUUID();
		storage = fileNodeStorage(storageDir);
		db = new Database();
		result = await connectToStrand(db, {
			strandId,
			transactor: 'local',
			storage,
			schema: TEST_SCHEMA,
			schemaVersion: 1,
		});

		// Which spellings are references is upstream's rule; this proves only that a Sereus connection
		// registered the type, rather than reading the column as plain text.
		await expect(
			db.exec(`insert into App.Attachment (Id, Content) values (?, ?)`, ['bad', 'not-a-reference']),
		).rejects.toThrow(/blobref/i);
	});
});
