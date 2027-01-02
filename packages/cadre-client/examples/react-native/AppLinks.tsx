/**
 * Example (React Native): two Sereus apps on one phone hand a join request and its answer to each
 * other by link. `AskOwnerApp` is the joining app: it picks the app that holds the person's cadre
 * (iOS: from the installed ones; Android: the system chooser), opens it with a request that carries
 * where to answer, and joins with the grant that comes back. `AnswerRequest` is the owner app.
 * `useCadreLinks` routes an incoming URL to one or the other. Copy and adapt; it is not built or
 * published.
 *
 * `linkRequests` is `new LinkRequestStore(edge.linkRequestSlot())`, made once per app; `ownScheme`
 * is the app's own URL scheme, registered by `@serfab/cadre-rn`'s config plugin (`appLinks`).
 */
import React, { useEffect, useState } from 'react';
import { Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import {
	installedSereusApps, joinRequestLink, joinResponseLink, KNOWN_SEREUS_APPS, parseCadreLink,
	UnsolicitedJoinResponseError, type LinkRequestStore, type SereusApp,
} from '@serfab/cadre-client/app-link';
import type { CadreClient } from '@serfab/cadre-client/sereus';
import { REQUEST_COMPARE } from '../shared/join-words';

/** Route incoming links: a request to answer, or the answer to this app's own request. */
export function useCadreLinks(onRequest: (text: string) => void, onResponse: (text: string) => void): void {
	useEffect(() => {
		const route = (url: string | null) => {
			const link = url ? parseCadreLink(url) : null;
			if (link?.kind === 'join-request') onRequest(link.text);
			if (link?.kind === 'join-response') onResponse(link.text);
		};
		void Linking.getInitialURL().then(route);  // a cold start: the request was saved before the owner app opened
		const sub = Linking.addEventListener('url', e => route(e.url));
		return () => sub.remove();
	}, [onRequest, onResponse]);
}

/** The joining app: "Use the app that holds your cadre". */
export function AskOwnerApp({ client, linkRequests, ownScheme, appName }: { client: CadreClient; linkRequests: LinkRequestStore; ownScheme: string; appName: string }) {
	const [apps, setApps] = useState<SereusApp[] | null>(null);
	const [line, setLine] = useState<string | null>(null);

	useEffect(() => {
		if (Platform.OS === 'ios') void installedSereusApps(KNOWN_SEREUS_APPS, ownScheme, url => Linking.canOpenURL(url)).then(setApps);
	}, [ownScheme]);

	async function ask(app: SereusApp | null) {
		// Saved before the owner app opens: the system may close this app meanwhile.
		const open = await linkRequests.begin(app?.name ?? null);
		const request = await client.joinRequests.create({ appName, reply: { scheme: ownScheme, nonce: open.nonce } });
		if (!request.ok) { await linkRequests.cancel(); return setLine(request.error.message); }
		await Linking.openURL(joinRequestLink(request.value.text, app));
		setLine(`Waiting for ${app?.name ?? 'the app you chose'} to answer. Your code is ${request.value.peerCode}.`);
	}

	return (
		<View style={styles.card}>
			<Text style={styles.title}>Use the app that holds your cadre</Text>
			{Platform.OS === 'android' && <Pressable onPress={() => void ask(null)} style={styles.button}><Text style={styles.buttonText}>Choose the app</Text></Pressable>}
			{apps?.map(app => <Pressable key={app.scheme} onPress={() => void ask(app)}><Text style={styles.link}>{app.name}</Text></Pressable>)}
			{apps?.length === 0 && <Text style={styles.hint}>No other Sereus app is installed.</Text>}
			{line && <Text>{line}</Text>}
		</View>
	);
}

/** The joining app, when the answer arrives: take it and join with its grant. */
export async function takeAnswer(client: CadreClient, linkRequests: LinkRequestStore, responseText: string): Promise<string> {
	try {
		const response = await linkRequests.take(responseText);
		if ('refused' in response) return `${response.appName} did not let this app join (${response.refused}).`;
		const joined = await client.join.join('grant' in response ? response.grant : response.invitation);
		return joined.ok ? `Joined your cadre through ${response.appName}.` : joined.error.message;
	} catch (err) {
		return err instanceof UnsolicitedJoinResponseError ? 'That answer is not to a request this app made.' : 'That answer could not be read.';
	}
}

/** The owner app: an incoming request, confirmed by the person, answered with a single-use grant. */
export function AnswerRequest({ client, text, appName, onDone }: { client: CadreClient; text: string; appName: string; onDone: () => void }) {
	const [request, setRequest] = useState<{ appName: string; peerCode: string; reply: { scheme: string; nonce: string } | null } | null>(null);
	const [line, setLine] = useState<string | null>(null);

	useEffect(() => {
		void client.joinRequests.read(text).then(r => {
			if (!r.ok) return setLine(r.error.message);
			if (r.value.thisDevice) return onDone();  // the Android chooser handed this app its own request back
			setRequest(r.value);
		});
	}, [client, text, onDone]);

	async function answer(allow: boolean) {
		if (!request?.reply) return onDone();
		const { reply } = request;
		if (!allow) { await Linking.openURL(joinResponseLink(reply, { v: 1, nonce: reply.nonce, appName, refused: 'denied' })); return onDone(); }
		const grant = await client.joinRequests.answer(text);
		if (!grant.ok) return setLine(grant.error.message);
		await Linking.openURL(joinResponseLink(reply, { v: 1, nonce: reply.nonce, appName, grant: grant.value.text }));
		onDone();
	}

	if (!request) return line ? <Text style={styles.warn}>{line}</Text> : null;
	return (
		<View style={styles.card}>
			<Text style={styles.title}>An app that calls itself {request.appName} asks to join your cadre</Text>
			<Text>Code {request.peerCode}. {REQUEST_COMPARE}</Text>
			<View style={styles.row}>
				<Pressable onPress={() => void answer(false)}><Text style={styles.link}>No</Text></Pressable>
				<Pressable onPress={() => void answer(true)} style={styles.button}><Text style={styles.buttonText}>Let it join</Text></Pressable>
			</View>
			{line && <Text style={styles.warn}>{line}</Text>}
		</View>
	);
}

const styles = StyleSheet.create({
	card: { gap: 8, padding: 12, borderRadius: 8, backgroundColor: '#f4f4f4', alignItems: 'flex-start' },
	title: { fontWeight: '600' },
	row: { flexDirection: 'row', gap: 12, alignItems: 'center' },
	hint: { color: '#555' },
	warn: { color: '#a40' },
	link: { color: '#246' },
	button: { backgroundColor: '#246', paddingHorizontal: 16, paddingVertical: 8, borderRadius: 6 },
	buttonText: { color: 'white' },
});
