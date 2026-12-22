import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import type { OpenNodeStorage } from '@optimystic/db-p2p';
import { transactionDurability } from '@optimystic/db-core';
import { EXTENSION_SCHEMA_VERSION_TAG, type ExtensionOfflineController, type QueuedTransactionStatus } from '@serfab/quereus-plugin-sereus';
import { actionId, ActionProgressTracker, type ActionGap } from '../src/action-progress.js';
import { MemoryActionProgressStore } from '../src/action-progress-store.js';
import { CadreNode } from '../src/cadre-node.js';
import { ControlWriteProgress } from '../src/control-write-progress.js';
import { ed25519KeyPairFromLibp2p } from '../src/ed25519-key.js';
import type { ExtensionDefinition } from '../src/extension-manager.js';
import { ExtensionWriteProgress } from '../src/extension-write-progress.js';
import type { CadreNodeConfig } from '../src/types.js';
import { fileStorageProvider, freshPartyId, tempStorageDir } from './control-db-node-helpers.js';

/** docs/cadre/action-progress.md → "Extension writes". */

const EXTENSION_ID = 'notes';
const RECORD = actionId('extension-writes', EXTENSION_ID);
const CONTROL_WRITES = 'control-writes';
const RECORDS = [RECORD, CONTROL_WRITES];

const NOTES: ExtensionDefinition = {
	id: EXTENSION_ID,
	schemaVersion: 1,
	schema: `
		declare schema notes {
			table Note (Id text primary key, Body text) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = 1);
		}
	`
};

function queuedGap(count: number): ActionGap {
	return { gap: 'queued', count, extensionId: EXTENSION_ID };
}

describe('an extension write made while the other machine is off', () => {
	const running = new Set<CadreNode>();
	const opened = new Set<OpenNodeStorage>();
	let home: string;

	beforeEach(() => { home = tempStorageDir('extension-writes'); });
	afterEach(async () => {
		await Promise.all([...running].map(stop));
		await Promise.all([...opened].map((storage) => storage.close()));
		opened.clear();
		rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
	});

	/** On files: an extension refuses to keep its queue in memory. */
	function storageFor(machine: string): NonNullable<CadreNodeConfig['storage']> {
		const base = join(home, machine);
		mkdirSync(base);
		const open = fileStorageProvider(base);
		return {
			open: async (scope) => {
				const storage = await open(scope);
				opened.add(storage as OpenNodeStorage);
				return storage;
			}
		};
	}

	async function start(config: CadreNodeConfig): Promise<CadreNode> {
		const node = new CadreNode(config);
		running.add(node);
		await node.start();
		return node;
	}

	async function stop(node: CadreNode): Promise<void> {
		running.delete(node);
		await node.stop();
	}

	async function connect(from: CadreNode, to: CadreNode): Promise<void> {
		await from.getControlNode()!.dial(to.getControlNode()!.getMultiaddrs()[0]!);
	}

	it('reads as queued and not pursued, still does after a restart before the extension opens, and is held once that machine is back', async () => {
		const partyId = freshPartyId('extension-writes');
		const owner = ed25519KeyPairFromLibp2p(await generateKeyPair('Ed25519'));
		const machine = async (name: string): Promise<CadreNodeConfig> => ({
			controlNetwork: { partyId, bootstrapNodes: [] },
			privateKey: await generateKeyPair('Ed25519'),
			nodeClass: 'server',
			storage: storageFor(name),
			trustedOwners: { pinnedKeys: [owner.publicKeyB64] }
		});
		const [writer, holder] = await Promise.all([machine('writer'), machine('holder')]);
		writer.actionProgress = { store: new MemoryActionProgressStore(partyId) };

		let a = await start(writer);
		await a.getControlDatabase()!.ensureOwnerKey(owner.publicKeyB64);
		await a.initializeSeedBootstrap(owner.privateKeyB64);
		let b = await start(holder);
		const holderId = b.peerId!.toString();
		await a.authorizePeer(holderId);
		await connect(b, a);
		await expect.poll(() => a.hasReachableControlSibling(), { timeout: 30_000 }).toBe(true);
		const { database } = await a.installExtension(NOTES);
		const waitingForHolder = {
			reached: 'local', awaiting: [queuedGap(1), { gap: 'machine-unreachable', peerId: holderId }], pursuing: false
		};
		await Promise.all(RECORDS.map((id) => a.whenActionReaches(id, 'held', { budgetMs: 60_000 })));

		await stop(b);
		await expect.poll(() => a.hasReachableControlSibling(), { timeout: 30_000 }).toBe(false);
		await database.exec(`insert into notes.Note (Id, Body) values ('n1', 'unsent')`);
		await expect.poll(() => a.actionProgress(RECORD), { timeout: 30_000 }).toMatchObject(waitingForHolder);
		expect(a.actionProgress(CONTROL_WRITES)).toMatchObject({ reached: 'local' });
		expect(a.actionProgress(CONTROL_WRITES)!.awaiting).toContainEqual(queuedGap(1));

		await stop(a);
		a = await start(writer);
		expect(a.actionProgress(RECORD)).toMatchObject({ reached: 'local', awaiting: [queuedGap(1)], pursuing: false });
		expect(a.actionProgress(CONTROL_WRITES)!.awaiting).toContainEqual(queuedGap(1));

		await a.openExtension(NOTES);
		await expect.poll(() => a.actionProgress(RECORD), { timeout: 30_000 }).toMatchObject(waitingForHolder);
		b = await start(holder);
		await connect(b, a);
		await Promise.all(RECORDS.map((id) => a.whenActionReaches(id, 'held', { budgetMs: 60_000 })));
	}, 240_000);
});

describe('ExtensionWriteProgress', () => {
	let tracker: ActionProgressTracker;
	let commits: ControlWriteProgress;
	let writes: ExtensionWriteProgress;

	beforeEach(() => {
		tracker = new ActionProgressTracker(new MemoryActionProgressStore('party'), () => {});
		commits = new ControlWriteProgress(tracker, 'control-scope');
		writes = new ExtensionWriteProgress(tracker, commits, () => []);
	});

	/** Optimystic's queue, as far as this module reads it. */
	class FakeQueue {
		readonly retained = new Map<string, QueuedTransactionStatus>();
		private readonly listeners: ((status: QueuedTransactionStatus) => void)[] = [];
		private readonly queued = new Set<string>();

		/** What `ExtensionWriteProgress.follow` is given. The app writes through what it returns. */
		readonly connection = {
			offline: {
				onStatus: (listener: (status: QueuedTransactionStatus) => void) => this.listeners.push(listener),
				onQueueState: () => undefined,
				queueState: () => ({ depth: this.queued.size, waitingFor: undefined }),
				entries: () => [...this.queued].map((transactionId) => ({ transactionId })),
				outcomes: () => [...this.retained.values()],
				status: (transactionId: string) => this.retained.get(transactionId),
				acknowledge: (transactionId: string) => this.retained.delete(transactionId)
			} as unknown as ExtensionOfflineController,
			onCommitDurability: () => () => undefined,
			onCommitFullyHeld: () => () => undefined
		};

		enqueue(transactionId: string): void {
			this.queued.add(transactionId);
			this.emit({ kind: 'queued', transactionId } as QueuedTransactionStatus);
		}

		settle(status: QueuedTransactionStatus): void {
			this.queued.delete(status.transactionId);
			this.retained.set(status.transactionId, status);
			this.emit(status);
		}

		private emit(status: QueuedTransactionStatus): void {
			this.listeners.forEach((listener) => listener(status));
		}
	}

	function failed(transactionId: string, reason: 'constraint' | 'discarded'): QueuedTransactionStatus {
		return { kind: 'failed', transactionId, reason, error: new Error(reason), changedTables: [] };
	}

	/** One block, held by this device alone. */
	function committed(transactionId: string): QueuedTransactionStatus {
		const durability = transactionDurability(new Map([
			['notes.Note', { quorum: 'local' as const, confirmed: 1, cohort: 2, blockRevs: { [`block-of-${transactionId}`]: 1 } }]
		]));
		return { kind: 'committed', effect: 'applied', transactionId, durability, tables: new Map(), followed: false };
	}

	it('shows a write the queue gave up until the app acknowledges it, and not one the app discarded', () => {
		const queue = new FakeQueue();
		const offline = writes.follow(EXTENSION_ID, queue.connection);
		queue.enqueue('refused');
		queue.enqueue('withdrawn');
		expect(tracker.get(RECORD)).toMatchObject({ reached: 'local', awaiting: [queuedGap(2)], pursuing: true });

		queue.settle(failed('refused', 'constraint'));
		queue.settle(failed('withdrawn', 'discarded'));
		for (const id of RECORDS) {
			expect(tracker.get(id)).toMatchObject({
				reached: 'local', awaiting: [{ gap: 'write-failed', count: 1, extensionId: EXTENSION_ID }], pursuing: false
			});
		}

		offline.acknowledge('refused');
		for (const id of RECORDS) {
			expect(tracker.get(id)).toMatchObject({ reached: 'held', awaiting: [] });
		}
	});

	it('waits for the blocks of a write that left the queue before the extension was reopened, named or not', () => {
		const before = new FakeQueue();
		writes.follow(EXTENSION_ID, before.connection);
		before.enqueue('sent');
		before.enqueue('forgotten');

		const reopened = new FakeQueue();
		reopened.retained.set('sent', committed('sent'));
		writes.follow(EXTENSION_ID, reopened.connection);

		for (const id of RECORDS) {
			expect(tracker.get(id)).toMatchObject({ reached: 'local', awaiting: [{ gap: 'blocks-unheld', count: 2 }], reason: 'blocks-unnamed' });
		}
		tracker.blocksHeld('control-scope', [{ blockId: 'block-of-sent', rev: 1 }]);
		tracker.untracedHeld(tracker.untracedBlocks());
		for (const id of RECORDS) {
			expect(tracker.get(id)).toMatchObject({ reached: 'held', awaiting: [] });
		}
	});

	it('ends the record of an uninstalled extension, takes its share out of control-writes, and starts again when it is reinstalled', () => {
		const queue = new FakeQueue();
		writes.follow(EXTENSION_ID, queue.connection);
		queue.enqueue('unsent');
		tracker.awaitBlocks(CONTROL_WRITES, [{ scope: 'control-scope', blockId: 'own', rev: 1 }]);
		for (const id of RECORDS) {
			tracker.awaitBlocks(id, [{ scope: 'control-scope', blockId: 'of-the-extension', rev: 1 }]);
		}

		writes.uninstalled(EXTENSION_ID);
		// The queue may still be closing.
		queue.settle(failed('unsent', 'constraint'));

		expect(tracker.get(RECORD)).toMatchObject({
			reached: 'local', awaiting: [{ gap: 'blocks-unheld', count: 1 }, queuedGap(1)], outcome: 'abandoned', reason: 'extension-uninstalled'
		});
		expect(tracker.get(CONTROL_WRITES)).toMatchObject({ reached: 'local', awaiting: [{ gap: 'blocks-unheld', count: 1 }] });
		expect(writes.recorded()).toEqual([]);

		writes.follow(EXTENSION_ID, new FakeQueue().connection);
		expect(tracker.get(RECORD)).toMatchObject({ reached: 'held', awaiting: [] });
		expect(tracker.get(RECORD)!.outcome).toBeUndefined();
	});
});
