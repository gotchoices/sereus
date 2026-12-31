/**
 * Example (React Native): getting into the Sereus folder. Copy and adapt; it is not built or published.
 *
 * - The guide screen, shown whenever the app has no access (`state` not `granted`), with the steps
 *   for the platform and, on iOS, a button that copies the folder's name.
 * - On iOS, while the part-height picker is up, the three short steps at the top of the screen,
 *   scrollable, so the person follows them one at a time instead of remembering them.
 * - What a pick ended in: in, a name to confirm, the parent picked, a folder holding other files.
 * - Once in: `children` (the app's own use of the folder) and "Stop using the Sereus folder".
 *
 * The words come from `../shared/sereus-folder-words.ts`, shared with the other frameworks'
 * screens; change the styles, not the steps. `folder` is
 * `createClientSharedFolder(...)` from `@serfab/cadre-client/sereus`; `copy` puts text on the
 * clipboard (e.g. `@react-native-clipboard/clipboard`). Strings are inline English; an app maps
 * each error `kind` to its own catalog instead of showing `message`.
 */
import React, { useCallback, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SEREUS_FOLDER_NAME as NAME, type SharedFolderModel } from '@serfab/cadre-client/shared-folder';
import {
	confirmNameQuestion, copyNameLabel, GUIDE_STEPS, INTRO, IOS_MAKING_THE_FOLDER, IOS_WHILE_PICKING, LOST, PICK_WORDS, STOP_USING, WHY_THIS_FOLDER,
} from '../shared/sereus-folder-words';
import { useStore } from './useStore';

export function SereusFolderGuide({ folder, copy, children }: {
	folder: SharedFolderModel;
	copy: (text: string) => void;
	children?: React.ReactNode;
}) {
	const { access } = useStore(folder.state);
	const [picking, setPicking] = useState(false);
	const [copied, setCopied] = useState(false);
	const [notice, setNotice] = useState<string | null>(null);
	const [confirmName, setConfirmName] = useState<string | null>(null);

	const choose = useCallback(async () => {
		setNotice(null);
		setPicking(true);
		const result = await folder.pick();
		setPicking(false);
		if (!result.ok) return setNotice(result.error.message);
		const { outcome } = result.value;
		if (outcome === 'confirm-name') setConfirmName(result.value.name);
		else setNotice(PICK_WORDS[outcome] ?? null);
	}, [folder]);

	const confirm = useCallback(async () => {
		setConfirmName(null);
		const result = await folder.confirmFolder();
		setNotice(result.ok ? null : result.error.message);
	}, [folder]);

	const copyName = useCallback(() => { copy(NAME); setCopied(true); }, [copy]);

	// iOS draws the picker over the lower part of the screen; this stays visible above it.
	if (picking && Platform.OS === 'ios') {
		return (
			<ScrollView style={styles.whilePicking} contentContainerStyle={styles.content}>
				<Text style={styles.heading}>In the picker below</Text>
				{IOS_WHILE_PICKING.map(([what, how], i) => <Step key={i} n={i + 1}><Text style={styles.bold}>{what}</Text> {how}</Step>)}
				<Button label={copyNameLabel(copied)} onPress={copyName} />
				<Text style={styles.subheading}>Making the folder (first Sereus app only)</Text>
				<Text style={styles.body}>{IOS_MAKING_THE_FOLDER}</Text>
				<Text style={styles.subheading}>Why this folder?</Text>
				<Text style={styles.body}>{WHY_THIS_FOLDER}</Text>
			</ScrollView>
		);
	}

	if (access === 'granted') {
		return (
			<View style={styles.content}>
				{children}
				<Button label={STOP_USING} onPress={() => void folder.leave()} />
			</View>
		);
	}

	const steps = GUIDE_STEPS[Platform.OS === 'ios' ? 'ios' : 'android'];
	return (
		<ScrollView contentContainerStyle={styles.content}>
			<Text style={styles.heading}>Use the Sereus folder</Text>
			<Text style={styles.body}>{INTRO}</Text>
			{access === 'lost' && <Text style={styles.warning}>{LOST}</Text>}
			{steps.map((s, i) => <Step key={i} n={i + 1}>{s}</Step>)}
			{Platform.OS === 'ios' && <Button label={copyNameLabel(copied)} onPress={copyName} />}
			<Button label="Choose the folder" onPress={() => void choose()} />
			{confirmName && (
				<View style={styles.confirm}>
					<Text style={styles.body}>{confirmNameQuestion(confirmName)}</Text>
					<Button label="Use it" onPress={() => void confirm()} />
				</View>
			)}
			{notice && <Text style={styles.warning}>{notice}</Text>}
		</ScrollView>
	);
}

function Step({ n, children }: { n: number; children: React.ReactNode }) {
	return (
		<View style={styles.step}>
			<Text style={styles.num}>{n}</Text>
			<Text style={styles.body}>{children}</Text>
		</View>
	);
}

function Button({ label, onPress }: { label: string; onPress: () => void }) {
	return <Pressable onPress={onPress} style={styles.button}><Text style={styles.buttonText}>{label}</Text></Pressable>;
}

const styles = StyleSheet.create({
	// Only the top part shows: the part-height picker covers the rest.
	whilePicking: { maxHeight: '40%' },
	content: { padding: 16, gap: 10 },
	heading: { fontSize: 22, fontWeight: '700' },
	subheading: { fontSize: 16, fontWeight: '700', marginTop: 8 },
	body: { flexShrink: 1, fontSize: 15, lineHeight: 21 },
	bold: { fontWeight: '700' },
	warning: { fontSize: 15, color: '#b35c00' },
	confirm: { borderWidth: 1, borderColor: '#888888', borderRadius: 10, padding: 12, gap: 8 },
	step: { flexDirection: 'row', gap: 10 },
	num: { width: 26, height: 26, borderRadius: 13, backgroundColor: '#444444', color: 'white', textAlign: 'center', lineHeight: 26, fontWeight: '700', overflow: 'hidden' },
	button: { padding: 12, borderRadius: 8, backgroundColor: '#2f5d8a', alignItems: 'center' },
	buttonText: { color: 'white', fontWeight: '600' },
});
