/**
 * Reading and writing entries in the Sereus folder, over the small interface each platform
 * supplies (docs/design/cadre-client-shared-folder.md → "Writing without a rename over the old
 * file", "What a reader ignores"). Every write is a new file under the next `seq`, and only then
 * are the writer's own older files deleted; a reader takes the newest file that parses.
 */

import { MAX_ENTRY_BYTES, parseEntry, type FolderEntry } from './entries.js';
import { entryFileName, parseEntryFileName, type EntryName } from './names.js';

/**
 * The folder as a platform gives it: files in one kind's subfolder; `''` is the folder itself. Files
 * pass as text: every file in the folder is UTF-8 JSON, so no layer needs bytes.
 */
export interface SharedFolder {
	/** The folder's own name, as the person sees it. */
	readonly name: string;
	/** File names in one kind's subfolder; empty when the subfolder does not exist. */
	list(kind: string): Promise<string[]>;
	/** A file's text (UTF-8), or null when it is gone since the list or larger than `maxBytes` bytes. */
	read(kind: string, name: string, maxBytes: number): Promise<string | null>;
	/**
	 * Create a new file, making the kind's subfolder when needed. False when the name is taken,
	 * including when the provider stored the file under another name (Android's `… (1).json`).
	 */
	create(kind: string, name: string, text: string): Promise<boolean>;
	remove(kind: string, name: string): Promise<void>;
}

/** Why no folder is open. */
export type FolderUnavailable = 'none' | 'lost' | 'reconnect';

/** What opening the kept access gives. */
export type OpenedFolder = { folder: SharedFolder } | { unavailable: FolderUnavailable };

/** Getting and keeping the folder: the platform's picker and the access it grants. */
export interface SharedFolderAccess {
	/** The folder, or why there is none: never picked, access lost, or (web) to be confirmed again by the person. */
	open(): Promise<OpenedFolder>;
	/** Create the default folder and its marker where the platform allows it without asking; false where it cannot. */
	prepareDefault(): Promise<boolean>;
	/** Open the platform's picker, as near the default place as it allows; keeps the access. Null when cancelled. */
	pick(): Promise<SharedFolder | null>;
	/** Release the access. */
	forget(): Promise<void>;
}

/** The most files of one kind a reader considers, newest first. */
export const MAX_FILES_PER_KIND = 500;
/** How many names a write tries before it gives up, should the provider keep refusing them. */
const MAX_CREATE_ATTEMPTS = 8;

/** One entry as read, with the file it came from. */
export interface ReadEntry<E extends FolderEntry = FolderEntry> {
	name: EntryName;
	entry: E;
}

/** The kind's entry files, grouped by entry and writer, each group newest first. */
async function groupedNames(folder: SharedFolder, kind: string): Promise<EntryName[][]> {
	const names = (await folder.list(kind))
		.map(n => parseEntryFileName(kind, n))
		.filter((n): n is EntryName => n !== undefined)
		.sort((a, b) => b.seq - a.seq)
		.slice(0, MAX_FILES_PER_KIND);
	const groups = new Map<string, EntryName[]>();
	for (const n of names) {
		const key = `${n.id}.${n.writer}`;
		const group = groups.get(key);
		if (group) group.push(n);
		else groups.set(key, [n]);
	}
	return [...groups.values()];
}

/** The newest file of one group that reads and parses, falling back to older ones. */
async function newestParsed(folder: SharedFolder, kind: string, group: EntryName[], now: number): Promise<ReadEntry | undefined> {
	for (const name of group) {
		const text = await folder.read(kind, entryFileName(kind, name), MAX_ENTRY_BYTES);
		if (text === null) continue;
		const entry = parseEntry(kind, text, now);
		if (entry) return { name, entry };
	}
	return undefined;
}

/** Every entry of a kind: for each entry and writer, the newest file that parses. */
export async function readKind(folder: SharedFolder, kind: string, now: number): Promise<ReadEntry[]> {
	const groups = await groupedNames(folder, kind);
	const read = await Promise.all(groups.map(g => newestParsed(folder, kind, g, now)));
	return read.filter((r): r is ReadEntry => r !== undefined);
}

/** This writer's files for one entry, by sequence number. */
async function ownNames(folder: SharedFolder, kind: string, id: string, writer: string): Promise<EntryName[]> {
	return (await folder.list(kind))
		.map(n => parseEntryFileName(kind, n))
		.filter((n): n is EntryName => n !== undefined && n.id === id && n.writer === writer);
}

/** Delete some of this writer's files; one that is already gone is no failure. */
async function removeNames(folder: SharedFolder, kind: string, names: EntryName[]): Promise<void> {
	for (const n of names) await folder.remove(kind, entryFileName(kind, n));
}

/**
 * Write an entry as a new file under the next `seq`, then delete this writer's older files for it.
 * Returns the `seq` written. A name the provider refuses or renames is skipped for the next one.
 */
export async function writeEntry(folder: SharedFolder, kind: string, id: string, writer: string, entry: FolderEntry): Promise<number> {
	const older = await ownNames(folder, kind, id, writer);
	const text = JSON.stringify(entry);
	let seq = Math.max(0, ...older.map(n => n.seq)) + 1;
	for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt++, seq++) {
		if (await folder.create(kind, entryFileName(kind, { id, writer, seq }), text)) {
			await removeNames(folder, kind, older);
			return seq;
		}
	}
	throw new Error(`The folder refused ${MAX_CREATE_ATTEMPTS} names for ${kind}/${id}`);
}

/** Delete every file this writer holds for one entry. */
export async function removeEntry(folder: SharedFolder, kind: string, id: string, writer: string): Promise<void> {
	await removeNames(folder, kind, await ownNames(folder, kind, id, writer));
}

/** Delete every file this writer holds in the given kinds: "Stop using the Sereus folder". */
export async function removeWriter(folder: SharedFolder, kinds: readonly string[], writer: string): Promise<void> {
	for (const kind of kinds) {
		const own = (await folder.list(kind))
			.map(n => parseEntryFileName(kind, n))
			.filter((n): n is EntryName => n !== undefined && n.writer === writer);
		await removeNames(folder, kind, own);
	}
}
