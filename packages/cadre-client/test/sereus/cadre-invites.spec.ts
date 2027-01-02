/** `client.cadreInvites` and `client.joinRequests` over stand-ins. */
import { describe, expect, it } from 'vitest';
import type { CadreNode } from '@serfab/cadre-core';
import { createCadreInvites, createJoinRequests, inviteStatusOf } from '../../src/sereus/cadre-invites.js';
import type { OwnersModel } from '../../src/owners.js';
import type { CadreMachine } from '../../src/model.js';
import { invitationText, joinRequestText, key, REQUESTER, storedIn } from './credential-fixtures.js';

const machine = (peerId: string, thisDevice = false): CadreMachine => ({ peerId, thisDevice, addresses: [], alwaysOn: null, lastSeenAt: null, connected: false });
const errorOf = (r: { ok: boolean; error?: { kind: string; reason?: string } }) => (r.ok ? null : { kind: r.error!.kind, reason: r.error!.reason });

describe('cadre invitations', () => {
	const row = (over = {}) => ({ key: 'i1', peerId: null, expiresAt: storedIn(60_000), totalUses: 1, stampId: 's', issuerKey: key(), issuerSig: 'x', ...over });

	it('mints an open invitation by default and reports it', async () => {
		let asked: unknown;
		const node = {
			createCadreInvitation: async (opts: unknown) => { asked = opts; return { invitation: { invite: row() }, encoded: 'sereus-invite:1.x', reach: 'issuer-only' }; },
		} as unknown as CadreNode;
		const invites = createCadreInvites({ requireNode: () => node, names: async () => ({}), machines: async () => [] });
		const r = await invites.create();
		expect(asked).toEqual({});
		expect(r.ok && r.value).toMatchObject({ text: 'sereus-invite:1.x', key: 'i1', reach: 'issuer-only', targeted: null });
	});

	it('words each invitation state', () => {
		const at = (over: object) => inviteStatusOf({ invite: row(), live: true, withdrawn: false, usesRecorded: 0, ...over } as never, Date.now()).state;
		expect(at({})).toBe('live');
		expect(at({ usesRecorded: 1 })).toBe('used');
		expect(at({ withdrawn: true })).toBe('withdrawn');
	});

	it('describes an invitation by the machines it names', async () => {
		const node = { peerId: { toString: () => 'me' } } as unknown as CadreNode;
		const invites = createCadreInvites({ requireNode: () => node, names: async () => ({}), machines: async () => [] });
		const r = await invites.describe(invitationText());
		expect(r.ok && r.value.cadrons[0]?.label).toBe('home.example');
	});
});

describe('join requests', () => {
	const owners = (grants: unknown[]) => ({
		createGrant: async (opts: unknown) => { grants.push(opts); return { ok: true, value: { text: 'sereus-owner-grant:1.g', key: 'g', reach: 'anywhere', expiresAt: 1, uses: 1 } }; },
	}) as unknown as OwnersModel;

	it('makes the request this device shows, with its peer code', async () => {
		const requests = createJoinRequests({ owners: owners([]), identityPeerId: async () => REQUESTER, machines: async () => [] });
		const r = await requests.create({ appName: 'Chat' });
		expect(r.ok && r.value.text.startsWith('sereus-join-request:1.')).toBe(true);
		expect(r.ok && r.value.peerCode).toBe(`…${REQUESTER.slice(-8)}`);
	});

	it('carries the reply of a request opened as a link, and reads it back', async () => {
		const requests = createJoinRequests({ owners: owners([]), identityPeerId: async () => REQUESTER, machines: async () => [] });
		const reply = { scheme: 'notes', nonce: 'AAAAAAAAAAAAAAAAAAAAAA' };
		const made = await requests.create({ appName: 'Notes', reply });
		if (!made.ok) throw new Error(made.error.message);
		expect(await requests.read(made.value.text)).toMatchObject({ ok: true, value: { appName: 'Notes', reply } });
		expect(await requests.read(joinRequestText('Chat'))).toMatchObject({ ok: true, value: { reply: null } });
	});

	it('answers with a single-use grant labelled with the app name', async () => {
		const grants: unknown[] = [];
		const requests = createJoinRequests({ owners: owners(grants), identityPeerId: async () => 'me', machines: async () => [] });
		const r = await requests.answer(joinRequestText('Chat'));
		expect(r.ok && r.value.text).toBe('sereus-owner-grant:1.g');
		expect(grants).toEqual([{ uses: 1, label: 'Chat' }]);
	});

	it("refuses this device's own request and one from a machine already in the cadre", async () => {
		const own = createJoinRequests({ owners: owners([]), identityPeerId: async () => REQUESTER, machines: async () => [] });
		expect(errorOf(await own.answer(joinRequestText()))).toEqual({ kind: 'invalid-credential', reason: 'this-device' });
		const member = createJoinRequests({ owners: owners([]), identityPeerId: async () => 'me', machines: async () => [machine('me', true), machine(REQUESTER)] });
		expect(errorOf(await member.answer(joinRequestText()))).toEqual({ kind: 'invalid-credential', reason: 'already-member' });
	});
});
