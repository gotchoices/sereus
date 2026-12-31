/**
 * The Sereus folder over the kit's native module: `SharedFolderAccess` as
 * `@serfab/cadre-client/shared-folder` asks for it. Text passes straight through.
 */

import { SEREUS_FOLDER_MARKER, SEREUS_FOLDER_NAME, type OpenedFolder, type SharedFolder, type SharedFolderAccess } from '@serfab/cadre-client/shared-folder';
import type { Spec } from '../native/NativeSereusFolder.js';

/** The native module's calls this adapter uses; tests pass a fake. */
export type NativeFolder = Pick<Spec, 'accessState' | 'folderName' | 'prepareDefault' | 'pick' | 'forget' | 'listFiles' | 'readFile' | 'createFile' | 'removeFile'>;

/** The folder over the native module, named as the platform reports it. */
function folderOver(native: NativeFolder, name: string): SharedFolder {
	return {
		name,
		list: kind => native.listFiles(kind),
		read: (kind, file, maxBytes) => native.readFile(kind, file, maxBytes),
		create: (kind, file, text) => native.createFile(kind, file, text),
		remove: (kind, file) => native.removeFile(kind, file),
	};
}

/** The kept access as cadre-client asks for it. */
export function folderAccessOver(native: NativeFolder): SharedFolderAccess {
	return {
		async open(): Promise<OpenedFolder> {
			const state = await native.accessState();
			if (state !== 'granted') return { unavailable: state === 'lost' ? 'lost' : 'none' };
			return { folder: folderOver(native, (await native.folderName()) ?? SEREUS_FOLDER_NAME) };
		},
		prepareDefault: () => {
			const marker = JSON.stringify({ format: 'sereus-folder', version: 1, createdAt: Date.now() });
			return native.prepareDefault(SEREUS_FOLDER_NAME, SEREUS_FOLDER_MARKER, marker);
		},
		async pick() {
			const name = await native.pick(SEREUS_FOLDER_NAME);
			return name === null ? null : folderOver(native, name);
		},
		forget: () => native.forget(),
	};
}
