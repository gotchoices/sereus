/**
 * E2E: cadre-client's joining over a real network (docs/design/cadre-client-formation.md → "Tests").
 * Every step goes through `CadreClient` over cadre-core's `EdgeNode`, as an app on a phone does.
 *
 * Each arm has its own devices:
 * - **A**, the owner app: founds the cadre and listens on a loopback WebSocket address, so a
 *   credential it mints names an address a redeemer can dial (a phone would name its cadrons).
 * - **B**, a fresh install that has never started, as on first launch, binding no address.
 *
 * Arms: an owner grant handed over directly; a join request answered with a grant; a grant left
 * in the Sereus folder under a password; a cadre invitation for a server; a grant redeemed at that
 * server (a cadron) while A is closed; an app that founded a cadre with a strand, refused with an
 * invitation and then brought in with a grant, its strand moved and its old cadre dissolved; a join
 * that waits because A is gone, then is cancelled; an expired grant, refused before anything stops.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { createMemoryAccess, createMemoryFolder, type SharedFolder } from '@serfab/cadre-client/shared-folder';
import { createClientSharedFolder, type CadreClient } from '@serfab/cadre-client/sereus';
import { randomUUID } from 'node:crypto';
import { createSignedSAppConfig, createTestEdgeDevice, waitUntil, type TestEdgeDevice } from '../harness/index.js';

/** A founding start, or a join's redemption and first control sync, over loopback. */
const STARTUP_MS = 60_000;
/** A row replicating over an open connection. */
const OP_MS = 30_000;
/** The one-table app schema the strand arm founds its strand with. */
const SIMPLE_SCHEMA = 'table Data (Key text primary key, Val text);';

describe('cadre-client joins over a real network', () => {
	const devices: TestEdgeDevice[] = [];
	const device = (name: string, opts?: { listen?: boolean }) => { const d = createTestEdgeDevice(name, opts); devices.push(d); return d; };
	afterAll(async () => { for (const d of devices.reverse()) await d.stop().catch(() => undefined); });

	it('a fresh install joins with an owner grant and becomes an owner', async () => {
		const a = device('A');
		const partyId = await a.found();
		const grant = await a.client.owners.createGrant();
		expect(grant.ok).toBe(true);
		if (!grant.ok) return;

		const b = device('B', { listen: false });
		const preview = await b.client.inspectCredential(grant.value.text);
		expect(preview).toMatchObject({ ok: true, value: { kind: 'owner-grant', partyId, sameParty: false } });

		const joined = await b.client.join.join(grant.value.text);
		expect(joined).toMatchObject({ ok: true, value: { partyId, asOwner: true } });
		expect(await b.client.join.membership()).toMatchObject({ ok: true, value: { membership: { state: 'joined' } } });
		await seesMachine(a.client, b);
		const owners = await a.client.owners.list();
		expect(owners.ok && owners.value.length).toBe(2);
	}, STARTUP_MS * 3);

	it('answers a join request with a grant the requesting app joins with', async () => {
		const a = device('A');
		const partyId = await a.found();
		const b = device('B', { listen: false });
		const request = await b.client.joinRequests.create({ appName: 'Notes' });
		expect(request.ok).toBe(true);
		if (!request.ok) return;

		const read = await a.client.joinRequests.read(request.value.text);
		expect(read).toMatchObject({ ok: true, value: { appName: 'Notes', peerCode: request.value.peerCode, alreadyMember: false, thisDevice: false } });
		const answer = await a.client.joinRequests.answer(request.value.text);
		expect(answer).toMatchObject({ ok: true, value: { uses: 1 } });
		if (!answer.ok) return;

		expect(await b.client.join.join(answer.value.text)).toMatchObject({ ok: true, value: { partyId, asOwner: true } });
		await seesMachine(a.client, b);
	}, STARTUP_MS * 3);

	it('joins with a grant left in the Sereus folder under a password', async () => {
		const a = device('A');
		const partyId = await a.found();
		const folder = createMemoryFolder();
		const aFolder = appFolder(a.client, 'org.example.health', folder);
		expect((await aFolder.pick()).ok).toBe(true);
		expect(await aFolder.offerJoin({ password: 'plum tree' })).toMatchObject({ ok: true, value: { partyId, locked: true } });

		const b = device('B', { listen: false });
		const bFolder = appFolder(b.client, 'org.example.notes', folder);
		expect((await bFolder.pick()).ok).toBe(true);
		const grant = await bFolder.joinGrant(partyId, 'plum tree');
		expect(grant.ok).toBe(true);
		if (!grant.ok) return;
		expect(await b.client.join.join(grant.value)).toMatchObject({ ok: true, value: { partyId, asOwner: true } });
		await seesMachine(a.client, b);

		await waitUntil(async () => { await aFolder.refresh(); return aFolder.joinOffer.get()?.usesRecorded === 1; },
			{ timeoutMs: OP_MS, description: 'A counts one app joined' });
		expect(await aFolder.cancelJoin()).toEqual({ ok: true, value: undefined });
		expect(await bFolder.joinGrant(partyId, 'plum tree')).toMatchObject({ ok: false, error: { kind: 'not-found' } });
	}, STARTUP_MS * 3);

	it('adds a server with a cadre invitation, as a machine and no owner', async () => {
		const a = device('A');
		const partyId = await a.found();
		const invite = await a.client.cadreInvites.create();
		expect(invite.ok).toBe(true);
		if (!invite.ok) return;
		const server = device('server');
		expect(await server.client.join.join(invite.value.text)).toMatchObject({ ok: true, value: { partyId, asOwner: false } });
		await seesMachine(a.client, server);
		const listed = await a.client.cadreInvites.list();
		expect(listed.ok && listed.value.find(i => i.key === invite.value.key)?.state).toBe('used');
	}, STARTUP_MS * 3);

	it('joins with a grant at the cadron while the owner device is closed', async () => {
		const a = device('A');
		const partyId = await a.found();
		const invite = await a.client.cadreInvites.create();
		if (!invite.ok) throw new Error(invite.error.message);
		const cadron = device('cadron');
		expect((await cadron.client.join.join(invite.value.text)).ok).toBe(true);
		await seesMachine(a.client, cadron);
		const grant = await a.client.owners.createGrant();
		if (!grant.ok) throw new Error(grant.error.message);
		await a.stop();

		const b = device('B', { listen: false });
		const joined = await b.client.join.join(grant.value.text);
		expect(joined).toMatchObject({ ok: true, value: { partyId, asOwner: true, answeredBy: await cadron.edge.identityPeerId() } });
		await seesMachine(cadron.client, b);
	}, STARTUP_MS * 4);

	it('brings the strand of the cadre it founded: an owner grant, then the move and the dissolve', async () => {
		const a = device('A');
		const partyId = await a.found();
		const b = device('B');
		const formerPartyId = await b.found();
		const strandId = randomUUID();
		const founded = await b.edge.node!.foundStrand({ strandId, sAppConfig: createSignedSAppConfig(SIMPLE_SCHEMA, '1.0.0'), type: 'o' });
		expect(founded.founded).toBe(true);

		const invite = await a.client.cadreInvites.create();
		if (!invite.ok) throw new Error(invite.error.message);
		expect(await b.client.join.join(invite.value.text)).toMatchObject({ ok: false, error: { kind: 'needs-owner-grant' } });

		const grant = await a.client.owners.createGrant();
		if (!grant.ok) throw new Error(grant.error.message);
		const joined = await b.client.join.join(grant.value.text);
		expect(joined).toMatchObject({ ok: true, value: { partyId, asOwner: true } });
		if (!joined.ok) return;
		if (joined.value.next.includes('finish-move')) expect((await b.client.join.finishMove()).ok).toBe(true);
		expect(await b.client.join.pendingMove()).toMatchObject({ ok: true, value: null });
		await waitUntil(() => a.edge.node!.getDiscoveredStrands().has(strandId) || !!a.edge.node!.getStrand(strandId),
			{ timeoutMs: OP_MS, description: 'A learns the strand B brought' });
		expect(await b.client.join.dissolveFormer()).toMatchObject({ ok: true });
		expect(await b.client.join.membership()).toMatchObject({ ok: true, value: { membership: { state: 'joined' } } });
		expect(formerPartyId).not.toBe(partyId);
	}, STARTUP_MS * 4);

	it('waits while no machine of the cadre answers, and cancels back to where it was', async () => {
		const a = device('A');
		await a.found();
		const grant = await a.client.owners.createGrant();
		if (!grant.ok) throw new Error(grant.error.message);
		await a.stop();

		const b = device('B', { listen: false });
		const cancel = new AbortController();
		const joining = b.client.join.join(grant.value.text, { signal: cancel.signal });
		await waitUntil(() => b.client.join.progress.get().state === 'waiting', { timeoutMs: STARTUP_MS, description: 'B waits for a machine' });
		expect(b.client.join.progress.get()).toMatchObject({ state: 'waiting', reason: 'no-member-answered' });
		cancel.abort();
		expect(await joining).toMatchObject({ ok: false, error: { kind: 'join-cancelled' } });
	}, STARTUP_MS * 3);

	it('refuses an expired grant before anything stops', async () => {
		const a = device('A');
		await a.found();
		const grant = await a.client.owners.createGrant({ expiresInMs: 1000 });
		if (!grant.ok) throw new Error(grant.error.message);
		await new Promise(resolve => setTimeout(resolve, 1500));
		const b = device('B', { listen: false });
		expect(await b.client.join.join(grant.value.text)).toMatchObject({ ok: false, error: { kind: 'invalid-credential', reason: 'expired' } });
		expect(b.client.join.progress.get().state).not.toBe('starting');
	}, STARTUP_MS);
});

/** Wait until `client`'s machine list names `device`. */
async function seesMachine(client: CadreClient, device: TestEdgeDevice): Promise<void> {
	const peerId = await device.edge.identityPeerId();
	await waitUntil(async () => {
		const s = await client.cadre.status();
		return s.ok && s.value.machines.some(m => m.peerId === peerId);
	}, { timeoutMs: OP_MS, description: `the machine list names ${device.name}` });
}

/** An app's view of one shared in-memory Sereus folder. */
function appFolder(client: CadreClient, appId: string, folder: SharedFolder) {
	let choices: string | undefined;
	return createClientSharedFolder(client, {
		access: createMemoryAccess([folder]),
		app: { id: appId, name: appId.split('.').pop() ?? appId },
		choices: { load: async () => choices, save: async text => { choices = text; } },
	});
}
