/**
 * A phone-shaped app device for cadre-client scenarios: cadre-core's `EdgeNode` (what
 * `@serfab/cadre-rn`'s phone node and the web tab run), here over in-memory storage and a
 * WebSocket transport, with a `CadreClient` over it. Unlike a phone it may listen on a loopback
 * WebSocket address, so it can stand for a device a credential's redeemer dials directly; with
 * `listen: false` it binds nothing, as a phone does.
 *
 * Each device has its own storage id, so several run in one process (`createEdgeNode` refuses two
 * over one id).
 */

import { randomUUID } from 'node:crypto';
import { memoryNodeStorage, type OpenNodeStorage } from '@optimystic/db-p2p';
import { webSockets } from '@libp2p/websockets';
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { InMemoryKeyStore } from '@serfab/cadre-core';
import { createEdgeNode, type EdgeNode, type EdgeNodeStorage, type NodeLocalKv } from '@serfab/cadre-core/edge-node';
import { createCadreClient, edgeNodeHost, type CadreClient } from '@serfab/cadre-client/sereus';

export interface TestEdgeDevice {
	name: string;
	edge: EdgeNode;
	client: CadreClient;
	/** Start founding a new cadre of one. */
	found(partyId?: string): Promise<string>;
	stop(): Promise<void>;
}

/** A node-local store in memory. */
function memoryKv(): NodeLocalKv {
	const map = new Map<string, string>();
	return {
		get: async key => map.get(key),
		set: async (key, value) => { map.set(key, value); },
		delete: async key => { map.delete(key); },
		flush: async () => undefined,
	};
}

/** Storage in memory, one `OpenNodeStorage` per scope, kept until `close`. */
function memoryEdgeStorage(id: string): EdgeNodeStorage {
	const scopes = new Map<string, OpenNodeStorage>();
	const nodeLocal = memoryKv();
	return {
		id,
		nodeStorage: async scope => {
			let open = scopes.get(scope);
			if (!open) { open = memoryNodeStorage(); scopes.set(scope, open); }
			return open;
		},
		destroyScope: async scope => { await scopes.get(scope)?.close(); scopes.delete(scope); },
		nodeLocal: () => nodeLocal,
		close: async () => {
			for (const open of scopes.values()) await open.close();
			scopes.clear();
		},
		allotmentBytes: 2 * 2 ** 30,
	};
}

export function createTestEdgeDevice(name: string, opts: { listen?: boolean } = {}): TestEdgeDevice {
	const listen = opts.listen ?? true;
	const edge = createEdgeNode({
		keyStore: new InMemoryKeyStore(),
		storage: memoryEdgeStorage(`${name}-${randomUUID()}`),
		transports: () => [webSockets(), circuitRelayTransport()],
		listenAddrs: () => (listen ? ['/ip4/127.0.0.1/tcp/0/ws'] : []),
		allowPrivateDial: true,
	});
	const client = createCadreClient(edgeNodeHost(edge), { log: { info: () => undefined, warn: () => undefined } });
	return {
		name, edge, client,
		async found(partyId = randomUUID()) {
			await edge.start({ partyId, bootstrapAddrs: [], relayAddrs: [], origin: 'founded', ownerKeyLabel: name });
			return partyId;
		},
		stop: () => edge.stop(),
	};
}
