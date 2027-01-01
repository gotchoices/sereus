/**
 * `client.rentals` over cadre-core's `rentNode` and `finishRental`, with the rental record kept
 * in the edge node's node-local database (docs/design/cadre-client-formation.md → "Renting a node").
 *
 * The provider client is the app's: built with the provider's URL and the person's tokens
 * (cadre-core's `createProviderClient`), so the client knows no provider.
 */
import {
	finishRental, ProviderApiError, ProviderAuthError, RentNodeError, rentNode,
	type CadreNode, type ProviderClient, type RentNodeOptions,
} from '@serfab/cadre-core';
import type { KvStoreApi } from '@serfab/cadre-core/edge-node';
import type { Rental, RentalProgress } from '../rentals.js';
import { cadreAttempt, CadreFailure, type CadreResult } from '../result.js';
import { writable, type Readable } from '../store.js';
import { recordingClient } from './provider/recording-client.js';
import { rentalStore } from './provider/rental-store.js';

/** The provider to rent from: the app's client for it, and its descriptor's id and name. */
export interface RentalProvider {
	client: ProviderClient;
	id: string;
	name: string;
}

export interface RentalsModel {
	/** Rent a node and join it to the cadre; the rental is recorded before anything waits. */
	rent(provider: RentalProvider, opts?: Pick<RentNodeOptions, 'nodeClass'>): Promise<CadreResult<Rental>>;
	/** Resume a rental this device left unfinished (killed mid-flow, or the node code was late). */
	finish(provider: RentalProvider, containerId: string): Promise<CadreResult<Rental>>;
	/** This cadre's rentals, oldest first: unfinished ones offer `finish`. */
	list(): Promise<CadreResult<Rental[]>>;
	/** Drop a rental's record; the container, if it exists, is untouched. */
	forget(containerId: string): Promise<CadreResult<void>>;
	readonly progress: Readable<RentalProgress>;
}

export interface RentalsDeps {
	requireNode(): CadreNode;
	/** The edge node's node-local records; absent, renting answers `not-supported`. */
	records?: () => KvStoreApi;
	now?: () => number;
}

/** A renting failure as a screen handles it, or null when it is none of the named ones. */
function rentalFailure(error: unknown): CadreFailure | null {
	if (error instanceof RentNodeError) {
		return new CadreFailure('rent-refused', error.message, { reason: error.code, retryable: error.code === 'node-not-ready', cause: error });
	}
	if (error instanceof ProviderAuthError) return new CadreFailure('provider-error', error.message, { reason: 'sign-in', cause: error });
	if (error instanceof ProviderApiError) {
		return new CadreFailure('provider-error', error.message, { reason: error.code, retryable: error.status >= 500, cause: error });
	}
	return null;
}

export function createRentals({ requireNode, records, now = Date.now }: RentalsDeps): RentalsModel {
	const progress = writable<RentalProgress>({ state: 'idle' });
	let store: ReturnType<typeof rentalStore> | null = null;
	const rentals = () => {
		if (!records) throw new CadreFailure('not-supported', 'This app does not give the client its node-local records.');
		return store ??= rentalStore(records());
	};

	/** `op`, with the named failures mapped, its end shown on `progress`. */
	async function running(op: () => Promise<{ rental: Rental; actionId?: string }>): Promise<CadreResult<Rental>> {
		const result = await cadreAttempt(async () => {
			try {
				return await op();
			} catch (err) {
				throw rentalFailure(err) ?? err;
			}
		});
		progress.set(result.ok ? { state: 'done', ...result.value } : { state: 'failed', error: result.error });
		return result.ok ? { ok: true, value: result.value.rental } : result;
	}

	const onProgress: RentNodeOptions['onProgress'] = step => { if (step !== 'done') progress.set({ state: step }); };

	return {
		progress: { subscribe: progress.subscribe, get: progress.get },

		rent: (provider, opts = {}) => running(async () => {
			const node = requireNode();
			const partyId = node.partyId;
			const record = rentals();
			let rental: Rental | undefined;
			const client = recordingClient(provider.client, async (container, join) => {
				rental = { providerId: provider.id, providerName: provider.name, containerId: container.id, join, createdAt: now(), finished: false };
				await record.add(partyId, rental);
			});
			const result = await rentNode(node, client, { ...opts, onProgress });
			const patch = { finished: true, ...(result.peerId ? { peerId: result.peerId } : {}) };
			await record.update(partyId, result.containerId, patch);
			const base = rental ?? { providerId: provider.id, providerName: provider.name, containerId: result.containerId, join: result.join, createdAt: now(), finished: false };
			return { rental: { ...base, ...patch }, ...(result.claim ? { actionId: result.claim.actionId } : {}) };
		}),

		finish: (provider, containerId) => running(async () => {
			const node = requireNode();
			const record = rentals();
			const known = (await record.list(node.partyId)).find(r => r.containerId === containerId);
			if (!known) throw new CadreFailure('not-found', 'This device has no record of that rental.');
			const result = await finishRental(node, provider.client, containerId, { onProgress });
			if ('outcome' in result) {
				throw new CadreFailure('rent-refused', `The node could not join: ${result.error}`, { reason: 'failed', retryable: result.retryable });
			}
			const patch = { finished: true, ...(result.peerId ? { peerId: result.peerId } : {}) };
			await record.update(node.partyId, containerId, patch);
			return { rental: { ...known, ...patch }, ...(result.claim ? { actionId: result.claim.actionId } : {}) };
		}),

		list: () => cadreAttempt(() => rentals().list(requireNode().partyId)),

		forget: containerId => cadreAttempt(() => rentals().remove(requireNode().partyId, containerId)),
	};
}
