/**
 * What a screen shows from the entries read: the apps, the cadres merged across the apps that
 * describe them, and the published settings (docs/design/cadre-client-shared-folder.md → "Several
 * writers, one thing", "Stale entries").
 */

import type { AppEntry, CadreEntry, CadronFact, FolderGrant, SettingEntry } from './entries.js';
import type { ReadEntry } from './folder.js';

/** An `apps` entry older than this is from an app no longer in use, and is not shown. */
export const APP_ENTRY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** An app on this device, as its newest notice describes it. */
export type FolderApp = AppEntry['app'] & Pick<AppEntry, 'partyId' | 'role' | 'answers' | 'updatedAt'> & { peerId: string };

/** A cadron of a merged cadre. */
export type FolderCadron = Omit<CadronFact, 'removed'>;

/** A cadre, merged from every app that describes it. */
export interface FolderCadre {
	partyId: string;
	name?: string;
	ownerFingerprint?: string;
	/** Live cadrons, newest field values; one an app recorded as removed is left out. */
	cadrons: FolderCadron[];
	/** The apps that describe it, newest first. */
	describedBy: Array<{ peerId: string; app: string; updatedAt: number }>;
	/** A grant still within its time and uses, from the newest entry carrying one. */
	grant?: FolderGrant;
}

/** A published setting, and whether this app published it (its app id, from any install). */
export type FolderSetting = SettingEntry & { mine: boolean };

/** The apps, newest first, one per writer, without stale ones. */
export function appsView(read: ReadEntry[], now: number): FolderApp[] {
	return read
		.map(r => r.entry as AppEntry)
		.filter(e => now - e.updatedAt <= APP_ENTRY_MAX_AGE_MS)
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.map(e => ({
			...e.app, peerId: e.writer.peerId, updatedAt: e.updatedAt,
			...(e.partyId ? { partyId: e.partyId } : {}), ...(e.role ? { role: e.role } : {}), ...(e.answers ? { answers: e.answers } : {}),
		}));
}

/** The newest value of one optional field across entries. */
function newestField<K extends 'name' | 'ownerFingerprint'>(entries: CadreEntry[], key: K): CadreEntry[K] {
	return entries.find(e => e[key] !== undefined)?.[key];
}

/** One cadron's facts from several apps, merged per field, newest first. */
function mergeCadron(facts: CadronFact[]): CadronFact {
	const newest = [...facts].sort((a, b) => b.updatedAt - a.updatedAt);
	const pick = <K extends keyof CadronFact>(key: K) => newest.find(f => f[key] !== undefined)?.[key];
	const [head] = newest as [CadronFact, ...CadronFact[]];
	const name = pick('name');
	const source = pick('source');
	const alwaysOn = pick('alwaysOn');
	return {
		peerId: head.peerId, addrs: head.addrs, updatedAt: head.updatedAt,
		...(name !== undefined ? { name } : {}), ...(source !== undefined ? { source } : {}),
		...(alwaysOn !== undefined ? { alwaysOn } : {}), ...(head.removed ? { removed: true } : {}),
	};
}

/** The live cadrons across entries: the union by peer id, each merged; the newest word on removal wins. */
function mergeCadrons(entries: CadreEntry[]): FolderCadron[] {
	const byPeer = new Map<string, CadronFact[]>();
	for (const fact of entries.flatMap(e => e.cadrons)) byPeer.set(fact.peerId, [...(byPeer.get(fact.peerId) ?? []), fact]);
	return [...byPeer.values()]
		.map(mergeCadron)
		.filter(c => !c.removed)
		.map(({ removed: _removed, ...live }) => live);
}

/** A grant that can still be used: within its time and with uses left. */
function liveGrant(entries: CadreEntry[], now: number): FolderGrant | undefined {
	return entries.find(e => e.grant && e.grant.expiresAt > now && e.grant.uses > 0)?.grant;
}

/** The cadres, one per party id, each merged from the apps that describe it. */
export function cadresView(read: ReadEntry[], now: number): FolderCadre[] {
	const byParty = new Map<string, CadreEntry[]>();
	for (const e of read.map(r => r.entry as CadreEntry)) byParty.set(e.partyId, [...(byParty.get(e.partyId) ?? []), e]);
	return [...byParty.entries()].map(([partyId, list]) => {
		const entries = list.sort((a, b) => b.updatedAt - a.updatedAt);
		const name = newestField(entries, 'name');
		const ownerFingerprint = newestField(entries, 'ownerFingerprint');
		const grant = liveGrant(entries, now);
		return {
			partyId, cadrons: mergeCadrons(entries),
			describedBy: entries.map(e => ({ peerId: e.writer.peerId, app: e.writer.app, updatedAt: e.updatedAt })),
			...(name !== undefined ? { name } : {}), ...(ownerFingerprint !== undefined ? { ownerFingerprint } : {}),
			...(grant ? { grant } : {}),
		};
	});
}

/** The settings of one kind, newest first, this app's own (from any install of it) marked. */
export function settingsView(read: ReadEntry[], ownAppId: string): FolderSetting[] {
	return read
		.map(r => r.entry as SettingEntry)
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.map(e => ({ ...e, mine: e.publishedBy.app === ownAppId }));
}

/**
 * What to offer the person for one published setting, given their remembered answer: `reload`
 * this app's own from an earlier install, `import` another app's, `update` one answered before that
 * changed since, or nothing (docs/design/cadre-client-shared-folder.md → "Publishing and importing
 * settings"). Every framework's screen asks the same question for the same state.
 */
export type SettingOffer = 'reload' | 'import' | 'update';

export function settingOffer(setting: FolderSetting, choice: { answer?: string; changedSince: boolean }): SettingOffer | null {
	if (choice.answer === undefined) return setting.mine ? 'reload' : 'import';
	return choice.changedSince ? 'update' : null;
}

/** Offers in the order to show them: this app's own (reload) before other apps'. */
export function offerOrder(settings: readonly FolderSetting[]): FolderSetting[] {
	return [...settings].sort((a, b) => Number(b.mine) - Number(a.mine));
}
