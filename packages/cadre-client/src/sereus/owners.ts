/**
 * `client.owners` over the host's edge-node owner calls (`CadreHost.owners`) and `CadreNode.addOwner`.
 *
 * SECURITY: owner-key export text and grant text are secrets. Nothing here logs either; log the
 * public key or the grant's key.
 */
import {
	encodeOwnerKeyExport, exportOwnerKey as exportFromKeyStore, ed25519PublicKeyFromPrivate, parseNullableStoredDatetimeMs,
	readOwnerPrivateKey, type CadreNode, type OwnerGrantStatus,
} from '@serfab/cadre-core';
import { ownerFingerprint } from '../model.js';
import type { IssuedGrantStatus, OwnersModel } from '../owners.js';
import { cadreAttempt, CadreFailure } from '../result.js';
import type { CadreHost, CadreHostOwners } from './host.js';
import { grantWithMembers } from './credential-members.js';
import { withRedemptionFailures } from './redemption-errors.js';

export interface OwnersDeps {
	host: CadreHost;
	requireNode(): CadreNode;
	/** The addresses a grant names, in the person's order (`planBootstrap`); empty keeps cadre-core's. */
	members?: () => Promise<string[]>;
	now?: () => number;
}

/** A grant row's standing in the words `IssuedGrantStatus` uses. */
export function grantStatusOf(status: OwnerGrantStatus, nowMs: number): IssuedGrantStatus {
	const { grant } = status;
	const expiresAt = parseNullableStoredDatetimeMs(grant.expiresAt);
	const state: IssuedGrantStatus['state'] = status.withdrawn ? 'withdrawn'
		: expiresAt !== null && expiresAt <= nowMs ? 'expired'
		: grant.totalUses !== null && status.usesRecorded >= grant.totalUses ? 'used'
		: status.live ? 'live' : 'issuer-gone';
	return { key: grant.key, label: grant.label, expiresAt, state, usesRecorded: status.usesRecorded, uses: grant.totalUses };
}

export function createOwners({ host, requireNode, members = async () => [], now = Date.now }: OwnersDeps): OwnersModel {
	const owners = (): CadreHostOwners => {
		if (!host.owners) throw new CadreFailure('not-supported', 'This app does not give the client its owner-key calls.');
		return host.owners;
	};
	/** An owner call, with cadre-core's named refusals as failures. */
	const attempt = <T>(op: () => Promise<T>) => cadreAttempt(() => withRedemptionFailures(op));

	/** This device's key as export text, for a host without the edge node's export: from the host's own export or the key store. */
	async function exportWithoutEdge(opts: { label?: string; passphrase?: string }): Promise<{ publicKey: string; text: string }> {
		if (host.ownerKeyStore && !host.exportOwnerKey) {
			const { publicKey, exportText } = await exportFromKeyStore(host.ownerKeyStore, opts);
			return { publicKey, text: exportText };
		}
		const privateKeyB64 = host.exportOwnerKey ? await host.exportOwnerKey() : undefined;
		if (!privateKeyB64) throw new CadreFailure('not-supported', 'This device holds no owner key to export.');
		return { publicKey: ed25519PublicKeyFromPrivate(privateKeyB64), text: await encodeOwnerKeyExport({ privateKeyB64, ...opts }) };
	}

	return {
		list: () => attempt(async () => (await owners().listOwnerKeys()).map(k => ({
			key: k.key, fingerprint: ownerFingerprint(k.key), label: k.label, heldHere: k.heldHere, trusted: k.trusted, vouchedBy: k.vouchedBy,
		}))),

		add: (publicKey, opts = {}) => attempt(() => requireNode().addOwner(publicKey, opts)),

		exportKey: (opts = {}) => attempt(async () => {
			if (!host.owners) return await exportWithoutEdge(opts);
			// The edge node throws a plain error on an empty slot; read the slot first when the host names it.
			if (host.ownerKeyStore && await readOwnerPrivateKey(host.ownerKeyStore) === undefined) {
				throw new CadreFailure('not-supported', 'This device holds no owner key to export.');
			}
			const { publicKey, exportText } = await host.owners.exportOwnerKey(opts);
			return { publicKey, text: exportText };
		}),

		importKey: (text, passphrase) => attempt(async () => {
			const { publicKey, wired } = await owners().importOwnerKey(text.trim(), passphrase);
			return { publicKey, wired };
		}),

		planRemoval: key => attempt(async () => {
			const plan = await owners().planOwnerKeyRemoval(key);
			return {
				key,
				refusal: plan.refusal,
				dependents: { owners: [...plan.dependents.owners], peers: [...plan.dependents.peers] },
				revouchesOwnRow: plan.revouchesOwnRow,
				ownDependency: plan.ownDependency,
				grantsStopping: plan.grants.map(grant => grantStatusOf({ grant, live: true, withdrawn: false, usesRecorded: 0 }, now())),
			};
		}),

		remove: (key, opts = {}) => attempt(async () => {
			const result = await owners().removeOwner(key, opts.revouch ? { revouch: opts.revouch } : {});
			return { removed: result.removed, revouched: result.revouched.owners.length + result.revouched.peers.length };
		}),

		createGrant: (opts = {}) => attempt(async () => {
			if (opts.expiresInMs === null && opts.backup !== true) {
				throw new CadreFailure('not-supported', 'A grant that never expires is a backup: pass `backup: true` to mint one.');
			}
			const { grant, encoded, reach } = await owners().createOwnerGrant({
				...(opts.label !== undefined ? { label: opts.label } : {}),
				...(opts.expiresInMs !== undefined ? { expiresInMs: opts.expiresInMs } : {}),
				...(opts.uses !== undefined ? { uses: opts.uses } : {}),
			});
			return { text: grantWithMembers(encoded, await members()), key: grant.grant.key, reach, expiresAt: parseNullableStoredDatetimeMs(grant.grant.expiresAt), uses: grant.grant.totalUses };
		}),

		listGrants: () => attempt(async () => (await owners().listOwnerGrants()).map(s => grantStatusOf(s, now()))),

		withdrawGrant: key => attempt(() => owners().withdrawOwnerGrant(key)),

		redeemGrant: text => attempt(() => owners().redeemOwnerGrant(text.trim())),
	};
}
