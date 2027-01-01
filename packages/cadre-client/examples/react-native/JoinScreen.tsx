/**
 * Example (React Native): "Join my cadre". Shows this device's join request for an owner device
 * to answer, takes any code in one field, says what it is, joins with it, and offers the steps the
 * join leaves. Copy and adapt; it is not built or published.
 *
 * `client` is `createCadreClient(edgeNodeHost(edge, …))`; it works before any node runs. The words
 * come from `../shared/join-words.ts`.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import type { CredentialPreview, JoinOutcome } from '@serfab/cadre-client';
import type { CadreClient } from '@serfab/cadre-client/sereus';
import { credentialWords, NEXT_STEP, progressWords } from '../shared/join-words';
import { useStore } from './useStore';

export function JoinScreen({ client, appName }: { client: CadreClient; appName: string }) {
	const [request, setRequest] = useState<{ text: string; peerCode: string } | null>(null);
	const [code, setCode] = useState('');
	const [preview, setPreview] = useState<CredentialPreview | null>(null);
	const [problem, setProblem] = useState<string | null>(null);
	const [outcome, setOutcome] = useState<JoinOutcome | null>(null);
	const progress = useStore(useMemo(() => client.join.progress, [client]));
	const cancel = useRef<AbortController | null>(null);

	useEffect(() => {
		void client.joinRequests.create({ appName }).then(r => { if (r.ok) setRequest(r.value); });
	}, [client, appName]);

	// Say what the code is as soon as it is pasted or scanned; never log it.
	useEffect(() => {
		setPreview(null); setProblem(null);
		if (!code.trim()) return;
		void client.inspectCredential(code).then(r => (r.ok ? setPreview(r.value) : setProblem(r.error.message)));
	}, [client, code]);

	const joinable = preview?.kind === 'cadre-invitation' || preview?.kind === 'owner-grant';
	const running = ['starting', 'redeeming', 'waiting'].includes(progress.state);

	async function join() {
		cancel.current = new AbortController();
		const r = await client.join.join(code, { signal: cancel.current.signal });
		if (r.ok) setOutcome(r.value);
		else if (r.error.kind === 'needs-owner-grant') setProblem('This app already holds data. Make an owner grant on a device that manages your cadre, and paste it here.');
		else setProblem(r.error.message);
	}

	return (
		<View style={styles.screen}>
			{request && !outcome && (
				<View style={styles.card}>
					<Text style={styles.title}>Show this on a device that manages your cadre</Text>
					<QRCode value={request.text} size={180} />
					<Text style={styles.code}>Code {request.peerCode}</Text>
				</View>
			)}
			{!outcome && (
				<View style={styles.card}>
					<Text style={styles.title}>Or paste the code it gave you</Text>
					<TextInput value={code} onChangeText={setCode} placeholder="sereus-…" autoCapitalize="none" autoCorrect={false} style={styles.input} />
					{preview && <Text>{credentialWords(preview)}</Text>}
					{problem && <Text style={styles.warn}>{problem}</Text>}
					{joinable && !running && <Pressable onPress={() => void join()} style={styles.button}><Text style={styles.buttonText}>Join</Text></Pressable>}
					{running && <Pressable onPress={() => cancel.current?.abort()}><Text>Cancel</Text></Pressable>}
					<Text style={styles.progress}>{progressWords(progress)}</Text>
				</View>
			)}
			{outcome && <AfterJoin client={client} outcome={outcome} />}
		</View>
	);
}

function AfterJoin({ client, outcome }: { client: CadreClient; outcome: JoinOutcome }) {
	const [done, setDone] = useState<string[]>([]);
	const act = async (step: string, op: () => Promise<{ ok: boolean }>) => { if ((await op()).ok) setDone(d => [...d, step]); };
	return (
		<View style={styles.card}>
			<Text style={styles.title}>Joined your cadre</Text>
			{outcome.next.filter(s => !done.includes(s)).map(step => {
				if (step === 'finish-move') return <Pressable key={step} onPress={() => void act(step, () => client.join.finishMove())}><Text style={styles.link}>{NEXT_STEP[step]}</Text></Pressable>;
				if (step === 'dissolve-former') return <Pressable key={step} onPress={() => void act(step, () => client.join.dissolveFormer())}><Text style={styles.link}>{NEXT_STEP[step]}</Text></Pressable>;
				return <Text key={step}>{NEXT_STEP[step]}</Text>;
			})}
		</View>
	);
}

const styles = StyleSheet.create({
	screen: { padding: 16, gap: 16 },
	card: { gap: 8, padding: 12, borderRadius: 8, backgroundColor: '#f4f4f4', alignItems: 'flex-start' },
	title: { fontWeight: '600' },
	code: { fontFamily: 'Courier', fontSize: 16 },
	input: { alignSelf: 'stretch', borderWidth: 1, borderColor: '#ccc', borderRadius: 6, padding: 8 },
	warn: { color: '#a40' },
	button: { backgroundColor: '#246', paddingHorizontal: 16, paddingVertical: 8, borderRadius: 6 },
	buttonText: { color: 'white' },
	progress: { color: '#555' },
	link: { color: '#246' },
});
