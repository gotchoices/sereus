/**
 * The Sereus folder for one app: its access, the apps, cadres and settings found there, this
 * app's own entries, and the person's answers (docs/design/cadre-client-shared-folder.md → "API").
 * Stack-free: an app with a running client gets `self` from `createClientSharedFolder`, and a screen or
 * a test can build one over any `SharedFolderAccess`.
 */

import { loader, type Loader } from '../loader.js';
import { CadreFailure, cadreAttempt, cadreFail, type CadreResult } from '../result.js';
import { writable, type Readable } from '../store.js';
import { checkPick, hasMarker, writeMarker, type PickCheck } from './check.js';
import { createChoices, type ChoicesSlot } from './choices.js';
import type { AppEntry, CadreEntry, CadronFact, FolderEntry, FolderGrant, SettingEntry } from './entries.js';
import { readKind, removeEntry, removeWriter, writeEntry, type ReadEntry, type SharedFolder, type SharedFolderAccess } from './folder.js';
import { FACT_KINDS, SETTING_KINDS, isNamePart, type FolderKind } from './names.js';
import { appsView, cadresView, settingsView, type FolderApp, type FolderCadre, type FolderSetting } from './views.js';

/**
 * What `refresh` did with this app's own entries: `written` when one changed, `unchanged` when the
 * folder already holds them, `no-self` when the app has nothing to say yet (its node has not started).
 */
export type RefreshOutcome = 'written' | 'unchanged' | 'no-self';

/** What this app says about itself; `createClientSharedFolder` builds it from the running client. */
export interface SelfFacts {
	/** This app instance's node identity: the writer of its files. */
	peerId: string;
	app: AppEntry['app'];
	partyId?: string;
	role?: 'owner' | 'member';
	answers?: string[];
	/** The cadre this app is in, as it knows it. */
	cadre?: { partyId: string; name?: string; ownerFingerprint?: string; cadrons: CadronFact[]; grant?: FolderGrant };
}

export interface SharedFolderOptions {
	access: SharedFolderAccess;
	/** This app's facts, or null to write nothing (an app that only reads the folder). */
	self: () => SelfFacts | null;
	choices: ChoicesSlot;
	/** Epoch ms; for tests. */
	now?: () => number;
}

export type FolderAccessState = 'none' | 'granted' | 'lost' | 'reconnect';

/** What a pick ended in: the check's outcome, or the person closed the picker. */
export type PickOutcome = PickCheck | { outcome: 'cancelled' };

export interface SharedFolderModel {
	readonly state: Readable<{ access: FolderAccessState }>;
	/** Create the default folder where the platform allows it, open the picker, and judge the pick. */
	pick(): Promise<CadreResult<PickOutcome>>;
	/** After `confirm-name`: the person said yes; the folder becomes the Sereus folder. */
	confirmFolder(): Promise<CadreResult<void>>;
	/** Delete this app's files, release the access, forget the answers. */
	leave(): Promise<CadreResult<void>>;
	/** Rewrite this app's own entries where they changed, then re-read; run on start, on return to the foreground, and on a cadre change. */
	refresh(): Promise<CadreResult<RefreshOutcome>>;
	readonly apps: Loader<FolderApp[]>;
	readonly cadres: Loader<FolderCadre[]>;
	/** Read the cadres now, outside a screen's subscription: for a step that acts on what the folder holds. */
	readCadres(): Promise<CadreResult<FolderCadre[]>>;
	/** This app's own newest entry of one id, or null: what it wrote before it last stopped. */
	readOwn(kind: string, id: string): Promise<CadreResult<FolderEntry | null>>;
	settings(kind: string): Loader<FolderSetting[]>;
	publishSetting(kind: string, entryId: string, label: string, body: Record<string, unknown>): Promise<CadreResult<void>>;
	unpublishSetting(kind: string, entryId: string): Promise<CadreResult<void>>;
	/** The person's answer for one entry, and whether the entry changed since. */
	choice(kind: string, id: string): Readable<{ answer?: string; changedSince: boolean }>;
	remember(kind: string, id: string, answer: string): Promise<CadreResult<void>>;
}

/** Every kind this version writes, so leaving removes all of this app's files. */
const OWN_KINDS: readonly FolderKind[] = [...FACT_KINDS, ...SETTING_KINDS];

const envelope = (facts: SelfFacts, now: number) =>
	({ format: 'sereus-folder-entry', version: 1, updatedAt: now, writer: { peerId: facts.peerId, app: facts.app.id } }) as const;

function appEntryOf(facts: SelfFacts, now: number): AppEntry {
	return {
		...envelope(facts, now), kind: 'app', app: facts.app,
		...(facts.partyId ? { partyId: facts.partyId } : {}), ...(facts.role ? { role: facts.role } : {}), ...(facts.answers ? { answers: facts.answers } : {}),
	};
}

function cadreEntryOf(facts: SelfFacts, cadre: NonNullable<SelfFacts['cadre']>, now: number): CadreEntry {
	return { ...envelope(facts, now), kind: 'cadre', ...cadre };
}

/** An entry's content without its time, to tell a change from a rewrite of the same facts. */
const contentOf = (entry: FolderEntry) => JSON.stringify({ ...entry, updatedAt: 0 });

export function createSharedFolder(opts: SharedFolderOptions): SharedFolderModel {
	const now = opts.now ?? (() => Date.now());
	const state = writable<{ access: FolderAccessState }>({ access: 'none' });
	const choices = createChoices(opts.choices);
	const choicesLoaded = choices.load();
	const versions = writable<Record<string, number>>({});
	const written = new Map<string, string>();
	const listeners = new Set<() => void>();
	let current: SharedFolder | undefined;
	let pending: SharedFolder | undefined;

	const signal = () => { for (const l of [...listeners]) l(); };
	const changes = (onChange: () => void) => { listeners.add(onChange); return () => listeners.delete(onChange); };
	const setAccess = (access: FolderAccessState) => { if (state.get().access !== access) state.set({ access }); };

	const unavailable = (access: Exclude<FolderAccessState, 'granted'>) => {
		setAccess(access);
		return new CadreFailure('folder-unavailable', `No Sereus folder: ${access}`, { reason: access === 'none' ? 'no-access' : access });
	};

	/**
	 * The open folder, or a `folder-unavailable` failure saying why there is none. The platform keeps
	 * access to whatever was picked, so a folder is used only once it carries the marker: one picked
	 * under another name waits for `confirmFolder`, and after a restart its access is released.
	 */
	async function openFolder(): Promise<SharedFolder> {
		if (current) return current;
		const opened = await opts.access.open();
		if (!('folder' in opened)) throw unavailable(opened.unavailable);
		if (!(await hasMarker(opened.folder))) {
			if (!pending) await opts.access.forget();
			throw unavailable('none');
		}
		current = opened.folder;
		setAccess('granted');
		return current;
	}

	/** Write through the open folder; a platform failure is `folder-unavailable` / `write-failed`. */
	async function writing<T>(fn: (folder: SharedFolder) => Promise<T>): Promise<T> {
		const folder = await openFolder();
		try {
			return await fn(folder);
		} catch (err) {
			throw new CadreFailure('folder-unavailable', 'Writing to the Sereus folder failed', { reason: 'write-failed', cause: err });
		}
	}

	/** Read a kind and note each entry id's newest version, for `choice`. */
	async function read(kind: string): Promise<ReadEntry[]> {
		const entries = await readKind(await openFolder(), kind, now());
		const next = { ...versions.get() };
		for (const { name, entry } of entries) {
			const key = `${kind}/${name.id}`;
			next[key] = Math.max(next[key] ?? 0, entry.updatedAt);
		}
		versions.set(next);
		return entries;
	}

	/** Write one of this app's entries unless its content is what it last wrote. */
	async function writeOwn(folder: SharedFolder, kind: string, id: string, entry: FolderEntry): Promise<boolean> {
		const key = `${kind}/${id}`;
		const content = contentOf(entry);
		if (written.get(key) === content) return false;
		await writeEntry(folder, kind, id, entry.writer.peerId, entry);
		written.set(key, content);
		return true;
	}

	const settingsLoaders = new Map<string, Loader<FolderSetting[]>>();
	const ownAppId = () => opts.self()?.app.id ?? '';

	const readCadres = () => cadreAttempt(async () => cadresView(await read('cadres'), now()));

	async function adopt(folder: SharedFolder): Promise<void> {
		current = folder;
		pending = undefined;
		setAccess('granted');
		await refreshFacts();
	}

	async function refreshFacts(): Promise<RefreshOutcome> {
		const outcome = await writeFacts();
		signal();
		return outcome;
	}

	async function writeFacts(): Promise<RefreshOutcome> {
		const facts = opts.self();
		if (!facts) return 'no-self';
		const wrote = await writing(async folder => {
			const app = await writeOwn(folder, 'apps', facts.peerId, appEntryOf(facts, now()));
			const cadre = facts.cadre ? await writeOwn(folder, 'cadres', facts.cadre.partyId, cadreEntryOf(facts, facts.cadre, now())) : false;
			return app || cadre;
		});
		return wrote ? 'written' : 'unchanged';
	}

	return {
		state,
		pick: () => cadreAttempt(async (): Promise<PickOutcome> => {
			await opts.access.prepareDefault();
			const folder = await opts.access.pick();
			if (!folder) return { outcome: 'cancelled' };
			const check = await checkPick(folder);
			if (check.outcome === 'first') await writeMarker(folder, now());
			if (check.outcome === 'first' || check.outcome === 'ready') await adopt(folder);
			else if (check.outcome === 'confirm-name') pending = folder;
			else await opts.access.forget();
			return check;
		}),
		confirmFolder: () => cadreAttempt(async () => {
			if (!pending) throw new CadreFailure('not-found', 'No picked folder is waiting for confirmation');
			await writeMarker(pending, now());
			await adopt(pending);
		}),
		leave: () => cadreAttempt(async () => {
			const facts = opts.self();
			if (facts) await writing(folder => removeWriter(folder, OWN_KINDS, facts.peerId));
			await opts.access.forget();
			await choices.clear();
			current = undefined;
			written.clear();
			setAccess('none');
			signal();
		}),
		refresh: () => cadreAttempt(refreshFacts),
		apps: loader({ load: () => cadreAttempt(async () => appsView(await read('apps'), now())), changes }),
		cadres: loader({ load: readCadres, changes }),
		readCadres,
		readOwn: (kind, id) => cadreAttempt(async () => {
			const facts = opts.self();
			if (!facts) return null;
			return (await read(kind)).find(r => r.name.id === id && r.entry.writer.peerId === facts.peerId)?.entry ?? null;
		}),
		settings(kind) {
			let l = settingsLoaders.get(kind);
			if (!l) {
				l = loader({ load: () => cadreAttempt(async () => settingsView(await read(kind), ownAppId())), changes });
				settingsLoaders.set(kind, l);
			}
			return l;
		},
		publishSetting: async (kind, entryId, label, body) => {
			if (!isNamePart(entryId)) throw new Error(`Not a usable entry id: ${entryId}`);
			const facts = opts.self();
			if (!facts) return cadreFail('not-supported', 'This app writes nothing to the Sereus folder');
			return cadreAttempt(async () => {
				const entry: SettingEntry = { ...envelope(facts, now()), kind, entryId, label, publishedBy: { app: facts.app.id, name: facts.app.name }, body };
				await writing(folder => writeOwn(folder, kind, entryId, entry));
				signal();
			});
		},
		unpublishSetting: async (kind, entryId) => {
			const facts = opts.self();
			if (!facts) return cadreFail('not-supported', 'This app writes nothing to the Sereus folder');
			return cadreAttempt(async () => {
				await writing(folder => removeEntry(folder, kind, entryId, facts.peerId));
				written.delete(`${kind}/${entryId}`);
				signal();
			});
		},
		choice(kind, id) {
			const derive = () => {
				const c = choices.get(kind, id);
				const version = versions.get()[`${kind}/${id}`];
				return { ...(c ? { answer: c.answer } : {}), changedSince: !!c && version !== undefined && version > c.seenAt };
			};
			return writable(derive(), set => {
				const update = () => set(derive());
				const stops = [choices.all.subscribe(update), versions.subscribe(update)];
				return () => stops.forEach(s => s());
			});
		},
		remember: (kind, id, answer) => cadreAttempt(async () => {
			await choicesLoaded;
			await choices.set(kind, id, { answer, seenAt: versions.get()[`${kind}/${id}`] ?? now() });
		}),
	};
}
