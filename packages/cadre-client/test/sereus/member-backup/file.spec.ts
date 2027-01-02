import { describe, expect, it } from 'vitest';
import { encodeBackup, MEMBER_BACKUP_PREFIX, openBackup, summaryOf, type MemberBackupPayload } from '../../../src/sereus/member-backup/file.js';
import { CadreFailure } from '../../../src/result.js';

const PEER = '12D3KooWRBhwfeP2Y7TCx1SM6s6rBVBkqQGzTVSbXLATYF2GtW5L';

function payload(extra: Partial<MemberBackupPayload> = {}): MemberBackupPayload {
	return {
		format: 'sereus-member-backup', version: 1, createdAt: 1_800_000_000_000,
		createdBy: { peerId: 'phone' },
		party: { partyId: 'party-1', ownerKeys: ['k1'], machines: [{ peerId: PEER, addrs: [`/dns4/home.example/tcp/443/wss/p2p/${PEER}`], alwaysOn: true }], relays: [] },
		credentials: { backupOwnerKey: 'sereus-owner-key:1.secret' },
		preferences: { cadronNames: { [PEER]: 'home server' }, preferred: [PEER] },
		...extra,
	};
}

async function refusal(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (err) {
		if (err instanceof CadreFailure) return `${err.cadreError.kind}/${err.cadreError.reason}`;
		throw err;
	}
	return 'none';
}

describe('member backup file', () => {
	it('round-trips under its passphrase and names what it holds', async () => {
		const text = await encodeBackup(payload(), 'plum tree');
		expect(text.startsWith(MEMBER_BACKUP_PREFIX)).toBe(true);
		expect(text).not.toContain('secret');
		const opened = await openBackup(text, 'plum tree');
		expect(opened).toEqual(payload());
		expect(summaryOf(opened)).toMatchObject({
			partyId: 'party-1', createdBy: 'phone', modes: ['backup-owner-key', 'preferences'],
			machines: [{ peerId: PEER, name: 'home server', alwaysOn: true }], strands: [], extensions: [],
		});
	});

	it('refuses a wrong passphrase, another text, a newer version and damage by reason', async () => {
		const text = await encodeBackup(payload(), 'plum tree');
		expect(await refusal(openBackup(text, 'pear'))).toBe('backup-invalid/wrong-passphrase');
		expect(await refusal(openBackup('sereus-owner-grant:1.abc', 'plum tree'))).toBe('backup-invalid/not-a-backup');
		expect(await refusal(openBackup('sereus-member-backup:2.abc', 'plum tree'))).toBe('backup-invalid/version-unsupported');
		expect(await refusal(openBackup(`${MEMBER_BACKUP_PREFIX}!!`, 'plum tree'))).toBe('backup-invalid/damaged');
	});

	it('refuses a payload with no way back in', async () => {
		const text = await encodeBackup(payload({ credentials: {} }), 'plum tree');
		expect(await refusal(openBackup(text, 'plum tree'))).toBe('backup-invalid/no-way-in');
	});
});
