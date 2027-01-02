/**
 * Joining through the Sereus folder, on the Folder tab: "Let other apps join" in an owner app, and
 * "Join this cadre" beside a cadre another app left a grant for
 * (packages/cadre-client/docs/joining-and-owners.md → "Joining through the Sereus folder").
 */

import { useState, useSyncExternalStore } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { FolderCadre } from '@serfab/cadre-client/shared-folder';
import { JOIN_OFFER_TIMES_MS, type JoinOffer } from '@serfab/cadre-client/sereus';
import { cadreClient, sereusFolder } from './cadre-phone';
import { Btn, LabelledInput, Section, validUntilText } from './settings-controls';

const TIMES: Array<[keyof typeof JOIN_OFFER_TIMES_MS, string]> = [['quarterHour', '15 minutes'], ['hour', '1 hour'], ['day', '1 day']];

function useStore<T>(store: { subscribe(run: (v: T) => void): () => void; get(): T }): T {
	return useSyncExternalStore(store.subscribe, store.get);
}

function offerWords(offer: JoinOffer): string {
	return `Other apps can join${offer.locked ? ' with your password' : ''} ${validUntilText(offer.expiresAt)}. Joined so far: ${offer.usesRecorded}.`;
}

/** The owner app's action. */
export function LetAppsJoin() {
	const offer = useStore(sereusFolder.joinOffer);
	const [password, setPassword] = useState('');
	const [notice, setNotice] = useState<string | null>(null);

	async function start(time: keyof typeof JOIN_OFFER_TIMES_MS) {
		const r = await sereusFolder.offerJoin({ forMs: JOIN_OFFER_TIMES_MS[time], ...(password ? { password } : {}) });
		setPassword('');
		setNotice(r.ok ? null : r.error.message);
	}

	return (
		<Section title="Let other apps join">
			{offer ? (
				<>
					<Text style={styles.body}>{offerWords(offer)}</Text>
					<Btn label="Stop" onPress={() => void sereusFolder.cancelJoin()} color="#8b3a3a" />
				</>
			) : (
				<>
					<LabelledInput label="Password (optional)" value={password} onChangeText={setPassword} secureTextEntry />
					<Text style={styles.detail}>
						{password ? 'You type it in each app you set up. Nothing stores it.' : 'Without a password, any app in the Sereus folder can join your cadre while this is on.'}
					</Text>
					{TIMES.map(([key, label]) => <Btn key={key} label={`For ${label}`} onPress={() => void start(key)} />)}
				</>
			)}
			{notice && <Text style={styles.warning}>{notice}</Text>}
		</Section>
	);
}

/** "Join this cadre" for a cadre the folder carries a grant for. */
export function JoinThisCadre({ cadre }: { cadre: FolderCadre }) {
	const [password, setPassword] = useState('');
	const [notice, setNotice] = useState<string | null>(null);
	const sealed = !!cadre.grant?.locked;

	async function join() {
		setNotice('Joining…');
		const grant = await sereusFolder.joinGrant(cadre.partyId, sealed ? password : undefined);
		if (!grant.ok) return setNotice(grant.error.reason === 'wrong-passphrase' ? 'That password does not open it.' : grant.error.message);
		const joined = await cadreClient.join.join(grant.value);
		setNotice(joined.ok ? 'Joined.' : joined.error.message);
	}

	return (
		<View style={styles.join}>
			{sealed && <LabelledInput label="Password" value={password} onChangeText={setPassword} secureTextEntry />}
			<Btn label="Join this cadre" onPress={() => void join()} />
			{notice && <Text style={styles.warning}>{notice}</Text>}
		</View>
	);
}

const styles = StyleSheet.create({
	body: { fontSize: 15, lineHeight: 21, color: '#c8c8d8' },
	detail: { fontSize: 13, color: '#9a9ab0' },
	warning: { fontSize: 15, color: '#ffb86b' },
	join: { gap: 6, marginTop: 6 },
});
