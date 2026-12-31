/**
 * Example (React Native): offering the settings of one kind found in the Sereus folder, such as
 * an AI assistant. Copy and adapt; it is not built or published.
 *
 * - This app's own entries from an earlier install (`mine`) first: "Reload … this app published
 *   before?".
 * - Then other apps' entries: "Use 'My Anthropic key' from Notes?".
 * - An answer is remembered (`remember`); an entry is offered again only when it changed since
 *   (`changedSince`).
 *
 * `folder` is `createClientSharedFolder(...)` from `@serfab/cadre-client/sereus`, with access
 * granted. `use(setting)` copies the setting into the app's own storage: the folder entry is not
 * the app's copy, and it may change or go. Which offer to make, and in what order, is the
 * library's (`settingOffer`, `offerOrder`); the words come from `../shared/sereus-folder-words.ts`.
 */
import React, { useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { offerOrder, settingOffer, type FolderSetting, type SharedFolderModel } from '@serfab/cadre-client/shared-folder';
import { OFFER_NO, offerQuestion, offerYes } from '../shared/sereus-folder-words';
import { useStore } from './useStore';

export function SettingOffers({ folder, kind, use }: {
	folder: SharedFolderModel;
	kind: string;
	use: (setting: FolderSetting) => void;
}) {
	const settings = useStore(useMemo(() => folder.settings(kind), [folder, kind]));
	if (!settings.value?.length) return null;
	return (
		<View style={styles.list}>
			{offerOrder(settings.value).map(s => <Offer key={`${s.writer.peerId}/${s.entryId}`} folder={folder} setting={s} use={use} />)}
		</View>
	);
}

function Offer({ folder, setting, use }: { folder: SharedFolderModel; setting: FolderSetting; use: (s: FolderSetting) => void }) {
	const { kind, entryId } = setting;
	const choice = useStore(useMemo(() => folder.choice(kind, entryId), [folder, kind, entryId]));
	const offer = settingOffer(setting, choice);
	if (!offer) return null;
	const answer = (yes: boolean) => {
		if (yes) use(setting);
		void folder.remember(kind, entryId, yes ? 'yes' : 'no');
	};
	return (
		<View style={styles.offer}>
			<Text style={styles.question}>{offerQuestion(setting, offer)}</Text>
			<View style={styles.row}>
				<Pressable onPress={() => answer(true)} style={styles.yes}><Text style={styles.yesText}>{offerYes(offer)}</Text></Pressable>
				<Pressable onPress={() => answer(false)} style={styles.no}><Text>{OFFER_NO}</Text></Pressable>
			</View>
		</View>
	);
}

const styles = StyleSheet.create({
	list: { gap: 8 },
	offer: { borderWidth: 1, borderColor: '#cccccc', borderRadius: 10, padding: 12, gap: 8 },
	question: { fontSize: 15 },
	row: { flexDirection: 'row', gap: 8 },
	yes: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8, backgroundColor: '#2f5d8a' },
	yesText: { color: 'white', fontWeight: '600' },
	no: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8, borderWidth: 1, borderColor: '#999999' },
});
