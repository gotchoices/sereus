import { describe, expect, it } from 'vitest';
import { decodeCredential, decodeCredentialOf, previewOf, type PreviewContext } from '../../src/sereus/credentials.js';
import { grantText, invitationText, joinRequestText, ownerKeyText, REQUESTER } from './credential-fixtures.js';

const ctx: PreviewContext = { identityPeerId: 'me', partyId: 'party-a', names: {}, machines: [] };
const reasonOf = (op: () => unknown) => {
	try { op(); } catch (err) { return (err as { cadreError?: { reason?: string } }).cadreError?.reason; }
	return 'no throw';
};

describe('decodeCredential', () => {
	it('decodes an invitation, a grant, a join request and an owner key', async () => {
		expect(decodeCredential(invitationText()).kind).toBe('cadre-invitation');
		expect(decodeCredential(grantText()).kind).toBe('owner-grant');
		expect(decodeCredential(joinRequestText()).kind).toBe('join-request');
		expect(decodeCredential(await ownerKeyText('pw'))).toMatchObject({ kind: 'owner-key', locked: true });
	});

	it('finds one inside a link', () => {
		expect(decodeCredential(`https://app.example/join?c=${encodeURIComponent(grantText())}`).kind).toBe('owner-grant');
	});

	it('refuses each problem by reason', () => {
		expect(reasonOf(() => decodeCredential('hello'))).toBe('not-a-credential');
		expect(reasonOf(() => decodeCredential('sereus-invite:9.abc'))).toBe('newer-version');
		expect(reasonOf(() => decodeCredential('sereus-invite:1.abc'))).toBe('damaged');
		expect(reasonOf(() => decodeCredential(grantText({ expiresInMs: -1000 })))).toBe('expired');
	});

	it('takes a grant that never expires', () => {
		expect(decodeCredential(grantText({ expiresInMs: null }))).toMatchObject({ kind: 'owner-grant', expiresAt: null });
	});

	it('names a kind the caller does not take', () => {
		expect(reasonOf(() => decodeCredentialOf(joinRequestText(), ['cadre-invitation', 'owner-grant']))).toBe('wrong-kind');
	});
});

describe('previewOf', () => {
	it('says whether an invitation is for this device, and names its machines', () => {
		expect(previewOf(decodeCredential(invitationText({ peerId: 'me' })), ctx)).toMatchObject({ targeted: 'me', targetsThisDevice: true, sameParty: true });
		expect(previewOf(decodeCredential(invitationText({ peerId: 'other' })), ctx)).toMatchObject({ targetsThisDevice: false });
		const open = previewOf(decodeCredential(invitationText({ partyId: 'party-b' })), ctx);
		expect(open).toMatchObject({ targeted: null, targetsThisDevice: null, sameParty: false });
		expect(open.kind === 'cadre-invitation' && open.machines[0]?.label).toBe('home.example');
	});

	it('shows a join request by its peer code and the name it gives', () => {
		expect(previewOf(decodeCredential(joinRequestText('Chat')), ctx)).toEqual({
			kind: 'join-request', peerId: REQUESTER, peerCode: `…${REQUESTER.slice(-8)}`, appName: 'Chat', hasReply: false,
		});
	});
});
