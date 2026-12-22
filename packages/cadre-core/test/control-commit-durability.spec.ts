import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import type { ActionProgressTracker } from '../src/action-progress.js';
import { CadreNode } from '../src/cadre-node.js';
import type { ControlCommitDurability } from '../src/control-commit-durability.js';
import { buildAuthorizationMessage, generateStampId } from '../src/control-database.js';
import { signAs } from './control-constraint-helpers.js';
import { memoryStorageProvider } from './control-db-node-helpers.js';
import { startSelfOwnerNode, type SelfOwnerNode } from './self-owner-node-helpers.js';

/** docs/cadre/action-progress.md → "Settings writes". */

const VALIDATION_KEY = 'CadreControl.ValidationKey';

const started: CadreNode[] = [];

afterEach(async () => {
	for (const node of started.splice(0).reverse()) {
		await node.stop();
	}
});

/** One owner-signed control row, written for the action `actionId`. */
async function writeFor(owner: SelfOwnerNode, actionId: string): Promise<void> {
	const { publicKeyB64, privateKeyB64 } = owner.ownerKey;
	const key = `key-for-${actionId}`;
	const stampId = generateStampId(owner.node.peerId!.toString());
	const message = buildAuthorizationMessage(VALIDATION_KEY, 'add', owner.node.partyId, [key, stampId]);
	await owner.node.getControlDatabase()!.execWrite(
		`insert into ${VALIDATION_KEY} (Key, StampId) with context OwnerKey = ?, Signature = ? values (?, ?)`,
		[publicKeyB64, signAs({ publicKey: publicKeyB64, privateKey: privateKeyB64 }, message), key, stampId], 'test-write', { actionIds: [actionId] });
}

/** Nothing public begins an action of this kind, so the spec begins one where the node's own code would. */
function beginAction(node: CadreNode, subject: string): string {
	const { actionTracker } = node as unknown as { actionTracker: ActionProgressTracker };
	return actionTracker.begin('strand-founding', subject, 'held').id;
}

describe('control commits', () => {
	it('counts a write toward its action and control-writes, from a cadre of one to a second machine holding it', async () => {
		const owner = await startSelfOwnerNode('control-commit-durability-', {
			enrollOwner: false,
			// Without storage of its own a node does not run its catch-up push, and a second machine fills far more slowly.
			storage: { open: memoryStorageProvider() }
		});
		const { node } = owner;
		started.push(node);
		// As an app founds a party, which the helper's own enrollment does not: it creates the empty collections.
		await node.getControlDatabase()!.ensureOwnerKey(owner.ownerKey.publicKeyB64);
		const commits: ControlCommitDurability[] = [];
		node.on('control:commit-durability', (commit) => commits.push(commit));

		const alone = beginAction(node, 'written-alone');
		await writeFor(owner, alone);
		expect(commits.at(-1)).toMatchObject({ tables: ['cadrecontrol.ValidationKey'], heldElsewhere: false, awaitedMachines: [] });
		const nobody = { reached: 'local', awaiting: [{ gap: 'no-other-machine' }], pursuing: false };
		await expect.poll(() => node.actionProgress(alone)).toMatchObject(nobody);
		expect(node.actionProgress('control-writes')).toMatchObject(nobody);
		// The row's own blocks, against every collection founding the party created besides.
		const awaitedBlocks = (id: string): number =>
			(node as unknown as { actionTracker: { store: { get(id: string): { awaitedBlocks: unknown[] } } } })
				.actionTracker.store.get(id).awaitedBlocks.length;
		expect(awaitedBlocks('control-writes')).toBeGreaterThan(awaitedBlocks(alone) + 30);

		const second = new CadreNode({
			controlNetwork: { partyId: node.partyId, bootstrapNodes: [] },
			privateKey: await generateKeyPair('Ed25519'),
			nodeClass: 'server'
		});
		await second.start();
		started.push(second);
		await node.authorizePeer(second.peerId!.toString());
		await expect.poll(() => node.actionProgress(alone)).toMatchObject({
			reached: 'local', awaiting: [{ gap: 'blocks-unheld' }], pursuing: true
		});

		await second.getControlNode()!.dial(node.getControlNode()!.getMultiaddrs()[0]!);
		await node.whenActionReaches(alone, 'held', { budgetMs: 60_000 });
		await node.whenActionReaches('control-writes', 'held', { budgetMs: 60_000 });

		const together = beginAction(node, 'written-together');
		await writeFor(owner, together);
		expect(commits.at(-1)).toMatchObject({ heldElsewhere: true, awaitedMachines: [] });
		expect(node.actionProgress(together)).toMatchObject({ reached: 'held', outcome: 'finished', awaiting: [] });
		expect(node.actionProgress('control-writes')).toMatchObject({ reached: 'held', awaiting: [] });
	}, 150_000);
});
