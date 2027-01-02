/**
 * What this device remembers of the last backup it made, for `status` and for retiring the previous
 * backup key (docs/design/cadre-client-member-backup.md → "Freshness"). Kept in the node-local
 * records under one key per app: it names the party, so a later party reads as `party-changed`.
 * Nothing in it is secret: public keys, ids and addresses.
 */
import type { KvStoreApi } from '@serfab/cadre-core/edge-node';
import type { BackupMode } from '../../member-backup.js';

export const LAST_BACKUP_KEY = 'cadre-client.last-backup';

export interface LastBackup {
	createdAt: number;
	partyId: string;
	modes: BackupMode[];
	strandIds: string[];
	/** Each closed strand's party-key stamp when the backup was made. */
	keyStamps: Record<string, string>;
	/** Each always-on machine's sorted addresses, joined. */
	machines: Record<string, string>;
	backupOwnerKey?: string;
	ownerGrantKey?: string;
}

export async function readLastBackup(records: KvStoreApi | undefined): Promise<LastBackup | null> {
	const text = await records?.get(LAST_BACKUP_KEY);
	if (!text) return null;
	try {
		return JSON.parse(text) as LastBackup;
	} catch (err) {
		console.warn('[cadre-client] the last backup record is unreadable; treating it as none:', err);
		return null;
	}
}

export async function writeLastBackup(records: KvStoreApi | undefined, last: LastBackup): Promise<void> {
	if (!records) return;
	await records.set(LAST_BACKUP_KEY, JSON.stringify(last));
	await records.flush();
}
