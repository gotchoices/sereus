/**
 * `client.backup`: make a member backup, open one to see what it holds, and how up to date this
 * device's last one is, and restore through a surviving machine (docs/design/cadre-client-member-backup.md).
 */
import type { MemberBackupModel } from '../../member-backup.js';
import { cadreAttempt } from '../../result.js';
import { createBackup, type BackupDeps } from './create.js';
import { openBackup, summaryOf } from './file.js';
import { restoreBackup, type RestoreDeps } from './restore.js';
import { backupStatus } from './status.js';

export type { BackupDeps } from './create.js';
export { MEMBER_BACKUP_PREFIX } from './file.js';

export function createMemberBackup(deps: BackupDeps & RestoreDeps): MemberBackupModel {
	return {
		create: opts => cadreAttempt(() => createBackup(deps, opts)),
		inspect: (text, passphrase) => cadreAttempt(async () => summaryOf(await openBackup(text, passphrase))),
		status: () => cadreAttempt(() => backupStatus(deps)),
		restore: (text, passphrase, opts) => cadreAttempt(() => restoreBackup(deps, text, passphrase, opts)),
	};
}
