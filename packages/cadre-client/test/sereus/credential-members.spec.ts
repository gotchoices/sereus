import { describe, expect, it } from 'vitest';
import { decodeCadreInvitation, decodeOwnerGrant } from '@serfab/cadre-core';
import { grantWithMembers, invitationWithMembers } from '../../src/sereus/credential-members.js';
import { grantText, invitationText, MEMBER } from './credential-fixtures.js';

const PREFERRED = '/dns4/preferred.example/tcp/443/wss/p2p/12D3KooWGzBvTrxdYUUX6nhVZ4U2xXVBvb5KzUnB1mbLCqnbhcFq';
const many = Array.from({ length: 9 }, (_, i) => `/dns4/m${i}.example/tcp/443/wss/p2p/12D3KooWGzBvTrxdYUUX6nhVZ4U2xXVBvb5KzUnB1mbLCqnbhcF${i}`);

describe('credential members', () => {
	it('names the planned addresses in their order, everything else unchanged', () => {
		const text = invitationText();
		const planned = decodeCadreInvitation(invitationWithMembers(text, [PREFERRED, MEMBER]));
		expect(planned.members).toEqual([PREFERRED, MEMBER]);
		expect({ ...planned, members: [] }).toEqual({ ...decodeCadreInvitation(text), members: [] });

		expect(decodeOwnerGrant(grantWithMembers(grantText(), [PREFERRED])).members).toEqual([PREFERRED]);
	});

	it('keeps cadre-core\'s list when the plan is empty, and caps a long plan', () => {
		const text = grantText();
		expect(grantWithMembers(text, [])).toBe(text);
		expect(decodeCadreInvitation(invitationWithMembers(invitationText(), many)).members).toHaveLength(6);
		expect(decodeCadreInvitation(invitationWithMembers(invitationText(), [PREFERRED, PREFERRED])).members).toEqual([PREFERRED]);
	});
});
