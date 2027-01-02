/**
 * Judging the folder the person picked (docs/design/cadre-client-folder-access.md → "Checking the
 * pick"). The marker, not the name, says a folder is the Sereus folder, so an expert's own folder
 * works for all their apps; a folder holding other files is refused, since every Sereus app could
 * read them.
 */

import { parseMarker } from './entries.js';
import type { SharedFolder } from './folder.js';
import { SEREUS_FOLDER_MARKER, SEREUS_FOLDER_NAME, type FolderMarker } from './names.js';

export type PickCheck =
	/** It has the marker: use it. */
	| { outcome: 'ready' }
	/** An empty folder of the default name: the first app here; the marker is written. */
	| { outcome: 'first' }
	/** An empty folder of another name: the person confirms that all their apps use it. */
	| { outcome: 'confirm-name'; name: string }
	/** Other files and no marker: refused. */
	| { outcome: 'not-empty' }
	/** Its child `org-sereus` is the Sereus folder: the person picks that instead. */
	| { outcome: 'parent'; child: string }
	/** A marker this version cannot read. */
	| { outcome: 'newer-version'; version: number };

/** The folder's marker version, or undefined when it has none. */
async function markerVersion(folder: SharedFolder, kind: string): Promise<number | undefined> {
	const text = await folder.read(kind, SEREUS_FOLDER_MARKER, 4096);
	return text === null ? undefined : parseMarker(text)?.version;
}

/** Whether the folder carries a marker this version reads: it is the Sereus folder. */
export async function hasMarker(folder: SharedFolder): Promise<boolean> {
	return (await markerVersion(folder, '')) === 1;
}

/** What the picked folder is, and so what the app does with it. */
export async function checkPick(folder: SharedFolder): Promise<PickCheck> {
	const version = await markerVersion(folder, '');
	if (version !== undefined) return version === 1 ? { outcome: 'ready' } : { outcome: 'newer-version', version };
	if ((await markerVersion(folder, SEREUS_FOLDER_NAME)) !== undefined) return { outcome: 'parent', child: SEREUS_FOLDER_NAME };
	if ((await folder.list('')).length > 0) return { outcome: 'not-empty' };
	return folder.name === SEREUS_FOLDER_NAME ? { outcome: 'first' } : { outcome: 'confirm-name', name: folder.name };
}

/** Make the folder the Sereus folder. A marker another app wrote meanwhile is left as it is. */
export async function writeMarker(folder: SharedFolder, now: number): Promise<void> {
	const marker: FolderMarker = { format: 'sereus-folder', version: 1, createdAt: now };
	await folder.create('', SEREUS_FOLDER_MARKER, JSON.stringify(marker));
}
