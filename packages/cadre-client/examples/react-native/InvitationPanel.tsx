/**
 * Example (React Native): beside an invitation the app has just minted. Copy and adapt; it is not
 * built or published.
 *
 * - Whether it is ready to hand out: one of the machines the invitation names can answer a join
 *   through it while this phone sleeps (`invitationReadinessStore`), and what the machines are
 *   still missing while it cannot.
 * - "What's in this invitation": the machines it names, as the cadre screen shows them, each
 *   address a checkbox. The other addresses it could name are unchecked; checking or unchecking
 *   one re-encodes this invitation (`invitations.rebootstrap`) and hands the app the new token.
 * - The QR code, which a tap opens full screen (dark on white, the largest the screen allows).
 *
 * Props: `token` is what `node.encodeInvitation(...)` returned (after `invitations.withBootstrap`),
 * `link` the text actually shared (the URL the QR code carries). `onRebootstrap`: the person changed
 * its addresses; the app rebuilds its link and QR code from the new token, and keeps it with the
 * invitation. A link already handed out still works, with the addresses it had.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import { invitationReadinessStore, type MachinePresence, type FormationReadinessGap, type InvitationReadiness, type InvitationText } from '@serfab/cadre-client';
import type { CadreClient } from '@serfab/cadre-client/sereus';
import { useStore } from './useStore';

interface Props {
	client: CadreClient;
	token: string;
	link: string;
	onRebootstrap(token: string): void;
}

const READINESS: Record<InvitationReadiness['state'], string> = {
	ready: 'Ready to hand out: your machine can answer even while this phone sleeps.',
	waiting: 'Not ready to hand out yet: no other machine of yours can let them in on its own.',
	'no-cadron': 'Only this phone can answer it: keep the app open until they join, or add a machine that stays on.',
	spent: 'This invitation can no longer be used: it has expired, or it has been used up. Make a new one.',
};

// Each thing a machine can still be missing, as the step the person is waiting for. Showing these
// is the point of the record: "its own copy of the conversation" is progress, where a bare spinner
// is not. Phrased without a subject, because `missing` is the union over every machine the
// invitation names, not one machine's list.
const MISSING: Record<FormationReadinessGap, string> = {
	'invitation-record': 'being told about this invitation',
	'control-database': 'its own copy of your list of machines and conversations',
	'strand-record': 'being told about the conversation',
	'approval-key': 'being told which approval service may sign your guest in',
	'membership-key': 'a key for the conversation, to sign your guest in',
	'strand-runtime': 'running the conversation',
	'strand-database': 'its own copy of the conversation',
};

const KIND = {
	public: 'public address', name: 'public name', relay: 'relayed', webrtc: 'relayed, then direct if possible',
	private: 'home network only', loopback: 'this machine only',
} as const;
// As the cadre screen shows each cadron.
const DOT: Record<MachinePresence, string> = { connected: '#2c8a3f', recent: '#c98a00', quiet: '#888888', unknown: '#dddddd' };
const PRESENCE: Record<MachinePresence, string> = {
	connected: 'connected now', recent: 'seen recently', quiet: 'not seen lately', unknown: 'not seen yet',
};

/** "in 7 days", "in 5 hours". */
function fromNow(iso: string): string {
	const ms = new Date(iso).getTime() - Date.now();
	if (ms <= 0) return 'expired';
	const hours = Math.round(ms / 3_600_000);
	return hours >= 48 ? `in ${Math.round(hours / 24)} days` : hours >= 1 ? `in ${hours} hours` : 'within the hour';
}

export function InvitationPanel({ client, token, link, onRebootstrap }: Props) {
	const store = useMemo(() => invitationReadinessStore(client, token), [client, token]);
	const readiness = useStore(store);
	return (
		<View style={styles.panel}>
			<InvitationQr value={link} />
			<Readiness readiness={readiness} />
			<InvitationDetails client={client} token={token} link={link} onRebootstrap={onRebootstrap} />
		</View>
	);
}

/** Why it is not ready, when the machines said: a person waiting wants the reason, not a spinner. */
function waitingDetail(missing: InvitationReadiness['missing']): string {
	return missing.length === 0
		? 'None of the machines it names has answered: one may be offline, or still starting.'
		: `Still needed on the machines it names: ${missing.map(gap => MISSING[gap]).join('; ')}.`;
}

function Readiness({ readiness }: { readiness: InvitationReadiness }) {
	const tone = readiness.state === 'ready' ? styles.ready : readiness.state === 'spent' ? styles.spent : styles.muted;
	return (
		<View>
			<Text style={tone}>{READINESS[readiness.state]}</Text>
			{readiness.state === 'waiting' && <Text style={styles.muted}>{waitingDetail(readiness.missing)}</Text>}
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
	spent: { color: '#b3261e' },
	muted: { color: '#777777' },
	link: { color: '#0066cc' },
});
