import type { AppEntry, CadreEntry, CadronFact, SettingEntry } from '../../src/shared-folder/index.js';

export const NOW = 1_800_000_000_000;
export const PARTY = 'party-1';

export function envelope(peerId: string, updatedAt = NOW, app = `org.example.${peerId}`) {
	return { format: 'sereus-folder-entry', version: 1, updatedAt, writer: { peerId, app } } as const;
}

export function appEntry(peerId: string, updatedAt = NOW): AppEntry {
	return { ...envelope(peerId, updatedAt), kind: 'app', app: { id: `org.example.${peerId}`, name: peerId.toUpperCase(), scheme: peerId }, partyId: PARTY, role: 'owner' };
}

export function cadron(peerId: string, updatedAt = NOW, extra: Partial<CadronFact> = {}): CadronFact {
	return { peerId, addrs: [`/dns4/${peerId}.example/tcp/1/ws/p2p/${peerId}`], updatedAt, ...extra };
}

export function cadreEntry(writer: string, cadrons: CadronFact[], updatedAt = NOW, extra: Partial<CadreEntry> = {}): CadreEntry {
	return { ...envelope(writer, updatedAt), kind: 'cadre', partyId: PARTY, cadrons, ...extra };
}

export function settingEntry(writer: string, entryId: string, updatedAt = NOW, body: Record<string, unknown> = { apiKey: 'k' }): SettingEntry {
	return { ...envelope(writer, updatedAt), kind: 'ai', entryId, label: `Key ${entryId}`, publishedBy: { app: `org.example.${writer}`, name: writer }, body };
}
