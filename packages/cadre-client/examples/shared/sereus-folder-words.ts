/**
 * Example words for the Sereus folder, shared by every framework's screens (React Native, Svelte,
 * NativeScript). Copy and adapt; it is not built or published.
 *
 * The steps depend on the operating system, not the UI framework: a NativeScript app on iOS shows
 * the same picker as a React Native one. Every Sereus app says the same thing, so the person learns
 * the steps once (docs/design/cadre-client-folder-access.md); an app moves these into its own
 * string catalog and translates them, keeping the steps.
 */
import {
	SEREUS_FOLDER_NAME as NAME,
	type FolderSetting,
	type PickOutcome,
	type RefreshOutcome,
	type SettingOffer,
} from '@serfab/cadre-client/shared-folder';

export type FolderOs = 'ios' | 'android' | 'web';

export const INTRO = `Sereus apps on this device share your cadre and settings through one folder named ${NAME}. Each app asks once; after that it finds the folder by itself.`;
export const LOST = 'This app can no longer reach the folder; it may have been moved or deleted. Choose it again.';
export const RECONNECT = 'Reconnect the Sereus folder';

/** The guide's numbered steps, before the picker opens. */
export const GUIDE_STEPS: Record<FolderOs, string[]> = {
	ios: [
		`Tap Copy the name ${NAME} below, then Choose the folder.`,
		'In the picker, tap Browse at the bottom, then On My iPhone.',
		`If ${NAME} is there, tap it, then tap Open. You are done.`,
		`If it is not there (you are the first Sereus app on this phone), create a New Folder named ${NAME}: tap ⋯, then New Folder, paste the name (typed, the keyboard may change it to org-series), and tap Done.`,
		`Tap the new ${NAME} folder to go into it, then tap Open.`,
	],
	android: [
		`Tap Choose the folder below. It opens inside Documents › ${NAME}.`,
		'Tap USE THIS FOLDER at the bottom.',
		'Tap ALLOW.',
	],
	// Not yet checked in a browser: the picker's own labels vary by Chromium version and system.
	web: [
		'Click Choose the folder below. The picker opens in Documents.',
		`Open ${NAME}, or create a new folder named ${NAME} and open it.`,
		'Select the folder, then allow this site to view and edit it.',
	],
};

/** iOS only: the short steps kept at the top of the screen while the part-height picker is up. */
export const IOS_WHILE_PICKING: Array<[what: string, how: string]> = [
	['Browse', 'at the bottom, then On My iPhone'],
	[NAME, `tap it. Not there? Create a New Folder (⋯ › New Folder) and paste the name`],
	['Open', 'at the top right'],
];
export const IOS_MAKING_THE_FOLDER = `In On My iPhone, create a New Folder (⋯ › New Folder) and paste ${NAME} as its name: typed, the keyboard may change it to org-series. Tap the new folder to go into it, then tap Open.`;
export const WHY_THIS_FOLDER = 'Every Sereus app on this device uses the same folder, so a cadre or setting you add in one app is offered in the others. It stays on this device.';

export const copyNameLabel = (copied: boolean) => (copied ? `Copied ${NAME}: paste it as the folder name` : `Copy the name ${NAME}`);
export const confirmNameQuestion = (name: string) =>
	`“${name}” is not the usual ${NAME} folder. If the keyboard changed the name, rename the folder to ${NAME} and choose it again. Otherwise your other Sereus apps must use this same folder. Use it?`;

/** After a pick that did not end in a usable folder. */
export const PICK_WORDS: Partial<Record<PickOutcome['outcome'], string>> = {
	'not-empty': 'That folder holds other files. Choose an empty folder or the Sereus folder.',
	'parent': `You chose the folder that holds ${NAME}. Choose ${NAME} itself.`,
	'newer-version': 'That Sereus folder was set up by a newer app. Update this app to use it.',
};

/** After a "write now" button. */
export const REFRESH_WORDS: Record<RefreshOutcome, string> = {
	written: "Wrote this app's entries to the folder.",
	unchanged: "The folder already has this app's current entries.",
	'no-self': "Nothing to write yet: this app's node has not started.",
};

/** The question for one setting offer (`settingOffer`), and its yes button. */
export function offerQuestion(setting: FolderSetting, offer: SettingOffer): string {
	switch (offer) {
		case 'reload': return `Reload '${setting.label}', which this app published before?`;
		case 'update': return `${setting.publishedBy.name} updated '${setting.label}'; use the new one?`;
		case 'import': return `Use '${setting.label}' from ${setting.publishedBy.name}?`;
	}
}
export const offerYes = (offer: SettingOffer) => (offer === 'reload' ? 'Reload' : 'Use it');
export const OFFER_NO = 'Not now';
export const PUBLISH = 'Publish to all my Sereus apps';
export const STOP_PUBLISHING = 'Stop publishing';
export const STOP_USING = 'Stop using the Sereus folder';
