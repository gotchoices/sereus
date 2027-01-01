/**
 * Example (React Native): the owner keys and grants. Lists the keys with fingerprints to compare
 * across devices, makes a grant for a second device with its warning and countdown, lists the
 * outstanding grants, and removes a key behind its plan. Copy and adapt; it is not built or published.
 *
 * Exporting a key belongs behind a confirmed, private reveal (`client.owners.exportKey`), shown
 * with `BACKUP_KEY_WARNING`; it is left out here.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import type { IssuedGrant, IssuedGrantStatus, OwnerKeyRemovalPlan, OwnerKeyRow } from '@serfab/cadre-client';
import type { CadreClient } from '@serfab/cadre-client/sereus';
import { expiresIn, GRANT_WARNING } from '../shared/join-words';

export function OwnerKeys({ client }: { client: CadreClient }) {
	const [keys, setKeys] = useState<OwnerKeyRow[]>([]);
	const [grants, setGrants] = useState<IssuedGrantStatus[]>([]);
	const [grant, setGrant] = useState<IssuedGrant | null>(null);
	const [plan, setPlan] = useState<OwnerKeyRemovalPlan | null>(null);
	const [now, setNow] = useState(Date.now());

	const reload = useCallback(async () => {
		const [k, g] = await Promise.all([client.owners.list(), client.owners.listGrants()]);
		if (k.ok) setKeys(k.value);
		if (g.ok) setGrants(g.value.filter(s => s.state === 'live'));
	}, [client]);
	useEffect(() => { void reload(); }, [reload]);
	useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);

	const makeGrant = async () => {
		const r = await client.owners.createGrant({ label: 'second device' });
		if (r.ok) { setGrant(r.value); void reload(); }
	};
	const remove = async (key: string) => {
		if (!plan) return;
		const r = await client.owners.remove(key, { revouch: plan.dependents });
		if (r.ok) { setPlan(null); void reload(); }
	};

	return (
		<View style={styles.screen}>
			<Text style={styles.title}>Owner keys</Text>
			{keys.map(k => (
				<View key={k.key} style={styles.row}>
					<Text>{k.label ?? 'Unnamed'} · {k.fingerprint}{k.heldHere ? ' · this device' : ''}{k.trusted ? '' : ' · not verified'}</Text>
					{!k.heldHere && <Pressable onPress={() => void client.owners.planRemoval(k.key).then(r => r.ok && setPlan(r.value))}><Text style={styles.link}>Remove</Text></Pressable>}
				</View>
			))}
			{plan && (
				<View style={styles.card}>
					{plan.refusal ? <Text>This key cannot be removed from here ({plan.refusal}).</Text> : (
						<>
							<Text>{plan.dependents.owners.length + plan.dependents.peers.length} keys and machines it added will be re-added under this device's key.</Text>
							{plan.grantsStopping.length > 0 && <Text style={styles.warn}>{plan.grantsStopping.length} grant(s) it made stop working, a backup among them if you made one with it.</Text>}
							<Pressable onPress={() => void remove(plan.key)}><Text style={styles.link}>Remove the key</Text></Pressable>
						</>
					)}
				</View>
			)}
			<Pressable onPress={() => void makeGrant()} style={styles.button}><Text style={styles.buttonText}>Add another device as an owner</Text></Pressable>
			{grant && grant.expiresAt !== null && grant.expiresAt > now && (
				<View style={styles.card}>
					<Text style={styles.warn}>{GRANT_WARNING}</Text>
					<QRCode value={grant.text} size={200} />
					<Text>{expiresIn(grant.expiresAt, now)}</Text>
				</View>
			)}
			{grants.length > 0 && <Text style={styles.title}>Grants waiting to be used</Text>}
			{grants.map(g => (
				<View key={g.key} style={styles.row}>
					<Text>{g.label ?? 'Grant'} · {expiresIn(g.expiresAt, now)} · used {g.usesRecorded} of {g.uses ?? '∞'}</Text>
					<Pressable onPress={() => void client.owners.withdrawGrant(g.key).then(() => reload())}><Text style={styles.link}>Withdraw</Text></Pressable>
				</View>
			))}
		</View>
	);
}

const styles = StyleSheet.create({
	screen: { padding: 16, gap: 12 },
	title: { fontWeight: '600' },
	row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
	card: { gap: 8, padding: 12, borderRadius: 8, backgroundColor: '#f4f4f4' },
	warn: { color: '#a40' },
	link: { color: '#246' },
	button: { backgroundColor: '#246', padding: 10, borderRadius: 6, alignSelf: 'flex-start' },
	buttonText: { color: 'white' },
});
