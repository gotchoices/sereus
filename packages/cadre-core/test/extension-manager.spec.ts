import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '@quereus/quereus';
import { fileNodeStorage } from '@optimystic/db-p2p-storage-fs';
import type { OpenNodeStorage, OptimysticNode } from '@optimystic/db-p2p';
import { EXTENSION_SCHEMA_VERSION_TAG } from '@serfab/quereus-plugin-sereus';
import { ControlDatabase } from '../src/control-database.js';
import {
	ExtensionManager,
	ExtensionInstallRefusedError,
	ExtensionNotInstalledError,
	ExtensionOpenRefusedError,
	ExtensionQueueNotEmptyError,
	type ExtensionDefinition,
	type ExtensionHandle,
} from '../src/extension-manager.js';
import type { ExtensionWriteProgress } from '../src/extension-write-progress.js';
import { softwareOwnerSigner, type OwnerSigner } from '../src/owner-signer.js';
import { freshKeyPair } from './control-constraint-helpers.js';
import { createControlNode, freshPartyId, scopedWithin, unreadExtensionWrites } from './control-db-node-helpers.js';

/**
 * `ExtensionManager`: the rules `CadreNode` puts over one party's control database extensions —
 * which installs and opens are refused, and what an uninstall does to the writes an app was told
 * were saved.
 *
 * What this file is evidence for. Each case pins something nothing else in the suite shows, and
 * most rest on the same fact: an extension's collections live on the party's control network,
 * where a fork cannot be healed. So the two steps that can CREATE a collection are refused while
 * this machine is alone and the party has other machines, and every step after that is a write the
 * queue holds instead of committing alone.
 *
 *  - **An install while alone is refused, and writes nothing.** The rule the whole design rests on.
 *  - **The FIRST open on a machine is refused while alone; a later one is not.** The subtle half:
 *    a first open applies the extension's schema to this machine's own catalog, which runs
 *    `create table` and so invents collections the installer already created; once the catalog
 *    holds them the apply re-emits nothing and needs nobody.
 *  - **An install gives the party a row, the tables their collections, and the app a database.**
 *  - **An install survives a reconcile inside its own window.** Between the collections and the
 *    row the party has no live row for the id, which the reconcile must not read as consent
 *    withdrawn — it would close the install's own database under it.
 *  - **An open inside an install's window is refused.** The handle is registered before the row,
 *    and a loaded package's activation pass can open at any moment; handed the handle, the package
 *    would write into collections the install has yet to commit empty.
 *  - **An uninstall respects the queue, then closes the handle.** Both arms, because refusing and
 *    discarding are the two halves of one decision the user makes.
 *  - **A row tombstoned elsewhere closes the handle here.** The diff `reconcileOpenExtensions`
 *    runs, which is what the node's `Extension` watch drives.
 *  - **A reinstall keeps its action record.** The handle before it can still be closing, and what
 *    that close does to the records must not reach the new one.
 *
 * `controlWriteCouldFork` is DRIVEN here rather than reproduced: it is `CadreNode`'s predicate
 * over the party's reachable machines, tested where it lives (`addOwner`'s refusal), and this
 * layer's whole contract is what it does with the answer. The control node, control database and
 * storage are real, and every commit below is a real commit on a real control network.
 *
 * File-backed, not `memoryNodeStorage()`: an extension journals into the control scope's own
 * key-value store and the composition refuses a `MemoryKVStore` journal, so a memory-backed party
 * cannot run extensions at all.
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

/** A second extension, used where a case needs a live row whose tables this machine never applied. */
const MEMOS: ExtensionDefinition = {
	id: 'memos',
	schemaVersion: 1,
	schema: `
		declare schema memos {
			table Memo (
				Id text primary key,
				Body text
			) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = 1);
		}
	`,
};

const within = scopedWithin('extension-manager');

/** Hang detectors, not duration assertions. `GENESIS` is where the product bounds the same step. */
const START_TIMEOUT_MS = 60_000;
const GENESIS_TIMEOUT_MS = 60_000;
const OP_TIMEOUT_MS = 60_000;
const CASE_TIMEOUT_MS = 240_000;

/** One party's machine, and the two knobs a case turns on the manager over it. */
interface Party {
	readonly partyId: string;
	readonly node: OptimysticNode;
	readonly controlDb: ControlDatabase;
	readonly storage: OpenNodeStorage;
	readonly signer: OwnerSigner;
	/** What `CadreNode.controlWriteCouldFork` would answer; a case flips it. */
	readonly fork: { could: boolean };
	/** Every id reported through `extension:uninstalled`, in order. */
	readonly uninstalled: string[];
	/** What every manager of this party counts its writes in. */
	readonly writes: ExtensionWriteProgress;
	/**
	 * A manager over this machine, as `CadreNode.start` builds one. `ownerSigner` defaults to the
	 * party's; a case passes one of its own to run something at the moment an owner write asks for
	 * an approval.
	 */
	manager(ownerSigner?: OwnerSigner): ExtensionManager;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup().catch(() => undefined);
	}
});

async function tempDir(tag: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), `${tag}-`));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

/**
 * A founded party of one, with its control node, control database and an owner signer whose key is
 * the founding `OwnerKey` row — which is what every `Extension` insert and tombstone is signed by.
 */
async function startParty(tag: string): Promise<Party> {
	const partyId = freshPartyId(tag);
	const storage = fileNodeStorage(await tempDir(tag));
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
	const owner = freshKeyPair();
	await within('ensureOwnerKey', GENESIS_TIMEOUT_MS, () => controlDb.ensureOwnerKey(owner.publicKey, 'founder'));

	const fork = { could: false };
	const uninstalled: string[] = [];
	const writes = unreadExtensionWrites(partyId);
	const party: Party = {
		partyId, node, controlDb, storage,
		signer: softwareOwnerSigner(owner.privateKey),
		fork, uninstalled, writes,
		manager(ownerSigner?: OwnerSigner) {
			const manager = new ExtensionManager({
				partyId,
				networkName: `control-${partyId}`,
				controlNode: () => ({ node, coordinatedRepo: node.coordinatedRepo }),
				journal: async () => storage.kv,
				controlDatabase: () => controlDb,
				ownerSigner: () => ownerSigner ?? party.signer,
				controlWriteCouldFork: async () => fork.could,
				cohortReachability: () => node.cohortReachability,
				committedAlone: () => fork.could,
				onUninstalled: (id) => uninstalled.push(id),
				writes,
			});
			// Registered before the case runs, so a failed assertion still releases every queue and
			// transaction bridge the manager opened on the party's control node.
			cleanups.push(() => manager.closeAll());
			return manager;
		},
	};
	return party;
}

/** Every row of `sql` on `db`, as plain objects. */
async function rows(db: Database, sql: string): Promise<Record<string, unknown>[]> {
	const read: Record<string, unknown>[] = [];
	for await (const row of db.eval(sql)) {
		read.push(row as Record<string, unknown>);
	}
	return read;
}

/** `signer`, with `run` awaited at the start of every `approve` — for a case that must act inside an owner write's window. */
function approvingAfter(signer: OwnerSigner, run: () => Promise<void>): OwnerSigner {
	return {
		publicKey: signer.publicKey,
		async approve(request, body) {
			await run();
			return await signer.approve(request, body);
		},
	};
}

/** Record `def` as installed WITHOUT applying its schema here — the row another machine's install leaves. */
async function recordInstalledElsewhere(party: Party, def: ExtensionDefinition): Promise<void> {
	await party.signer.approve({ partyId: party.partyId, action: 'test install' }, (sign) =>
		party.controlDb.insertExtension(def.id, def.schemaVersion, party.signer.publicKey, sign));
}

describe('installing a control database extension', () => {
	it('refuses while this machine can reach none of the party\'s other machines, and writes nothing', async () => {
		const party = await startParty('extension-install-alone');
		const manager = party.manager();
		party.fork.could = true;

		const refusal = await manager.install(NOTES).then(() => null, (error: unknown) => error);
		expect(refusal, 'an install that could fork is refused').toBeInstanceOf(ExtensionInstallRefusedError);
		expect((refusal as ExtensionInstallRefusedError).code).toBe('alone');
		// Refused BEFORE any write: no row, so no machine of the party will try to open it and find
		// collections nobody committed.
		expect(await within('list', OP_TIMEOUT_MS, () => manager.list())).toEqual([]);

		// And the same install goes through once this machine is no longer alone, which is what makes
		// the refusal a wait rather than a dead end.
		party.fork.could = false;
		const handle = await within('install', OP_TIMEOUT_MS, () => manager.install(NOTES));
		expect(handle.id).toBe('notes');
		expect(await manager.list()).toEqual([{ id: 'notes', installedVersion: 1 }]);
	}, CASE_TIMEOUT_MS);

	it('records the party\'s consent, gives the tables their collections, and hands back a writable database', async () => {
		const party = await startParty('extension-install');
		const manager = party.manager();

		const handle = await within('install', GENESIS_TIMEOUT_MS, () => manager.install(NOTES));
		expect(handle.schemaVersion).toBe(1);
		expect(await manager.list(), 'the party now records the install').toEqual([{ id: 'notes', installedVersion: 1 }]);

		await within('insert', OP_TIMEOUT_MS, () => handle.database.exec("insert into notes.Note (Id, Body) values ('n1', 'first')"));
		// Every commit is acknowledged out of the queue; a party of one is genuinely alone and the
		// drain commits rather than waiting, which an empty `entries()` afterwards says.
		await within('whenDrained', OP_TIMEOUT_MS, () => handle.offline.whenDrained());
		expect(handle.offline.entries()).toEqual([]);
		expect(await rows(handle.database, 'select Id, Body from notes.Note')).toEqual([{ Id: 'n1', Body: 'first' }]);

		// An extension's SQL reaches its own tables and nothing else: the party's control tables are
		// in the same network's one catalog, and the composition drops them from this database's
		// catalog so a write here can never go round the control database's write lock.
		await expect(rows(handle.database, 'select Key from CadreControl.OwnerKey'),
			'the control tables are not in an extension\'s catalog').rejects.toThrow();
		// The control database still answers over the same node, repo and storage.
		expect((await party.controlDb.getOwnerKeys()).size).toBe(1);

		// A repeat install is an open of the same handle, not a second row or a second connection.
		expect(await within('re-install', OP_TIMEOUT_MS, () => manager.install(NOTES))).toBe(handle);
		expect(await manager.list()).toEqual([{ id: 'notes', installedVersion: 1 }]);
	}, CASE_TIMEOUT_MS);

	it('survives a reconcile that runs inside its own window, before the row is written', async () => {
		const party = await startParty('extension-install-reconcile');
		// `reconcileOpenExtensions` is driven by the node's `Extension` watch AND by that watch's
		// periodic backstop, so it can run at any moment — including the one moment an install has a
		// handle open and the party has no live row for it yet: after the collections are committed
		// and before the row is written. Reading that as consent withdrawn closed the install's own
		// database under it, and the install then failed with Quereus's `Database is closed`.
		//
		// Driven through the owner signer, which the install asks for exactly in that window, so the
		// window is hit on every run rather than raced for.
		// The manager has to be reachable from the signer that builds it, so the hook reads it from a
		// box filled immediately afterwards; nothing calls the hook until the install does.
		const box: { manager?: ExtensionManager } = {};
		const manager = party.manager(approvingAfter(party.signer, async () => {
			await box.manager!.reconcileOpenExtensions();
		}));
		box.manager = manager;

		const handle = await within('install', GENESIS_TIMEOUT_MS, () => manager.install(NOTES));
		await within('insert', OP_TIMEOUT_MS, () => handle.database.exec("insert into notes.Note (Id, Body) values ('n1', 'kept')"));
		expect(party.uninstalled, 'nothing was reported uninstalled').toEqual([]);
		expect(await manager.list()).toEqual([{ id: 'notes', installedVersion: 1 }]);
	}, CASE_TIMEOUT_MS);

	it('refuses an open that runs inside its own window, and opens the same handle once installed', async () => {
		const party = await startParty('extension-install-open');
		// Driven through the owner signer, as the reconcile case above is, so the window is hit on
		// every run rather than raced for.
		const box: { manager?: ExtensionManager; refusal?: unknown } = {};
		const manager = party.manager(approvingAfter(party.signer, async () => {
			box.refusal = await box.manager!.open(NOTES).then(() => null, (error: unknown) => error);
		}));
		box.manager = manager;

		const handle = await within('install', GENESIS_TIMEOUT_MS, () => manager.install(NOTES));
		expect(box.refusal, 'the party has no row for it yet').toBeInstanceOf(ExtensionNotInstalledError);
		expect(await within('open', OP_TIMEOUT_MS, () => manager.open(NOTES))).toBe(handle);
	}, CASE_TIMEOUT_MS);
});

describe('opening a control database extension', () => {
	it('refuses the first open on this machine while it is alone, and allows a later one', async () => {
		const party = await startParty('extension-open-cold');
		// The row an install on ANOTHER machine leaves behind: live consent, and nothing in this
		// machine's catalog, which is exactly the state a first open has to judge.
		await within('record install', OP_TIMEOUT_MS, () => recordInstalledElsewhere(party, MEMOS));

		const cold = party.manager();
		party.fork.could = true;
		const refusal = await cold.open(MEMOS).then(() => null, (error: unknown) => error);
		expect(refusal, 'a FIRST open that could fork is refused').toBeInstanceOf(ExtensionOpenRefusedError);
		expect((refusal as ExtensionOpenRefusedError).code).toBe('alone');

		// The same open, once a machine of the party is reachable: the apply runs and the catalog
		// gains the extension's tables.
		party.fork.could = false;
		const first = await within('cold open', GENESIS_TIMEOUT_MS, () => cold.open(MEMOS));
		await within('insert', OP_TIMEOUT_MS, () => first.database.exec("insert into memos.Memo (Id, Body) values ('m1', 'kept')"));
		await within('whenDrained', OP_TIMEOUT_MS, () => first.offline.whenDrained());
		await cold.closeAll();

		// WARM now: a fresh manager over the same storage hydrates the catalog instead of applying
		// it, so it invents nothing and opens while alone — which is what keeps the refusal above a
		// once-per-machine cost rather than a standing requirement.
		party.fork.could = true;
		const warm = party.manager();
		const second = await within('warm open', OP_TIMEOUT_MS, () => warm.open(MEMOS));
		expect(await rows(second.database, `diff schema ${MEMOS.id}`), 'the warm open re-emits nothing').toEqual([]);
		expect(await rows(second.database, 'select Id, Body from memos.Memo')).toEqual([{ Id: 'm1', Body: 'kept' }]);
	}, CASE_TIMEOUT_MS);
});

describe('opening an extension for a package granted it', () => {
	const MEMOS_2: ExtensionDefinition = {
		id: 'memos',
		schemaVersion: 2,
		schema: `
			declare schema memos {
				table Memo (
					Id text primary key,
					Body text,
					Tag text null
				) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = 2);
			}
		`,
	};

	it('opens a newer version over an older one open here, and keeps the newer for an older definition', async () => {
		const party = await startParty('extension-open-at-least');
		await within('record install', OP_TIMEOUT_MS, () => recordInstalledElsewhere(party, MEMOS));
		const manager = party.manager();

		const first = await within('open v1', GENESIS_TIMEOUT_MS, () => manager.openAtLeast(MEMOS));
		await within('insert', OP_TIMEOUT_MS, () => first.database.exec("insert into memos.Memo (Id, Body) values ('m1', 'kept')"));
		// A schema change cannot be applied under rows still queued, so the upgrade waits for them.
		await within('whenDrained', OP_TIMEOUT_MS, () => first.offline.whenDrained());

		const second = await within('open v2', OP_TIMEOUT_MS, () => manager.openAtLeast(MEMOS_2));
		expect(second.schemaVersion).toBe(2);
		expect(await rows(second.database, 'select Id, Body, Tag from memos.Memo')).toEqual([{ Id: 'm1', Body: 'kept', Tag: null }]);
		await expect(rows(first.database, 'select Id from memos.Memo'), 'the older handle was closed').rejects.toThrow();

		expect(await manager.openAtLeast(MEMOS), 'an older definition gets the newer handle').toBe(second);
	}, CASE_TIMEOUT_MS);

	it('refuses to open a newer version over a loaded package that runs as the extension', async () => {
		const party = await startParty('extension-open-at-least-held');
		await within('record install', OP_TIMEOUT_MS, () => recordInstalledElsewhere(party, MEMOS));
		const manager = party.manager();
		await within('open v1', GENESIS_TIMEOUT_MS, () => manager.open(MEMOS));
		manager.registerRelease(MEMOS.id, async () => undefined);

		await expect(manager.openAtLeast(MEMOS_2)).rejects.toThrow(/for the package that runs as it/);
	}, CASE_TIMEOUT_MS);
});

describe('uninstalling a control database extension', () => {
	it('refuses while the write queue holds transactions, and discards them when told to', async () => {
		const party = await startParty('extension-uninstall-queue');
		const manager = party.manager();
		const handle = await within('install', GENESIS_TIMEOUT_MS, () => manager.install(NOTES));

		// Alone with other machines: the gate closes, so this write is journaled and acknowledged
		// rather than committed — the state an app has already told its user is saved.
		party.fork.could = true;
		await within('insert', OP_TIMEOUT_MS, () => handle.database.exec("insert into notes.Note (Id, Body) values ('n1', 'unsent')"));
		const queued = handle.offline.entries().map((entry) => entry.transactionId);
		expect(queued.length, 'the write is held by the gate, not committed alone').toBe(1);

		const refusal = await manager.uninstall('notes').then(() => null, (error: unknown) => error);
		expect(refusal).toBeInstanceOf(ExtensionQueueNotEmptyError);
		expect((refusal as ExtensionQueueNotEmptyError).transactionIds).toEqual(queued);
		// Nothing was written and nothing was discarded: the party still consents and the handle is
		// still the app's.
		expect(await manager.list()).toEqual([{ id: 'notes', installedVersion: 1 }]);
		expect(handle.offline.entries().map((entry) => entry.transactionId)).toEqual(queued);

		await within('uninstall', OP_TIMEOUT_MS, () => manager.uninstall('notes', { discardQueued: true }));
		expect(await manager.list(), 'the party has withdrawn its consent').toEqual([]);
		expect(party.uninstalled, 'the app is told its handle was closed').toEqual(['notes']);
		await expect(rows(handle.database, 'select Id from notes.Note'),
			'the closed handle is no longer writable or readable').rejects.toThrow();
	}, CASE_TIMEOUT_MS);

	it('closes an open handle whose row the party has tombstoned elsewhere', async () => {
		const party = await startParty('extension-uninstall-elsewhere');
		const manager = party.manager();
		const handle: ExtensionHandle = await within('install', GENESIS_TIMEOUT_MS, () => manager.install(NOTES));

		// The tombstone another machine's owner filed, arriving here: written straight to the control
		// database, as replication would deliver it, with nothing telling the manager which id it was.
		await within('removeExtension', OP_TIMEOUT_MS, () => party.signer.approve(
			{ partyId: party.partyId, action: 'test uninstall' },
			(sign) => party.controlDb.removeExtension('notes', party.signer.publicKey, sign)
		));

		await within('reconcile', OP_TIMEOUT_MS, () => manager.reconcileOpenExtensions());
		expect(party.uninstalled).toEqual(['notes']);
		await expect(rows(handle.database, 'select Id from notes.Note')).rejects.toThrow();
	}, CASE_TIMEOUT_MS);

	it('leaves the action record of a reinstall alone when the handle before it closes late', async () => {
		const party = await startParty('extension-reinstall-while-closing');
		const manager = party.manager();
		await within('install', GENESIS_TIMEOUT_MS, () => manager.install(NOTES));
		// The release runs while the first handle is closing: a loaded package may take a while over it.
		manager.registerRelease('notes', async () => { await manager.install(NOTES); });

		await within('uninstall', GENESIS_TIMEOUT_MS, () => manager.uninstall('notes'));

		expect(await manager.list(), 'the reinstall went through').toEqual([{ id: 'notes', installedVersion: 1 }]);
		expect(party.writes.recorded(), 'the new handle\'s writes are still counted').toEqual(['notes']);
	}, CASE_TIMEOUT_MS);
});
