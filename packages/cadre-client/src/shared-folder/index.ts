/**
 * `@serfab/cadre-client/shared-folder`: the Sereus folder, where Sereus apps on one device find
 * each other, the person's cadre and the settings the person chose to share. Loads no stack code.
 */

export { SEREUS_FOLDER_NAME, SEREUS_FOLDER_MARKER, FACT_KINDS, SETTING_KINDS, isNamePart, entryFileName, parseEntryFileName } from './names.js';
export type { FolderMarker, FactKind, SettingKind, FolderKind, EntryName } from './names.js';
export { MAX_ENTRY_BYTES, MAX_CLOCK_SKEW_MS, parseEntry, parseMarker, entryKindOf } from './entries.js';
export type { EntryEnvelope, AppEntry, CadronFact, FolderGrant, CadreEntry, SettingEntry, FolderEntry } from './entries.js';
export { MAX_FILES_PER_KIND, readKind, writeEntry, removeEntry, removeWriter } from './folder.js';
export type { SharedFolder, SharedFolderAccess, OpenedFolder, FolderUnavailable, ReadEntry } from './folder.js';
export { checkPick, writeMarker } from './check.js';
export type { PickCheck } from './check.js';
export { APP_ENTRY_MAX_AGE_MS, appsView, cadresView, settingsView, settingOffer, offerOrder } from './views.js';
export type { FolderApp, FolderCadron, FolderCadre, FolderSetting, SettingOffer } from './views.js';
export { createChoices } from './choices.js';
export type { ChoicesSlot, Choice, Choices } from './choices.js';
export { createSharedFolder } from './model.js';
export type { SelfFacts, SharedFolderOptions, FolderAccessState, PickOutcome, RefreshOutcome, SharedFolderModel } from './model.js';
export { createMemoryFolder, createMemoryAccess } from './memory.js';
export type { MemoryFolder, MemoryAccess } from './memory.js';
