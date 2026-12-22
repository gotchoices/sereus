import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { webSockets } from '@libp2p/websockets';
import type { NodeStorage, OpenNodeStorage } from '@optimystic/db-p2p';
import { levelDbNodeStorage, openOptimysticRNDb } from '@optimystic/db-p2p-storage-rn';
import { DEFAULT_DEVICE_STORAGE_ALLOTMENT_BYTES } from '@serfab/cadre-core/edge-node';
import {
	CadreNode,
	InMemoryKeyStore,
	MemoryActionProgressStore,
	MemoryBootstrapPeerStore,
	MemoryEnrolledMachineStore,
	MemoryStrandListenPortStore,
	MemoryStrandNetworkStateStore,
	MemoryTrustedOwnerStore,
} from '@serfab/cadre-core';
import { createChatStrand, createClosedChatStrand } from '../src/chat-strand.js';
import { buildPhoneNodeConfig, runOwnerGenesis } from '@serfab/cadre-rn/phone-node';
import { uuid } from '../src/uuid.js';
import { FakeWriteBatch, fakeRNLevelDBOpener } from '../../../test-harness/fake-rn-leveldb.js';

/**
 * A phone on its own founds strands promptly: the headless guard for the 2026-09-14
 * device report in which "Create Chat Strand" showed no result for minutes (fix ticket
 * `rn-solo-founding-stall-on-device`). It cannot reproduce that stall. The cause found
 * on the device was Babel's async-generator helper before 7.29.2 skipping Quereus's lock
 * release when `for await` exits early, which only happens in Metro's Babel-compiled
 * bundle; Node runs Quereus as published. `metro-babel/async-generator-cleanup.spec.ts`
 * guards that helper headlessly, and Maestro flow 4 is the device-side guard.
 *
 * The node is built by the kit's `buildPhoneNodeConfig` and `runOwnerGenesis` — what
 * `cadre-phone.ts` runs — with this app's one override (unsigned schemas allowed). Storage is the
 * phone's real `@optimystic/rn-leveldb` adapter — `openOptimysticRNDb` into `levelDbNodeStorage`,
 * the calls `createPhoneNode` makes — over an in-memory fake of the native module.
 * That is also the adapter's first Node coverage: optimystic's own tests drive
 * `classic-level` instead.
 *
 * Not covered: the native module's speed, Hermes, and the WebRTC transport, whose
 * Node build needs the native `node-datachannel` addon (`cadre-phone.ts` adds it as a
 * third transport).
 */

/** Founding measured about 60 ms here on 2026-09-15; 10 s leaves room for a loaded CI machine and still catches a stall. */
const FOUNDING_DEADLINE_MS = 10_000;
/** `start()` and `stop()` bring libp2p up and down: a looser bound, still finite. */
const LIFECYCLE_DEADLINE_MS = 30_000;
/**
 * The same two bounds for a node whose relay is configured but unreachable. Each adds
 * roughly one relay drive — `DEFAULT_RELAY_RESERVE_TIMEOUT_MS` (18 s), which a refused
 * dial spends polling in case libp2p's own discovery lands a reservation anyway.
 * `start()` waits out the control node's first attempt, and every strand launch waits
 * out its own supervisors' (`strand-instance-manager.ts` → `awaitFirstRelayAttempts`).
 * That ~18 s per strand launch is a real, accepted regression in founding latency on a
 * phone whose relay is down; the deadlines here are sized for it rather than hiding it.
 */
const RELAY_LIFECYCLE_DEADLINE_MS = 45_000;
const RELAY_FOUNDING_DEADLINE_MS = 30_000;

/** Fail naming `label` when `op` has not settled within `ms`, rather than hitting vitest's anonymous timeout. */
async function within<T>(label: string, ms: number, op: () => Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms} ms`)), ms);
	});
	try {
		return await Promise.race([op(), deadline]);
	} finally {
		clearTimeout(timer);
	}
}

/** The kit's phone config with `cadre-phone.ts`'s overrides: private dials allowed, unsigned schemas accepted. */
function phoneConfig(inputs: Omit<Parameters<typeof buildPhoneNodeConfig>[0], 'allowPrivateDial'>) {
	return { ...buildPhoneNodeConfig({ ...inputs, allowPrivateDial: true }), requireSignedSchemas: false };
}

/**
 * The kit's per-scope storage (`sereus-<scope>` over `@optimystic/rn-leveldb`), with the native constructors
 * swapped for the fake. Memoized per scope as `LevelDBEdgeStorage` is: `levelDbNodeStorage` claims
 * its handle in Optimystic's read-cache pool and refuses a second call over an open one. Nothing
 * closes them — the node closes nothing it was handed, and the fake device dies with the process.
 */
function phoneStorageOverFakeNative(): (scope: string) => Promise<NodeStorage> {
	const openFn = fakeRNLevelDBOpener();
	const opened = new Map<string, OpenNodeStorage>();
	return async (scope) => {
		let storage = opened.get(scope);
		if (!storage) {
			storage = levelDbNodeStorage(openOptimysticRNDb({ openFn, WriteBatch: FakeWriteBatch, name: `sereus-${scope}` }));
			opened.set(scope, storage);
		}
		return storage;
	};
}

describe('solo phone founding (app node config over the @optimystic/rn-leveldb adapter)', () => {
	const partyId = `rn-solo-founding-${uuid()}`;
	let node: CadreNode | undefined;

	function running(): CadreNode {
		if (!node) throw new Error('the node was never constructed; see the beforeAll failure');
		return node;
	}

	beforeAll(async () => {
		const keyStore = new InMemoryKeyStore();
		const cadre = new CadreNode(phoneConfig({
			partyId,
			bootstrapAddrs: [],
			relayAddrs: [],
			keyStore,
			openStorage: phoneStorageOverFakeNative(),
			// What `createPhoneNode` declares, since LevelDB reports no free space.
			allotmentBytes: DEFAULT_DEVICE_STORAGE_ALLOTMENT_BYTES,
			transports: [webSockets(), circuitRelayTransport()],
			trustedOwnerStore: new MemoryTrustedOwnerStore(partyId),
			bootstrapPeerStore: new MemoryBootstrapPeerStore(partyId),
			enrolledMachineStore: new MemoryEnrolledMachineStore(partyId),
			strandNetworkStateStore: new MemoryStrandNetworkStateStore(partyId),
			strandListenPortStore: new MemoryStrandListenPortStore(partyId),
			actionProgressStore: new MemoryActionProgressStore(partyId),
		}));
		node = cadre;
		await within('node.start()', LIFECYCLE_DEADLINE_MS, () => cadre.start());
		await within('runOwnerGenesis()', LIFECYCLE_DEADLINE_MS, () => runOwnerGenesis(cadre, { keyStore }));
		// runOwnerGenesis is fail-soft (it logs and returns), so check its effect here: a
		// genesis failure should fail as itself, not later as a refused strand publish.
		expect(await cadre.getControlDatabase()?.hasOwnerKey()).toBe(true);
	}, LIFECYCLE_DEADLINE_MS * 2);

	afterAll(async () => {
		if (node) await within('node.stop()', LIFECYCLE_DEADLINE_MS, () => running().stop());
	}, LIFECYCLE_DEADLINE_MS);

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('founds an open chat strand, as its founder, inside the deadline', async () => {
		const cadre = running();
		const foundStrand = vi.spyOn(cadre, 'foundStrand');
		const strandId = uuid();

		const instance = await within('createChatStrand()', FOUNDING_DEADLINE_MS, () => createChatStrand(cadre, strandId));

		expect(instance.strandId).toBe(strandId);
		expect(instance.status).toBe('active');
		// createChatStrand drops FoundStrandResult.founded; read it from the call it made.
		expect(foundStrand.mock.settledResults).toEqual([
			{ type: 'fulfilled', value: expect.objectContaining({ founded: true }) },
		]);
	}, FOUNDING_DEADLINE_MS * 2);

	it('founds a closed chat strand, which also takes the party membership-key path, inside the deadline', async () => {
		const cadre = running();
		const foundStrand = vi.spyOn(cadre, 'foundStrand');
		const warn = vi.spyOn(console, 'warn');
		const strandId = uuid();

		const { instance, memberPrivateKey } = await within('createClosedChatStrand()', FOUNDING_DEADLINE_MS,
			async () => {
				const created = await createClosedChatStrand(cadre, strandId);
				return { ...created, instance: await created.ready };
			});

		expect(instance.strandId).toBe(strandId);
		expect(instance.status).toBe('active');
		expect(memberPrivateKey).toEqual(expect.any(String));
		expect(foundStrand.mock.settledResults).toEqual([
			{ type: 'fulfilled', value: expect.objectContaining({ founded: true }) },
		]);
		// The owner-role insert into the new strand's database is best-effort and only
		// warns when it is skipped or fails, so a warning here is a missing role row. Match
		// on the first argument alone: the skip warning has no second one.
		const chatStrandWarnings = warn.mock.calls.filter(([message]) => String(message).includes('[chat-strand]'));
		expect(chatStrandWarnings).toEqual([]);
	}, FOUNDING_DEADLINE_MS * 2);
});

/**
 * A relay named but unreachable is the everyday phone case — the relay is down, or
 * the phone is on a dead network — and `buildPhoneNodeConfig`'s `requireRelay: false`
 * is what keeps it a working phone rather than a phone that will not start. Nothing
 * here needs a relay server: an address nothing is listening on exercises the whole
 * fail-soft path.
 *
 * What this does NOT prove: that a phone with a WORKING relay can be dialed. No test in
 * this package puts the phone's config on a wire against a real relay.
 * `packages/integration-tests/src/scenarios/blind-relay-phone-to-phone-e2e.integration.ts`
 * proves the behaviour for a node of this shape (`listenAddrs: []` + `relayAddrs`), and
 * `cadre-core/test/edge-node/config.spec.ts` proves the edge config resolves to that shape —
 * but the two are joined by inspection, not by a test. The node built here is that shape
 * too, and so is `cadre-phone.ts` with no relay; `cadre-phone.ts` WITH a relay adds
 * `/webrtc` (`listenAddrs: webrtcListenAddrs`), which nothing in this package covers —
 * `webrtc-ice-failure-falls-back-to-relay.integration.ts` is the test for that shape.
 */
describe('solo phone founding with a relay configured but unreachable', () => {
	const partyId = `rn-relay-down-founding-${uuid()}`;
	/** Nothing listens on port 1, so every dial is refused at once. The peer id is real (it must parse); the host is not. */
	const UNREACHABLE_RELAY = '/ip4/127.0.0.1/tcp/1/ws/p2p/12D3KooWK99VoVxNE7XzyBwXEzW7xhK7Gpv85r9F3V3fyKSUKPH5';
	let node: CadreNode | undefined;
	/** The posture the instant `start()` resolved — see the assertion for why it is captured rather than re-read. */
	let postureAfterStart: ReturnType<CadreNode['getRelayReservationState']> | undefined;

	function running(): CadreNode {
		if (!node) throw new Error('the node was never constructed; see the beforeAll failure');
		return node;
	}

	beforeAll(async () => {
		const keyStore = new InMemoryKeyStore();
		const cadre = new CadreNode(phoneConfig({
			partyId,
			bootstrapAddrs: [],
			relayAddrs: [UNREACHABLE_RELAY],
			keyStore,
			openStorage: phoneStorageOverFakeNative(),
			// What `createPhoneNode` declares, since LevelDB reports no free space.
			allotmentBytes: DEFAULT_DEVICE_STORAGE_ALLOTMENT_BYTES,
			transports: [webSockets(), circuitRelayTransport()],
			trustedOwnerStore: new MemoryTrustedOwnerStore(partyId),
			bootstrapPeerStore: new MemoryBootstrapPeerStore(partyId),
			enrolledMachineStore: new MemoryEnrolledMachineStore(partyId),
			strandNetworkStateStore: new MemoryStrandNetworkStateStore(partyId),
			strandListenPortStore: new MemoryStrandListenPortStore(partyId),
			actionProgressStore: new MemoryActionProgressStore(partyId),
		}));
		node = cadre;
		await within('node.start() with a dead relay', RELAY_LIFECYCLE_DEADLINE_MS, () => cadre.start());
		postureAfterStart = cadre.getRelayReservationState();
		await within('runOwnerGenesis()', LIFECYCLE_DEADLINE_MS, () => runOwnerGenesis(cadre, { keyStore }));
	}, RELAY_LIFECYCLE_DEADLINE_MS * 2);

	afterAll(async () => {
		if (node) await within('node.stop()', LIFECYCLE_DEADLINE_MS, () => running().stop());
	}, LIFECYCLE_DEADLINE_MS);

	it('starts anyway, and keeps trying for the reservation in the background', () => {
		// Sampled at the instant `start()` returned: the first drive has just failed and
		// the supervisor has scheduled its retry, so this moment is deterministic.
		// Re-reading later is not — the supervisor alternates between a 10 s drive
		// (`dialing`) and its backoff (`retrying`), which is why the live read below
		// accepts either.
		expect(postureAfterStart?.status).toBe('retrying');
		expect(postureAfterStart?.addrs).toEqual([UNREACHABLE_RELAY]);
		expect(postureAfterStart?.circuitAddrs).toEqual([]);
		expect(postureAfterStart?.error).toEqual(expect.any(String));
	});

	it('has no address anyone could dial, so an invitation would be refused', () => {
		// The precondition `CadreNode.createOpenInvitation` actually has, and the guard
		// `use-cadre.ts` → `createClosedStrandWithInvite` checks before founding anything.
		expect(running().getMultiaddrs()).toEqual([]);
		// Still trying — never `error` (nobody is trying) and never `none` (nothing configured).
		expect(['retrying', 'dialing']).toContain(running().getRelayReservationState().status);
	});

	it('founds a chat strand regardless — a phone with no relay is still a working phone', async () => {
		const cadre = running();
		const strandId = uuid();

		const instance = await within('createChatStrand() with a dead relay', RELAY_FOUNDING_DEADLINE_MS,
			() => createChatStrand(cadre, strandId));

		expect(instance.strandId).toBe(strandId);
		expect(instance.status).toBe('active');
	}, RELAY_FOUNDING_DEADLINE_MS * 2);
});
