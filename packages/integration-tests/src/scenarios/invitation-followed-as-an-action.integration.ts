/**
 * "Ready to hand out", kept by the inviter: a published invitation's action is `answerable` once the
 * always-on machine it names says it could answer the guest, and that survives a restart in both
 * directions (docs/cadre/action-progress.md → "Invitations").
 *
 * One party. The PHONE is its owner and publishes. The ALWAYS-ON machine
 * (`hostUnclaimedStrands: true`) launches the phone's strand by itself. The test never asks a machine
 * whether it could answer, and never dials: the phone does both.
 *
 * 1. With the always-on machine running, the phone founds a closed strand with an invitation. Its
 *    action finishes at `answerable`. The phone restarts, and the record reads the same at once.
 * 2. With it stopped, the phone publishes a second invitation and restarts. The action is still
 *    unfinished, and reaches `answerable` once the always-on machine is back.
 */

import { describe, it, expect } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import {
	CadreNode,
	MemoryActionProgressStore,
	MemoryBootstrapPeerStore,
	MemoryEnrolledMachineStore,
	generateStrandMemberKey,
	invitationActionId,
} from '@serfab/cadre-core';
import type { CadreNodeConfig, OpenInvitation } from '@serfab/cadre-core';
import {
	admitMember,
	captureRawStorage,
	controlNodeConfig,
	createSignedSAppConfig,
	createTestOwnerKey,
	makeOwnOwner,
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
const ANSWERABLE_MS = 120_000;
const DAY_MS = 24 * 60 * 60 * 1_000;

describe('A published invitation, followed as an action', () => {
	it('is answerable once the always-on machine says so, also across a restart of the inviter', async () => {
		const partyId = `invitation-action-${Date.now()}`;
		const owner = createTestOwnerKey();
		const sApp = createSignedSAppConfig(SCHEMA, '1.0.0');
		const alwaysOnBlocks = captureRawStorage();
		const phoneConfig: CadreNodeConfig = controlNodeConfig({
			partyId, privateKey: await generateKeyPair('Ed25519'), nodeClass: 'device',
			reconcileMs: RECONCILE_MS, strandWatchMs: STRAND_WATCH_MS,
			storageProvider: captureRawStorage().open,
			bootstrapPeerStore: new MemoryBootstrapPeerStore(partyId),
			enrolledMachines: new MemoryEnrolledMachineStore(partyId),
			actionProgressStore: new MemoryActionProgressStore(partyId),
		});
		const startAlwaysOn = (before?: { key: InviteMember['key']; listenAddrs: string[] }) => startPinningMember(partyId, owner.publicKey, {
			...before, storageProvider: alwaysOnBlocks.open, hostUnclaimedStrands: true,
			reconcileMs: RECONCILE_MS, strandWatchMs: STRAND_WATCH_MS,
		});

		let phone = new CadreNode(phoneConfig);
		let alwaysOn: InviteMember | undefined;
		/** Naming the always-on machine alone, as an app's own list does. */
		const mint = async (bootstrap: string[]): Promise<OpenInvitation> => {
			const invitation = { ...await phone.createOpenInvitation(sApp.id, DAY_MS), bootstrap };
			phone.setInvitationBootstrap(invitation);
			return invitation;
		};
		const restartPhone = async (): Promise<void> => {
			await phone.stop();
			phone = new CadreNode(phoneConfig);
			await phone.start();
			// The owner key is what this phone trusts its other machine by, and an app wires it at every start.
			await phone.useOwnerSigner(owner.signer);
		};
		try {
			await phone.start();
			await makeOwnOwner(phone, undefined, owner);
			alwaysOn = await startAlwaysOn();
			await admitMember(phone, alwaysOn, CONVERGE_MS);

			// ── 1. Published with the always-on machine running ──
			const strandId = `strand-invited-${Date.now()}`;
			const alwaysOnAddrs = alwaysOn.node.getMultiaddrs().map(String);
			const first = await mint(alwaysOnAddrs);
			await phone.foundStrand({
				strandId, type: 'c', memberPrivateKey: await generateStrandMemberKey(), sAppConfig: sApp,
				formationInvite: { token: first.token, expiresAtMs: first.expiration.getTime() },
			});
			const finished = await phone.whenActionReaches(invitationActionId(first), 'answerable', { budgetMs: ANSWERABLE_MS });
			expect(finished).toMatchObject({ outcome: 'finished', awaiting: [] });
			const answers = await alwaysOn.node.readInvitationReadiness(first);
			expect(answers.machines.find(({ self }) => self)?.outcome, 'the always-on machine, asked about itself').toBe('answerable');
			await restartPhone();
			expect(phone.actionProgress(finished.id), 'read from the store, with nothing asked').toEqual(finished);

			// ── 2. Published with it stopped ──
			const listenAddrs = [sameListenAddr(alwaysOn.node)];
			await alwaysOn.node.stop();
			// A write that still counts the stopped machine in its cohort waits for it.
			await waitUntil(async () => !(await readCohort(phone.getControlNode()!, 'phone')).includes(alwaysOn!.peerId), {
				timeoutMs: CONVERGE_MS, intervalMs: 250, description: "the stopped machine leaves the phone's control cohort",
			});
			const second = await mint(alwaysOnAddrs);
			const id = await phone.publishFormationInvite(second.token, sApp.id, { strandId, expiresAtMs: second.expiration.getTime() });
			expect(id).toBe(invitationActionId(second));
			await restartPhone();
			const stoppedMachine = { gap: 'machine-unreachable', peerId: alwaysOn.peerId };
			await waitUntil(() => {
				const { awaiting, pursuing } = phone.actionProgress(id)!;
				return pursuing && awaiting.some(({ gap }) => gap === stoppedMachine.gap);
			}, { timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'the restarted phone asks the stopped machine by itself' });
			const waiting = phone.actionProgress(id);
			expect(waiting).toMatchObject({ reached: 'local', awaiting: expect.arrayContaining([stoppedMachine]) });
			expect(waiting?.outcome).toBeUndefined();

			alwaysOn = await startAlwaysOn({ key: alwaysOn.key, listenAddrs });
			expect(await phone.whenActionReaches(id, 'answerable', { budgetMs: ANSWERABLE_MS })).toMatchObject({ outcome: 'finished' });
		} finally {
			await phone.stop().catch((error: unknown) => console.warn('phone teardown failed:', error));
			await alwaysOn?.node.stop().catch((error: unknown) => console.warn('always-on teardown failed:', error));
		}
	}, 420_000);
});
