/**
 * Node-only file-backed {@link StrandListenPortStore}: one JSON file per party under a
 * configured directory (the node's state directory — `cadre-cli` passes
 * `ResolvedConfig.nodeStateDir`), holding the direct listen ports every strand node this
 * node runs last bound, so each of them comes back where its peers look for it.
 *
 * Nothing but the file itself lives here: the envelope, load policy, per-entry check and
 * the serialised snapshot writes are cross-platform in `PersistentStrandListenPortStore` /
 * `node-local-snapshot.ts`, and the file is a `FileDurableSlot`. This module exists only so
 * the `node:fs` edge stays out of the package's cross-platform default entry (`./index.js`)
 * — import it from the dedicated subpath instead:
 *
 * ```ts
 * import { FileStrandListenPortStore } from '@serfab/cadre-core/strand-listen-port-store-file';
 * ```
 *
 * Same isolation pattern as `strand-network-state-file.ts` / `key-store-file.ts`.
 */
import { FileDurableSlot } from './file-durable-slot.js';
import { PersistentStrandListenPortStore } from './strand-listen-port-store.js';
import type { StrandListenPortStore } from './strand-listen-port-store.js';

/** Base name of the store file: `<dir>/strand-ports.<encoded partyId>.json`. */
const SLOT_NAME = 'strand-ports';

/**
 * File-backed {@link StrandListenPortStore}. Open via {@link open}, which loads the
 * existing file and returns the cross-platform store over it; an absent, corrupt, or
 * wrong-party file is a cold start (every strand takes a fresh port) while a
 * present-but-unreadable file throws. Those rules and their reasoning live on
 * `NodeLocalSnapshot.open`.
 */
export const FileStrandListenPortStore = {
	/** Load (or cold-start) the party's strand listen ports from a file in `dir`. */
	async open(dir: string, partyId: string): Promise<StrandListenPortStore> {
		return PersistentStrandListenPortStore.open(new FileDurableSlot(dir, SLOT_NAME, partyId), partyId);
	}
};
