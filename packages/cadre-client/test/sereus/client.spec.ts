/**
 * Over a stand-in node: who answers an invitation from this device, and which cadrons this device
 * is connected to.
 */
import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { invitationActionId, MachineRemovalRefusedError, type ActionProgress, type CadreNode } from '@serfab/cadre-core';
import type { InvitationReadiness } from '../../src/model.js';
import { createCadreClient } from '../../src/sereus/client.js';
import type { CadreHost } from '../../src/sereus/host.js';
import { invitationReadinessStore } from '../../src/stores.js';

type Machine = { peerId: string; isSelf: boolean; trusted: boolean; alwaysOn: boolean | null; lastPublishedAt: number | null };

/** A stand-in for `CadreNodeHost.on`, so a test can fire a node event the client listens for. */
function nodeEvents() {
	const handlers = new Map<string, Set<(data: never) => void>>();
	return {
		on(event: string, handler: (data: never) => void) {
			const set = handlers.get(event) ?? new Set<(data: never) => void>();
			handlers.set(event, set);
			set.add(handler);
			return () => { set.delete(handler); };
		},
		/** Only events carrying no data (`control:connected`) are useful: nothing is passed. */
		fire(event: string) { for (const handler of [...handlers.get(event) ?? []]) handler(undefined as never); },
	};
}

function fakeHost(opts: {
	ownAddrs?: string[];
	reach?: 'anywhere' | 'local-network' | 'issuer-only';
	machines?: Machine[];
	relays?: string[];
	hang?: boolean;
	/** Peers holding a control connection to this device. */
	connectedTo?: string[];
	/** Receives the control node's libp2p event listeners. */
	control?: EventTarget;
	/** Node-level events the host delivers (`control:connected`), for a test that fires one. */
	nodeEvents?: ReturnType<typeof nodeEvents>;
	/** Stand-ins for the node's own calls, merged over the defaults. */
	extra?: Record<string, unknown>;
	host?: Partial<CadreHost>;
}): CadreHost {
	const never = new Promise<never>(() => {});
	const control = opts.control ?? new EventTarget();
	const controlNode = Object.assign(control, {
		getConnections: () => (opts.connectedTo ?? []).map(id => ({ remotePeer: { toString: () => id } })),
	});
	const node = {
		running: true,
		getControlNode: () => controlNode,
		peerId: { toString: () => 'self' },
		getMultiaddrs: () => opts.ownAddrs ?? [],
		invitationReach: () => (opts.hang ? never : Promise.resolve(opts.reach ?? 'issuer-only')),
		listMachines: () => (opts.hang ? never : Promise.resolve(opts.machines ?? [])),
		listMembers: () => Promise.resolve([]),
		getOwnerSigner: () => null,
		listActionProgress: () => [],
		removedFromCadre: () => null,
		removePeer: () => { throw new Error('removePeer must not be used: it leaves invitations and closed-strand keys'); },
		...opts.extra,
	} as unknown as CadreNode;
	return {
		node: {
			node,
			on: opts.nodeEvents ? opts.nodeEvents.on : () => () => {},
			getRelayAddrs: async () => opts.relays ?? [],
			applyRelays: async () => {},
			partyId: () => 'party',
			ownerEnrolled: () => true,
			relayStatus: () => (opts.ownAddrs?.length ? 'reserved' : 'none'),
			onReachabilityChange: () => () => {},
		},
		...opts.host,
	};
}

const server: Machine = { peerId: 'server', isSelf: false, trusted: true, alwaysOn: true, lastPublishedAt: 1 };

describe('reachability', () => {
	it('is this device when it holds an address (a relay reservation)', async () => {
		const client = createCadreClient(fakeHost({ ownAddrs: ['/dns4/relay.example/tcp/443/wss/p2p/r/p2p-circuit'] }));
		expect(await client.reachability.get()).toMatchObject({ reachable: true, via: 'this-device' });
		expect(await client.invitable()).toEqual({ ok: true, value: 'this-device' });
	});

	it('is an own machine when an always-on machine has a public address, with no relay', async () => {
		const client = createCadreClient(fakeHost({ reach: 'anywhere', machines: [server] }));
		expect(await client.reachability.get()).toMatchObject({ reachable: true, via: 'own-machine', relayPending: false });
		expect(await client.invitable()).toEqual({ ok: true, value: 'own-machine' });
	});

	it('is not reachable when the own machine is on the home network only', async () => {
		const client = createCadreClient(fakeHost({ reach: 'local-network', machines: [server] }));
		expect(await client.reachability.get()).toMatchObject({ reachable: false, via: null });
		const invitable = await client.invitable();
		expect(invitable.ok ? null : invitable.error.kind).toBe('unreachable');
	});

	it('does not count a machine that is not always on, or not trusted', async () => {
		const phone = { ...server, alwaysOn: false };
		const untrusted = { ...server, trusted: false };
		for (const machine of [phone, untrusted]) {
			const client = createCadreClient(fakeHost({ reach: 'anywhere', machines: [machine] }));
			expect((await client.reachability.get()).reachable).toBe(false);
		}
	});

	it('says a chosen relay is still connecting when nothing else answers', async () => {
		const client = createCadreClient(fakeHost({ relays: ['/dns4/relay.example/tcp/443/wss/p2p/r'] }));
		expect(await client.reachability.get()).toMatchObject({ reachable: false, relayPending: true });
	});

	it('treats a control read that hangs as no answer, within its bound', async () => {
		const client = createCadreClient(fakeHost({ hang: true }), { controlReadMs: 50 });
		const started = Date.now();
		expect((await client.reachability.get()).reachable).toBe(false);
		expect(Date.now() - started).toBeLessThan(1000);
	});
});

describe('connected cadrons', () => {
	const phone: Machine = { peerId: 'phone2', isSelf: false, trusted: true, alwaysOn: false, lastPublishedAt: Date.now() - 60_000 };

	it('marks the cadrons this device holds a control connection to, and itself while its node runs', async () => {
		const client = createCadreClient(fakeHost({ machines: [server, phone], connectedTo: ['server'] }));
		const status = await client.cadre.status();
		const byId = new Map(status.ok ? status.value.machines.map(m => [m.peerId, m.connected]) : []);
		expect([...byId]).toEqual([['self', true], ['server', true], ['phone2', false]]);
	});

	it('reports cadrons connecting and dropping, once per burst', async () => {
		const control = new EventTarget();
		const client = createCadreClient(fakeHost({ control }), { peerChangeMs: 30 });
		let calls = 0;
		const off = client.changes.cadre(() => { calls++; });
		control.dispatchEvent(new Event('peer:connect'));
		control.dispatchEvent(new Event('peer:disconnect'));
		control.dispatchEvent(new Event('peer:connect'));
		await new Promise(r => setTimeout(r, 80));
		expect(calls).toBe(1);
		off();
		control.dispatchEvent(new Event('peer:connect'));
		await new Promise(r => setTimeout(r, 80));
		expect(calls).toBe(1);
	});
});

describe('removing a cadron', () => {
	const removal = {
		removeMachine: async () => ({
			removedPeer: true, removedDeviceToken: false, withdrawnInvitations: ['i1', 'i2'],
			strands: [{ strandId: 's1', outcome: 'rotated' }, { strandId: 's2', outcome: 'pending' }],
		}),
		planMachineRemoval: async () => ({
			machine: server, refusal: null, invitations: ['i1', 'i2'],
			strands: [{ strandId: 's1', rotation: 'here' }],
		}),
	};

	it('removes it completely (removeMachine, not removePeer) and says what that did', async () => {
		const client = createCadreClient(fakeHost({ machines: [server], extra: removal }));
		expect(await client.cadre.removeMachine('server')).toEqual({
			ok: true,
			value: { withdrawnInvitations: 2, closedStrands: [{ strandId: 's1', outcome: 'rotated' }, { strandId: 's2', outcome: 'pending' }] },
		});
	});

	it('plans the removal for the confirmation', async () => {
		const client = createCadreClient(fakeHost({ extra: removal }));
		expect(await client.cadre.planRemoval('server')).toEqual({
			ok: true,
			value: { refusal: null, alreadyRemoved: false, invitations: 2, closedStrands: [{ strandId: 's1', replaced: 'here' }] },
		});
	});

	it('turns a refusal into removal-refused with its reason', async () => {
		const client = createCadreClient(fakeHost({
			extra: { removeMachine: async () => { throw new MachineRemovalRefusedError('self', 'self'); } },
		}));
		const r = await client.cadre.removeMachine('self');
		expect(r.ok ? null : [r.error.kind, r.error.reason]).toEqual(['removal-refused', 'self']);
	});

	it('reports a removal made here, and one found when the list is read again', async () => {
		const machines: Machine[] = [server, { ...server, peerId: 'other' }];
		let failRead = false;
		const client = createCadreClient(fakeHost({
			extra: { ...removal, listMachines: () => (failRead ? Promise.reject(new Error('timed out')) : Promise.resolve([...machines])) },
		}));
		const removed: string[] = [];
		client.changes.removed(id => removed.push(id));
		await client.cadre.status();
		await client.cadre.removeMachine('server');
		machines.shift();
		await client.cadre.status();
		failRead = true;
		await client.cadre.status(); // incomplete: compares nothing
		failRead = false;
		machines.length = 0; // 'other' removed on another device
		await client.cadre.status(); // one short read (still replicating, say) reports nothing yet
		expect(removed).toEqual(['server']);
		await client.cadre.status(); // the second read agrees
		expect(removed).toEqual(['server', 'other']);
	});
});

describe('adding a node by its address', () => {
	const ADDR = '/dns4/node.example.com/tcp/443/wss/p2p/12D3KooWHA9QDCHrzvezCn4oHuqUfDgdwwQaRdn7bMAyenKmofdM';
	const seeding = (accepted: boolean) => ({
		addDrone: async () => ({ seed: { s: 1 }, encodedSeed: 'seed-text', actionId: 'machine-added:n' }),
		deliverSeed: async () => (accepted ? { accepted: true } : { accepted: false, reason: 'not listening' }),
		reconcileControlCohort: async () => {},
	});

	it('authorizes the node and delivers the seed', async () => {
		const client = createCadreClient(fakeHost({ extra: seeding(true) }));
		expect(await client.cadre.connectNode(ADDR)).toEqual({ ok: true, value: { peerId: '12D3KooWHA9QDCHrzvezCn4oHuqUfDgdwwQaRdn7bMAyenKmofdM', actionId: 'machine-added:n', delivered: true } });
	});

	it('hands back the seed when the node does not take it over the network', async () => {
		const client = createCadreClient(fakeHost({ extra: seeding(false) }));
		const r = await client.cadre.connectNode(ADDR);
		expect(r.ok && r.value).toMatchObject({ delivered: false, reason: 'not listening', seed: 'seed-text' });
	});

	it('refuses an address that names no node', async () => {
		const client = createCadreClient(fakeHost({ extra: seeding(true) }));
		const bad = await client.cadre.connectNode('/dns4/node.example.com/tcp/443/wss');
		const junk = await client.cadre.connectNode('not an address');
		expect([bad, junk].map(r => (r.ok ? null : [r.error.kind, r.error.reason]))).toEqual([['invalid-address', 'no-peer-id'], ['invalid-address', 'unparsable']]);
	});
});

describe('the claim preview and the owner key', () => {
	const CODE_NODE = { getOwnerSigner: () => ({ publicKey: 'OwnerKeyPublicHalf' }) };

	it('names the cadre the node would join and the owner fingerprint it will show', async () => {
		const { encodeNodeClaimPayload } = await import('@serfab/cadre-core');
		const peerId = '12D3KooWHA9QDCHrzvezCn4oHuqUfDgdwwQaRdn7bMAyenKmofdM';
		const code = encodeNodeClaimPayload({ peerId, multiaddrs: [`/dns4/n.example.com/tcp/443/wss/p2p/${peerId}`], secret: randomBytes(32).toString('base64url') });
		const client = createCadreClient(fakeHost({ extra: CODE_NODE }));
		const r = await client.cadre.inspectNodeCode(code);
		expect(r.ok && { partyId: r.value.partyId, ownerFingerprint: r.value.ownerFingerprint }).toEqual({ partyId: 'party', ownerFingerprint: 'OwnerKey' });
	});

	it("exports through the host's own hook when it has one", async () => {
		const client = createCadreClient(fakeHost({ host: { exportOwnerKey: async () => 'private-half' } }));
		expect(await client.cadre.exportOwnerKey()).toEqual({ ok: true, value: 'private-half' });
	});
});

describe('cadron preferences', () => {
	it('are stored with their format version', async () => {
		let saved = '';
		const client = createCadreClient(fakeHost({ host: { preferences: { load: async () => undefined, save: async t => { saved = t; } } } }));
		await client.invitations.setPreferences({ maxAddrs: 3 });
		expect(JSON.parse(saved)).toMatchObject({ format: 1, maxAddrs: 3 });
	});
});

describe('changing one invitation\'s addresses', () => {
	const A = '/dns4/server.example.com/tcp/1003/wss/p2p/12D3KooWHA9QDCHrzvezCn4oHuqUfDgdwwQaRdn7bMAyenKmofdM';
	const B = '/dns4/relay.sereus.org/tcp/4011/ws/p2p/12D3KooWMD7E7UH4rkCqiFE69n7FNqrKo1Xx3yDUU8JvwtaH39bD/p2p-circuit/p2p/12D3KooWBvpz6JpSf4vTeT7v1weVcGJVjhBVHHE4j2VrcKeqDFHS';
	const codec = {
		decodeInvitation: (t: string) => JSON.parse(t),
		encodeInvitation: (i: unknown) => JSON.stringify(i),
	};

	it('re-encodes the same token with the chosen list, in order, once each, and has its action follow that list', async () => {
		const named: string[][] = [];
		const setInvitationBootstrap = ({ bootstrap }: { bootstrap: string[] }) => { named.push(bootstrap); };
		const client = createCadreClient(fakeHost({ extra: { ...codec, setInvitationBootstrap } }));
		const token = JSON.stringify({ token: 't', expiration: '2026-12-01T00:00:00.000Z', bootstrap: [A] });
		const r = await client.invitations.rebootstrap(token, [B, A, B]);
		expect(r.ok && JSON.parse(r.value)).toEqual({ token: 't', expiration: '2026-12-01T00:00:00.000Z', bootstrap: [B, A] });
		expect(named).toEqual([[B, A]]);
	});

	it('refuses an empty list, or an address naming no peer', async () => {
		const client = createCadreClient(fakeHost({ extra: codec }));
		const token = JSON.stringify({ token: 't', expiration: '2026-12-01T00:00:00.000Z', bootstrap: [A] });
		for (const addrs of [[], ['/dns4/server.example.com/tcp/1003/wss']]) {
			const r = await client.invitations.rebootstrap(token, addrs);
			expect(!r.ok && r.error.kind).toBe('invalid-address');
		}
	});
});

describe('the cadron list, and what a client change announces', () => {
	it('carries each cadron\'s trust, and its record\'s addresses when its row has none', async () => {
		const stranger: Machine = { ...server, peerId: 'stranger', trusted: false };
		const client = createCadreClient(fakeHost({
			machines: [server, stranger],
			extra: { resolvePeerAddrs: async (id: string) => (id === 'server' ? [{ toString: () => '/dns4/server.example.com/tcp/443/wss/p2p/server' }] : []) },
		}));
		const r = await client.cadre.status();
		const rows = r.ok ? r.value.machines.filter(m => !m.thisDevice).map(m => [m.peerId, m.trusted, m.addresses]) : [];
		expect(rows).toEqual([['server', true, ['/dns4/server.example.com/tcp/443/wss/p2p/server']], ['stranger', false, []]]);
	});

	it('says up front when a code is for this device or a cadron already in the network', async () => {
		const { encodeNodeClaimPayload } = await import('@serfab/cadre-core');
		const code = (peerId: string) => encodeNodeClaimPayload({ peerId, multiaddrs: [`/dns4/n.example.com/tcp/443/wss/p2p/${peerId}`], secret: randomBytes(32).toString('base64url') });
		const known = '12D3KooWHA9QDCHrzvezCn4oHuqUfDgdwwQaRdn7bMAyenKmofdM';
		const client = createCadreClient(fakeHost({ machines: [{ ...server, peerId: known }] }));
		const r = await client.cadre.inspectNodeCode(code(known));
		expect(r.ok ? null : [r.error.kind, r.error.reason]).toEqual(['invalid-node-code', 'already-a-cadron']);
	});

	it('reports a failed relay change through reachability', async () => {
		const client = createCadreClient(fakeHost({ host: {} }));
		(client as unknown as { relays: { set(a: string[]): Promise<unknown> } }).relays.set(['/dns4/r.example/tcp/443/wss/p2p/r']);
		await new Promise(r => setTimeout(r, 10));
		expect((await client.reachability.get()).relayError ?? null).toBeNull(); // the fake applies fine
		const failing = createCadreClient({ ...fakeHost({}), node: { ...fakeHost({}).node, applyRelays: async () => { throw new Error('the node is not running'); } } });
		let changes = 0;
		failing.changes.reachability(() => { changes++; });
		await failing.relays.set(['/dns4/r.example/tcp/443/wss/p2p/r']);
		await new Promise(r => setTimeout(r, 10));
		expect((await failing.reachability.get()).relayError).toBe('the node is not running');
		expect(changes).toBe(1);
	});

	it('keeps both of two preference changes made at once', async () => {
		let saved = '';
		const client = createCadreClient(fakeHost({ host: { preferences: { load: async () => undefined, save: async t => { await new Promise(r => setTimeout(r, 5)); saved = t; } } } }));
		await Promise.all([client.invitations.setPreferences({ preferred: ['a'] }), client.invitations.setPreferences({ maxAddrs: 4 })]);
		expect(JSON.parse(saved)).toMatchObject({ preferred: ['a'], maxAddrs: 4 });
	});
});

describe('after a claim', () => {
	it('announces a cadre change, so the list gains the cadron at once, and says how to follow the machine', async () => {
		const { encodeNodeClaimPayload } = await import('@serfab/cadre-core');
		const peerId = '12D3KooWHA9QDCHrzvezCn4oHuqUfDgdwwQaRdn7bMAyenKmofdM';
		const code = encodeNodeClaimPayload({ peerId, multiaddrs: [`/dns4/n.example.com/tcp/443/wss/p2p/${peerId}`], secret: randomBytes(32).toString('base64url') });
		const claim = { holdsControlDatabase: false, incomplete: 'never-reconnected', offered: 0, accepted: 0, actionId: `machine-added:${peerId}` };
		const client = createCadreClient(fakeHost({ extra: { claimNode: async () => claim } }), { log: { info() {}, warn() {} } });
		let changes = 0;
		client.changes.cadre(() => { changes++; });
		expect(await client.cadre.claimNode(code)).toEqual({ ok: true, value: { holdsControlDatabase: false, actionId: claim.actionId } });
		expect(changes).toBe(1);
	});
});

describe('whether an invitation is ready to hand out', () => {
	const id = invitationActionId({ token: 't' });
	const published: ActionProgress = {
		id, kind: 'invitation', subject: id.slice('invitation:'.length), startedAt: 1, updatedAt: 1,
		reached: 'held', target: 'answerable', awaiting: [], pursuing: true,
	};
	const cases: Array<{ name: string; action?: Partial<ActionProgress>; expected: InvitationReadiness }> = [
		{ name: 'answerable', action: { reached: 'answerable', outcome: 'finished' }, expected: { state: 'ready', missing: [] } },
		{ name: 'used up', action: { outcome: 'expired', reason: 'spent' }, expected: { state: 'spent', missing: [] } },
		{ name: 'past its expiry', action: { outcome: 'expired', reason: 'expired' }, expected: { state: 'spent', missing: [] } },
		{ name: 'naming no other machine', action: { awaiting: [{ gap: 'no-other-machine' }], pursuing: false }, expected: { state: 'no-cadron', missing: [] } },
		{
			name: 'waiting on machines that said what they lack, or did not answer',
			action: { awaiting: [
				{ gap: 'blocks-unheld', count: 2 }, { gap: 'strand-record', peerId: 'a' }, { gap: 'machine-unreachable', peerId: 'b' },
				{ gap: 'strand-record', peerId: 'c' }, { gap: 'strand-runtime', peerId: 'c' },
			] },
			expected: { state: 'waiting', missing: ['strand-record', 'strand-runtime'] },
		},
		{ name: 'published by another device', expected: { state: 'waiting', missing: [] } },
	];
	const codec = { decodeInvitation: (token: string) => ({ token, bootstrap: [] }) };

	it.each(cases)('reads its action: $name', ({ action, expected }) => {
		const client = createCadreClient(fakeHost({ extra: { ...codec, listActionProgress: () => (action ? [{ ...published, ...action }] : []) } }));
		expect(client.invitations.readiness('t')).toEqual(expected);
	});

	it('is followed by its store, which replaces no value with an equal one', () => {
		const events = nodeEvents();
		let action: ActionProgress = { ...published, awaiting: [{ gap: 'strand-record', peerId: 'a' }] };
		const client = createCadreClient(fakeHost({ nodeEvents: events, extra: { ...codec, listActionProgress: () => [action] } }));
		const seen: string[] = [];
		invitationReadinessStore(client, 't').subscribe(({ state }) => { seen.push(state); });
		for (const next of [{ updatedAt: 2 }, { reached: 'answerable' }] as const) {
			action = { ...action, ...next };
			events.fire('action:progress');
		}
		expect(seen).toEqual(['waiting', 'ready']);
	});
});

describe('one cadron in detail', () => {
	const ownerKey = 'OWNERKEYownerkeyOWNERKEY';
	const homeAddr = '/dns4/home.example/tcp/4002/ws/p2p/server';
	const relayedAddr = '/dns4/relay.example/tcp/443/wss/p2p/R/p2p-circuit/p2p/server';
	const opened = 1_700_000_000_000;

	function detailHost(opts: { vouchUsage?: string | null; identified?: boolean; strandsHang?: boolean } = {}) {
		const control = Object.assign(new EventTarget(), {
			peerStore: {
				get: async () => {
					if (opts.identified === false) throw new Error('not found');
					return {
						metadata: new Map([['AgentVersion', new TextEncoder().encode('cadre-host/2.5.0')]]),
						protocols: ['/sereus/control/1.0.0', '/libp2p/circuit/relay/0.2.0/hop'],
					};
				},
			},
		});
		const strandPeers: Record<string, Array<{ peerId: string; role: 'client' | null }>> = {
			s1: [{ peerId: 'server', role: null }, { peerId: 'self', role: null }],
			s2: [{ peerId: 'server', role: 'client' }],
			s3: [{ peerId: 'self', role: null }],
		};
		return fakeHost({
			machines: [{ ...server, vouchedBy: ownerKey } as Machine],
			connectedTo: ['server'],
			control,
			extra: {
				listMembers: () => Promise.resolve([{ peerId: 'server', multiaddr: `${homeAddr},${relayedAddr}`, vouchOwner: ownerKey, vouchUsage: opts.vouchUsage ?? null }]),
				getOwnerSigner: () => ({ publicKey: ownerKey }),
				getConnectionPaths: () => ({ paths: [
					{ peerId: 'server', remoteAddr: homeAddr, kind: 'direct', transport: 'websocket', direction: 'outbound', openedAtMs: opened },
					{ peerId: 'other', remoteAddr: '/ip4/1.2.3.4/tcp/1', kind: 'direct', transport: 'tcp', direction: 'inbound', openedAtMs: null },
				] }),
				getControlDatabase: () => ({
					queryStrands: () => Promise.resolve([{ Id: 's1' }, { Id: 's2' }, { Id: 's3' }]),
					queryStrandPeers: (id: string) => (opts.strandsHang ? new Promise(() => {}) : Promise.resolve(strandPeers[id] ?? [])),
				}),
			},
		});
	}

	it('gathers its addresses, admission, connection, identity and strands', async () => {
		const result = await createCadreClient(detailHost()).cadre.detail!('server');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const d = result.value;
		expect(d.machine.peerId).toBe('server');
		expect(d.addresses).toEqual([
			{ address: homeAddr, reach: 'anywhere', relayed: false },
			{ address: relayedAddr, reach: 'anywhere', relayed: true },
		]);
		expect(d.admission).toEqual({ kind: 'owner', ownerFingerprint: 'OWNERKEY', byThisDevice: true });
		expect(d.connections).toEqual([{ address: homeAddr, path: 'direct', transport: 'websocket', direction: 'outbound', since: opened }]);
		expect(d.identity).toEqual({ agent: 'cadre-host/2.5.0', relays: true, protocols: ['/libp2p/circuit/relay/0.2.0/hop', '/sereus/control/1.0.0'] });
		expect(d.strands).toEqual({ serves: ['s1'], reads: ['s2'], total: 3 });
	});

	it('says a cadron came in by invitation', async () => {
		const result = await createCadreClient(detailHost({ vouchUsage: 'usage-1' })).cadre.detail!('server');
		expect(result.ok && result.value.admission).toEqual({ kind: 'invitation', issuerFingerprint: 'OWNERKEY' });
	});

	it('leaves out what it cannot learn in time, rather than failing', async () => {
		const result = await createCadreClient(detailHost({ identified: false, strandsHang: true }), { controlReadMs: 30 }).cadre.detail!('server');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.identity).toBeNull();
		expect(result.value.strands).toBeNull();
	});

	it('fails not-found for a peer id no cadron has', async () => {
		const result = await createCadreClient(detailHost()).cadre.detail!('nobody');
		expect(result.ok ? null : result.error.kind).toBe('not-found');
	});
});

describe('a slow read of the cadron list', () => {
	it('keeps the cadrons it last read, and reports none removed', async () => {
		let slow = false;
		const never = new Promise<never>(() => {});
		const removed: string[] = [];
		const client = createCadreClient(fakeHost({
			extra: {
				listMembers: () => (slow ? never : Promise.resolve([{ peerId: 'server', multiaddr: '/dns4/home.example/tcp/4002/ws/p2p/server' }])),
				listMachines: () => (slow ? never : Promise.resolve([server])),
			},
		}), { controlReadMs: 30, log: { info: () => {}, warn: () => {} } });
		client.changes.removed(id => removed.push(id));

		const first = await client.cadre.status();
		expect(first.ok && first.value.machines.map(m => m.peerId)).toEqual(['self', 'server']);
		slow = true;
		for (let i = 0; i < 3; i++) {
			const again = await client.cadre.status();
			expect(again.ok && again.value.machines.map(m => m.peerId)).toEqual(['self', 'server']);
		}
		expect(removed).toEqual([]);
	});
});

describe('the addresses in a detail view', () => {
	it('come most useful first: a name, public, relayed, unjudged, then home network and loopback', async () => {
		const addrs = [
			'/ip4/127.0.0.1/tcp/4002/ws/p2p/server',
			'/ip4/192.168.1.20/tcp/4002/ws/p2p/server',
			'/dns4/relay.example/tcp/443/wss/p2p/R/p2p-circuit/p2p/server',
			'/ip4/8.8.8.8/tcp/4002/ws/p2p/server',
			'/dns4/home.example/tcp/4002/ws/p2p/server',
		];
		const client = createCadreClient(fakeHost({
			machines: [server],
			extra: {
				listMembers: () => Promise.resolve([{ peerId: 'server', multiaddr: addrs.join(',') }]),
				getConnectionPaths: () => ({ paths: [] }),
				getControlDatabase: () => null,
			},
		}));
		const result = await client.cadre.detail!('server');
		expect(result.ok && result.value.addresses.map(a => a.address)).toEqual([
			'/dns4/home.example/tcp/4002/ws/p2p/server',
			'/ip4/8.8.8.8/tcp/4002/ws/p2p/server',
			'/dns4/relay.example/tcp/443/wss/p2p/R/p2p-circuit/p2p/server',
			'/ip4/192.168.1.20/tcp/4002/ws/p2p/server',
			'/ip4/127.0.0.1/tcp/4002/ws/p2p/server',
		]);
	});
});
