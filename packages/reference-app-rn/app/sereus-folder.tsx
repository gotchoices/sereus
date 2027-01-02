/**
 * Sereus folder screen: the guide to picking the folder, the steps kept in view above the iOS
 * picker, and what the folder holds once picked (docs/design/cadre-client-folder-access.md).
 * The words are the ones every Sereus app uses, so the person learns them once.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { AppState, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { SEREUS_FOLDER_NAME, type PickOutcome, type RefreshOutcome } from '@serfab/cadre-client/shared-folder';
import type { CadreResult } from '@serfab/cadre-client';
import { sereusFolder, sereusFolderAppId } from '../src/cadre-phone';
import { JoinThisCadre, LetAppsJoin } from '../src/folder-join';
import { Btn, Section } from '../src/settings-controls';

const IOS_STEPS = [
	'Tap Choose the folder below.',
	'In the picker, tap Browse at the bottom, then On My iPhone.',
	`If ${SEREUS_FOLDER_NAME} is there, tap it, then tap Open. You are done.`,
	`If it is not there (you are the first Sereus app on this phone), create a New Folder named ${SEREUS_FOLDER_NAME}: tap ⋯, then New Folder, paste or type the name, and tap Done.`,
	`Tap the new ${SEREUS_FOLDER_NAME} folder to go into it, then tap Open.`,
];
const ANDROID_STEPS = [
	`Tap Choose the folder below. It opens inside Documents › ${SEREUS_FOLDER_NAME}.`,
	'Tap USE THIS FOLDER at the bottom.',
	'Tap ALLOW.',
];
/** Shown above the part-height iOS picker while it is open. */
const IOS_WHILE_PICKING: Array<[string, string]> = [
	['Browse', 'at the bottom, then On My iPhone'],
	[SEREUS_FOLDER_NAME, `tap it. Not there? Create a New Folder named ${SEREUS_FOLDER_NAME} (⋯ › New Folder)`],
	['Open', 'at the top right'],
];

/** What to tell the person after "Write my entries now". */
const REFRESH_WORDS: Record<RefreshOutcome, string> = {
	written: "Wrote this app's entries to the folder.",
	unchanged: "The folder already has this app's current entries.",
	'no-self': "Nothing to write yet: this app's node has not started.",
};

/** What to tell the person after a pick that did not end in a usable folder. */
const PICK_WORDS: Partial<Record<PickOutcome['outcome'], string>> = {
	'not-empty': 'That folder holds other files. Choose an empty folder or the Sereus folder.',
	'parent': `You chose the folder that holds ${SEREUS_FOLDER_NAME}. Choose ${SEREUS_FOLDER_NAME} itself.`,
	'newer-version': 'That Sereus folder was set up by a newer app. Update this app to use it.',
};

/** A store's current value, kept in step by React. */
function useStore<T>(store: { subscribe(run: (v: T) => void): () => void; get(): T }): T {
	return useSyncExternalStore(store.subscribe, store.get);
}

export default function SereusFolderScreen() {
	const access = useStore(sereusFolder.state).access;
	const apps = useStore(sereusFolder.apps);
	const cadres = useStore(sereusFolder.cadres);
	const self = apps.value?.find(a => a.id === sereusFolderAppId);
	const ownPartyId = self?.partyId;
	const ownRole = self?.role;
	const [picking, setPicking] = useState(false);
	const [copied, setCopied] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const [confirmName, setConfirmName] = useState<string | null>(null);

	const show = useCallback(<T,>(result: CadreResult<T>) => {
		setNotice(result.ok ? null : result.error.message);
		return result;
	}, []);

	const refresh = useCallback(() => { void sereusFolder.refresh().then(show); }, [show]);
	const writeNow = useCallback(() => {
		void sereusFolder.refresh().then(result => setNotice(result.ok ? REFRESH_WORDS[result.value] : result.error.message));
	}, []);

	useEffect(() => {
		refresh();
		const sub = AppState.addEventListener('change', s => { if (s === 'active') refresh(); });
		return () => sub.remove();
	}, [refresh]);

	const choose = useCallback(async () => {
		setNotice(null);
		setPicking(true);
		const result = show(await sereusFolder.pick());
		setPicking(false);
		if (!result.ok) return;
		const { outcome } = result.value;
		if (outcome === 'confirm-name') setConfirmName(result.value.name);
		else setNotice(PICK_WORDS[outcome] ?? null);
	}, [show]);

	const copyName = useCallback(() => { void Clipboard.setStringAsync(SEREUS_FOLDER_NAME); setCopied(true); }, []);

	if (picking && Platform.OS === 'ios') {
		return (
			<ScrollView style={styles.whilePicking} contentContainerStyle={styles.content}>
				<Text style={styles.heading}>In the picker below</Text>
				{IOS_WHILE_PICKING.map(([what, how], i) => <Step key={i} n={i + 1}><Text style={styles.bold}>{what}</Text> {how}</Step>)}
				<Btn label={copied ? 'Copied: paste it as the folder name' : `Copy the name ${SEREUS_FOLDER_NAME}`} onPress={copyName} color="#333" />
				<Text style={styles.subheading}>Making the folder (first Sereus app only)</Text>
				<Text style={styles.body}>In On My iPhone, create a New Folder (⋯ › New Folder) named exactly {SEREUS_FOLDER_NAME}. Tap the new folder to go into it, then tap Open.</Text>
				<Text style={styles.subheading}>Why this folder?</Text>
				<Text style={styles.body}>Every Sereus app on this phone uses the same folder, so a cadre or setting you add in one app is offered in the others. It stays on this phone.</Text>
			</ScrollView>
		);
	}

	if (access !== 'granted') {
		const steps = Platform.OS === 'ios' ? IOS_STEPS : ANDROID_STEPS;
		return (
			<ScrollView style={styles.screen} contentContainerStyle={styles.content}>
				<Text style={styles.heading}>Use the Sereus folder</Text>
				<Text style={styles.body}>
					Sereus apps on this phone share your cadre and settings through one folder named <Text style={styles.bold}>{SEREUS_FOLDER_NAME}</Text>.
					Each app asks once; after that it finds the folder by itself.
				</Text>
				{access === 'lost' && <Text style={styles.warning}>This app can no longer reach the folder; it may have been moved or deleted. Choose it again.</Text>}
				{steps.map((s, i) => <Step key={i} n={i + 1}>{s}</Step>)}
				{Platform.OS === 'ios' && <Btn label={copied ? `Copied ${SEREUS_FOLDER_NAME}` : `Copy the name ${SEREUS_FOLDER_NAME}`} onPress={copyName} color="#333" />}
				<Btn label="Choose the folder" onPress={() => void choose()} />
				{confirmName && (
					<View style={styles.confirm}>
						<Text style={styles.body}>“{confirmName}” is not the usual {SEREUS_FOLDER_NAME} folder. Your other Sereus apps must use this same folder. Use it?</Text>
						<Btn label="Use it" onPress={() => { setConfirmName(null); void sereusFolder.confirmFolder().then(show); }} />
					</View>
				)}
				{notice && <Text style={styles.warning}>{notice}</Text>}
			</ScrollView>
		);
	}

	return (
		<ScrollView style={styles.screen} contentContainerStyle={styles.content}>
			<Section title="Sereus apps on this phone">
				{apps.state === 'ready' && apps.value.length === 0 && <Text style={styles.body}>None yet.</Text>}
				{apps.value?.map(a => <Text key={a.peerId} style={styles.body}>{a.name} ({a.id}){a.role ? `, ${a.role}` : ''}</Text>)}
			</Section>
			<Section title="Cadres">
				{cadres.value?.map(c => (
					<View key={c.partyId}>
						<Text style={styles.body}>{c.name ?? c.partyId.slice(0, 8)}: {c.cadrons.length} cadron(s), described by {c.describedBy.length} app(s){c.grant ? ', open to other apps' : ''}</Text>
						{c.cadrons.map(n => <Text key={n.peerId} style={styles.detail}>• {n.name ?? n.peerId.slice(-8)}</Text>)}
						{c.grant && c.partyId !== ownPartyId && <JoinThisCadre cadre={c} />}
					</View>
				))}
			</Section>
			{ownRole === 'owner' && <LetAppsJoin />}
			<Btn label="Write my entries now" onPress={writeNow} />
			<Btn label="Stop using the Sereus folder" onPress={() => void sereusFolder.leave().then(show)} color="#8b3a3a" />
			{notice && <Text style={styles.warning}>{notice}</Text>}
		</ScrollView>
	);
}

function Step({ n, children }: { n: number; children: React.ReactNode }) {
	return (
		<View style={styles.step}>
			<Text style={styles.num}>{n}</Text>
			<Text style={styles.stepText}>{children}</Text>
		</View>
	);
}

const styles = StyleSheet.create({
	screen: { flex: 1, backgroundColor: '#0f0f1e' },
	// Only the top part shows: the part-height picker covers the rest.
	whilePicking: { flex: 1, backgroundColor: '#0f0f1e', maxHeight: '40%' },
	content: { padding: 16, gap: 10 },
	heading: { fontSize: 22, fontWeight: '700', color: '#e0e0e0' },
	subheading: { fontSize: 16, fontWeight: '700', color: '#e0e0e0', marginTop: 8 },
	body: { fontSize: 15, lineHeight: 21, color: '#c8c8d8' },
	detail: { fontSize: 13, color: '#9a9ab0', marginLeft: 8 },
	bold: { fontWeight: '700', color: '#e0e0e0' },
	warning: { fontSize: 15, color: '#ffb86b' },
	confirm: { borderWidth: 1, borderColor: '#6c63ff', borderRadius: 10, padding: 12, gap: 8 },
	step: { flexDirection: 'row', gap: 10 },
	num: { width: 26, height: 26, borderRadius: 13, backgroundColor: '#6c63ff', color: 'white', textAlign: 'center', lineHeight: 26, fontWeight: '700', overflow: 'hidden' },
	stepText: { flex: 1, fontSize: 15, lineHeight: 21, color: '#c8c8d8' },
});
