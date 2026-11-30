/**
 * Example (React Native): beside an invitation the app has just minted. Copy and adapt; it is not
 * built or published.
 *
 * - Whether it is ready to hand out: a cadron holds the strand, so it can answer a join while
 *   this phone sleeps (`invitationReadinessStore`).
 * - "What's in this invitation": the machines it names, as the cadre screen shows them, each
 *   address a checkbox. The other addresses it could name are unchecked; checking or unchecking
 *   one re-encodes this invitation (`invitations.rebootstrap`) and hands the app the new token.
 * - The QR code, which a tap opens full screen (dark on white, the largest the screen allows).
 *
 * Props: `token` is what `node.encodeInvitation(...)` returned (after `invitations.withBootstrap`),
 * `link` the text actually shared (the URL the QR code carries), `strandId` the invitation's strand,
 * `newStrand` true when the invitation founded it just now. `onRebootstrap`: the person changed its
 * addresses; the app rebuilds its link and QR code from the new token, and keeps it with the
 * invitation. A link already handed out still works, with the addresses it had.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import { invitationReadinessStore, type CadronPresence, type InvitationText } from '@serfab/cadre-client';
import type { CadreClient } from '@serfab/cadre-client/sereus';
import { useStore } from './useStore';

interface Props {
	client: CadreClient;
	token: string;
	link: string;
	strandId: string;
	newStrand: boolean;
	onRebootstrap(token: string): void;
}

const READINESS = {
	ready: 'Ready to hand out: your machine can answer even while this phone sleeps.',
	waiting: 'Getting ready to hand out… your machine is taking a copy of the conversation.',
	'no-cadron': 'Only this phone can answer it: keep the app open until they join, or add a machine that stays on.',
} as const;

const KIND = {
	public: 'public address', name: 'public name', relay: 'relayed', webrtc: 'relayed, then direct if possible',
	private: 'home network only', loopback: 'this machine only',
} as const;
// As the cadre screen shows each cadron.
const DOT: Record<CadronPresence, string> = { connected: '#2c8a3f', recent: '#c98a00', quiet: '#888888', unknown: '#dddddd' };
const PRESENCE: Record<CadronPresence, string> = {
	connected: 'connected now', recent: 'seen recently', quiet: 'not seen lately', unknown: 'not seen yet',
};

/** "in 7 days", "in 5 hours". */
function fromNow(iso: string): string {
	const ms = new Date(iso).getTime() - Date.now();
	if (ms <= 0) return 'expired';
	const hours = Math.round(ms / 3_600_000);
	return hours >= 48 ? `in ${Math.round(hours / 24)} days` : hours >= 1 ? `in ${hours} hours` : 'within the hour';
}

export function InvitationPanel({ client, token, link, strandId, newStrand, onRebootstrap }: Props) {
	const store = useMemo(() => invitationReadinessStore(client, strandId, { newStrand }), [client, strandId, newStrand]);
	const readiness = useStore(store);
	return (
		<View style={styles.panel}>
			<InvitationQr value={link} />
			<Text style={readiness === 'ready' ? styles.ready : styles.muted}>{READINESS[readiness]}</Text>
			<InvitationDetails client={client} token={token} link={link} onRebootstrap={onRebootstrap} />
		</View>
	);
}

function InvitationDetails({ client, token, link, onRebootstrap }: Pick<Props, 'client' | 'token' | 'link' | 'onRebootstrap'>) {
	const [open, setOpen] = useState(false);
	const [text, setText] = useState<InvitationText | null>(null);
	useEffect(() => {
		if (!open) return;
		let live = true;
		void client.invitations.describe(token, link).then(r => { if (live && r.ok) setText(r.value); });
		return () => { live = false; };
	}, [open, client, token, link]);

	// Check or uncheck one address: the same invitation, re-encoded with the new list.
	const toggle = async (addr: string, include: boolean) => {
		if (!text) return;
		const now = text.addresses.map(a => a.addr);
		const next = include ? [...now, addr] : now.filter(a => a !== addr);
		if (next.length === 0) return; // it must name at least one
		const r = await client.invitations.rebootstrap(token, next);
		if (r.ok) onRebootstrap(r.value);
	};

	return (
		<View>
			<Pressable onPress={() => setOpen(o => !o)}><Text style={styles.link}>{open ? 'Hide the details' : "What's in this invitation"}</Text></Pressable>
			{open && text && (
				<View style={styles.details}>
					{text.cadrons.map(c => (
						<View key={c.peerId}>
							<View style={styles.row}>
								<View style={[styles.dot, { backgroundColor: c.presence ? DOT[c.presence] : 'transparent' }]} />
								<Text style={styles.title}>{c.thisDevice ? 'This phone' : c.label}</Text>
							</View>
							<Text style={styles.muted}>
								{[c.thisDevice ? null : c.yours === false ? 'Not one of your machines' : 'Your machine',
									c.alwaysOn ? 'always on' : null, c.presence ? PRESENCE[c.presence] : null].filter(Boolean).join(' · ')}
							</Text>
							{c.addresses.map(a => (
								<Pressable key={a.addr} style={styles.row} onPress={() => { void toggle(a.addr, !a.included); }}
									accessibilityRole="checkbox" accessibilityState={{ checked: a.included }}>
									<Text>{a.included ? '☑' : '☐'}</Text>
									<Text style={a.reachesAnywhere ? undefined : styles.muted}>
										{(a.kind ? KIND[a.kind] : 'not usable by a phone') + (a.via === 'wss' ? ', secure' : '') + ' · '
											+ (a.via === 'relay' ? `through relay ${a.host}` : `${a.host}, port ${a.port ?? '?'}`)}
									</Text>
								</Pressable>
							))}
						</View>
					))}
					<Text style={styles.muted}>
						{`${text.addresses.length} address(es)` + (text.maxAddrs ? `; your setting names up to ${text.maxAddrs}` : '')
							+ (text.maxAddrs && text.addresses.length < text.maxAddrs && text.cadronAddrsLeftOut === 0
								? '. Your machines have no other address a phone can use.' : '.')}
					</Text>
					<Text style={styles.muted}>Expires {fromNow(text.expiresAt)} ({new Date(text.expiresAt).toLocaleString()})</Text>
					<Text style={styles.muted}>
						Link {text.linkLength} characters · {text.qrVersion ? `QR code size ${text.qrVersion}` : 'too long for one QR code'}
					</Text>
				</View>
			)}
		</View>
	);
}

function InvitationQr({ value }: { value: string }) {
	const { width, height } = useWindowDimensions();
	const [full, setFull] = useState(false);
	return (
		<>
			<Pressable onPress={() => setFull(true)} style={styles.center}>
				<QRCode value={value} size={180} />
				<Text style={styles.muted}>Tap the code to enlarge it</Text>
			</Pressable>
			<Modal visible={full} animationType="fade" onRequestClose={() => setFull(false)} supportedOrientations={['portrait', 'landscape']}>
				<Pressable style={styles.full} onPress={() => setFull(false)}>
					<QRCode value={value} size={Math.floor(Math.min(width, height) * 0.9)} backgroundColor="#ffffff" color="#000000" />
					<Text style={styles.muted}>Close</Text>
				</Pressable>
			</Modal>
		</>
	);
}

const styles = StyleSheet.create({
	panel: { gap: 10, padding: 16 },
	center: { alignItems: 'center', gap: 6 },
	full: { flex: 1, backgroundColor: '#ffffff', alignItems: 'center', justifyContent: 'center', gap: 16 },
	details: { gap: 4 },
	row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
	dot: { width: 8, height: 8, borderRadius: 4 },
	title: { fontWeight: '600' },
	ready: { color: '#2c8a3f' },
	muted: { color: '#777777' },
	link: { color: '#0066cc' },
});
