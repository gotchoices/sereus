/**
 * The Sereus folder over a running cadre client: this app's facts come from the client's status,
 * so its notice and its cadre's cadrons reach the folder without the app assembling them
 * (docs/design/cadre-client-shared-folder.md → "API").
 */

import type { CadreStatus } from '../model.js';
import type { ChoicesSlot } from '../shared-folder/choices.js';
import type { AppEntry, CadronFact } from '../shared-folder/entries.js';
import type { SharedFolderAccess } from '../shared-folder/folder.js';
import { createSharedFolder, type SelfFacts, type SharedFolderModel } from '../shared-folder/model.js';
import type { CadreClient } from './client.js';

/** What the app says about itself in its notice; the rest comes from the client. */
export interface FolderAppIdentity {
	app: AppEntry['app'];
	/** What this app answers by link, such as `join-request-link`. */
	answers?: string[];
}

export interface ClientSharedFolderOptions extends FolderAppIdentity {
	access: SharedFolderAccess;
	choices: ChoicesSlot;
	/** False for an app that reads the folder but writes no notice of its own. Default true. */
	writeFacts?: boolean;
	now?: () => number;
}

/**
 * This app's facts from a status reading. Only always-on machines are listed as cadrons; a phone
 * or another app is no cadron. A cadron this client saw removed is listed as removed, so the
 * folder's other readers drop it.
 */
export function selfFactsOf(status: CadreStatus, identity: FolderAppIdentity, removed: ReadonlyMap<string, number>, now: number): SelfFacts | null {
	if (!status.peerId) return null;
	const live: CadronFact[] = status.machines
		.filter(m => !m.thisDevice && m.alwaysOn === true && !removed.has(m.peerId))
		.map(m => ({ peerId: m.peerId, addrs: m.addresses, alwaysOn: true, updatedAt: now, ...(m.name ? { name: m.name } : {}) }));
	const gone: CadronFact[] = [...removed].map(([peerId, at]) => ({ peerId, addrs: [], removed: true, updatedAt: at }));
	return {
		peerId: status.peerId,
		app: identity.app,
		role: status.ownerEnrolled ? 'owner' : 'member',
		...(identity.answers ? { answers: identity.answers } : {}),
		...(status.partyId ? {
			partyId: status.partyId,
			cadre: {
				partyId: status.partyId, cadrons: [...live, ...gone],
				...(status.ownerFingerprint ? { ownerFingerprint: status.ownerFingerprint } : {}),
			},
		} : {}),
	};
}

/**
 * The Sereus folder for an app with a running client. `refresh` reads the client's status first,
 * so the app calls it on start, on return to the foreground and on `client.changes.cadre`.
 */
export function createClientSharedFolder(client: CadreClient, opts: ClientSharedFolderOptions): SharedFolderModel {
	const now = opts.now ?? (() => Date.now());
	const removed = new Map<string, number>();
	let facts: SelfFacts | null = null;
	client.changes.removed(peerId => removed.set(peerId, now()));
	const model = createSharedFolder({
		access: opts.access,
		choices: opts.choices,
		now,
		self: () => (opts.writeFacts === false ? null : facts),
	});
	/** Read the status into the facts; a failed read keeps the last facts. */
	async function readFacts(): Promise<void> {
		const status = await client.cadre.status();
		if (status.ok) facts = selfFactsOf(status.value, opts, removed, now());
	}
	return {
		...model,
		pick: async () => { await readFacts(); return model.pick(); },
		confirmFolder: async () => { await readFacts(); return model.confirmFolder(); },
		refresh: async () => { await readFacts(); return model.refresh(); },
		leave: async () => { await readFacts(); return model.leave(); },
		publishSetting: async (...args) => { await readFacts(); return model.publishSetting(...args); },
		unpublishSetting: async (...args) => { await readFacts(); return model.unpublishSetting(...args); },
	};
}
