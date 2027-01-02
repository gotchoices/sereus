/**
 * A member backup, as a screen sees it (`client.backup`). Types only: the model over a running node
 * is in `@serfab/cadre-client/sereus`. docs/design/cadre-client-member-backup.md has the design:
 * what each mode holds and restores, the file, freshness, and the two restore paths.
 *
 * SECURITY: a backup's text holds private keys, sealed under the person's passphrase. Never log it
 * or the passphrase.
 */
import type { CadreResult } from './result.js';

/**
 * What a backup holds. `backup-owner-key`: a dedicated owner key, to rejoin through a surviving
 * machine. `strand-layer`: the strand and extension bundles, to restore into a new cadre when no
 * machine survives. `owner-grant`: a grant with no expiry, for an app that holds no owner key.
 * `device-identity`: the machine's identity key, to come back as the same peer. `preferences`:
 * the cadron names and preferred cadrons.
 */
export type BackupMode = 'backup-owner-key' | 'strand-layer' | 'owner-grant' | 'device-identity' | 'preferences';

/** The modes a backup holds when the app names none. */
export const DEFAULT_BACKUP_MODES: readonly BackupMode[] = ['backup-owner-key', 'strand-layer', 'preferences'];

/** What a backup holds, shown before it is used. */
export interface MemberBackupSummary {
	/** Epoch ms. */
	createdAt: number;
	/** The machine that made it: the one to retire after a restore. */
	createdBy: string;
	partyId: string;
	modes: BackupMode[];
	machines: { peerId: string; name?: string; addrs: string[]; alwaysOn: boolean }[];
	strands: { strandId: string; sAppId?: string; type: 'o' | 'c' }[];
	extensions: string[];
}

/** Why a backup is out of date, as a code an app words. */
export type BackupStaleReason =
	| 'none' | 'backup-key-removed' | 'grant-spent' | 'key-replaced' | 'strand-added'
	| 'machines-changed' | 'strand-removed' | 'owner-keys-changed' | 'party-changed';

export interface MemberBackupStatus {
	upToDate: boolean;
	reasons: { code: BackupStaleReason; urgent: boolean; detail?: string }[];
	/** Epoch ms of the last backup made on this device, or null. */
	lastCreatedAt: number | null;
}

export interface CreatedBackup {
	/** `sereus-member-backup:1.…`, for the app to save where the person chooses. */
	text: string;
	summary: MemberBackupSummary;
	/** Small enough to show as one QR code. */
	fitsQr: boolean;
	/** Made anyway, but nothing could restore it: no always-on machine and no strand layer. */
	warnings: ('no-way-back' | 'grant-only')[];
}

export interface MemberBackupModel {
	/** Make a backup of the chosen modes (default {@link DEFAULT_BACKUP_MODES}). Only an owner device can. */
	create(opts: {
		passphrase: string;
		/** On the backup owner key or grant; default "Backup" and the date. */
		label?: string;
		modes?: readonly BackupMode[];
		/** Remove the previous backup key and withdraw its grant once the new text exists. Default true. */
		retirePrevious?: boolean;
	}): Promise<CadreResult<CreatedBackup>>;
	/** Open a backup and say what it holds, acting on nothing. */
	inspect(text: string, passphrase: string): Promise<CadreResult<MemberBackupSummary>>;
	/** How up to date this device's last backup is. */
	status(): Promise<CadreResult<MemberBackupStatus>>;
}
