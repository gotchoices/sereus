/**
 * Node-only file-backed {@link ActionProgressStore}: one JSON file per party under a configured
 * directory (the node's state directory). Everything but the file is cross-platform in
 * `PersistentActionProgressStore` and `node-local-snapshot.ts`; this module exists so the
 * `node:fs` edge stays out of the package's default entry (`./index.js`). Import it from its
 * subpath instead:
 *
 * ```ts
 * import { FileActionProgressStore } from '@serfab/cadre-core/action-progress-store-file';
 * ```
 */
import { FileDurableSlot } from './file-durable-slot.js';
import { PersistentActionProgressStore, type ActionProgressStore } from './action-progress-store.js';

/** Base name of the store file: `<dir>/action-progress.<encoded partyId>.json`. */
const SLOT_NAME = 'action-progress';

/**
 * File-backed {@link ActionProgressStore}. What {@link open} does with an absent, corrupt,
 * wrong-party or unreadable file is `NodeLocalSnapshot.open`'s rule.
 */
export const FileActionProgressStore = {
	/** Load (or cold-start) the party's action progress records from a file in `dir`. */
	async open(dir: string, partyId: string): Promise<ActionProgressStore> {
		return PersistentActionProgressStore.open(new FileDurableSlot(dir, SLOT_NAME, partyId), partyId);
	}
};
