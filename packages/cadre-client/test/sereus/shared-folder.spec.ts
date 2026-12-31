import { describe, expect, it } from 'vitest';
import type { CadreStatus } from '../../src/model.js';
import { selfFactsOf } from '../../src/sereus/shared-folder.js';

const NOW = 1_800_000_000_000;
const identity = { app: { id: 'org.example.health', name: 'Health', scheme: 'health' }, answers: ['join-request-link'] };

function status(extra: Partial<CadreStatus> = {}): CadreStatus {
	return {
		running: true, partyId: 'party-1', peerId: 'phone', ownerEnrolled: true, ownerFingerprint: 'fp',
		machines: [
			{ peerId: 'phone', thisDevice: true, addresses: [], alwaysOn: null, lastSeenAt: null, connected: true },
			{ peerId: 'home', thisDevice: false, addresses: ['/dns4/home.example/tcp/1/ws/p2p/home'], alwaysOn: true, lastSeenAt: NOW, connected: true, name: 'home server' },
			{ peerId: 'tablet', thisDevice: false, addresses: [], alwaysOn: false, lastSeenAt: NOW, connected: false },
		],
		...extra,
	};
}

describe('selfFactsOf', () => {
	it('lists only always-on machines as cadrons, with the person\'s names', () => {
		const facts = selfFactsOf(status(), identity, new Map(), NOW);
		expect(facts?.cadre?.cadrons).toEqual([{ peerId: 'home', addrs: ['/dns4/home.example/tcp/1/ws/p2p/home'], alwaysOn: true, updatedAt: NOW, name: 'home server' }]);
		expect(facts).toMatchObject({ peerId: 'phone', role: 'owner', partyId: 'party-1', answers: ['join-request-link'], cadre: { ownerFingerprint: 'fp' } });
	});

	it('lists a cadron this client saw removed as removed', () => {
		const facts = selfFactsOf(status(), identity, new Map([['home', NOW - 5]]), NOW);
		expect(facts?.cadre?.cadrons).toEqual([{ peerId: 'home', addrs: [], removed: true, updatedAt: NOW - 5 }]);
	});

	it('says member when this device holds no owner key, and nothing before the node runs', () => {
		expect(selfFactsOf(status({ ownerEnrolled: false }), identity, new Map(), NOW)?.role).toBe('member');
		expect(selfFactsOf(status({ peerId: null }), identity, new Map(), NOW)).toBeNull();
	});
});
