/**
 * A provider client that records each container the moment the provider creates it, so the
 * rental record exists before `rentNode` goes on to claim or returns.
 */
import type { ProviderClient, RentedContainer, RentNodeJoin } from '@serfab/cadre-core';

/**
 * `client` with its create recorded: `onCreated` runs with the new container and the join kind
 * before the create returns. A record that cannot be written is logged and the create still
 * returns: the container exists, and finishing the join matters more than the bookkeeping.
 */
export function recordingClient(client: ProviderClient, onCreated: (container: RentedContainer, join: RentNodeJoin) => Promise<void>): ProviderClient {
	return {
		async createContainer(body) {
			const container = await client.createContainer(body);
			try {
				await onCreated(container, body.join.kind);
			} catch (err) {
				console.warn(`[cadre-client/rentals] could not record the rental of container ${container.id}:`, err);
			}
			return container;
		},
		getContainer: (id) => client.getContainer(id),
		listContainers: () => client.listContainers(),
		deleteContainer: (id) => client.deleteContainer(id),
		getBillingStatus: () => client.getBillingStatus(),
		getNodeCode: (id) => client.getNodeCode(id),
	};
}
