/** `client.rentals` over a stand-in node and provider: the record kept before anything waits, and the failures mapped. */
import { describe, expect, it } from 'vitest';
import { ProviderApiError, type CadreNode, type ProviderClient } from '@serfab/cadre-core';
import type { KvStoreApi } from '@serfab/cadre-core/edge-node';
import { createRentals } from '../../src/sereus/rentals.js';
import type { RentalProgress } from '../../src/rentals.js';

function memoryKv(): KvStoreApi {
	const map = new Map<string, string>();
	return { get: async k => map.get(k), set: async (k, v) => { map.set(k, v); }, flush: async () => {} } as KvStoreApi;
}

const node = (over: Partial<Record<string, unknown>> = {}) => ({
	partyId: 'party-a',
	isOwner: async () => true,
	invitationReach: async () => 'anywhere',
	createCadreInvitation: async () => ({ invitation: { invite: { key: 'i1' } }, encoded: 'sereus-invite:1.x' }),
	withdrawCadreInvitation: async () => true,
	...over,
}) as unknown as CadreNode;

function provider(over: Partial<ProviderClient> = {}, seen: { created?: boolean } = {}) {
	const client = {
		createContainer: async () => { seen.created = true; return { id: 'c1', peerId: 'node-peer' }; },
		getContainer: async () => ({ container: { id: 'c1', status: 'running', join: { kind: 'invitation' } }, join: { kind: 'invitation', state: 'accepted' } }),
		...over,
	} as unknown as ProviderClient;
	return { client, id: 'acme', name: 'Acme Nodes' };
}

describe('rentals', () => {
	it('rents by invitation, recording the container and marking it finished', async () => {
		const records = memoryKv();
		const rentals = createRentals({ requireNode: () => node(), records: () => records, now: () => 5 });
		const steps: RentalProgress['state'][] = [];
		rentals.progress.subscribe(p => steps.push(p.state));
		const r = await rentals.rent(provider());
		expect(r.ok && r.value).toEqual({ providerId: 'acme', providerName: 'Acme Nodes', containerId: 'c1', join: 'invitation', createdAt: 5, finished: true, peerId: 'node-peer' });
		expect(steps).toEqual(['idle', 'inviting', 'creating', 'done']);
		expect((await rentals.list()).ok && (await rentals.list() as { value: unknown[] }).value).toHaveLength(1);
	});

	it('keeps an unfinished rental when the flow stops after the create', async () => {
		const records = memoryKv();
		const rentals = createRentals({ requireNode: () => node({ invitationReach: async () => 'issuer-only' }), records: () => records });
		const r = await rentals.rent(provider({
			createContainer: async () => ({ id: 'c2' }) as never,
			getNodeCode: async () => { throw new ProviderApiError(503, 'UNAVAILABLE', 'down'); },
		}));
		expect(r.ok ? null : r.error).toMatchObject({ kind: 'provider-error', reason: 'UNAVAILABLE', retryable: true });
		const list = await rentals.list();
		expect(list.ok && list.value).toMatchObject([{ containerId: 'c2', join: 'claim', finished: false }]);
	});

	it('maps a refusal by its code', async () => {
		const rentals = createRentals({ requireNode: () => node({ isOwner: async () => false }), records: () => memoryKv() });
		const r = await rentals.rent(provider());
		expect(r.ok ? null : r.error).toMatchObject({ kind: 'rent-refused', reason: 'not-an-owner' });
	});

	it('finishes only a rental it has a record of', async () => {
		const rentals = createRentals({ requireNode: () => node(), records: () => memoryKv() });
		expect((await rentals.finish(provider(), 'unknown')).ok).toBe(false);
	});

	it('answers not-supported without node-local records', async () => {
		const rentals = createRentals({ requireNode: () => node() });
		expect((await rentals.list()).ok).toBe(false);
	});
});
