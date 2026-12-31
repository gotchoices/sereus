/**
 * The native side of the Sereus folder: React Native's codegen reads this spec to generate the
 * TurboModule interfaces the Kotlin and Swift code implement (`android/`, `ios/`). Text crosses
 * the bridge, not bytes: every file in the folder is UTF-8 JSON. The file calls end in `File`: a
 * plain `create` clashes with the generated C++ base class, which React Native 0.82 builds with `-Werror`
 * (docs/design/cadre-client-folder-access.md → "Platform code").
 */

import type { TurboModule } from 'react-native';
import { TurboModuleRegistry } from 'react-native';

export interface Spec extends TurboModule {
	/** `granted`, `none` (never picked) or `lost` (picked, but the folder is gone or the access revoked). */
	accessState(): Promise<string>;
	/** The picked folder's name, or null when none is kept. */
	folderName(): Promise<string | null>;
	/** Android: create `Documents/org-sereus` and its marker without asking. False where the platform cannot. */
	prepareDefault(folderName: string, markerName: string, markerText: string): Promise<boolean>;
	/** Open the folder picker (Android: inside the default folder; iOS: a part-height sheet). The folder's name, or null when cancelled. */
	pick(defaultFolderName: string): Promise<string | null>;
	/** Release the kept access. */
	forget(): Promise<void>;
	/** File names in one kind's subfolder (`''`: the folder itself); empty when the subfolder is absent. */
	listFiles(kind: string): Promise<string[]>;
	/** A file's text, or null when it is gone or larger than `maxBytes`. */
	readFile(kind: string, name: string, maxBytes: number): Promise<string | null>;
	/** Create a new file, making the subfolder when needed; false when the name is taken (or the provider renamed it). */
	createFile(kind: string, name: string, text: string): Promise<boolean>;
	removeFile(kind: string, name: string): Promise<void>;
}

export default TurboModuleRegistry.getEnforcing<Spec>('SereusFolder');
