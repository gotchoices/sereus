import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import type { NodeStorage } from '@optimystic/db-p2p';
import { CadreNode } from '../src/cadre-node.js';
import { ControlGenesisHoldings, type GenesisStorage } from '../src/control-genesis.js';
import { CONTROL_TABLES_ADDED_SINCE_BASELINE } from '../src/control-schema.js';
import { ed25519KeyPairFromLibp2p } from '../src/ed25519-key.js';
import { InMemoryKeyStore } from '../src/key-store.js';
import { controlStorageScope } from '../src/storage-scope.js';
import { controlNodeConfig, freshPartyId, memoryStorageProvider } from './control-db-node-helpers.js';

const COLLECTION_PREFIX = 'default/cadrecontrol/';

let node: CadreNode | undefined;

afterEach(async () => {
	await node?.stop();
	node = undefined;
});

const isLaterTable = (collectionId: string): boolean => CONTROL_TABLES_ADDED_SINCE_BASELINE.some((table) => {
	const mainId = COLLECTION_PREFIX + table.split('.')[1];
	return collectionId.toLowerCase() === mainId.toLowerCase() || collectionId.toLowerCase().startsWith(`${mainId.toLowerCase()}/`);
});

/** The collections `blocks` has a header for. A collection's header is the block of the collection's own id. */
async function storedCollections(blocks: NodeStorage['blocks']): Promise<string[]> {
	const ids: string[] = [];
	for await (const blockId of blocks.listBlockIds!()) {
		if (blockId.startsWith(COLLECTION_PREFIX) && !isLaterTable(blockId)) {
			ids.push(blockId);
		}
	}
	return ids.sort();
}

describe('the control database\'s starting blocks', () => {
	it('are every collection founding the party commits, and not held while any block of one is missing', async () => {
		const partyId = freshPartyId('control-genesis');
		const open = memoryStorageProvider();
		const keyStore = new InMemoryKeyStore();
		const start = async (): Promise<CadreNode> => {
			const started = new CadreNode(controlNodeConfig({ partyId, nodeClass: 'device', keyStore, storage: open }));
			await started.start();
			return started;
		};
		node = await start();
		await node.getControlDatabase()!.ensureOwnerKey(ed25519KeyPairFromLibp2p(await generateKeyPair('Ed25519')).publicKeyB64);
		const { blocks } = await open(controlStorageScope(partyId));
		const stored = await storedCollections(blocks);
		expect([...node.getControlDatabase()!.genesisCollectionIds()].sort()).toEqual(stored);

		// A restarted node has its schema from the store instead of from the declaration.
		await node.stop();
		node = await start();
		expect([...node.getControlDatabase()!.genesisCollectionIds()].sort()).toEqual(stored);

		expect(await new ControlGenesisHoldings(blocks, stored).holdsAll()).toBe(true);
		const usage = stored.find((id) => id.toLowerCase() === `${COLLECTION_PREFIX}formationusage`)!;
		const { latest } = (await blocks.getMetadata(usage))!;
		const header = await blocks.getMaterializedBlock(usage, latest!.actionId) as unknown as { rootId: string; headId: string };
		for (const missing of [usage, header.rootId, header.headId]) {
			const without: GenesisStorage = {
				getMetadata: async (blockId) => blockId === missing ? undefined : await blocks.getMetadata(blockId),
				getMaterializedBlock: (blockId, actionId) => blocks.getMaterializedBlock(blockId, actionId)
			};
			expect(await new ControlGenesisHoldings(without, stored).holdsAll(), missing).toBe(false);
		}
	});
});
