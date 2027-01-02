/**
 * Example (React Native): joining through the Sereus folder. `LetAppsJoin` is the owner app's
 * action, for how long, with an optional password, and Stop; `JoinFromFolder` is the app being set
 * up: the cadres the folder names, "Join this cadre", and the password when the grant is sealed.
 * Copy and adapt; it is not built or published.
 *
 * `folder` is `createClientSharedFolder(client, …)`; the words come from `../shared/join-words.ts`.
 * The app calls `folder.refresh()` on return to the foreground, so a grant made meanwhile shows up.
 */
import React, { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import type { FolderCadre } from '@serfab/cadre-client/shared-folder';
import { JOIN_OFFER_TIMES_MS, type CadreClient, type ClientSharedFolderModel } from '@serfab/cadre-client/sereus';
import {
	JOIN_OFFER_CHOICES, JOIN_OFFER_OPEN_WARNING, JOIN_OFFER_PASSWORD_HINT, joinOfferWords, noGrantWords, progressWords,
} from '../shared/join-words';
import { useStore } from './useStore';

/** In an app that is an owner of the cadre, on the cadre screen. */
export function LetAppsJoin({ folder }: { folder: ClientSharedFolderModel }) {
	const offer = useStore(folder.joinOffer);
	const [time, setTime] = useState<keyof typeof JOIN_OFFER_TIMES_MS>('hour');
	const [password, setPassword] = useState('');
	const [problem, setProblem] = useState<string | null>(null);

	async function start() {
		const r = await folder.offerJoin({ forMs: JOIN_OFFER_TIMES_MS[time], ...(password ? { password } : {}) });
		setPassword('');
		setProblem(r.ok ? null : r.error.message);
	}

	if (offer) {
		return (
			<View style={styles.card}>
				<Text>{joinOfferWords(offer)}</Text>
				<Pressable onPress={() => void folder.cancelJoin()} style={styles.button}><Text style={styles.buttonText}>Stop</Text></Pressable>
			</View>
		);
	}
	return (
		<View style={styles.card}>
			<Text style={styles.title}>Let other apps join</Text>
			<View style={styles.row}>
				{JOIN_OFFER_CHOICES.map(c => (
					<Pressable key={c.key} onPress={() => setTime(c.key)} style={[styles.chip, time === c.key && styles.chipOn]}><Text>{c.label}</Text></Pressable>
				))}
			</View>
			<TextInput value={password} onChangeText={setPassword} placeholder="Password (optional)" secureTextEntry style={styles.input} />
			<Text style={styles.hint}>{password ? JOIN_OFFER_PASSWORD_HINT : JOIN_OFFER_OPEN_WARNING}</Text>
			{problem && <Text style={styles.warn}>{problem}</Text>}
			<Pressable onPress={() => void start()} style={styles.button}><Text style={styles.buttonText}>Let other apps join</Text></Pressable>
		</View>
	);
}

/** In the app being set up: first launch, or "Join my cadre". */
export function JoinFromFolder({ client, folder }: { client: CadreClient; folder: ClientSharedFolderModel }) {
	const cadres = useStore(folder.cadres);
	if (cadres.state !== 'ready' || cadres.value.length === 0) return null;
	return <>{cadres.value.map(c => <FolderCadreCard key={c.partyId} client={client} folder={folder} cadre={c} />)}</>;
}

function FolderCadreCard({ client, folder, cadre }: { client: CadreClient; folder: ClientSharedFolderModel; cadre: FolderCadre }) {
	const progress = useStore(useMemo(() => client.join.progress, [client]));
	const [password, setPassword] = useState('');
	const [problem, setProblem] = useState<string | null>(null);
	const owner = cadre.describedBy[0]?.app;
	const sealed = !!cadre.grant?.locked;

	async function join() {
		setProblem(null);
		const grant = await folder.joinGrant(cadre.partyId, sealed ? password : undefined);
		if (!grant.ok) return setProblem(grant.error.reason === 'wrong-passphrase' ? 'That password does not open it.' : grant.error.message);
		const joined = await client.join.join(grant.value);
		if (!joined.ok) setProblem(joined.error.message);
	}

	return (
		<View style={styles.card}>
			<Text style={styles.title}>{cadre.name ?? 'Your cadre'}</Text>
			<Text>{cadre.cadrons.map(c => c.name ?? c.peerId.slice(-6)).join(', ') || 'No cadrons yet'}</Text>
			{cadre.grant ? (
				<>
					{sealed && <TextInput value={password} onChangeText={setPassword} placeholder="Password" secureTextEntry style={styles.input} />}
					{problem && <Text style={styles.warn}>{problem}</Text>}
					<Pressable onPress={() => void join()} style={styles.button}><Text style={styles.buttonText}>Join this cadre</Text></Pressable>
					<Text style={styles.hint}>{progressWords(progress)}</Text>
				</>
			) : (
				// The app's id is all the folder says here; an app shows the name from `folder.apps` when it has one.
				<Text style={styles.hint}>{noGrantWords(owner)}</Text>
			)}
		</View>
	);
}

const styles = StyleSheet.create({
	card: { gap: 8, padding: 12, borderRadius: 8, backgroundColor: '#f4f4f4', alignItems: 'flex-start' },
	title: { fontWeight: '600' },
	row: { flexDirection: 'row', gap: 8 },
	chip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 14, borderWidth: 1, borderColor: '#ccc' },
	chipOn: { borderColor: '#246', backgroundColor: '#dde6f0' },
	input: { alignSelf: 'stretch', borderWidth: 1, borderColor: '#ccc', borderRadius: 6, padding: 8 },
	hint: { color: '#555' },
	warn: { color: '#a40' },
	button: { backgroundColor: '#246', paddingHorizontal: 16, paddingVertical: 8, borderRadius: 6 },
	buttonText: { color: 'white' },
});
