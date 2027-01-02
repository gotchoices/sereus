/**
 * Example (React Native): notices. Pick a service, fill in what it asks, hand a generated secret
 * to the service's app, test, save, and show what is registered. Copy and adapt; it is not built or
 * published.
 *
 * `notices` is `client.notifier` with `client.changes`; the app also calls
 * `client.notifier.present(true | false)` on every foreground and background, and offers this
 * screen once when `shouldOffer('machine-added' | 'messages-waited')` says so (words in
 * `../shared/notice-words.ts`).
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import type { NotifierStatus, NotifierView } from '@serfab/cadre-client';
import { NOTICE_SECRET_WARNING, noticeStatusWords } from '../shared/notice-words';

export function NoticeSettings({ notices }: { notices: NotifierView }) {
	const { notifier } = notices;
	const providers = useMemo(() => notifier.providers(), [notifier]);
	const [providerId, setProviderId] = useState(providers[0]?.id);
	const [input, setInput] = useState<Record<string, string>>({});
	const [status, setStatus] = useState<NotifierStatus | null>(null);
	const [line, setLine] = useState<string | null>(null);
	const provider = providers.find(p => p.id === providerId);

	const reread = useCallback(() => { void notifier.status().then(r => r.ok && setStatus(r.value)); }, [notifier]);
	useEffect(() => { reread(); return notices.changes.notifier(reread); }, [notices, reread]);

	/** Settings from what was typed; a refusal is shown instead. Never log them: they hold the secret. */
	function settings() {
		if (!provider) return null;
		const prepared = notifier.prepare(provider.id, input);
		if (!prepared.ok) setLine(prepared.error.message);
		return prepared.ok ? prepared.value : null;
	}

	async function save() {
		const s = settings();
		if (!s) return;
		const handover = notifier.handover(s);
		if (handover?.subscribeLink) await Linking.openURL(handover.subscribeLink);
		const saved = await notifier.save(s);
		setLine(saved.ok ? (handover && !handover.subscribeLink ? `Subscribe in the service's app to: ${handover.copyText}` : null) : saved.error.message);
		reread();
	}

	async function test() {
		const s = settings();
		if (s) { const r = await notifier.test(s); setLine(r.ok ? 'A test notice was sent.' : r.error.message); }
	}

	return (
		<View style={styles.card}>
			{status && <Text>{noticeStatusWords(status)}</Text>}
			<View style={styles.row}>
				{providers.map(p => (
					<Pressable key={p.id} onPress={() => setProviderId(p.id)} style={[styles.chip, p.id === providerId && styles.chipOn]}><Text>{p.name}</Text></Pressable>
				))}
			</View>
			{provider?.fields.map(f => (
				<TextInput key={f.key} placeholder={f.placeholder ?? f.label} secureTextEntry={f.kind === 'secret'} autoCapitalize="none" autoCorrect={false}
					value={input[f.key] ?? ''} onChangeText={v => setInput(i => ({ ...i, [f.key]: v }))} style={styles.input} />
			))}
			<Text style={styles.hint}>{NOTICE_SECRET_WARNING}</Text>
			<View style={styles.row}>
				<Pressable onPress={() => void test()}><Text style={styles.link}>Send a test</Text></Pressable>
				<Pressable onPress={() => void save()} style={styles.button}><Text style={styles.buttonText}>{status?.enabled ? 'Change' : 'Turn on notices'}</Text></Pressable>
				{status?.enabled && <Pressable onPress={() => void notifier.clear().then(reread)}><Text style={styles.link}>Turn off</Text></Pressable>}
			</View>
			{line && <Text style={styles.warn}>{line}</Text>}
		</View>
	);
}

const styles = StyleSheet.create({
	card: { gap: 8, padding: 12, borderRadius: 8, backgroundColor: '#f4f4f4', alignItems: 'flex-start' },
	row: { flexDirection: 'row', gap: 12, alignItems: 'center', flexWrap: 'wrap' },
	chip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 14, borderWidth: 1, borderColor: '#ccc' },
	chipOn: { borderColor: '#246', backgroundColor: '#dde6f0' },
	input: { alignSelf: 'stretch', borderWidth: 1, borderColor: '#ccc', borderRadius: 6, padding: 8 },
	hint: { color: '#555' },
	warn: { color: '#a40' },
	link: { color: '#246' },
	button: { backgroundColor: '#246', paddingHorizontal: 16, paddingVertical: 8, borderRadius: 6 },
	buttonText: { color: 'white' },
});
