/**
 * How up to date this device's last backup is (docs/design/cadre-client-member-backup.md →
 * "Freshness"): the remembered summary compared with the running node, each difference a reason an
 * app words, marked urgent when the backup may no longer restore.
 */
import type { CadreNode } from '@serfab/cadre-core';
import type { MemberBackupStatus } from '../../member-backup.js';
import type { CadreMachine } from '../../model.js';
import type { OwnersModel } from '../../owners.js';
import { cadreValue } from '../../result.js';
import { readLastBackup, type LastBackup } from './last-backup.js';
import type { BackupDeps } from './create.js';

type Reason = MemberBackupStatus['reasons'][number];

/** The strands the party lists now, founded and joined. */
async function currentStrandIds(node: CadreNode): Promise<string[]> {
	const db = node.getControlDatabase();
	if (!db) return [];
	return [...await db.queryStrands(), ...await db.queryJoinedStrands()].map(s => s.Id);
}

async function strandReasons(node: CadreNode, last: LastBackup): Promise<Reason[]> {
	const layer = last.modes.includes('strand-layer');
	const ids = await currentStrandIds(node);
	const reasons: Reason[] = [];
	const added = ids.filter(id => !last.strandIds.includes(id));
	if (added.length) reasons.push({ code: 'strand-added', urgent: layer, detail: added.join(', ') });
	if (last.strandIds.some(id => !ids.includes(id))) reasons.push({ code: 'strand-removed', urgent: false });
	const db = node.getControlDatabase();
	for (const [id, stamp] of Object.entries(last.keyStamps)) {
		if (ids.includes(id) && await db?.queryStrandPartyKeyStampId(id) !== stamp) {
			reasons.push({ code: 'key-replaced', urgent: layer, detail: id });
			break;
		}
	}
	return reasons;
}

async function credentialReasons(owners: OwnersModel, last: LastBackup): Promise<Reason[]> {
	const reasons: Reason[] = [];
	if (last.backupOwnerKey && !cadreValue(await owners.list()).some(k => k.key === last.backupOwnerKey)) {
		reasons.push({ code: 'backup-key-removed', urgent: true });
	}
	if (last.ownerGrantKey) {
		const grant = cadreValue(await owners.listGrants()).find(g => g.key === last.ownerGrantKey);
		if (grant?.state !== 'live') reasons.push({ code: 'grant-spent', urgent: !last.backupOwnerKey });
	}
	return reasons;
}

/** Urgent when no always-on machine the backup names is still here at one of the addresses it recorded. */
function machineReasons(list: CadreMachine[], last: LastBackup): Reason[] {
	if (Object.keys(last.machines).length === 0) return [];
	const live = new Map(list.filter(m => !m.thisDevice).map(m => [m.peerId, new Set(m.addresses)]));
	const anyStill = Object.entries(last.machines).some(([peerId, addrs]) => addrs.split(' ').some(a => live.get(peerId)?.has(a)));
	return anyStill ? [] : [{ code: 'machines-changed', urgent: true }];
}

export async function backupStatus(deps: BackupDeps): Promise<MemberBackupStatus> {
	const last = await readLastBackup(deps.host.nodeLocalRecords?.());
	if (!last) return { upToDate: false, reasons: [{ code: 'none', urgent: true }], lastCreatedAt: null };
	if (last.partyId !== deps.host.node.partyId()) {
		return { upToDate: false, reasons: [{ code: 'party-changed', urgent: true }], lastCreatedAt: last.createdAt };
	}
	const node = deps.requireNode();
	const reasons = [
		...await credentialReasons(deps.owners, last),
		...await strandReasons(node, last),
		...machineReasons(await deps.machines(), last),
	];
	return { upToDate: !reasons.some(r => r.urgent), reasons, lastCreatedAt: last.createdAt };
}
