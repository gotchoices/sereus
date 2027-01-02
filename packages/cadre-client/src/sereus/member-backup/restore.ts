/**
 * Restoring through a surviving machine (docs/design/cadre-client-member-backup.md → "Restore
 * through a surviving machine"): open the backup, join its cadre with the backup owner key's
 * one-use grant (or the backup grant), wait for its strands, and bring back the person's cadron
 * preferences. Restoring into a new cadre, when no machine survives, is not built.
 *
 * SECURITY: the backup's text, its keys and the passphrase are never logged.
 */
import type { CadreNode } from '@serfab/cadre-core';
import type { JoinModel } from '../../join.js';
import type { RestoreOptions, RestoreOutcome } from '../../member-backup.js';
import type { InvitationsModel } from '../../model.js';
import { CadreFailure, cadreValue } from '../../result.js';
import type { CadreHost } from '../host.js';
import { openBackup, type MemberBackupPayload } from './file.js';
import { selfGrant } from './self-grant.js';

export interface RestoreDeps {
	host: CadreHost;
	join: JoinModel;
	invitations: Pick<InvitationsModel, 'setPreferences'>;
	identityPeerId(): Promise<string | null>;
}

const STRAND_POLL_MS = 2000;
const DEFAULT_STRAND_WAIT_MS = 120_000;

/** The strands the party lists on this node, founded and joined. */
async function listedStrands(node: CadreNode | null): Promise<Set<string>> {
	const db = node?.getControlDatabase();
	if (!db) return new Set();
	return new Set([...await db.queryStrands(), ...await db.queryJoinedStrands()].map(s => s.Id));
}

/** Refuse a device whose own cadre holds strands: restoring would leave them behind. */
async function refuseIfNotEmpty(host: CadreHost, partyId: string): Promise<void> {
	const running = host.node.partyId();
	if (!running || running === partyId) return;
	if ((await listedStrands(host.node.node)).size > 0) {
		throw new CadreFailure('restore-not-empty', 'This device holds strands of a cadre of its own; join that cadre to yours instead, or restore on a fresh install');
	}
}

/** Poll until every strand the backup names is listed, or the wait ends. */
async function waitForStrands(host: CadreHost, ids: string[], waitMs: number, signal?: AbortSignal): Promise<Set<string>> {
	const until = Date.now() + waitMs;
	let listed = await listedStrands(host.node.node);
	while (ids.some(id => !listed.has(id)) && Date.now() < until && !signal?.aborted) {
		await new Promise<void>(resolve => setTimeout(resolve, STRAND_POLL_MS));
		listed = await listedStrands(host.node.node);
	}
	return listed;
}

/** The credential to join with: the backup key's grant for this device, else the backup grant. */
async function credentialOf(payload: MemberBackupPayload, identityPeerId: () => Promise<string | null>): Promise<string> {
	if (payload.credentials.backupOwnerKey) {
		const peerId = await identityPeerId();
		if (!peerId) throw new CadreFailure('not-supported', 'This app does not give the client its identity.');
		return selfGrant(payload, peerId);
	}
	return payload.credentials.ownerGrant!;
}

export async function restoreBackup(deps: RestoreDeps, text: string, passphrase: string, opts: RestoreOptions = {}): Promise<RestoreOutcome> {
	if (opts.path === 'new-cadre') throw new CadreFailure('not-supported', 'Restoring into a new cadre is not built yet');
	const payload = await openBackup(text, passphrase);
	const { partyId } = payload.party;
	await refuseIfNotEmpty(deps.host, partyId);
	const joined = cadreValue(await deps.join.join(await credentialOf(payload, deps.identityPeerId), {
		...(opts.signal ? { signal: opts.signal } : {}), relayAddrs: payload.party.relays,
	}));
	const strands = payload.strandLayer?.strands.strands.map(e => e.row.Id) ?? [];
	const listed = await waitForStrands(deps.host, strands, opts.strandWaitMs ?? DEFAULT_STRAND_WAIT_MS, opts.signal);
	if (payload.preferences) await deps.invitations.setPreferences({ names: payload.preferences.cadronNames, preferred: payload.preferences.preferred });
	const apps = payload.strandLayer?.apps ?? {};
	return {
		path: 'surviving-machine', partyId, asOwner: joined.asOwner, answeredBy: joined.answeredBy,
		strands: strands.map(strandId => ({ strandId, state: listed.has(strandId) ? 'present' : 'missing', ...(apps[strandId] ? { sAppId: apps[strandId] } : {}) })),
		lostMachine: payload.createdBy.peerId,
		next: ['retire-lost-machine', 'new-backup'],
	};
}
