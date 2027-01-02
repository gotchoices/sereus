/**
 * Example (React Native): the person's machines: this device, their other devices and their cadrons. Copy and adapt; it is not built or published.
 *
 * - Each machine with a status dot (`machinePresence`), the person's name for it (else its host name,
 *   `suggestedName`), the host and short id it can be matched by, a star to name it first in
 *   invitations, renaming, and removal.
 * - Adding a cadron by its node code: read it, show which machine it is and which cadre it joins,
 *   claim only after the person approves (a code can arrive from anyone), and name it after its
 *   host.
 * - How many addresses an invitation names.
 *
 * `client` is `createCadreClient(...)` from `@serfab/cadre-client/sereus`. Strings are inline
 * English; an app maps each error `kind` to its own catalog instead of showing `message`.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import {
	cadreStore,
	machinePresence,
	MAX_BOOTSTRAP_ADDRS,
	shortPeerId,
	suggestedName,
	type CadreMachine,
	type MachinePresence,
	type CadronPreferences,
} from '@serfab/cadre-client';
import type { CadreClient } from '@serfab/cadre-client/sereus';
import { useStore } from './useStore';

const DOT: Record<MachinePresence, string> = { connected: '#2c8a3f', recent: '#c98a00', quiet: '#888888', unknown: '#dddddd' };
// "Seen recently", not "running": a cadron's record stays recent for up to 15 minutes after it stops.
const PRESENCE: Record<MachinePresence, string> = {
	connected: 'Connected',
	recent: 'Seen recently',
	quiet: 'Not seen lately',
	unknown: 'Not seen yet',
};

export function MachineList({ client }: { client: CadreClient }) {
	// One store per client: create it once, not on every render.
	const store = useMemo(() => cadreStore(client), [client]);
	const load = useStore(store);
	const prefs = usePreferences(client);

	if (load.state === 'loading') return <Text>Loading…</Text>;
	if (load.state === 'failed') return <Text onPress={() => store.reload()}>{load.error.message} — tap to retry</Text>;
	const status = load.value;

	const toggleStar = (m: CadreMachine) => {
		if (!prefs) return;
		const preferred = prefs.preferred.includes(m.peerId)
			? prefs.preferred.filter(id => id !== m.peerId)
			: [...prefs.preferred, m.peerId];
		void client.invitations.setPreferences({ preferred });
	};
	// Confirm with what the removal will do, then remove completely (record, invitations, closed-strand keys).
	const remove = async (m: CadreMachine) => {
		const plan = await client.cadre.planRemoval(m.peerId);
		if (!plan.ok) { Alert.alert('Cannot check this removal', plan.error.message); return; }
		if (plan.value.refusal) { Alert.alert('This machine cannot be removed here', plan.value.refusal === 'self' ? 'It is this device.' : 'This device holds no owner key.'); return; }
		const also = [
			plan.value.invitations ? `${plan.value.invitations} invitation(s) it could rejoin with are closed` : null,
			plan.value.closedStrands.length ? `${plan.value.closedStrands.length} private conversation(s) get a new key it cannot read` : null,
		].filter(Boolean).join('; ');
		Alert.alert('Remove this machine?', `It will no longer act for you.${also ? `\n\nAlso: ${also}.` : ''}`, [
			{ text: 'Cancel', style: 'cancel' },
			{
				text: 'Remove',
				style: 'destructive',
				onPress: async () => {
					const done = await client.cadre.removeMachine(m.peerId);
					if (!done.ok) Alert.alert('Could not remove the machine', done.error.message);
				},
			},
		]);
	};

	return (
		<View style={styles.list}>
			<Text style={styles.header}>{status.running ? 'Running' : 'Not running'} · {status.machines.length} machine(s)</Text>
			{status.machines.map(m => {
				const presence = machinePresence(m);
				const host = suggestedName(m);
				return (
					<View key={m.peerId} style={styles.row}>
						<View style={[styles.dot, { backgroundColor: DOT[presence] }]} />
						<View style={styles.grow}>
							<Text style={styles.title}>{m.thisDevice ? 'This device' : m.name || host || `Machine ${shortPeerId(m.peerId)}`}</Text>
							{/* What it can be matched by on its own host: its host name and short id. */}
							<Text style={styles.subtitle}>{[host, shortPeerId(m.peerId)].filter(Boolean).join(' · ')}</Text>
							{!m.thisDevice && (
								<Text style={styles.subtitle}>
									{[m.trusted === false ? 'Not verified' : PRESENCE[presence], m.alwaysOn ? 'Always on' : null, m.preferred ? 'Preferred' : null].filter(Boolean).join(' · ')}
								</Text>
							)}
						</View>
						{!m.thisDevice && <Rename client={client} machine={m} prefs={prefs} />}
						{!m.thisDevice && <Pressable onPress={() => toggleStar(m)}><Text>{m.preferred ? '★' : '☆'}</Text></Pressable>}
						{!m.thisDevice && <Pressable onPress={() => { void remove(m); }}><Text style={styles.danger}>Remove</Text></Pressable>}
					</View>
				);
			})}
			<AddCadron client={client} disabled={!status.ownerEnrolled} />
			{prefs && <AddressCount client={client} prefs={prefs} />}
		</View>
	);
}

/** The cadron preferences, kept fresh: names and stars show in the list, the count below it. */
function usePreferences(client: CadreClient): CadronPreferences | null {
	const [prefs, setPrefs] = useState<CadronPreferences | null>(null);
	useEffect(() => {
		const read = () => { void client.invitations.preferences().then(setPrefs); };
		read();
		return client.changes.invitations(read);
	}, [client]);
	return prefs;
}

/** Paste a node code, see what it says, approve, claim. A scanner would hand its text to `review` the same way. */
function AddCadron({ client, disabled }: { client: CadreClient; disabled: boolean }) {
	const [code, setCode] = useState('');
	const [busy, setBusy] = useState(false);
	const review = async () => {
		// Already in the network, or this device: the error says so (kind invalid-node-code).
		const preview = await client.cadre.inspectNodeCode(code);
		if (!preview.ok) { Alert.alert('That code cannot be used', preview.error.message); return; }
		const p = preview.value;
		const host = suggestedName(p);
		const where = p.reach === 'home-network'
			? 'It can only be reached on its own network: be on the same Wi-Fi as it.'
			: 'It can be reached from anywhere.';
		// Which machine, and which cadre it joins: the network id and owner key match what the
		// person's other devices (and the node's own host, once it joins) show.
		const what = `${host ? `${host} (${shortPeerId(p.peerId)})` : `Machine ${shortPeerId(p.peerId)}`} will join your network`
			+ (p.partyId ? ` ${p.partyId}` : '') + (p.ownerFingerprint ? `, owned by your key ${p.ownerFingerprint}` : '') + '.';
		Alert.alert('Add this machine?', `${what}\n\n${where}`, [
			{ text: 'Cancel', style: 'cancel' },
			{
				text: 'Add',
				onPress: async () => {
					setBusy(true);
					// Minutes, not seconds: addresses that do not answer are waited out, then the claim waits for
					// the machine to take this cadre's control database (its `claimTimeoutMs` bound is 210 s).
					const claimed = await client.cadre.claimNode(code);
					setBusy(false);
					if (!claimed.ok) { Alert.alert('Could not add the machine', claimed.error.message); return; } // node-unreachable, claim-refused, claim-failed
					setCode('');
					// Named after its host straight away; the person can rename it in the list.
					if (host) {
						const prefs = await client.invitations.preferences();
						void client.invitations.setPreferences({ names: { ...prefs.names, [p.peerId]: host } });
					}
				},
			},
		]);
	};
	return (
		<View style={styles.row}>
			<TextInput style={[styles.input, styles.grow]} placeholder="sereus-join:…" value={code} onChangeText={setCode}
				autoCapitalize="none" autoCorrect={false} editable={!busy && !disabled} />
			<Pressable onPress={review} disabled={busy || disabled || !code.trim()}><Text>{busy ? 'Adding…' : 'Add'}</Text></Pressable>
		</View>
	);
}

/** Rename a machine in place; an empty name clears it. Names are kept on this device. */
function Rename({ client, machine, prefs }: { client: CadreClient; machine: CadreMachine; prefs: CadronPreferences | null }) {
	const [editing, setEditing] = useState(false);
	const [text, setText] = useState('');
	if (!prefs) return null;
	if (!editing) {
		return <Pressable onPress={() => { setText(machine.name ?? suggestedName(machine) ?? ''); setEditing(true); }}><Text>Rename</Text></Pressable>;
	}
	const save = () => {
		const names = { ...prefs.names };
		if (text.trim()) names[machine.peerId] = text.trim(); else delete names[machine.peerId];
		void client.invitations.setPreferences({ names });
		setEditing(false);
	};
	return <TextInput style={styles.input} value={text} onChangeText={setText} onSubmitEditing={save} onBlur={save} autoFocus />;
}

function AddressCount({ client, prefs }: { client: CadreClient; prefs: CadronPreferences }) {
	const set = (maxAddrs: number) => { void client.invitations.setPreferences({ maxAddrs }); };
	return (
		<View style={styles.row}>
			<Text style={styles.grow}>Addresses per invitation (fewer: a shorter link, a simpler QR code)</Text>
			<Pressable onPress={() => set(prefs.maxAddrs - 1)} disabled={prefs.maxAddrs <= 1}><Text>−</Text></Pressable>
			<Text>{prefs.maxAddrs}</Text>
			<Pressable onPress={() => set(prefs.maxAddrs + 1)} disabled={prefs.maxAddrs >= MAX_BOOTSTRAP_ADDRS}><Text>+</Text></Pressable>
		</View>
	);
}

const styles = StyleSheet.create({
	list: { gap: 8, padding: 16 },
	header: { fontWeight: '600' },
	row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6 },
	dot: { width: 8, height: 8, borderRadius: 4 },
	grow: { flex: 1 },
	title: { fontSize: 15 },
	subtitle: { fontSize: 12, color: '#666666' },
	danger: { color: '#c4392f' },
	input: { borderWidth: 1, borderColor: '#dddddd', borderRadius: 6, padding: 8 },
});
