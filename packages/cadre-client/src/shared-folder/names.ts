/**
 * The Sereus folder's names: the folder itself, its marker, its kinds, and the file name every
 * entry is stored under (docs/design/cadre-client-shared-folder.md → "Layout").
 *
 * An entry file is `<id>.<writer>.<seq>.json`, and an `apps` entry, whose id is its writer,
 * `<writer>.<seq>.json`. Each write uses the next `seq` instead of replacing a file, because
 * neither Android's nor iOS's folder API replaces one atomically.
 */

/** The default folder's name on every platform. No dot: iOS reads what follows one as an extension. */
export const SEREUS_FOLDER_NAME = 'org-sereus';

/** The marker file that identifies a folder as the Sereus folder, whatever its name. */
export const SEREUS_FOLDER_MARKER = 'sereus-folder.json';

/** The marker's content. */
export interface FolderMarker {
	format: 'sereus-folder';
	version: 1;
	createdAt: number;
}

/** The kinds that are facts: every app keeps them current by itself. */
export const FACT_KINDS = ['apps', 'cadres'] as const;
/** The kinds that are settings: written only when the person publishes one. */
export const SETTING_KINDS = ['ai', 'notifier', 'relays', 'cadron-names', 'hosting'] as const;

export type FactKind = typeof FACT_KINDS[number];
export type SettingKind = typeof SETTING_KINDS[number];
/** A kind is a subfolder. Kinds not in this list are named for their owner (`org.example.notes-…`). */
export type FolderKind = FactKind | SettingKind;

/** An id, writer or entry id: letters, digits, `_` and `-`, so the dots in a file name stay unambiguous. */
const NAME_PART = /^[A-Za-z0-9_-]{1,128}$/;
/** A sequence number: a positive integer with no leading zero. */
const SEQ = /^[1-9][0-9]{0,15}$/;

/** Whether `part` can stand in a file name as an id, writer or entry id. */
export function isNamePart(part: string): boolean {
	return NAME_PART.test(part);
}

/** Where one entry file sits: the entry's id, the writer, and the writer's counter for it. */
export interface EntryName {
	id: string;
	writer: string;
	seq: number;
}

/** The file name for an entry; `apps` entries leave out the id, which is the writer. */
export function entryFileName(kind: string, name: EntryName): string {
	if (!isNamePart(name.writer) || !isNamePart(name.id)) throw new Error(`Not a usable name part: ${name.id} / ${name.writer}`);
	if (!Number.isSafeInteger(name.seq) || name.seq < 1) throw new Error(`Not a sequence number: ${name.seq}`);
	return kind === 'apps' ? `${name.writer}.${name.seq}.json` : `${name.id}.${name.writer}.${name.seq}.json`;
}

/**
 * Read a file name back, or `undefined` for a name that matches no entry: a provider's renamed
 * copy (`… (1).json`), a temporary file, anything another program left there.
 */
export function parseEntryFileName(kind: string, fileName: string): EntryName | undefined {
	if (!fileName.endsWith('.json')) return undefined;
	const parts = fileName.slice(0, -'.json'.length).split('.');
	const [id, writer, seq] = kind === 'apps' ? [parts[0], parts[0], parts[1]] : parts;
	if (parts.length !== (kind === 'apps' ? 2 : 3)) return undefined;
	if (id === undefined || writer === undefined || seq === undefined) return undefined;
	if (!isNamePart(id) || !isNamePart(writer) || !SEQ.test(seq)) return undefined;
	return { id, writer, seq: Number(seq) };
}
