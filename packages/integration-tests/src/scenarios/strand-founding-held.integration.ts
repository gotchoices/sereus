/**
 * "Safe to close" for a strand just founded: the founding, read as an action, is `held` only once
 * another machine of the party stores the whole strand (docs/cadre/action-progress.md → "Founding a
 * strand").
 *
 * One party. The PHONE is its owner and founds closed strands. The ALWAYS-ON machine
 * (`hostUnclaimedStrands: true`) launches each one by itself. Every wait is on production machinery:
 * no strand dial, and no probe or push driven by the test.
 *
 * 1. With the always-on machine running, the phone founds a strand. When the action reads `held`,
 *    the always-on machine's own store must hold every block the phone had when `foundStrand`
 *    returned. The control rows are held at their commit here, which must not end the action early.
 * 2. With it stopped, the phone founds a second strand, stops, and starts again over what it kept.
 *    The action is still `local` with `blocks-unheld`. It reads `held` once the always-on machine is
 *    back, although nothing in the restarted phone's life committed or announced those blocks.
 *
 * The coverage check reads raw stores, never a database, because a read can itself bring a block in
 * (`harness/block-store-probe.ts`).
 */

import { describe, it, expect } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import {
	CadreNode,
	MemoryActionProgressStore,
	MemoryBootstrapPeerStore,
	MemoryEnrolledMachineStore,
	generateStrandMemberKey,
} from '@serfab/cadre-core';
import type { ActionProgress, CadreNodeConfig, FoundStrandResult } from '@serfab/cadre-core';
import type { IRawStorage } from '@optimystic/db-p2p';
import {
	admitMember,
	captureRawStorage,
	controlNodeConfig,
	createSignedSAppConfig,
	createTestOwnerKey,
	makeOwnOwner,
	readBlockIndex,
	readCohort,
	sameListenAddr,
	startPinningMember,
	waitUntil,
	type InviteMember,
} from '../harness/index.js';

const SCHEMA = `
table Message (
    Id text primary key,
    Body text
);
`;

const RECONCILE_MS = 2_000;
const STRAND_WATCH_MS = 1_000;
const CONVERGE_MS = 60_000;
/** Covers the launch on the always-on machine, the copying, and the growing wait between two asks. */
const HELD_MS = 120_000;

/** The blocks of `index` that `holder` lacks, or has only at an earlier revision. */
async function missingFrom(holder: IRawStorage, index: Awaited<ReturnType<typeof readBlockIndex>>): Promise<string[]> {
	const held = await readBlockIndex(holder);
	return [...index].filter(([blockId, { rev }]) => (held.get(blockId)?.rev ?? -1) < rev).map(([blockId]) => blockId);
}

/** What a record still waits for, by gap name. */
function gapNames(progress: ActionProgress | undefined): string[] {
	return (progress?.awaiting ?? []).map(({ gap }) => gap);
}

describe('A founded strand, reported as an action', () => {
	it('is held once the always-on machine stores the whole strand, also across a restart of the founder', async () => {
		const partyId = `founding-held-${Date.now()}`;
		const owner = createTestOwnerKey();
		const sApp = createSignedSAppConfig(SCHEMA, '1.0.0');
		const phoneBlocks = captureRawStorage();
		const alwaysOnBlocks = captureRawStorage();
		const phoneConfig: CadreNodeConfig = controlNodeConfig({
			partyId, privateKey: await generateKeyPair('Ed25519'), nodeClass: 'device',
			reconcileMs: RECONCILE_MS, strandWatchMs: STRAND_WATCH_MS,
			storageProvider: phoneBlocks.open,
			bootstrapPeerStore: new MemoryBootstrapPeerStore(partyId),
			enrolledMachines: new MemoryEnrolledMachineStore(partyId),
			actionProgressStore: new MemoryActionProgressStore(partyId),
		});
		const startAlwaysOn = (before?: { key: InviteMember['key']; listenAddrs: string[] }) => startPinningMember(partyId, owner.publicKey, {
			...before, storageProvider: alwaysOnBlocks.open, hostUnclaimedStrands: true,
			reconcileMs: RECONCILE_MS, strandWatchMs: STRAND_WATCH_MS,
		});
		const found = async (node: CadreNode, strandId: string): Promise<FoundStrandResult> => node.foundStrand({
			strandId, type: 'c', memberPrivateKey: await generateStrandMemberKey(), sAppConfig: sApp,
		});

		let phone = new CadreNode(phoneConfig);
		let alwaysOn: InviteMember | undefined;
		try {
			await phone.start();
			await makeOwnOwner(phone, undefined, owner);
			alwaysOn = await startAlwaysOn();
			await admitMember(phone, alwaysOn, CONVERGE_MS);

			// ── 1. Founded with the always-on machine running ──
			const together = `strand-founded-together-${Date.now()}`;
			const first = await found(phone, together);
			const asFounded = await readBlockIndex(phoneBlocks.forStrand(together));
			expect(first.actionId).toBe(`strand-founding:${together}`);
			await phone.whenActionReaches(first.actionId!, 'held', { budgetMs: HELD_MS });
			expect(asFounded.size, 'the phone stores the strand it founded').toBeGreaterThan(0);
			expect(await missingFrom(alwaysOnBlocks.forStrand(together), asFounded),
				'founded blocks the always-on machine lacks when the action reads held').toEqual([]);
			expect(phone.actionProgress(first.actionId!)?.outcome).toBe('finished');

			// ── 2. Founded with it stopped ──
			const listenAddrs = [sameListenAddr(alwaysOn.node)];
			await alwaysOn.node.stop();
			// A write that still counts the stopped machine in its cohort waits for it.
			await waitUntil(async () => !(await readCohort(phone.getControlNode()!, 'phone')).includes(alwaysOn!.peerId), {
				timeoutMs: CONVERGE_MS, intervalMs: 250, description: "the stopped machine leaves the phone's control cohort",
			});
			const alone = `strand-founded-alone-${Date.now()}`;
			const { actionId } = await found(phone, alone);
			expect(phone.actionProgress(actionId!)?.reached).toBe('local');

			await phone.stop();
			phone = new CadreNode(phoneConfig);
			await phone.start();
			await phone.useOwnerSigner(owner.signer);
			const resumed = await found(phone, alone);
			expect(resumed.actionId, 'the same founding, called again').toBe(actionId);
			const waiting = phone.actionProgress(actionId!);
			expect(waiting?.reached).toBe('local');
			expect(waiting?.outcome).toBeUndefined();
			expect(gapNames(waiting)).toContain('blocks-unheld');
			const foundedAlone = await readBlockIndex(phoneBlocks.forStrand(alone));

			alwaysOn = await startAlwaysOn({ key: alwaysOn.key, listenAddrs });
			await phone.whenActionReaches(actionId!, 'held', { budgetMs: HELD_MS });
			expect(await missingFrom(alwaysOnBlocks.forStrand(alone), foundedAlone),
				'founded blocks the always-on machine lacks when the action reads held').toEqual([]);
		} finally {
			await phone.stop().catch((error: unknown) => console.warn('phone teardown failed:', error));
			await alwaysOn?.node.stop().catch((error: unknown) => console.warn('always-on teardown failed:', error));
		}
	}, 420_000);
});
