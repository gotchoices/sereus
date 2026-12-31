/**
 * `@serfab/cadre-rn/shared-folder`: the Sereus folder on React Native. An app passes
 * `createNativeFolderAccess()` to `createClientSharedFolder` from `@serfab/cadre-client/sereus`
 * (docs/design/cadre-client-folder-access.md).
 */

import type { SharedFolderAccess } from '@serfab/cadre-client/shared-folder';
import NativeSereusFolder from '../native/NativeSereusFolder.js';
import { folderAccessOver } from './folder-access.js';

export { folderAccessOver, type NativeFolder } from './folder-access.js';

/** The access over this app's native module. */
export function createNativeFolderAccess(): SharedFolderAccess {
	return folderAccessOver(NativeSereusFolder);
}
