/**
 * "The new machine has received the network's settings", kept by the machine that added it: the
 * action of a machine added by a setup code is `held` once that machine holds the control database,
 * whichever machine gave it the blocks (docs/cadre/action-progress.md → "Adding a machine").
 *
 * One party. A is its owner and adds B, then C. Both are switched off when they are added, and A is
 * given no address for them, so nothing happens until the new machine applies its setup code and
 * connects.
 *
 * 1. B applies its setup code with A running. A's push reaches it, and the action finishes.
 * 2. A stops before C applies its own, and B's push reaches C. A restarts with its own push switched
 *    off, so the only way it can learn that C holds the control database is to ask C.
 */

import { describe, it, expect } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import type { PrivateKey } from '@libp2p/interface';
import {
	CadreNode,
	MemoryActionProgressStore,
	MemoryBootstrapPeerStore,
	MemoryEnrolledMachineStore,
} from '@serfab/cadre-core';
import type { CadreNodeConfig, ControlNetworkSeed } from '@serfab/cadre-core';
import {
	awaitBlockCoverage,
	captureRawStorage,
	compareBlockCoverage,
	controlNodeConfig,
	createTestOwnerKey,
	makeOwnOwner,
	readDurableBlockIds,
	sameListenAddr,
	startPinningMember,
	waitUntil,
	type InviteMember,
	type RawStorageCapture,
} from '../harness/index.js';

const RECONCILE_MS = 2_000;
const CONVERGE_MS = 60_000;

/** A machine that is switched off: its identity and its disk. */
interface NewMachine { key: PrivateKey; peerId: string; blocks: RawStorageCapture }

async function newMachine(): Promise<NewMachine> {
	const key = await generateKeyPair('Ed25519');
	return { key, peerId: peerIdFromPrivateKey(key).toString(), blocks: captureRawStorage() };
}

describe('A machine added by a setup code, followed as an action', () => {
	it('is held once the new machine holds the control database, also when another machine gave it the blocks', async () => {
		const partyId = `machine-action-${Date.now()}`;
		const owner = createTestOwnerKey();
		const adderBlocks = captureRawStorage();
		const adderConfig: CadreNodeConfig = controlNodeConfig({
			partyId, privateKey: await generateKeyPair('Ed25519'), nodeClass: 'device', strandFilter: 'none',
			reconcileMs: RECONCILE_MS,
			storageProvider: adderBlocks.open,
			bootstrapPeerStore: new MemoryBootstrapPeerStore(partyId),
			enrolledMachines: new MemoryEnrolledMachineStore(partyId),
			actionProgressStore: new MemoryActionProgressStore(partyId),
		});
		const B = await newMachine();
		const C = await newMachine();

		let adder = new CadreNode(adderConfig);
		const running: InviteMember[] = [];
		const applySeed = async ({ key, blocks }: NewMachine, seed: ControlNetworkSeed): Promise<void> => {
			const machine = await startPinningMember(partyId, owner.publicKey, { key, storageProvider: blocks.open, reconcileMs: RECONCILE_MS });
			running.push(machine);
			expect(await machine.node.applySeed(seed)).toMatchObject({ success: true });
		};
		/** A setup code names a machine to dial only once that machine has written its own address row. */
		const seedsName = async (dialed: string): Promise<void> => await waitUntil(async () =>
			(await adder.createSeed()).peers.some(({ peerId, preferred, multiaddrs }) => peerId === dialed && preferred && multiaddrs.length > 0), {
			timeoutMs: CONVERGE_MS, intervalMs: 250, description: `a setup code names ${dialed} with an address`,
		});
		const neverConnected = ({ peerId }: NewMachine) => ({ reached: 'local', awaiting: [{ gap: 'never-connected', peerId }], pursuing: false });
		try {
			await adder.start();
			await makeOwnOwner(adder, undefined, owner);
			const founded = new Set(await readDurableBlockIds(adderBlocks.control()));
			const missingFrom = async ({ blocks }: NewMachine) =>
				(await compareBlockCoverage(adderBlocks.control(), blocks.control(), { include: (blockId) => founded.has(blockId) })).absent;

			// ── 1. Applied while the machine that added it is running ──
			await seedsName(adder.peerId!.toString());
			const addedB = await adder.addDrone({ dronePeerId: B.peerId, droneMultiaddrs: [] });
			expect(adder.actionProgress(addedB.actionId)).toMatchObject(neverConnected(B));
			await applySeed(B, addedB.seed);
			expect(await adder.whenActionReaches(addedB.actionId, 'held', { budgetMs: CONVERGE_MS })).toMatchObject({ outcome: 'finished', awaiting: [] });
			expect(await missingFrom(B), "founding blocks missing from B's own disk").toEqual([]);

			// ── 2. Applied while it is stopped ──
			// The machine that added C will be off, so C's setup code has to name B.
			await seedsName(B.peerId);
			const addedC = await adder.addDrone({ dronePeerId: C.peerId, droneMultiaddrs: [] });
			await awaitBlockCoverage(adderBlocks.control(), B.blocks.control(), {
				timeoutMs: CONVERGE_MS, description: "B holds C's row before the machine that added C stops",
			});
			const listenAddrs = [sameListenAddr(adder)];
			await adder.stop();
			await applySeed(C, addedC.seed);
			await awaitBlockCoverage(B.blocks.control(), C.blocks.control(), {
				timeoutMs: CONVERGE_MS, description: 'B gives C the control database',
			});

			adder = new CadreNode({ ...adderConfig, network: { ...adderConfig.network, listenAddrs }, controlBackfill: { enabled: false } });
			await adder.start();
			expect(adder.actionProgress(addedC.actionId), 'the stored record').toMatchObject({ reached: 'local' });
			expect(adder.actionProgress(addedC.actionId)?.outcome).toBeUndefined();
			// The owner key is what this machine trusts the others by, and an app wires it at every start.
			await adder.useOwnerSigner(owner.signer);
			expect(await adder.whenActionReaches(addedC.actionId, 'held', { budgetMs: CONVERGE_MS })).toMatchObject({ outcome: 'finished' });
			expect(await missingFrom(C), "founding blocks missing from C's own disk").toEqual([]);
		} finally {
			await adder.stop().catch((error: unknown) => console.warn('teardown of the adding machine failed:', error));
			for (const { node } of running) {
				await node.stop().catch((error: unknown) => console.warn('teardown of an added machine failed:', error));
			}
		}
	}, 360_000);
});
