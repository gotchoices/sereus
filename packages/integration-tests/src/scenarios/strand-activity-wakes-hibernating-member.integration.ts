/**
 * An always-on machine given push credentials wakes a party's sleeping phone BY ITSELF when
 * another machine writes to a strand it stores — with no call from the program that embeds it.
 *
 * `push-wake-e2e.integration.ts` proves the wake's wire path when a test calls `pushWake` itself.
 * This scenario removes the caller: nothing here calls `pushWake`, `notifyStrandActivity` or
 * `recordStrandActivity`. The always-on machine's own storage change feed is the whole trigger
 * (`strand-activity-detector.ts`, docs/strands/hibernation.md → "Server fan-out").
 *
 * ── Topology: one party, three machines, one open strand ──
 *
 *   PHONE A   — `nodeClass: 'device'`, the party's SOLE owner. Founds the open strand
 *               (`foundStrand`, which publishes the `Strand` row under its owner key and launches
 *               it), enrolls the other two machines, and writes the rows.
 *   ALWAYS-ON — `nodeClass: 'server'`, listening on loopback, `hostUnclaimedStrands: true`, given
 *               `CadreNodeConfig.push` with a fake notifier this file holds. Never calls
 *               `addStrand`: it runs the strand as a storage replica, with no app schema.
 *   PHONE B   — `nodeClass: 'device'`, `hibernation: true`. Joins the strand from the row its
 *               watcher discovered, then hibernates, so it is a genuine wake target.
 *
 * PHONE A OWNS THE PARTY, not the always-on machine — the opposite of
 * `strand-always-on-replica-survives-phone-loss`, whose setup this otherwise copies. Two forced
 * reasons: a party has exactly one owner (the second `OwnerKey` insert fails the `Authorized`
 * bootstrap CHECK once the first has replicated), and publishing a `Strand` row needs an owner
 * signer (`publishStrand` → `requireOwnerSigner`). This scenario needs PHONE A to found the
 * strand, so phone A holds the owner key and vouches for the other two machines. That is also the
 * shape the reference React Native app runs — a phone founds the party and enrolls its always-on
 * machine — as `strand-always-on-replica-hosts-cross-party-join` does.
 *
 * ── Why one party and not two ──
 *
 * The plan behind this scenario asked for "another party writes". The detector cannot tell which
 * party wrote: the storage change feed carries no writer identity, a documented limit of
 * `strand-activity-detector.ts` and the subject of
 * `blocked/report-change-event-carries-no-writer-identity`. A second party would double the setup
 * and prove nothing this shape does not. What the detector needs is a write from ANOTHER MACHINE,
 * and phone A is one.
 *
 * ── The negative that gives this test its value ──
 *
 * A fan-out that wakes phones for everything is worse than none, so the scenario asserts that
 * nothing the always-on machine does on its own account wakes anybody. At the checkpoint — its
 * replica launched, every block of phone A's store physically landed, and phone B hibernated — it
 * has reported no activity and the fake notifier has recorded nothing.
 *
 * That is the detector's ARMING POINT under test: it arms when the strand's database is published,
 * not when the runtime is built, so a first join's whole-store catch-up — which advances every
 * block the machine did not have — reports nothing. The ordering is not a race, because of what
 * publication requires: the first-sync gate holds the database back until the `Strand.Header` is
 * readable AND a read of every other `Strand` and `App` table has settled
 * (`strand-first-sync-gate.ts`), so by the time the detector arms the replica has already pulled
 * each collection, and a catch-up push of revisions it already holds advances nothing and emits
 * nothing. See the NOTE at {@link ROWS_PER_PHASE} for the one thing that would change that.
 *
 * It is NOT this machine's own membership writes under test, as this scenario was first specified.
 * The strand here is OPEN, and an open strand arms no membership reconciler
 * (`armsMembershipReconciler` requires `Type === 'c'`), so a replica of one writes nothing to the
 * strand at launch. The in-flight write marker those writes are excluded by
 * (`strand-local-write.ts`) is covered by `strand-activity-detector.spec.ts`, and exercising it
 * here would take a closed strand. Open is deliberate: it keeps this off the closed-strand
 * admission path, which has a flake history.
 *
 * ── How the wake is observed ──
 *
 * Phone B is HIBERNATING, not suspended: its control connection stays up while its strand is
 * down, so the always-on machine reaches it by a direct control-network dial and sends no platform
 * push. The claim is pinned at both ends — a wake BEGINS on phone B (`strand:waking`) and its
 * strand returns to `active`, AND the fake notifier recorded nothing.
 *
 * For each half to mean anything, two things are arranged rather than assumed:
 *
 *   - THE PLATFORM FALLBACK IS AVAILABLE. Phone A, as owner, seeds phone B's `DeviceToken` row
 *     (nothing seats a non-owner's first token row), and the scenario asserts the always-on
 *     machine can resolve it before the write. A notifier that recorded nothing then means the
 *     direct dial carried the wake, not that there was nowhere to fall back to.
 *   - NOTHING ELSE CAN RESUME PHONE B'S STRAND. A hibernating strand checks in on its own
 *     schedule — resume, hold a window, re-hibernate if nothing happened — which would make
 *     `active` ambiguous. Phone B's check-in chain is parked past the whole test
 *     ({@link PARKED_CHECKIN_MS}), so the only thing that can bring its strand up is the wake.
 *
 * Rules carried over from the two scenarios this one is built from:
 *
 * 1. ORDERING IS MEASURED. Every "not yet" above is read, not narrated.
 *
 * 2. NO TEST-SIDE STRAND DIAL. Every strand mesh forms from `resolveCohortSeed`'s strand-addr RPC
 *    over the control connections enrollment opened.
 *
 * 3. THE REPLICA'S COPY IS A RAW-STORE CLAIM. The always-on machine holds no app schema, so what
 *    it holds is checked by block coverage of phone A's strand store against its own
 *    (`block-store-probe.ts`), never through a database.
 *
 * 4. MEMBERSHIP FACTS ARE AWAITED, NOT ASSUMED. The wake gate on phone B (`isAuthorizedMember`,
 *    which needs the always-on machine's voucher to verify against phone A's owner key, pinned in
 *    phone B's node-local anchor) and the sender's address resolve (`resolvePeerAddrs`, read on
 *    the always-on machine) each read a LOCAL control database, so both are waited for.
 *    `push-wake-e2e.integration.ts`'s header explains that split in full.
 *
 * The fan-out's own timers stay at their defaults: the detector's 250 ms coalescing window plus the
 * fan-out's 10-second debounce mean the wake is not synchronous with the write (so every wait here
 * is a `waitUntil`, never a sleep), and its 5-minute per-(machine, strand) cooldown means the
 * scenario gets exactly one wake per target and asks for only one round.
 */

import { describe, it, expect } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import type { PrivateKey } from '@libp2p/interface';
import type { Database } from '@quereus/quereus';
import { CadreNode, ed25519KeyPairFromLibp2p, signDeviceTokenRecord } from '@serfab/cadre-core';
import type {
	PushMessage,
	PushNotifier,
	PushSendResult,
	StrandActivityDetected,
	StrandRow,
} from '@serfab/cadre-core';
import {
	waitUntil,
	waitForCadrePeerConverged,
	controlNodeConfig,
	createSignedSAppConfig,
	makeOwnOwner,
	hasOutboundTo,
	captureRawStorage,
	readBlockIndex,
	awaitBlockCoverage,
	type ControlNodeOpts,
	type RawStorageCapture,
} from '../harness/index.js';

// ═════════════════════════════════════════════════════════════════════════════

/** The one-table sApp several other strand scenarios already use. */
const SIMPLE_SCHEMA = `
table Data (
    Key text primary key,
    Val text
);
`;

/** Watcher poll cadence on every node, so a published strand row is discovered in about a second. */
const STRAND_WATCH_MS = 1_000;

/** One shared budget for every converge wait (enrollment, discovery, coverage, the wake). */
const CONVERGE_BUDGET_MS = 30_000;

/**
 * Phone B's parked check-in interval: longer than the whole test, so no check-in resumes its
 * hibernating strand behind the wake under test (see the header's "How the wake is observed").
 */
const PARKED_CHECKIN_MS = 600_000;

/**
 * Anti-vacuity floor for phone A's strand store before the coverage check: coverage of an empty
 * store passes for free, which is the failure `block-store-probe.ts` exists to prevent. Kept at
 * the loose floor `strand-always-on-replica-survives-phone-loss` uses rather than at what runs
 * here measure (42 blocks — phone A founded the strand, so its store holds every membership
 * collection too, not only the app's), because the number this guards against is zero.
 */
const PHONE_BLOCK_FLOOR = 4;

/** The platform phone B registers a token for, and the token itself. */
const PHONE_B_PUSH_PLATFORM = 'fcm' as const;
const PHONE_B_PUSH_TOKEN = 'phone-b-fake-fcm-token';

/**
 * Rows phone A writes before the replica exists, then the ones whose arrival must wake phone B.
 *
 * NOTE: five rows of this schema is one leaf per collection, which is why the checkpoint's
 * "launching a replica is not activity" is deterministic: the first-sync gate's probe read pulls
 * each collection whole before the detector arms, so the catch-up push that follows advances
 * nothing. If this phase ever writes enough rows to span more than one leaf, a pushed block can
 * advance after the gate opened and report as activity — then assert the negative over a store the
 * replica provably finished copying, rather than raising the row count.
 */
const ROWS_PER_PHASE = 5;
type WritePhase = 'before-replica' | 'wakes-phone-b';

async function writeRows(db: Database, phase: WritePhase): Promise<void> {
	for (let i = 1; i <= ROWS_PER_PHASE; i++) {
		await db.exec('insert into App.Data (Key, Val) values (?, ?)', [`${phase}-${i}`, `written-${phase}-${i}`]);
	}
}

/**
 * A `PushNotifier` that records instead of reaching FCM/APNs, as a `cadre-host`-provisioned node's
 * real one would. Every send succeeds, so a recorded send means the fan-out CHOSE the platform
 * channel — the fallback this scenario must not see, its target being reachable over the control
 * network.
 */
function recordingNotifier(): { notifier: PushNotifier; sent: PushMessage[] } {
	const sent: PushMessage[] = [];
	const notifier: PushNotifier = {
		send: async (msg: PushMessage): Promise<PushSendResult> => {
			sent.push(msg);
			return { ok: true };
		},
		close: async (): Promise<void> => {},
	};
	return { notifier, sent };
}

interface Handles { owner?: CadreNode; alwaysOn?: CadreNode; sleeper?: CadreNode }
/** The slots {@link enrollMachine} may fill: phone A's is {@link startOwnerPhone}'s alone. */
type EnrolledSlot = Exclude<keyof Handles, 'owner'>;

async function stopAll(handles: Handles): Promise<void> {
	for (const node of [handles.sleeper, handles.alwaysOn, handles.owner]) {
		try {
			await node?.stop();
		} catch (error) {
			console.warn('[activity-wakes-member] node teardown failed:', error);
		}
	}
}

interface Owner {
	node: CadreNode;
	peerId: string;
	publicKey: string;
	partyId: string;
}

/** Phone A: the party's owner and the strand's founder, its `CadrePeer` row addressed. */
async function startOwnerPhone(runTag: number, capture: RawStorageCapture, handles: Handles): Promise<Owner> {
	const partyId = `activity-wake-${runTag}`;
	const key = await generateKeyPair('Ed25519');
	const node = new CadreNode(controlNodeConfig({
		partyId, privateKey: key, nodeClass: 'device',
		strandWatchMs: STRAND_WATCH_MS, storageProvider: capture.open,
	}));
	handles.owner = node;
	await node.start();
	const { publicKey } = await makeOwnOwner(node);
	const peerId = node.peerId!.toString();
	// Enrollment seeds and the strand-addr RPC target selection both stand on this row carrying a
	// dialable address.
	await waitUntil(async () => {
		const rec = await node.getControlDatabase()!.queryPeerRecord(peerId);
		return !!rec && rec.addrs.length > 0;
	}, {
		timeoutMs: CONVERGE_BUDGET_MS, intervalMs: 250,
		description: 'phone A self-registers a CadrePeer row with addrs',
	});
	return { node, peerId, publicKey, partyId };
}

/** What a machine this party enrolled is handed back as. */
interface Machine {
	node: CadreNode;
	peerId: string;
	/** Kept so the owner can sign records on this machine's behalf (its `DeviceToken`). */
	key: PrivateKey;
	/** The `strand:discovered` rows it emitted, collected from before its `start()`. */
	discovered: StrandRow[];
	/** The `strand:activity-detected` reports it emitted, collected from before its `start()`. */
	detected: StrandActivityDetected[];
	/**
	 * The strand ids a wake BEGAN on (`strand:waking`), collected from before its `start()`. What
	 * tells a woken strand apart from one that is live for some other reason: a relaunch emits
	 * `strand:started`, and the one other thing that resumes a hibernating strand — its check-in —
	 * is parked on the machine this matters for ({@link PARKED_CHECKIN_MS}).
	 */
	woken: string[];
}

/** The machine knobs each caller supplies; the party, the identity and the anchor are not theirs. */
type MachineOpts = Omit<ControlNodeOpts, 'partyId' | 'privateKey' | 'pinnedOwnerKeys'>;

/**
 * Enroll one machine into the owner's party over the production membership path: vouched before
 * start, `createSeed`/`applySeed`, membership converged both ways. Every event collector attaches
 * before `start()`, so nothing a machine reports in its first second is missed.
 *
 * The node is recorded in `handles` under `slot` BEFORE it starts, as {@link startOwnerPhone} does
 * its own: every await below can throw or time out, and a node this function never returned would
 * otherwise outlive the test with its libp2p node and storage still open.
 */
async function enrollMachine(
	owner: Owner, label: string, handles: Handles, slot: EnrolledSlot, opts: MachineOpts,
): Promise<Machine> {
	const key: PrivateKey = await generateKeyPair('Ed25519');
	const peerId = peerIdFromPrivateKey(key).toString();
	await owner.node.authorizePeer(peerId);
	const node = new CadreNode(controlNodeConfig({
		...opts,
		partyId: owner.partyId, privateKey: key,
		// The voucher behind every membership fact this machine will judge: phone A's owner key,
		// pinned into the node-local trusted-owner anchor as redeeming a real invite does. The
		// replicated `OwnerKey` table is not trust — any stranger can genesis-pollute it.
		pinnedOwnerKeys: [owner.publicKey],
	}));
	const discovered: StrandRow[] = [];
	node.on('strand:discovered', ({ strand }) => void discovered.push(strand));
	const detected: StrandActivityDetected[] = [];
	node.on('strand:activity-detected', (report) => void detected.push(report));
	const woken: string[] = [];
	node.on('strand:waking', ({ strandId }) => void woken.push(strandId));
	handles[slot] = node;
	await node.start();
	const applied = await node.applySeed(await owner.node.createSeed());
	if (!applied.success) {
		throw new Error(`${label} failed to apply phone A's seed: ${JSON.stringify(applied)}`);
	}
	await waitUntil(() => hasOutboundTo(node, owner.peerId), {
		timeoutMs: CONVERGE_BUDGET_MS, intervalMs: 250,
		description: `${label} holds an outbound control connection to phone A`,
	});
	await waitForCadrePeerConverged(node.getControlDatabase()!, owner.peerId, {
		timeoutMs: CONVERGE_BUDGET_MS,
		description: `${label} observes phone A's CadrePeer row`,
	});
	expect(await owner.node.isAuthorizedMember(peerId)).toBe(true);
	expect(await node.isAuthorizedMember(owner.peerId)).toBe(true);
	return { node, peerId, key, discovered, detected, woken };
}

/**
 * Seed a member's `DeviceToken` row from the owner, carrying the member's OWN self-signature — the
 * one way a non-owner's first token row can land (`CadreNode.registerDeviceToken` throws for a
 * member with no owner service and no row to update). Without it the platform fallback would have
 * nothing to resolve and "the notifier recorded nothing" would hold vacuously.
 */
async function seedDeviceToken(owner: Owner, machine: Machine): Promise<void> {
	const { privateKeyB64 } = ed25519KeyPairFromLibp2p(machine.key);
	const record = signDeviceTokenRecord(
		owner.partyId,
		{ peerId: machine.peerId, platform: PHONE_B_PUSH_PLATFORM, token: PHONE_B_PUSH_TOKEN, updatedAt: Date.now() },
		privateKeyB64,
	);
	await owner.node.getSeedBootstrapService()!.insertSelfDeviceToken(record);
}

// ═════════════════════════════════════════════════════════════════════════════

describe('Detected strand activity wakes a hibernating member', () => {
	it('wakes a sleeping phone from another machine\'s write, with no call from the app', async () => {
		const handles: Handles = {};
		try {
			const runTag = Date.now();
			const ownerCapture = captureRawStorage();
			const alwaysOnCapture = captureRawStorage();
			const owner = await startOwnerPhone(runTag, ownerCapture, handles);
			const strandId = `strand-activity-wake-${runTag}`;
			const sApp = createSignedSAppConfig(SIMPLE_SCHEMA, '1.0.0');

			// ── Phase 1: phone A founds the open strand and writes rows ──
			const founded = await owner.node.foundStrand({ strandId, type: 'o', sAppConfig: sApp });
			expect(founded.founded, 'phone A published the row and ran the founder bootstrap').toBe(true);
			const ownerDb = founded.instance.database!.getDatabase();
			await writeRows(ownerDb, 'before-replica');

			// ── Phase 2: phone B joins the strand from the row its watcher discovered ──
			const sleeper = await enrollMachine(owner, 'phone B', handles, 'sleeper', {
				nodeClass: 'device', strandWatchMs: STRAND_WATCH_MS,
				hibernation: true,
				hibernationTimeouts: {
					interactive: { checkInInterval: PARKED_CHECKIN_MS, checkInMaxInterval: PARKED_CHECKIN_MS },
				},
			});
			await waitUntil(() => sleeper.discovered.some((row) => row.Id === strandId), {
				timeoutMs: CONVERGE_BUDGET_MS, intervalMs: 250,
				description: "phone B's watcher discovers the strand phone A published",
			});
			const discoveredRow = sleeper.discovered.find((row) => row.Id === strandId)!;
			const sleeperStrand = await sleeper.node.addStrand({ strandRow: discoveredRow, sAppConfig: sApp });
			expect(sleeperStrand.status, "phone B synced the founder's Header and takes part in the strand").toBe('active');
			await seedDeviceToken(owner, sleeper);

			// ── Phase 3: the always-on machine joins and replicates the strand with no app ──
			const { notifier, sent } = recordingNotifier();
			const alwaysOn = await enrollMachine(owner, 'the always-on machine', handles, 'alwaysOn', {
				nodeClass: 'server', hostUnclaimedStrands: true, strandWatchMs: STRAND_WATCH_MS,
				storageProvider: alwaysOnCapture.open, push: { notifier },
			});
			await waitUntil(() => alwaysOn.node.getStrand(strandId)?.database !== undefined, {
				timeoutMs: CONVERGE_BUDGET_MS, intervalMs: 250,
				description: 'the always-on machine launches a storage replica and holds the strand Header',
			});
			expect(alwaysOn.node.getStrand(strandId)!.sAppInfo, 'a replica runs without the app').toBeUndefined();

			// The replica's catch-up has physically finished before the checkpoint below, so a
			// report it produced would be OBSERVED there rather than raced past.
			const ownerStore = ownerCapture.forStrand(strandId);
			const replicaStore = alwaysOnCapture.forStrand(strandId);
			const ownerIndex = await readBlockIndex(ownerStore);
			console.log(`[activity-wakes-member] phone A's strand store holds ${ownerIndex.size} committed blocks`);
			expect(ownerIndex.size).toBeGreaterThanOrEqual(PHONE_BLOCK_FLOOR);
			await awaitBlockCoverage(ownerStore, replicaStore, {
				timeoutMs: CONVERGE_BUDGET_MS,
				description: "every block phone A holds lands physically in the replica's store",
			});

			// ── Phase 4: the gates the wake will pass, then phone B goes to sleep ──
			// Each is a local read on the machine that consults it, so each is waited for.
			await waitUntil(() => sleeper.node.isAuthorizedMember(alwaysOn.peerId), {
				timeoutMs: CONVERGE_BUDGET_MS, intervalMs: 250,
				description: 'phone B observes the always-on machine as an authorized member (its wake gate)',
			});
			await waitUntil(async () => (await alwaysOn.node.resolvePeerAddrs(sleeper.peerId)).length > 0, {
				timeoutMs: CONVERGE_BUDGET_MS, intervalMs: 250,
				description: "the always-on machine resolves phone B's control address",
			});
			await waitUntil(async () => (await alwaysOn.node.resolveDeviceToken(sleeper.peerId)) !== null, {
				timeoutMs: CONVERGE_BUDGET_MS, intervalMs: 250,
				description: "the always-on machine resolves phone B's push token (the fallback is available)",
			});

			await sleeper.node.hibernateStrand(strandId);
			expect(sleeper.node.getStrand(strandId)?.status).toBe('hibernating');

			// ── The negative: nothing the always-on machine did on its own account woke anybody ──
			expect(alwaysOn.detected, 'launching and catching up a replica is not activity').toEqual([]);
			expect(sent, 'no platform push while the replica was coming up').toEqual([]);
			expect(sleeper.woken, 'nothing has woken phone B').toEqual([]);
			expect(sleeper.node.getStrand(strandId)?.status, 'phone B is still asleep').toBe('hibernating');

			// ── Phase 5: phone A writes, and that alone brings phone B back up ──
			await writeRows(ownerDb, 'wakes-phone-b');
			await waitUntil(() => alwaysOn.detected.some((report) => report.strandId === strandId), {
				timeoutMs: CONVERGE_BUDGET_MS, intervalMs: 100,
				description: 'the always-on machine reports data it did not write landing on the strand',
			});
			// A WAKE began on phone B, and its strand is up again: the status alone could be a
			// relaunch, and `strand:waking` is only reachable here through the pushed wake.
			await waitUntil(() => sleeper.woken.includes(strandId), {
				timeoutMs: CONVERGE_BUDGET_MS, intervalMs: 100,
				description: 'phone B is woken by something nothing in this test asked for',
			});
			await waitUntil(() => sleeper.node.getStrand(strandId)?.status === 'active', {
				timeoutMs: CONVERGE_BUDGET_MS, intervalMs: 100,
				description: "phone B's strand comes back up",
			});
			// The wake arrived by the direct control dial: the platform channel was resolvable
			// throughout (asserted above) and the notifier was never reached.
			expect(sent, 'a hibernating phone is reached directly, never over FCM/APNs').toEqual([]);
		} finally {
			await stopAll(handles);
		}
	}, 240_000);
});
