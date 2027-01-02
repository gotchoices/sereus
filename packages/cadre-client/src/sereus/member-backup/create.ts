/**
 * Making a member backup (docs/design/cadre-client-member-backup.md → "Creating a backup"): read
 * what the chosen modes need from the running node, mint the backup owner key or grant, seal, and
 * only then retire the previous backup's key and grant, so a failure midway never leaves the
 * person without a live backup.
 *
 * SECURITY: the backup key's seed exists only in the sealed text; nothing here keeps or logs it.
 */
import {
	createOwnerKey, encodeOwnerKeyExport, exportExtensionBundle, exportStrandBundle, InMemoryKeyStore, readOwnerPrivateKey,
	ed25519PublicKeyFromPrivate, type CadreNode,
} from '@serfab/cadre-core';
import type { CadronPreferences } from '../../bootstrap.js';
import { DEFAULT_BACKUP_MODES, type BackupMode, type CreatedBackup } from '../../member-backup.js';
import type { CadreMachine } from '../../model.js';
import type { OwnersModel } from '../../owners.js';
import { CadreFailure, cadreValue } from '../../result.js';
import type { CadreHost } from '../host.js';
import { encodeBackup, fitsQr, summaryOf, type MemberBackupPayload } from './file.js';
import { readLastBackup, writeLastBackup, type LastBackup } from './last-backup.js';

export interface BackupDeps {
	host: CadreHost;
	requireNode(): CadreNode;
	owners: OwnersModel;
	machines(): Promise<CadreMachine[]>;
	preferences(): Promise<CadronPreferences>;
	app?: { id: string; name: string };
	now?: () => number;
}

export interface CreateOptions {
	passphrase: string;
	label?: string;
	modes?: readonly BackupMode[];
	retirePrevious?: boolean;
}

/** "Backup, 2027-01-02": the default label on the backup key or grant. */
const defaultLabel = (now: number) => `Backup, ${new Date(now).toISOString().slice(0, 10)}`;

/** A fresh owner key made the way cadre-core makes one, held only in memory. */
async function freshOwnerKey(): Promise<{ privateKeyB64: string; publicKey: string }> {
	const store = new InMemoryKeyStore();
	await createOwnerKey(store);
	const privateKeyB64 = (await readOwnerPrivateKey(store))!;
	return { privateKeyB64, publicKey: ed25519PublicKeyFromPrivate(privateKeyB64) };
}

/** The other machines, always-on first, as the file lists them. */
function partyMachines(list: CadreMachine[], names: Record<string, string>): MemberBackupPayload['party']['machines'] {
	return list
		.filter(m => !m.thisDevice)
		.sort((a, b) => Number(b.alwaysOn === true) - Number(a.alwaysOn === true))
		.map(m => ({ peerId: m.peerId, addrs: [...m.addresses], alwaysOn: m.alwaysOn === true, ...(m.name ?? names[m.peerId] ? { name: m.name ?? names[m.peerId] } : {}) }));
}

/** Each strand's app id, where the running strand names it. */
function strandApps(node: CadreNode, strandIds: string[]): Record<string, string> {
	const apps: Record<string, string> = {};
	for (const id of strandIds) {
		const sAppId = node.getStrand(id)?.sAppInfo?.id;
		if (sAppId) apps[id] = sAppId;
	}
	return apps;
}

/** Each strand's party-key stamp, for `key-replaced`. */
async function keyStamps(node: CadreNode, strandIds: string[]): Promise<Record<string, string>> {
	const db = node.getControlDatabase();
	const stamps: Record<string, string> = {};
	for (const id of strandIds) {
		const stamp = await db?.queryStrandPartyKeyStampId(id);
		if (stamp) stamps[id] = stamp;
	}
	return stamps;
}

export const machineFingerprints = (machines: MemberBackupPayload['party']['machines']) =>
	Object.fromEntries(machines.filter(m => m.alwaysOn).map(m => [m.peerId, [...m.addrs].sort().join(' ')]));

export async function createBackup(deps: BackupDeps, opts: CreateOptions): Promise<CreatedBackup> {
	const now = (deps.now ?? Date.now)();
	const modes = new Set(opts.modes ?? DEFAULT_BACKUP_MODES);
	const node = deps.requireNode();
	const peerId = node.peerId?.toString();
	const partyId = deps.host.node.partyId();
	if (!peerId) throw new CadreFailure('unavailable', 'The cadre node is not running yet.');
	if (!partyId || !deps.host.owners || !deps.host.node.ownerEnrolled()) {
		throw new CadreFailure('not-supported', 'Only a device that is an owner of the cadre can make a backup', { reason: 'not-an-owner' });
	}
	if (!modes.has('backup-owner-key') && !modes.has('owner-grant')) throw new CadreFailure('backup-invalid', 'A backup needs a way back in: the backup owner key or a grant', { reason: 'no-way-in' });
	if (modes.has('device-identity') && !deps.host.exportIdentityKey) throw new CadreFailure('not-supported', 'This app does not give the client its identity key');

	const [list, prefs, ownerRows, relays] = await Promise.all([deps.machines(), deps.preferences(), deps.owners.list(), deps.host.node.getRelayAddrs()]);
	const label = opts.label ?? defaultLabel(now);
	const payload: MemberBackupPayload = {
		format: 'sereus-member-backup', version: 1, createdAt: now,
		createdBy: { peerId, ...(deps.app ? { app: deps.app } : {}) },
		party: { partyId, ownerKeys: cadreValue(ownerRows).map(k => k.key), machines: partyMachines(list, prefs.names), relays },
		credentials: {},
	};
	const last: LastBackup = { createdAt: now, partyId, modes: [...modes], strandIds: [], keyStamps: {}, machines: machineFingerprints(payload.party.machines) };

	if (modes.has('backup-owner-key')) {
		const key = await freshOwnerKey();
		await node.addOwner(key.publicKey, { label });
		payload.credentials.backupOwnerKey = await encodeOwnerKeyExport({ privateKeyB64: key.privateKeyB64, label });
		payload.party.ownerKeys = [...new Set([...payload.party.ownerKeys, key.publicKey])];
		last.backupOwnerKey = key.publicKey;
	}
	if (modes.has('owner-grant')) {
		const grant = cadreValue(await deps.owners.createGrant({ label, expiresInMs: null, uses: 1, backup: true }));
		payload.credentials.ownerGrant = grant.text;
		payload.credentials.ownerGrantKey = grant.key;
		last.ownerGrantKey = grant.key;
	}
	if (modes.has('strand-layer')) {
		const [strands, extensions] = await Promise.all([exportStrandBundle(node), exportExtensionBundle(node)]);
		const ids = strands.strands.map(e => e.row.Id);
		payload.strandLayer = { strands, extensions, apps: strandApps(node, ids) };
		last.strandIds = ids;
		last.keyStamps = await keyStamps(node, ids);
	}
	if (modes.has('device-identity')) {
		const identityKey = await deps.host.exportIdentityKey!();
		if (identityKey) payload.device = { identityKey };
	}
	if (modes.has('preferences')) payload.preferences = { cadronNames: prefs.names, preferred: prefs.preferred };

	const text = await encodeBackup(payload, opts.passphrase);
	const records = deps.host.nodeLocalRecords?.();
	if (opts.retirePrevious !== false) await retirePrevious(deps.owners, await readLastBackup(records), last);
	await writeLastBackup(records, last);
	const warnings: CreatedBackup['warnings'] = [];
	if (!payload.strandLayer && !payload.party.machines.some(m => m.alwaysOn)) warnings.push('no-way-back');
	if (!payload.credentials.backupOwnerKey) warnings.push('grant-only');
	return { text, summary: summaryOf(payload), fitsQr: fitsQr(text), warnings };
}

/** Remove the previous backup key and withdraw its grant; a failure is logged and leaves the new backup standing. */
async function retirePrevious(owners: OwnersModel, previous: LastBackup | null, next: LastBackup): Promise<void> {
	if (!previous || previous.partyId !== next.partyId) return;
	if (previous.backupOwnerKey && previous.backupOwnerKey !== next.backupOwnerKey) {
		const removed = await owners.remove(previous.backupOwnerKey);
		if (!removed.ok && removed.error.reason !== 'unknown') console.warn('[cadre-client] the previous backup key was not removed:', removed.error.message);
	}
	if (previous.ownerGrantKey && previous.ownerGrantKey !== next.ownerGrantKey) {
		const withdrawn = await owners.withdrawGrant(previous.ownerGrantKey);
		if (!withdrawn.ok) console.warn('[cadre-client] the previous backup grant was not withdrawn:', withdrawn.error.message);
	}
}
