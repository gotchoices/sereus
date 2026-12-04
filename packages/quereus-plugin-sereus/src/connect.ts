import type { Database } from '@quereus/quereus';
import { registerPlugin } from '@quereus/quereus';
import cryptoPlugin from '@optimystic/quereus-plugin-crypto/plugin';
import type { Libp2p } from '@libp2p/interface';
import type { StrandConnectionOptions, SereusPluginResult } from './types.js';
import { composeStrand } from './compose-strand.js';
import { STRAND_BLOB_PATH_MODE } from './blob-paths.js';

/**
 * Connect a Quereus Database to a Sereus strand (Node).
 *
 * Thin adapter over the shared {@link composeStrand} composition, supplying the
 * Node platform seams: crypto via `@quereus/quereus`'s `registerPlugin`, and a
 * TCP libp2p node created (only when not injected) via `@optimystic/db-p2p`.
 */
export async function connectToStrand(
	db: Database,
	options: StrandConnectionOptions,
): Promise<SereusPluginResult> {
	return composeStrand(db, options, {
		async registerCrypto(database) {
			await registerPlugin(database, cryptoPlugin);
		},
		async createNode({ networkName, bootstrapNodes, fretProfile, port, clusterSize, clusterPolicy, storage }) {
			// Dynamically import to keep the module cross-platform friendly: this
			// pulls the Node-only `@optimystic/db-p2p` (TCP) entry, and is only
			// reached when actually creating a node (never for injected nodes).
			const { createLibp2pNode } = await import('@optimystic/db-p2p');
			return createLibp2pNode({
				port,
				bootstrapNodes,
				networkName,
				fretProfile,
				clusterSize,
				clusterPolicy,
				...(storage && { storage }),
				// Needed here as well as in `registerStrandPlugins`: on the `network` transactor the
				// connection's blob service IS this node's, so the plugin-level `blob_paths` never
				// reaches it and path access would be off on a Node host with file storage — the one
				// platform that has it. `hold` is deliberately left at Optimystic's default: a host that
				// wants a machine's holding policy builds its node itself, as cadre-core does.
				blobs: { paths: STRAND_BLOB_PATH_MODE },
			}) as Promise<Libp2p>;
		},
	});
}
