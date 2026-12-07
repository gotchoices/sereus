/**
 * An invitation reported answerable by a cadre-host node the phone claimed moments before: at that
 * moment the node must hold every control block the phone holds, because the phone may go
 * (gotchoices/sereus#79).
 *
 * A claimed node gets the phone's existing control blocks, the empty collections genesis
 * committed among them, from the phone's under-replication drain: pushed in genesis order, in the
 * background, and stopped when the phone stops. Readiness does not wait for it. A collection the
 * node has neither read nor received by then is unwritable on the node until the phone returns;
 * when it is `FormationUsage`, every redemption is refused `conflict` (`Control write abandoned
 * [formation-usage] … is unavailable (named-by-log)`), as seen against a cadre-host 2.1.0 node on
 * a VPS, where the missing block was `FormationUsage`'s root leaf. On loopback the drain gets
 * past `FormationUsage` before the probe answers, so the joiner here still forms; the invariant
 * this file holds is the one that keeps it from depending on that race.
 *
 * The node's control blocks arrive from the phone's drain in genesis order, around 105 of them,
 * `FormationUsage`'s about the 70th; the drain runs in passes (by default a 5 s debounce after a
 * connection, at most 64 blocks a pass, at least 15 s between passes), so whether they are on the
 * node when the probe answers is a race. Over a VPS link it was lost in 4 of 54 runs.
 *
 * ── Flow, per round (`ROUNDS`, default 3) ──
 *
 * 1. cadre-host starts a node waiting to be claimed (real cadre-host, real cadre-cli child).
 * 2. A phone (genesis owner, reachable only through a relay) founds a closed strand, as an app's
 *    prepared spare, then claims the node from its code.
 * 3. At once it publishes a bound invitation naming the node and polls `readInvitationReadiness`
 *    until answerable; its control block store is read at that moment, and the phone stops.
 * 4. A joiner redeems (retrying a retryable refusal for 60 s); its outcome is logged.
 * 5. The node is stopped (the supervisor paused so it is not respawned over its store) and its
 *    control block store read from disk: every block the phone held must be there, at the
 *    phone's revision or later.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { fileNodeStorage } from '@optimystic/db-p2p-storage-fs';
import {
	CadreNode,
	FormationRejectedError,
	FormationUnreachableError,
	MemoryBootstrapPeerStore,
	controlStorageScope,
	decodeNodeClaimPayload,
	generateStrandMemberKey,
} from '@serfab/cadre-core';
import type { ClaimDetails, HostedNodeView } from '@serfab/cadre-host';
import {
	captureRawStorage,
	controlNodeConfig,
	createSignedSAppConfig,
	createTestCadreHost,
	makeOwnOwner,
	readBlockIndex,
	sleep,
	startDedicatedRelay,
	waitUntil,
	type DedicatedRelay,
	type TestCadreHost,
} from '../harness/index.js';

const SCHEMA = `
table Message (
    Id text primary key,
    Body text
);
`;
const SAPP_ID = 'sapp-answerable-right-after-claim';
const YEAR_MS = 365 * 24 * 3600_000;
const STARTUP_MS = 90_000;
const READY_MS = 180_000;
const FORMATION_PATIENCE_MS = 60_000;
const FORMATION_RETRY_MS = 3_000;
const ROUNDS = Number(process.env.ROUNDS ?? 3);
const PORT_RANGE = { start: 20400, end: 20599 };

function since(t0: number): string {
	return `${((Date.now() - t0) / 1000).toFixed(1)} s`;
}

type BlockStore = ReturnType<ReturnType<typeof captureRawStorage>['control']>;

/** The collection a block belongs to, from its insert, for naming what the node lacks. */
async function collectionOf(storage: BlockStore, blockId: string, actionId: string): Promise<string> {
	const transform = await storage.getTransaction(blockId, actionId) as { insert?: { header?: { type?: string; collectionId?: string } } } | undefined;
	const header = transform?.insert?.header;
	return `${header?.collectionId?.replace('default/cadrecontrol/', '') ?? blockId}(${header?.type ?? '?'})`;
}

describe('an invitation answerable right after the node was claimed', () => {
	let host: TestCadreHost;
	let relay: DedicatedRelay;
	beforeAll(async () => {
		host = await createTestCadreHost({ portRange: PORT_RANGE });
		relay = await startDedicatedRelay();
	}, STARTUP_MS);
	afterAll(async () => {
		await relay?.stop().catch(() => {});
		for (const left of host?.hostedNodes.list() ?? []) await host.hostedNodes.remove(left.id).catch(() => {});
		await host?.stop().catch(() => {});
	}, STARTUP_MS);

	// Opt-in (`ANSWERABLE_AFTER_CLAIM=1`) until #79 is fixed: on 2.1.0 the drain usually wins the
	// race on loopback, so a round finds the node lacking a run of the phone's trailing genesis
	// collections (`CadreInviteUsage`, `OwnerGrant`, `OwnerGrantUsage` and their trees) only now and
	// then (1 round in 3 to 9). Fixed, every round must find nothing lacking.
	it.runIf(process.env.ANSWERABLE_AFTER_CLAIM === '1')('the claimed node holds every control block the phone holds when the invitation is answerable', async () => {
		const gaps: string[] = [];
		for (let round = 1; round <= ROUNDS; round++) {
			const log = (line: string) => console.log(`[answerable-after-claim ${round}] ${line}`);
			const nodes: CadreNode[] = [];
			let nodeId: string | undefined;
			try {
				// ── 1. A node waiting to be claimed ──
				const created = await host.request({ method: 'POST', path: '/api/hosted-nodes' });
				nodeId = (created.body as { data: { node: HostedNodeView } }).data.node.id;
				let claim: ClaimDetails | undefined;
				await waitUntil(async () => {
					const res = await host.request({ method: 'GET', path: `/api/hosted-nodes/${nodeId}/claim` });
					if (res.status !== 200) return false;
					claim = (res.body as { data: ClaimDetails }).data;
					return true;
				}, { timeoutMs: STARTUP_MS, intervalMs: 500, description: 'claim details' });
				const payload = decodeNodeClaimPayload(claim!.payload);

				// ── 2. The phone founds its spare strand, then claims the node ──
				const partyId = `answerable-after-claim-${Date.now()}-${round}`;
				const phoneStorage = captureRawStorage();
				const phone = new CadreNode(controlNodeConfig({
					partyId, privateKey: await generateKeyPair('Ed25519'), nodeClass: 'device', storageProvider: phoneStorage.open,
					listenAddrs: [], relayAddrs: [relay.dialAddr], bootstrapPeerStore: new MemoryBootstrapPeerStore(partyId),
				}));
				nodes.push(phone);
				await phone.start();
				await waitUntil(() => phone.getMultiaddrs().length > 0, { timeoutMs: STARTUP_MS, intervalMs: 250, description: 'the phone holds a relay reservation' });
				await makeOwnOwner(phone);
				await phone.registerSelf();
				const strandId = `strand-answerable-after-claim-${Date.now()}-${round}`;
				const founded = await phone.foundStrand({
					strandId, type: 'c', memberPrivateKey: await generateStrandMemberKey(), sAppConfig: createSignedSAppConfig(SCHEMA, '0.1.0'),
				});
				await phone.claimNode(payload);

				// ── 3. Invite at once; poll readiness ──
				const tInvite = Date.now();
				const invitation = await phone.createOpenInvitation(SAPP_ID, YEAR_MS);
				await phone.publishFormationInvite(invitation.token, SAPP_ID, { strandId, expiresAtMs: Date.now() + YEAR_MS, totalUses: 1 });
				const named = { ...invitation, bootstrap: payload.multiaddrs };
				const encoded = phone.encodeInvitation(named);
				await founded.instance.database!.getDatabase().exec("insert into App.Message (Id, Body) values ('m0', 'hello')");
				await waitUntil(async () => (await phone.readInvitationReadiness(named)).answerable,
					{ timeoutMs: READY_MS, intervalMs: 250, description: 'the invitation answerable' });
				const phoneBlocks = await readBlockIndex(phoneStorage.control());
				await phone.stop();
				log(`answerable after ${since(tInvite)}; the phone holds ${phoneBlocks.size} control blocks and is off`);

				// ── 4. The joiner ──
				const joinerParty = `answerable-after-claim-joiner-${Date.now()}-${round}`;
				const joiner = new CadreNode(controlNodeConfig({ partyId: joinerParty, privateKey: await generateKeyPair('Ed25519'), nodeClass: 'device' }));
				nodes.push(joiner);
				await joiner.start();
				await makeOwnOwner(joiner);
				const tForm = Date.now();
				const refusals: string[] = [];
				let formed = false;
				while (!formed) {
					try {
						await joiner.formStrand(joiner.decodeInvitation(encoded), { partyId: joinerParty, purpose: 'answerable after claim' });
						formed = true;
					} catch (err) {
						const retryable = (err instanceof FormationRejectedError || err instanceof FormationUnreachableError) && err.retryable;
						refusals.push(err instanceof FormationRejectedError ? err.code : (err as Error).name);
						if (!retryable || Date.now() - tForm + FORMATION_RETRY_MS > FORMATION_PATIENCE_MS) break;
						await sleep(FORMATION_RETRY_MS);
					}
				}
				const handle = host.orchestrator.getNode(nodeId)!;
				const nodeLog = join(handle.workdir, 'node.log');
				const abandoned = existsSync(nodeLog) ? readFileSync(nodeLog, 'utf8').split('\n').filter((line) => line.includes('Control write abandoned')) : [];
				log(`joiner ${formed ? 'formed' : 'NOT formed'} after ${since(tForm)}; refusals: ${refusals.join(', ') || 'none'}; node 'Control write abandoned': ${abandoned.length}`);

				// ── 5. What the node holds ──
				host.hostedNodeSupervisor.stop();
				try {
					await host.orchestrator.stopContainer(handle.dockerId);
					const nodeStore = fileNodeStorage(join(handle.workdir, 'storage', controlStorageScope(partyId)));
					try {
						const nodeBlocks = await readBlockIndex(nodeStore.blocks);
						const lacking: string[] = [];
						for (const [blockId, rev] of phoneBlocks) {
							if ((nodeBlocks.get(blockId)?.rev ?? 0) >= rev.rev) continue;
							lacking.push(await collectionOf(phoneStorage.control(), blockId, rev.actionId));
						}
						log(`the node lacks ${lacking.length} of the phone's control blocks${lacking.length ? `: ${lacking.join(', ')}` : ''}`);
						if (lacking.length) gaps.push(`round ${round}: ${lacking.join(', ')}`);
					} finally {
						await nodeStore.close?.();
					}
				} finally {
					host.hostedNodeSupervisor.start();
				}
			} finally {
				for (const node of nodes.reverse()) await node.stop().catch(() => {});
				if (nodeId) await host.hostedNodes.remove(nodeId).catch(() => {});
			}
		}
		expect(gaps).toEqual([]);
	}, ROUNDS * 6 * 60_000);
});
