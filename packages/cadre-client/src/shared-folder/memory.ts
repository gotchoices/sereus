/**
 * An in-memory Sereus folder and access, for tests: cadre-client's own, and an app's tests of
 * its folder screens. It can behave as Android's provider does when a name is taken (store the
 * file under `… (1)` and say nothing), which the client must notice.
 */

import type { OpenedFolder, SharedFolder, SharedFolderAccess } from './folder.js';

export interface MemoryFolder extends SharedFolder {
	/** Every file, as `<kind>/<name>` (`<name>` for the folder itself) to its text. */
	readonly files: Map<string, string>;
	/** Store a write to a taken name under `name (1).ext`, as Android's provider does. Default false. */
	renameOnConflict: boolean;
}

const pathOf = (kind: string, name: string) => (kind ? `${kind}/${name}` : name);

/** How many bytes a string takes as UTF-8, for the read limit. */
function utf8Length(text: string): number {
	let bytes = 0;
	for (const ch of text) {
		const cp = ch.codePointAt(0) ?? 0;
		bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
	}
	return bytes;
}

/** A renamed copy's name: `a.b.json` to `a.b (1).json`. */
const renamed = (name: string) => name.replace(/(\.[^.]*)?$/, ' (1)$1');

export function createMemoryFolder(name = 'org-sereus'): MemoryFolder {
	const files = new Map<string, string>();
	const folder: MemoryFolder = {
		name,
		files,
		renameOnConflict: false,
		async list(kind) {
			const prefix = kind ? `${kind}/` : '';
			return [...files.keys()]
				.filter(p => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
				.map(p => p.slice(prefix.length));
		},
		async read(kind, fileName, maxBytes) {
			const text = files.get(pathOf(kind, fileName));
			if (text === undefined) return null;
			return utf8Length(text) > maxBytes ? null : text;
		},
		async create(kind, fileName, text) {
			if (!files.has(pathOf(kind, fileName))) {
				files.set(pathOf(kind, fileName), text);
				return true;
			}
			if (folder.renameOnConflict) files.set(pathOf(kind, renamed(fileName)), text);
			return false;
		},
		async remove(kind, fileName) {
			files.delete(pathOf(kind, fileName));
		},
	};
	return folder;
}

/** Access to a memory folder: `picks` is what the next picks return, in order (null: cancelled). */
export interface MemoryAccess extends SharedFolderAccess {
	granted: SharedFolder | null;
	picks: Array<SharedFolder | null>;
	/** What `open()` says when nothing is granted. */
	unavailable: 'none' | 'lost' | 'reconnect';
}

export function createMemoryAccess(picks: Array<SharedFolder | null> = []): MemoryAccess {
	const access: MemoryAccess = {
		granted: null,
		picks,
		unavailable: 'none',
		async open(): Promise<OpenedFolder> {
			return access.granted ? { folder: access.granted } : { unavailable: access.unavailable };
		},
		async prepareDefault() {
			return false;
		},
		async pick() {
			const next = access.picks.shift() ?? null;
			if (next) access.granted = next;
			return next;
		},
		async forget() {
			access.granted = null;
		},
	};
	return access;
}
