/** `client.owners` over a stand-in for the edge node's owner calls. */
import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
	decodeOwnerKeyExport, ed25519PublicKeyFromPrivate, OwnerGrantRejectedError, OwnerKeyRemovalRefusedError, OwnerKeySlotOccupiedError,
	type CadreNode, type OwnerGrantStatus,
} from '@serfab/cadre-core';
import { createOwners, grantStatusOf } from '../../src/sereus/owners.js';
import type { CadreHost, CadreHostOwners } from '../../src/sereus/host.js';
import { key, storedIn } from './credential-fixtures.js';

const NOW = Date.parse('2027-01-01T00:00:00Z');

function hostWith(owners: Partial<CadreHostOwners>, extra: Partial<CadreHost> = {}): CadreHost {
	return { node: {} as CadreHost['node'], owners: owners as CadreHostOwners, ...extra };
}
const noNode = (): CadreNode => { throw new Error('no node in this test'); };
const errorOf = <T>(r: { ok: true; value: T } | { ok: false; error: { kind: string; reason?: string; retryable: boolean } }) => (r.ok ? null : r.error);

describe('owner grants', () => {
	const grantRow = (over: Partial<OwnerGrantStatus['grant']> = {}) => ({
		key: 'g1', label: null, expiresAt: storedIn(60_000), totalUses: 1, stampId: 's', issuerKey: key(), issuerSig: 'x', ...over,
	});

	it('mints with cadre-core defaults and reports what it made', async () => {
		let asked: unknown;
		const owners = createOwners({ host: hostWith({
			createOwnerGrant: async opts => {
				asked = opts;
				return { grant: { grant: grantRow() } as never, encoded: 'sereus-owner-grant:1.x', reach: 'anywhere' };
			},
		}), requireNode: noNode });
		const r = await owners.createGrant({ label: 'tablet' });
		expect(asked).toEqual({ label: 'tablet' });
		expect(r.ok && r.value).toMatchObject({ text: 'sereus-owner-grant:1.x', key: 'g1', reach: 'anywhere', uses: 1 });
	});

	it('refuses a grant that never expires unless it is a backup', async () => {
		const owners = createOwners({ host: hostWith({
			createOwnerGrant: async () => ({ grant: { grant: grantRow({ expiresAt: null }) } as never, encoded: 'x', reach: 'anywhere' }),
		}), requireNode: noNode });
		expect(errorOf(await owners.createGrant({ expiresInMs: null }))?.kind).toBe('not-supported');
		expect((await owners.createGrant({ expiresInMs: null, backup: true })).ok).toBe(true);
	});

	it('words each grant state', () => {
		const at = (over: Partial<OwnerGrantStatus>) => grantStatusOf({ grant: grantRow(), live: true, withdrawn: false, usesRecorded: 0, ...over }, Date.now()).state;
		expect(at({})).toBe('live');
		expect(at({ withdrawn: true })).toBe('withdrawn');
		expect(at({ usesRecorded: 1, live: false })).toBe('used');
		expect(at({ live: false })).toBe('issuer-gone');
		expect(grantStatusOf({ grant: grantRow({ expiresAt: '2026-12-31 00:00:00' }), live: false, withdrawn: false, usesRecorded: 0 }, NOW).state).toBe('expired');
	});

	it('maps a refused redemption to its code', async () => {
		const owners = createOwners({ host: hostWith({
			redeemOwnerGrant: async () => { throw new OwnerGrantRejectedError('grant-spent', 'spent'); },
		}), requireNode: noNode });
		expect(errorOf(await owners.redeemGrant('sereus-owner-grant:1.x'))).toMatchObject({ kind: 'join-refused', reason: 'grant-spent', retryable: false });
	});
});

describe('owner keys', () => {
	it('lists with fingerprints', async () => {
		const k = key();
		const owners = createOwners({ host: hostWith({
			listOwnerKeys: async () => [{ key: k, label: 'phone', vouchedBy: null, heldHere: true, trusted: true }],
		}), requireNode: noNode });
		const r = await owners.list();
		expect(r.ok && r.value).toEqual([{ key: k, fingerprint: k.slice(0, 8), label: 'phone', heldHere: true, trusted: true, vouchedBy: null }]);
	});

	it('maps removal and import refusals', async () => {
		const owners = createOwners({ host: hostWith({
			removeOwner: async k => { throw new OwnerKeyRemovalRefusedError(k, 'alone'); },
			importOwnerKey: async () => { throw new OwnerKeySlotOccupiedError('owner' as never, 'occupied'); },
		}), requireNode: noNode });
		expect(errorOf(await owners.remove('k'))).toMatchObject({ kind: 'owner-refused', reason: 'alone', retryable: true });
		expect(errorOf(await owners.importKey('sereus-owner-key:1.x'))).toMatchObject({ kind: 'owner-refused', reason: 'slot-occupied' });
	});

	it("exports the host's own key as the kit's text, not the raw value", async () => {
		const seed = randomBytes(32).toString('base64url');
		const owners = createOwners({ host: { node: {} as CadreHost['node'], exportOwnerKey: async () => seed }, requireNode: noNode });
		const r = await owners.exportKey({ label: 'paper' });
		if (!r.ok) throw new Error(r.error.message);
		expect(r.value.publicKey).toBe(ed25519PublicKeyFromPrivate(seed));
		expect(await decodeOwnerKeyExport(r.value.text)).toMatchObject({ locked: false, privateKeyB64: seed, label: 'paper' });
	});

	it('says there is nothing to export on a device without an owner key', async () => {
		const owners = createOwners({ host: { node: {} as CadreHost['node'] }, requireNode: noNode });
		expect(errorOf(await owners.exportKey())?.kind).toBe('not-supported');
	});

	it('answers not-supported without the edge node calls', async () => {
		const owners = createOwners({ host: { node: {} as CadreHost['node'] }, requireNode: noNode });
		expect(errorOf(await owners.list())?.kind).toBe('not-supported');
	});
});
