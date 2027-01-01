/** Well-formed credentials for tests: random keys, unsigned (nothing here verifies a signature). */
import { randomBytes } from 'node:crypto';
import { encodeCadreInvitation, encodeCadreJoinRequest, encodeOwnerGrant, encodeOwnerKeyExport } from '@serfab/cadre-core';

export const key = () => randomBytes(32).toString('base64url');
/** A stored datetime (`YYYY-MM-DD HH:MM:SS`, UTC) `ms` from now. */
export const storedIn = (ms: number) => new Date(Date.now() + ms).toISOString().replace('T', ' ').slice(0, 19);

export const MEMBER = '/dns4/home.example/tcp/4001/ws/p2p/12D3KooWRBhwfeP2Y7TCx1SM6s6rBVBkqQGzTVSbXLATYF2GtW5L';
export const REQUESTER = '12D3KooWGzBvTrxdYUUX6nhVZ4U2xXVBvb5KzUnB1mbLCqnbhcFq';

export function invitationText(opts: { partyId?: string; peerId?: string | null; expiresInMs?: number | null } = {}): string {
	return encodeCadreInvitation({
		v: 1, partyId: opts.partyId ?? 'party-a', invitePrivateKey: key(),
		invite: {
			key: key(), peerId: opts.peerId ?? null,
			expiresAt: opts.expiresInMs === null ? null : storedIn(opts.expiresInMs ?? 60_000),
			totalUses: 1, stampId: 'stamp-1', issuerKey: key(), issuerSig: 'sig',
		},
		ownerKeys: [key()], members: [MEMBER],
	});
}

export function grantText(opts: { partyId?: string; expiresInMs?: number | null; label?: string | null } = {}): string {
	return encodeOwnerGrant({
		v: 1, partyId: opts.partyId ?? 'party-a', grantPrivateKey: key(),
		grant: {
			key: key(), label: opts.label ?? null,
			expiresAt: opts.expiresInMs === null ? null : storedIn(opts.expiresInMs ?? 60_000),
			totalUses: 1, stampId: 'stamp-1', issuerKey: key(), issuerSig: 'sig',
		},
		ownerKeys: [key()], members: [MEMBER],
	});
}

export const joinRequestText = (appName = 'Chat') => encodeCadreJoinRequest({ v: 1, peerId: REQUESTER, appName });

export const ownerKeyText = (passphrase?: string): Promise<string> => encodeOwnerKeyExport({ privateKeyB64: key(), ...(passphrase ? { passphrase } : {}) });
