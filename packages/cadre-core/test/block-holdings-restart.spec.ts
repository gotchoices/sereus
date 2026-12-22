import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import type { PrivateKey } from '@libp2p/interface';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { MemoryActionProgressStore, type StoredAction } from '../src/action-progress-store.js';
import { CadreNode } from '../src/cadre-node.js';
import { ed25519KeyPairFromLibp2p } from '../src/ed25519-key.js';
import type { CadreNodeConfig } from '../src/types.js';
import { memoryStorageProvider } from './control-db-node-helpers.js';

/** docs/cadre/action-progress.md → "Checking with the other machines". */

const CONTROL_WRITES = 'control-writes';
const running = new Set<CadreNode>();

afterEach(async () => {
	await Promise.all([...running].map(stop));
});

async function start(config: Omit<CadreNodeConfig, 'controlNetwork'>, partyId: string): Promise<CadreNode> {
	const node = new CadreNode({ controlNetwork: { partyId, bootstrapNodes: [] }, ...config });
	running.add(node);
	await node.start();
	return node;
}

async function stop(node: CadreNode): Promise<void> {
	running.delete(node);
	await node.stop();
}

/** `from` is the machine that has just started: the other may still hold a dying connection to it, which its dial would reuse. */
async function connect(from: CadreNode, to: CadreNode): Promise<void> {
	await from.getControlNode()!.dial(to.getControlNode()!.getMultiaddrs()[0]!);
}

describe('a restarted node', () => {
	it('learns from the other machine that it holds a block announced to nobody, and one that no commit named', async () => {
		const partyId = `holdings-restart-${Math.random().toString(36).slice(2)}`;
		const key = (): Promise<PrivateKey> => generateKeyPair('Ed25519');
		const owner = ed25519KeyPairFromLibp2p(await key());
		const machine = async (): Promise<Omit<CadreNodeConfig, 'controlNetwork'>> => ({
			privateKey: await key(),
			nodeClass: 'server',
			storage: { open: memoryStorageProvider() },
			trustedOwners: { pinnedKeys: [owner.publicKeyB64] }
		});
		const [writer, holder] = await Promise.all([machine(), machine()]);

		const records = new MemoryActionProgressStore(partyId);
		let a = await start({ ...writer, actionProgress: { store: records } }, partyId);
		await a.getControlDatabase()!.ensureOwnerKey(owner.publicKeyB64);
		await a.initializeSeedBootstrap(owner.privateKeyB64);
		let b = await start(holder, partyId);
		await a.authorizePeer(b.peerId!.toString());
		await connect(b, a);
		await a.whenActionReaches(CONTROL_WRITES, 'held', { budgetMs: 60_000 });

		// Written while the other machine is off. The record as it stands is what a device that stops here keeps.
		await stop(b);
		await a.authorizePeer(peerIdFromPrivateKey(await key()).toString());
		await expect.poll(() => a.actionProgress(CONTROL_WRITES)?.reached).toBe('local');
		const kept: StoredAction = records.get(CONTROL_WRITES)!;
		expect(kept.awaitedBlocks.length).toBeGreaterThan(0);

		b = await start(holder, partyId);
		await connect(b, a);
		await a.whenActionReaches(CONTROL_WRITES, 'held', { budgetMs: 60_000 });

		await stop(a);
		const stale = new MemoryActionProgressStore(partyId);
		// One commit named no block, so only asking about the whole control database settles it.
		await stale.put({ ...kept, untracedBlocks: 1, progress: { ...kept.progress, reason: 'blocks-unnamed' } });
		a = await start({ ...writer, actionProgress: { store: stale } }, partyId);
		expect(a.actionProgress(CONTROL_WRITES)).toMatchObject({ reached: 'local', pursuing: true });
		await connect(a, b);
		await a.whenActionReaches(CONTROL_WRITES, 'held', { budgetMs: 60_000 });
	}, 240_000);
});
