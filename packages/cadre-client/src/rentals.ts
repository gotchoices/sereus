/**
 * Nodes rented from a hosting provider, as a screen sees them. Types only: renting is
 * `client.rentals` in `@serfab/cadre-client/sereus` (docs/design/cadre-client-formation.md →
 * "Renting a node").
 */
import type { CadreError } from './result.js';

/** One container the app rented for a party: this device's bookkeeping, not control data. */
export interface Rental {
	/** The provider descriptor's `id`. */
	providerId: string;
	/** The provider's `name` when the rental was made, for the device list's "Rented from" fact. */
	providerName: string;
	containerId: string;
	/** Which path `rentNode` took. */
	join: 'claim' | 'invitation';
	/** The node's peer id, once known: at once on the claim path, from a status read on the invitation path. */
	peerId?: string;
	createdAt: number;
	/**
	 * Whether `rentNode` or `finishRental` returned for this container. False from the create until
	 * then, so an app killed mid-flow finds the rental and offers to finish it.
	 */
	finished: boolean;
}

/** How far renting has got, for the rent button's line. */
export type RentalProgress =
	| { state: 'idle' }
	| { state: 'creating' | 'waiting-for-code' | 'claiming' | 'inviting' }
	| { state: 'done'; rental: Rental; /** The claim path's action, for `actionProgressStore`. */ actionId?: string }
	| { state: 'failed'; error: CadreError };
