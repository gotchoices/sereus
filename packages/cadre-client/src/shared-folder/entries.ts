/**
 * The entries the Sereus folder holds, and how a file's text is judged
 * (docs/design/cadre-client-shared-folder.md → "Entries"). Any app from any publisher may have
 * written a file, so a reader trusts nothing in it: each field is checked, unknown fields are
 * ignored, and anything that does not check out is skipped rather than half-read.
 */

import type { SettingKind } from './names.js';

/** What every entry carries. */
export interface EntryEnvelope {
	format: 'sereus-folder-entry';
	version: 1;
	/** Epoch ms; per field, the newest wins when several apps describe one thing. */
	updatedAt: number;
	writer: { peerId: string; app: string };
}

/** `apps`: one app instance says it is here. */
export interface AppEntry extends EntryEnvelope {
	kind: 'app';
	app: { id: string; name: string; scheme?: string; platform?: string; store?: string };
	partyId?: string;
	role?: 'owner' | 'member';
	/** What the app answers by link, such as `join-request-link`. */
	answers?: string[];
}

/** One cadron as one app knows it. `removed` records that the app learned it left the cadre. */
export interface CadronFact {
	peerId: string;
	name?: string;
	/** How it came: `cadre-host`, `provider`, `cadre-cli`; for display only. */
	source?: string;
	addrs: string[];
	alwaysOn?: boolean;
	removed?: boolean;
	updatedAt: number;
}

/** A join grant while the person lets other apps join: exactly one of `text` and `locked`. */
export interface FolderGrant {
	key: string;
	expiresAt: number;
	uses: number;
	text?: string;
	locked?: { kdf: Record<string, unknown>; nonce: string; sealed: string };
}

/** `cadres`: what one app knows of a cadre and its cadrons. */
export interface CadreEntry extends EntryEnvelope {
	kind: 'cadre';
	partyId: string;
	ownerFingerprint?: string;
	name?: string;
	cadrons: CadronFact[];
	grant?: FolderGrant;
}

/** A published setting: what the person chose to share with all their Sereus apps. */
export interface SettingEntry extends EntryEnvelope {
	kind: SettingKind | string;
	entryId: string;
	label: string;
	publishedBy: { app: string; name: string };
	/** The setting itself, in the kind's own shape; secrets in it are in the clear. */
	body: Record<string, unknown>;
}

export type FolderEntry = AppEntry | CadreEntry | SettingEntry;

/** The largest file a reader opens. */
export const MAX_ENTRY_BYTES = 64 * 1024;
/** How far in the future an `updatedAt` may be before the entry is ignored. */
export const MAX_CLOCK_SKEW_MS = 60_000;

type Fields = Record<string, unknown>;

const isFields = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown, max = 512): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const optional = <T>(v: unknown, check: (x: unknown) => x is T): v is T | undefined => v === undefined || check(v);
const isTexts = (v: unknown, max = 512): v is string[] => Array.isArray(v) && v.length <= 64 && v.every(x => isText(x, max));

/** The envelope's checks, shared by every kind; `now` bounds `updatedAt`. */
function envelopeOf(f: Fields, kind: string, now: number): EntryEnvelope | undefined {
	if (f.format !== 'sereus-folder-entry' || f.version !== 1 || f.kind !== kind) return undefined;
	if (!isTime(f.updatedAt) || f.updatedAt > now + MAX_CLOCK_SKEW_MS) return undefined;
	const w = f.writer;
	if (!isFields(w) || !isText(w.peerId, 128) || !isText(w.app, 256)) return undefined;
	return { format: 'sereus-folder-entry', version: 1, updatedAt: f.updatedAt, writer: { peerId: w.peerId, app: w.app } };
}

function appOf(f: Fields, envelope: EntryEnvelope): AppEntry | undefined {
	const a = f.app;
	if (!isFields(a) || !isText(a.id, 256) || !isText(a.name, 128)) return undefined;
	if (!optional(a.scheme, isText) || !optional(a.platform, isText) || !optional(a.store, isText)) return undefined;
	if (!optional(f.partyId, isText) || !optional(f.answers, isTexts)) return undefined;
	if (f.role !== undefined && f.role !== 'owner' && f.role !== 'member') return undefined;
	return {
		...envelope, kind: 'app',
		app: { id: a.id, name: a.name, ...(a.scheme ? { scheme: a.scheme } : {}), ...(a.platform ? { platform: a.platform } : {}), ...(a.store ? { store: a.store } : {}) },
		...(f.partyId ? { partyId: f.partyId } : {}),
		...(f.role ? { role: f.role } : {}),
		...(f.answers ? { answers: f.answers } : {}),
	};
}

function cadronOf(v: unknown): CadronFact | undefined {
	if (!isFields(v) || !isText(v.peerId, 128) || !isTexts(v.addrs, 1024) || !isTime(v.updatedAt)) return undefined;
	if (!optional(v.name, isText) || !optional(v.source, isText)) return undefined;
	if (v.alwaysOn !== undefined && typeof v.alwaysOn !== 'boolean') return undefined;
	if (v.removed !== undefined && typeof v.removed !== 'boolean') return undefined;
	return {
		peerId: v.peerId, addrs: v.addrs, updatedAt: v.updatedAt,
		...(v.name ? { name: v.name } : {}), ...(v.source ? { source: v.source } : {}),
		...(v.alwaysOn !== undefined ? { alwaysOn: v.alwaysOn } : {}), ...(v.removed ? { removed: true } : {}),
	};
}

function grantOf(v: unknown): FolderGrant | undefined {
	if (!isFields(v) || !isText(v.key, 256) || !isTime(v.expiresAt)) return undefined;
	if (typeof v.uses !== 'number' || !Number.isSafeInteger(v.uses) || v.uses < 0) return undefined;
	const hasText = v.text !== undefined;
	const hasLocked = v.locked !== undefined;
	if (hasText === hasLocked) return undefined;
	if (hasText) return isText(v.text, 8192) ? { key: v.key, expiresAt: v.expiresAt, uses: v.uses, text: v.text } : undefined;
	const l = v.locked;
	if (!isFields(l) || !isFields(l.kdf) || !isText(l.nonce) || !isText(l.sealed, 16384)) return undefined;
	return { key: v.key, expiresAt: v.expiresAt, uses: v.uses, locked: { kdf: l.kdf, nonce: l.nonce, sealed: l.sealed } };
}

function cadreOf(f: Fields, envelope: EntryEnvelope): CadreEntry | undefined {
	if (!isText(f.partyId, 128) || !Array.isArray(f.cadrons) || f.cadrons.length > 256) return undefined;
	if (!optional(f.ownerFingerprint, isText) || !optional(f.name, isText)) return undefined;
	const cadrons = f.cadrons.map(cadronOf);
	if (cadrons.some(c => c === undefined)) return undefined;
	const grant = f.grant === undefined ? undefined : grantOf(f.grant);
	if (f.grant !== undefined && grant === undefined) return undefined;
	return {
		...envelope, kind: 'cadre', partyId: f.partyId, cadrons: cadrons as CadronFact[],
		...(f.ownerFingerprint ? { ownerFingerprint: f.ownerFingerprint } : {}),
		...(f.name ? { name: f.name } : {}),
		...(grant ? { grant } : {}),
	};
}

function settingOf(f: Fields, kind: string, envelope: EntryEnvelope): SettingEntry | undefined {
	const p = f.publishedBy;
	if (!isText(f.entryId, 128) || !isText(f.label, 128) || !isFields(f.body)) return undefined;
	if (!isFields(p) || !isText(p.app, 256) || !isText(p.name, 128)) return undefined;
	return { ...envelope, kind, entryId: f.entryId, label: f.label, publishedBy: { app: p.app, name: p.name }, body: f.body };
}

/** The entry `kind` a file in a kind's subfolder must declare. */
export function entryKindOf(folderKind: string): string {
	return folderKind === 'apps' ? 'app' : folderKind === 'cadres' ? 'cadre' : folderKind;
}

/**
 * Judge one file's text as an entry of `folderKind`, or `undefined` when it does not check out:
 * not JSON (a half-written file), another format or version, a field of the wrong shape, or an
 * `updatedAt` more than a minute ahead of `now`.
 */
export function parseEntry(folderKind: string, text: string, now: number): FolderEntry | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;  // a half-written or foreign file: skipped, as the design requires
	}
	if (!isFields(value)) return undefined;
	const envelope = envelopeOf(value, entryKindOf(folderKind), now);
	if (!envelope) return undefined;
	if (folderKind === 'apps') return appOf(value, envelope);
	if (folderKind === 'cadres') return cadreOf(value, envelope);
	return settingOf(value, folderKind, envelope);
}

/** Judge the marker's text. */
export function parseMarker(text: string): { version: number } | undefined {
	try {
		const v: unknown = JSON.parse(text);
		return isFields(v) && v.format === 'sereus-folder' && typeof v.version === 'number' ? { version: v.version } : undefined;
	} catch {
		return undefined;  // not a marker this package wrote
	}
}
