/**
 * E2E: cadre-client's member backup over real nodes (docs/design/cadre-client-member-backup.md).
 * Every step goes through `CadreClient` over cadre-core's `EdgeNode`.
 *
 * Machines: **A**, the owner app, founds the cadre and listens on loopback; **S**, a server joined
 * with a cadre invitation, the always-on machine a backup names.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { createSignedSAppConfig, createTestEdgeDevice, waitUntil, type TestEdgeDevice } from '../harness/index.js';

const STARTUP_MS = 60_000;
const OP_MS = 30_000;
const SIMPLE_SCHEMA = 'table Data (Key text primary key, Val text);';

describe('cadre-client member backup over a real network', () => {
	const devices: TestEdgeDevice[] = [];
	const device = (name: string, opts?: { listen?: boolean }) => { const d = createTestEdgeDevice(name, opts); devices.push(d); return d; };
	afterAll(async () => { for (const d of devices.reverse()) await d.stop().catch(() => undefined); });

	it('makes a backup with a fresh owner key and the strand layer, reads it back, and says when it goes stale', async () => {
		const a = device('A');
		const partyId = await a.found();
		const invite = await a.client.cadreInvites.create();
		if (!invite.ok) throw new Error(invite.error.message);
		const server = device('S');
		expect((await server.client.join.join(invite.value.text)).ok).toBe(true);
		const serverPeer = await server.edge.identityPeerId();
		await waitUntil(async () => {
			const s = await a.client.cadre.status();
			return s.ok && s.value.machines.some(m => m.peerId === serverPeer);
		}, { timeoutMs: OP_MS, description: 'A lists the server' });
		const strandId = randomUUID();
		await a.edge.node!.foundStrand({ strandId, sAppConfig: createSignedSAppConfig(SIMPLE_SCHEMA, '1.0.0'), type: 'o' });

		expect(await a.client.backup.status()).toMatchObject({ ok: true, value: { upToDate: false, reasons: [{ code: 'none' }] } });
		const ownersBefore = await a.client.owners.list();
		const made = await a.client.backup.create({ passphrase: 'plum tree' });
		expect(made).toMatchObject({ ok: true, value: { summary: { partyId, modes: ['backup-owner-key', 'strand-layer', 'preferences'] }, warnings: [] } });
		if (!made.ok || !ownersBefore.ok) return;
		expect(made.value.summary.machines.map(m => m.peerId)).toContain(serverPeer);
		expect(made.value.summary.strands.map(s => s.strandId)).toEqual([strandId]);
		const ownersAfter = await a.client.owners.list();
		expect(ownersAfter.ok && ownersAfter.value.length).toBe(ownersBefore.value.length + 1);

		expect(await a.client.backup.inspect(made.value.text, 'plum tree')).toEqual({ ok: true, value: made.value.summary });
		expect(await a.client.backup.inspect(made.value.text, 'pear')).toMatchObject({ ok: false, error: { kind: 'backup-invalid', reason: 'wrong-passphrase' } });
		expect(await a.client.inspectCredential(made.value.text)).toMatchObject({ ok: true, value: { kind: 'member-backup' } });
		expect(await a.client.backup.status()).toMatchObject({ ok: true, value: { upToDate: true, reasons: [] } });

		await a.edge.node!.foundStrand({ strandId: randomUUID(), sAppConfig: createSignedSAppConfig(SIMPLE_SCHEMA, '1.0.0'), type: 'o' });
		expect(await a.client.backup.status()).toMatchObject({ ok: true, value: { upToDate: false, reasons: [{ code: 'strand-added', urgent: true }] } });

		// A new backup retires the previous backup key: the owner list holds one backup key at a time.
		const again = await a.client.backup.create({ passphrase: 'plum tree' });
		expect(again.ok).toBe(true);
		const ownersNow = await a.client.owners.list();
		expect(ownersNow.ok && ownersNow.value.length).toBe(ownersBefore.value.length + 1);
		expect(await a.client.backup.status()).toMatchObject({ ok: true, value: { upToDate: true } });
	}, STARTUP_MS * 3);

	it('restores on a fresh device through the server after the owner device is lost', async () => {
		const a = device('A');
		const partyId = await a.found();
		const server = await joinServer(a, device('S'));
		const strandId = randomUUID();
		await a.edge.node!.foundStrand({ strandId, sAppConfig: createSignedSAppConfig(SIMPLE_SCHEMA, '1.0.0'), type: 'o' });
		await waitUntil(async () => (await server.edge.node!.getControlDatabase()!.queryStrands()).some(s => s.Id === strandId),
			{ timeoutMs: OP_MS, description: 'the server holds the strand row' });
		const made = await a.client.backup.create({ passphrase: 'plum tree' });
		if (!made.ok) throw new Error(made.error.message);
		await a.stop();

		const b = device('B', { listen: false });
		const restored = await b.client.backup.restore(made.value.text, 'plum tree', { strandWaitMs: OP_MS });
		expect(restored).toMatchObject({
			ok: true,
			value: { path: 'surviving-machine', partyId, asOwner: true, answeredBy: await server.edge.identityPeerId(), strands: [{ strandId, state: 'present' }], lostMachine: await a.edge.identityPeerId() },
		});
		expect(await b.client.join.membership()).toMatchObject({ ok: true, value: { membership: { state: 'joined' } } });
	}, STARTUP_MS * 4);

	it('restores with a grant-only backup', async () => {
		const a = device('A');
		const partyId = await a.found();
		const server = await joinServer(a, device('S'));
		const made = await a.client.backup.create({ passphrase: 'plum tree', modes: ['owner-grant'] });
		expect(made).toMatchObject({ ok: true, value: { warnings: ['no-way-back', 'grant-only'] } });
		if (!made.ok) return;
		await a.stop();
		const b = device('B', { listen: false });
		expect(await b.client.backup.restore(made.value.text, 'plum tree', { strandWaitMs: 1000 }))
			.toMatchObject({ ok: true, value: { partyId, asOwner: true, answeredBy: await server.edge.identityPeerId() } });
	}, STARTUP_MS * 4);
});

/** `server` joins `owner`'s cadre with a cadre invitation; resolves once the owner lists it. */
async function joinServer(owner: TestEdgeDevice, server: TestEdgeDevice): Promise<TestEdgeDevice> {
	const invite = await owner.client.cadreInvites.create();
	if (!invite.ok) throw new Error(invite.error.message);
	const joined = await server.client.join.join(invite.value.text);
	if (!joined.ok) throw new Error(joined.error.message);
	const peerId = await server.edge.identityPeerId();
	await waitUntil(async () => {
		const s = await owner.client.cadre.status();
		return s.ok && s.value.machines.some(m => m.peerId === peerId);
	}, { timeoutMs: OP_MS, description: 'the owner lists the server' });
	return server;
}
