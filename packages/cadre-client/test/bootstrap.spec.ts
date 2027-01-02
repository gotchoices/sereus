import { describe, expect, it } from 'vitest';
import { addressKind, suggestedName } from '../src/address.js';
import { DEFAULT_CADRON_PREFERENCES, normalizePreferences, planBootstrap, type CadronCandidate } from '../src/bootstrap.js';
import { describeInvitation, qrVersionFor } from '../src/invitation-text.js';
import { machinePresence, RECENT_RECORD_MS } from '../src/model.js';

const SERVER = '12D3KooWHA9QDCHrzvezCn4oHuqUfDgdwwQaRdn7bMAyenKmofdM';
const HOME = '12D3KooWQnnujQQD9S1CcXtvWc1jB5h6xGZtaz9zSfgswcXDY7eN';
const PHONE = '12D3KooWBvpz6JpSf4vTeT7v1weVcGJVjhBVHHE4j2VrcKeqDFHS';
const RELAY = '/dns4/relay.sereus.org/tcp/4011/ws/p2p/12D3KooWMD7E7UH4rkCqiFE69n7FNqrKo1Xx3yDUU8JvwtaH39bD';

/** A cadre-host node on a VPS, its record as libp2p and cadre-host make it: interfaces first, TCP before WS, public last. */
const serverRecord = [
	...['127.0.0.1', '10.12.0.6', '10.134.0.2', '10.9.10.2'].map(ip => `/ip4/${ip}/tcp/10006/p2p/${SERVER}`),
	...['127.0.0.1', '10.12.0.6', '10.134.0.2', '10.9.10.2'].map(ip => `/ip4/${ip}/tcp/10007/ws/p2p/${SERVER}`),
	`/ip4/203.0.113.10/tcp/10006/p2p/${SERVER}`,
	`/ip4/203.0.113.10/tcp/10007/ws/p2p/${SERVER}`,
];
const server = (over: Partial<CadronCandidate> = {}): CadronCandidate => ({
	peerId: SERVER, alwaysOn: true, lastPublishedAt: 1000, addrs: serverRecord.map(addr => ({ addr, source: 'record' })), ...over,
});
const phoneRelay = `${RELAY}/p2p-circuit/p2p/${PHONE}`;
const prefs = (over: Partial<typeof DEFAULT_CADRON_PREFERENCES> = {}) => normalizePreferences({ ...DEFAULT_CADRON_PREFERENCES, ...over });

describe('addressKind', () => {
	it('judges an address as a phone dialing it would', () => {
		expect(addressKind(`/ip4/203.0.113.10/tcp/10007/ws/p2p/${SERVER}`)).toBe('public');
		expect(addressKind(`/dns4/server.example.com/tcp/443/wss/p2p/${SERVER}`)).toBe('name');
		expect(addressKind(`/ip4/10.12.0.6/tcp/10007/ws/p2p/${SERVER}`)).toBe('private');
		expect(addressKind(`/ip4/127.0.0.1/tcp/10007/ws/p2p/${SERVER}`)).toBe('loopback');
		expect(addressKind(phoneRelay)).toBe('relay');
		expect(addressKind(`${RELAY}/p2p-circuit/webrtc/p2p/${PHONE}`)).toBe('webrtc');
		// Plain TCP: no phone can dial it.
		expect(addressKind(`/ip4/203.0.113.10/tcp/10006/p2p/${SERVER}`)).toBeNull();
		expect(addressKind('/ip4/0.0.0.0/tcp/1/ws')).toBeNull();
		// A relay reached over plain TCP: no phone can dial the hop.
		expect(addressKind(`/dns4/relay.sereus.org/tcp/4001/p2p/12D3KooWMD7E7UH4rkCqiFE69n7FNqrKo1Xx3yDUU8JvwtaH39bD/p2p-circuit/p2p/${PHONE}`)).toBeNull();
	});
});

describe('planBootstrap', () => {
	it('names a VPS cadron by its public WebSocket address, not the loopback and private ones its record leads with', () => {
		const plan = planBootstrap({ cadrons: [server()], thisDevice: { peerId: PHONE, addrs: [] }, prefs: prefs({ maxAddrs: 2 }) });
		expect(plan.entries.map(e => e.addr)).toEqual([`/ip4/203.0.113.10/tcp/10007/ws/p2p/${SERVER}`]);
		expect(plan.warnings).toEqual([]);
	});

	it('leaves this device out while a cadron reaches from anywhere, and falls back to it when none does', () => {
		const withRelay = { peerId: PHONE, addrs: [phoneRelay] };
		expect(planBootstrap({ cadrons: [server()], thisDevice: withRelay, prefs: prefs() }).entries.map(e => e.peerId)).toEqual([SERVER]);
		const lanOnly = server({ addrs: serverRecord.filter(a => !a.includes('203.0.113')).map(addr => ({ addr, source: 'record' as const })) });
		const plan = planBootstrap({ cadrons: [lanOnly], thisDevice: withRelay, prefs: prefs() });
		expect(plan.entries.map(e => e.addr)).toEqual([phoneRelay]);
		expect(plan.warnings).toContain('no-cadron-reachable-from-anywhere');
	});

	it('names a cadron by its TLS address first, and reports what it left out: its others past the cap, then this device', () => {
		// The phone is connected to the plain address, which still does not displace the one a web page needs.
		const plain = `/ip4/203.0.113.10/tcp/10007/ws/p2p/${SERVER}`;
		const home = { addr: `/dns4/home.example.net/tcp/443/wss/p2p/${SERVER}`, source: 'record' as const };
		const plan = planBootstrap({
			cadrons: [server({ addrs: [...serverRecord.map(addr => ({ addr, source: 'record' as const })), { addr: plain, source: 'connection' }, home] })],
			thisDevice: { peerId: PHONE, addrs: [phoneRelay] }, prefs: prefs({ maxAddrs: 1 }),
		});
		expect(plan.entries.map(e => e.addr)).toEqual([home.addr]);
		expect(plan.others.map(e => [e.addr, e.thisDevice])).toEqual([[plain, false], [phoneRelay, true]]);
	});

	it('puts this device in the last slot when asked to always', () => {
		const plan = planBootstrap({ cadrons: [server()], thisDevice: { peerId: PHONE, addrs: [phoneRelay] }, prefs: prefs({ thisDevice: 'always', maxAddrs: 2 }) });
		expect(plan.entries.map(e => e.thisDevice)).toEqual([false, true]);
	});

	it('names preferred cadrons first and gives each cadron one address before any gets a second', () => {
		const home = (): CadronCandidate => ({
			peerId: HOME, alwaysOn: true, lastPublishedAt: 9999,
			addrs: [{ addr: `/dns4/home.example.net/tcp/443/wss/p2p/${HOME}`, source: 'record' }, { addr: `${RELAY}/p2p-circuit/p2p/${HOME}`, source: 'record' }],
		});
		// Newest record first by default: HOME.
		expect(planBootstrap({ cadrons: [server(), home()], thisDevice: { peerId: PHONE, addrs: [] }, prefs: prefs({ maxAddrs: 3 }) })
			.entries.map(e => e.peerId)).toEqual([HOME, SERVER, HOME]);
		// Preferred: SERVER leads.
		expect(planBootstrap({ cadrons: [server(), home()], thisDevice: { peerId: PHONE, addrs: [] }, prefs: prefs({ maxAddrs: 2, preferred: [SERVER] }) })
			.entries.map(e => [e.peerId, e.preferred])).toEqual([[SERVER, true], [HOME, false]]);
	});

	it('uses a just-claimed cadron\'s claim addresses until its record arrives, and says so', () => {
		const fresh = server({ lastPublishedAt: null, alwaysOn: false, addrs: [{ addr: `/ip4/203.0.113.10/tcp/10007/ws/p2p/${SERVER}`, source: 'claim' }] });
		const plan = planBootstrap({ cadrons: [fresh], thisDevice: { peerId: PHONE, addrs: [] }, prefs: prefs() });
		expect(plan.entries.map(e => e.source)).toEqual(['claim']);
		expect(plan.warnings).toContain('cadron-record-not-yet-published');
	});

	it('prefers an address a connection proved over the same one from the record', () => {
		const addr = `/ip4/203.0.113.10/tcp/10007/ws/p2p/${SERVER}`;
		const proven = server({ addrs: [{ addr, source: 'record' }, { addr, source: 'connection' }] });
		expect(planBootstrap({ cadrons: [proven], thisDevice: { peerId: PHONE, addrs: [] }, prefs: prefs() }).entries[0].source).toBe('connection');
	});

	it('names private addresses only when allowed, and never loopback or plain TCP', () => {
		const lanOnly = server({ addrs: serverRecord.filter(a => !a.includes('203.0.113')).map(addr => ({ addr, source: 'record' as const })) });
		const off = planBootstrap({ cadrons: [lanOnly], thisDevice: { peerId: PHONE, addrs: [] }, prefs: prefs() });
		expect(off.entries).toEqual([]);
		expect(off.warnings).toContain('unreachable');
		const on = planBootstrap({ cadrons: [lanOnly], thisDevice: { peerId: PHONE, addrs: [] }, prefs: prefs({ allowPrivate: true, maxAddrs: 8 }) });
		expect(on.entries.every(e => e.kind === 'private')).toBe(true);
		expect(on.entries).toHaveLength(3);
	});

	it('keeps preferences whole and in range', () => {
		expect(normalizePreferences({ maxAddrs: 0 }).maxAddrs).toBe(1);
		expect(normalizePreferences({ maxAddrs: 99 }).maxAddrs).toBe(8);
		expect(normalizePreferences({ preferred: [SERVER, SERVER, ''] }).preferred).toEqual([SERVER]);
		expect(normalizePreferences(null)).toEqual(DEFAULT_CADRON_PREFERENCES);
	});
});

describe('describeInvitation', () => {
	it('says which cadron each address reaches, how, and how big the link is', () => {
		const link = `https://sereus.org/chat/invite/#${'x'.repeat(300)}`;
		const text = describeInvitation(
			{ expiration: '2026-12-01T21:04:09.180Z', bootstrap: [`/ip4/203.0.113.10/tcp/10007/ws/p2p/${SERVER}`, phoneRelay] },
			{ link, names: { [SERVER]: 'server' }, thisDevicePeerId: PHONE },
		);
		expect(text.addresses.map(a => [a.label, a.kind, a.host, a.port, a.via, a.thisDevice])).toEqual([
			['server', 'public', '203.0.113.10', 10007, 'ws', false],
			['…cKeqDFHS', 'relay', 'relay.sereus.org', 4011, 'relay', true],
		]);
		expect(text.linkLength).toBe(link.length);
		expect(text.qrVersion).toBe(qrVersionFor(link.length));
		expect(qrVersionFor(2331)).toBe(40);
		expect(qrVersionFor(2332)).toBeNull();
	});
});

describe('describeInvitation, grouped by machine', () => {
	const serverWs = `/ip4/203.0.113.10/tcp/10007/ws/p2p/${SERVER}`;
	const serverName = `/dns4/server.example.com/tcp/1003/wss/p2p/${SERVER}`;
	const machines = [
		{ peerId: PHONE, thisDevice: true, addresses: [], alwaysOn: null, lastSeenAt: null, connected: true },
		{ peerId: SERVER, thisDevice: false, addresses: [serverName], alwaysOn: true, lastSeenAt: 1, connected: true, trusted: true },
	];

	it('names an unnamed cadron by its host, says it is the person\'s and how it is, and offers what it could add', () => {
		const text = describeInvitation({ expiration: '2026-12-01T00:00:00Z', bootstrap: [serverName] },
			{ link: 'x', thisDevicePeerId: PHONE, machines, others: [serverName, serverWs, phoneRelay], maxAddrs: 2 });
		expect(text.addresses.map(a => [a.label, a.included])).toEqual([['server.example.com', true]]);
		expect(text.cadrons.map(c => [c.label, c.yours, c.presence, c.alwaysOn, c.addresses.map(a => a.included)])).toEqual([
			['server.example.com', true, 'connected', true, [true, false]],
			['…cKeqDFHS', true, 'connected', null, [false]],
		]);
		expect(text.maxAddrs).toBe(2);
		expect(text.cadronAddrsLeftOut).toBe(1);
	});

	it('says a machine off the person\'s list is not theirs', () => {
		const text = describeInvitation({ expiration: '2026-12-01T00:00:00Z', bootstrap: [`/dns4/other.example/tcp/443/wss/p2p/${HOME}`] },
			{ link: 'x', thisDevicePeerId: PHONE, machines });
		expect(text.cadrons.map(c => [c.label, c.yours, c.presence])).toEqual([['other.example', false, null]]);
	});
});

describe('machinePresence', () => {
	it('is connected, recent, quiet or unknown', () => {
		const now = 1_000_000_000;
		expect(machinePresence({ connected: true, lastSeenAt: null }, now)).toBe('connected');
		expect(machinePresence({ connected: false, lastSeenAt: now - 60_000 }, now)).toBe('recent');
		expect(machinePresence({ connected: false, lastSeenAt: now - RECENT_RECORD_MS }, now)).toBe('quiet');
		expect(machinePresence({ connected: false, lastSeenAt: null }, now)).toBe('unknown');
	});
});

describe('suggestedName', () => {
	it("is the machine's own DNS host, not a relay's or localhost", () => {
		expect(suggestedName({ addresses: [`/ip4/10.0.0.2/tcp/1/ws/p2p/${SERVER}`, `/dns4/server.example.com/tcp/443/wss/p2p/${SERVER}`] })).toBe('server.example.com');
		expect(suggestedName({ addresses: [phoneRelay, `/dns4/localhost/tcp/1/ws/p2p/${PHONE}`] })).toBeNull();
		expect(suggestedName({ addresses: [] })).toBeNull();
	});
});
