/**
 * A joiner's write after the inviter's always-on machine RESTARTS, the inviter's phone off: it
 * must reach the always-on machine.
 *
 * Reported from an app against a cadre-host 2.1.0 node on a VPS: after the node restarted, in
 * about half the runs the joiner's next write was accepted while no other machine held it
 * (`heldElsewhere` never came), and it never reached the node, so the inviter, coming back,
 * never got it. The joiner's redial log showed it dialing the node's strand addresses from
 * before the restart, whose ports had changed, on a doubling wait (21.5, 43, 86 s). Closed by
 * ticket `a-strand-node-rebinds-the-listen-port-it-last-used`
 * (`docs/network/strand-addressing.md` → "A strand node rebinds the port it last bound").
 *
 * ── Topology ──
 *
 *   RELAY     — a dedicated relay (`harness/dedicated-relay.ts`).
 *   PHONE     — the inviting party's genesis owner, `device`, on loopback (only until it stops).
 *   ALWAYS-ON — the inviting party's `server`, `hostUnclaimedStrands: true`, enrolled by the
 *               phone, with its storage and node-local stores kept so it can restart over
 *               them (`captureRawStorage`), on the same control listen address, as cadre-host
 *               respawns a node: its control ports are fixed, and the remembered-port record
 *               it keeps is what holds its strand node's port still. It also names a
 *               `strandPortRange`, as a cadre-host node does, so the port its strand node holds
 *               is one the manager could have opened in advance ({@link STRAND_PORT_RANGE}).
 *   JOINER    — another party's phone, relay-only.
 *
 * ── Flow ──
 *
 * 1. The phone founds a closed strand, invites, waits for `whenInvitationAnswerable`, stops.
 * 2. The joiner forms, becomes writable, writes m1; m1 must be held elsewhere.
 * 3. The always-on machine stops and a new node starts over what it kept, and relaunches the
 *    strand. (It hosts the strand without the app's schema, so its copy is not read here.)
 * 4. The joiner writes m2, which must be held elsewhere within {@link HELD_MS}: the only other
 *    machine up is the restarted always-on one.
 *
 * ── Cases ──
 *
 * - The always-on machine with a relay reservation. Its circuit address does not change across
 *   the restart, so the two reach each other however its direct port moves. This arm is the
 *   control: it passed before the port was remembered and must keep passing.
 * - The always-on machine in public mode (`enableRelay: false`, direct addresses only, as a
 *   cadre-host node): the reported failure, and the arm the fix is proved by. It additionally
 *   asserts the strand node's direct port is unchanged across every restart, because the write
 *   landing is not on its own evidence that the address held — see the arm's own comment.
 *
 * Knobs: `RESTART_ROUNDS` (default 1), `HELD_MS`, `DOWN_MS` (outage between stop and start),
 * `LINK_MS` (per-frame latency), `BUSY` (event-loop load), `FORGET_NETWORK=1` (restart with an
 * empty saved strand network state).
 */

import { describe, it, expect } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import {
	CadreNode,
	FormationRejectedError,
	FormationUnreachableError,
	MemoryBootstrapPeerStore,
	MemoryEnrolledMachineStore,
	MemoryStrandListenPortStore,
	MemoryStrandNetworkStateStore,
	generateStrandMemberKey,
} from '@serfab/cadre-core';
import type { CadreNodeConfig, FormStrandResult, StrandRow } from '@serfab/cadre-core';
import {
	captureRawStorage,
	installWsLatency,
	occupyEventLoop,
	controlNodeConfig,
	createSignedSAppConfig,
	connectionsTo,
	loopbackWsPort,
	makeOwnOwner,
	sameListenAddr,
	sleep,
	startDedicatedRelay,
	waitForCadrePeerConverged,
	waitUntil,
	type DedicatedRelay,
} from '../harness/index.js';

const SCHEMA = `
table Message (
    Id text primary key,
    Body text
);
`;

const SAPP_ID = 'sapp-write-after-always-on-restart';
const YEAR_MS = 365 * 24 * 3600_000;
const CONVERGE_MS = 60_000;
const READY_MS = 180_000;
const FORMATION_PATIENCE_MS = 60_000;
const FORMATION_RETRY_MS = 3_000;
const WRITABLE_MS = 180_000;
/** How long a joiner's write may take to be held by another machine. */
const HELD_MS = Number(process.env.HELD_MS ?? 120_000);
const RESTART_ROUNDS = Number(process.env.RESTART_ROUNDS ?? 1);
/** How long the always-on machine stays down between its stop and its new start (cadre-host: seconds). */
const DOWN_MS = Number(process.env.DOWN_MS ?? 0);
/** Per-frame link latency (ms), as to a VPS; 0: loopback. */
const LINK_MS = Number(process.env.LINK_MS ?? 0);
/** Keep the event loop this busy (0..1). */
const BUSY = Number(process.env.BUSY ?? 0);
/**
 * Restart the always-on machine with an empty saved strand network state (nothing names the
 * joiner), so the joiner's own dial at the remembered port is the only route left.
 *
 * NOTE: accepted tradeoff — off by default, although it is the stricter proof. A cadre-host node
 * keeps its network state across a restart, so the default arm is the restart a deployment
 * actually performs, and the round's port assertion is the evidence for the mechanism in either
 * profile. Revisit if the port assertion is ever relaxed, which would leave this the only arm
 * that cannot pass by the machine dialing back.
 */
const FORGET_NETWORK = process.env.FORGET_NETWORK === '1';
/**
 * The block the always-on machine's strand nodes take their direct listen ports from
 * (`network.strandPortRange`) — what a cadre-host node is given so the ports it needs opened are
 * known before it starts. Four ports is more than the one its single `/ws` listen entry needs.
 *
 * Deliberately below the operating system's ephemeral range (32768 on Linux, 49152 on Windows),
 * because the node's own CONTROL listener takes an ephemeral port on its first start and the
 * restart re-uses that exact address: a range containing it would refuse node start.
 */
const STRAND_PORT_RANGE = { start: 23870, end: 23873 };

function since(t0: number): string {
	return `${((Date.now() - t0) / 1000).toFixed(1)} s`;
}

/** The addresses `node`'s strand node for `strandId` currently reports, as strings. */
function strandAddrs(node: CadreNode, strandId: string): string[] {
	return node.getStrands().get(strandId)?.libp2pNode?.getMultiaddrs().map(String) ?? [];
}

/**
 * `node`'s strand connections for `strandId` as `<peer> <inbound|outbound>` — which side DIALED
 * the connection that carried a write. Logged rather than asserted: the write reaching the
 * cohort is the requirement, and more than one dialer can satisfy it (the joiner's own write
 * path, its redial round, or the restarted machine dialing back). Knowing which one did is what
 * tells a passing run from a run that passed for an unrelated reason.
 */
function strandConnections(node: CadreNode, strandId: string): string[] {
	const libp2p = node.getStrands().get(strandId)?.libp2pNode;
	return (libp2p?.getConnections() ?? [])
		.filter((c) => c.status === 'open')
		.map((c) => `${c.remotePeer.toString().slice(-8)} ${c.direction}`);
}

/**
 * The loopback WebSocket port `node`'s strand node bound for `strandId`, or `undefined` when it
 * reports no direct address — the port another party's redial has in hand and dials, and the one
 * the remembered-port record must bring back.
 */
function strandDirectPort(node: CadreNode, strandId: string): number | undefined {
	return loopbackWsPort(strandAddrs(node, strandId));
}

/**
 * `publicMode`: the always-on machine reachable at its own addresses only, with no relay
 * reservation, as a cadre-host node in public mode. Its strand node's addresses are then all
 * direct, so they are the only thing a joiner can dial and a moved port costs the write. The
 * machine is not unable to dial OUT, though — it keeps the circuit-relay transport, and reaches
 * the joiner's circuit address whenever something it kept still names it.
 */
async function runWriteAfterRestart(publicMode: boolean): Promise<void> {
	const log = (line: string) => console.log(`[write-after-always-on-restart${publicMode ? ' public' : ''}] ${line}`);
	const link = LINK_MS > 0 ? installWsLatency({ delayMs: LINK_MS }) : undefined;
	const release = BUSY > 0 ? occupyEventLoop(BUSY) : undefined;
	log(`link ${LINK_MS} ms, down ${DOWN_MS} ms, event loop ${BUSY * 100}% busy${FORGET_NETWORK ? ', network state forgotten' : ''}${publicMode ? ', always-on in public mode (no relay)' : ''}`);
	const nodes: CadreNode[] = [];
	let relay: DedicatedRelay | undefined;
	try {
		const runTag = Date.now();
		const strandId = `strand-write-after-restart-${runTag}`;
		const sApp = createSignedSAppConfig(SCHEMA, '0.1.0');
		relay = await startDedicatedRelay();
		const relayOnly = { listenAddrs: [] as string[], relayAddrs: [relay.dialAddr] };

		// ── The inviting party ──
		const partyId = `write-after-restart-inviter-${runTag}`;
		const phone = new CadreNode(controlNodeConfig({ partyId, privateKey: await generateKeyPair('Ed25519'), nodeClass: 'device' }));
		nodes.push(phone);
		await phone.start();
		const { publicKey: ownerKey } = await makeOwnOwner(phone);
		const phonePeerId = phone.peerId!.toString();
		await waitUntil(async () => {
			const rec = await phone.getControlDatabase()!.queryPeerRecord(phonePeerId);
			return !!rec && rec.addrs.length > 0;
		}, { timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'the phone self-registers a CadrePeer row' });

		const alwaysOnKey = await generateKeyPair('Ed25519');
		const alwaysOnPeerId = peerIdFromPrivateKey(alwaysOnKey).toString();
		await phone.authorizePeer(alwaysOnPeerId);
		// Everything cadre-host keeps on disk for a node, so a new CadreNode over it is a restart.
		// `listenPorts` is a MemoryStrandListenPortStore rather than the file store cadre-cli
		// opens: the record only has to outlive the node, and which backend writes it is
		// `cadre-cli`'s own wiring, not what this scenario is about.
		const kept = {
			storage: captureRawStorage(),
			bootstrapPeers: new MemoryBootstrapPeerStore(partyId),
			enrolledMachines: new MemoryEnrolledMachineStore(partyId),
			strandNetworkState: new MemoryStrandNetworkStateStore(partyId),
			listenPorts: new MemoryStrandListenPortStore(partyId),
		};
		const alwaysOnConfig = (listenAddrs?: string[]): CadreNodeConfig => controlNodeConfig({
			partyId, privateKey: alwaysOnKey, nodeClass: 'server', hostUnclaimedStrands: true,
			...(publicMode ? { enableRelay: false } : { relayAddrs: [relay!.dialAddr] }), pinnedOwnerKeys: [ownerKey],
			storageProvider: kept.storage.open, bootstrapPeerStore: kept.bootstrapPeers,
			enrolledMachines: kept.enrolledMachines, strandNetworkStateStore: kept.strandNetworkState,
			strandListenPortStore: kept.listenPorts, strandPortRange: STRAND_PORT_RANGE,
			...(listenAddrs ? { listenAddrs } : {}),
		});
		let alwaysOn = new CadreNode(alwaysOnConfig());
		nodes.push(alwaysOn);
		await alwaysOn.start();
		const applied = await alwaysOn.applySeed(await phone.createSeed());
		if (!applied.success) throw new Error(`the always-on machine refused the phone's seed: ${JSON.stringify(applied)}`);
		await waitUntil(() => connectionsTo(alwaysOn, phonePeerId).length > 0, {
			timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'the always-on machine holds a control connection to the phone',
		});
		await waitForCadrePeerConverged(alwaysOn.getControlDatabase()!, phonePeerId, {
			timeoutMs: CONVERGE_MS, description: "the always-on machine holds the phone's CadrePeer row",
		});

		// ── 1. Found, invite, wait until answerable, the phone goes ──
		const founded = await phone.foundStrand({ strandId, type: 'c', memberPrivateKey: await generateStrandMemberKey(), sAppConfig: sApp });
		const invitation = await phone.createOpenInvitation(SAPP_ID, YEAR_MS);
		await phone.publishFormationInvite(invitation.token, SAPP_ID, { strandId, expiresAtMs: Date.now() + YEAR_MS, totalUses: 1 });
		const named = { ...invitation, bootstrap: alwaysOn.getMultiaddrs().map(String) };
		const encoded = phone.encodeInvitation(named);
		await founded.instance.database!.getDatabase().exec("insert into App.Message (Id, Body) values ('m0', 'hello')");
		await phone.whenInvitationAnswerable(named, { budgetMs: READY_MS });
		await phone.stop();
		log('the phone is off');

		// ── 2. The joiner ──
		const joinerParty = `write-after-restart-joiner-${runTag}`;
		const joiner = new CadreNode(controlNodeConfig({ partyId: joinerParty, privateKey: await generateKeyPair('Ed25519'), nodeClass: 'device', ...relayOnly }));
		nodes.push(joiner);
		await joiner.start();
		await makeOwnOwner(joiner);
		/**
		 * When each of the joiner's commits was first reported held by another machine, by commit
		 * id. Keyed rather than a single timestamp because `strand:commit-held` fires when the
		 * under-replication drain settles a commit, which for a commit made BEFORE a restart can be
		 * when the restarted machine takes its copies — after the next round has already begun. An
		 * unkeyed flag would read that as the next write landing.
		 */
		const heldAt = new Map<string, number>();
		const noteHeld = (commit: { strandId: string; transactionId: string }) => {
			if (commit.strandId === strandId && !heldAt.has(commit.transactionId)) heldAt.set(commit.transactionId, Date.now());
		};
		joiner.on('strand:commit-durability', (d) => { if (d.heldElsewhere) noteHeld(d); });
		joiner.on('strand:commit-held', (d) => noteHeld(d));

		const tForm = Date.now();
		let formResult: FormStrandResult | undefined;
		while (!formResult) {
			try {
				formResult = await joiner.formStrand(joiner.decodeInvitation(encoded), { partyId: joinerParty, purpose: 'write after restart' });
			} catch (err) {
				const retryable = (err instanceof FormationRejectedError || err instanceof FormationUnreachableError) && err.retryable;
				if (!retryable || Date.now() - tForm + FORMATION_RETRY_MS > FORMATION_PATIENCE_MS) throw err;
				await sleep(FORMATION_RETRY_MS);
			}
		}
		const strandRow: StrandRow = { Id: strandId, MemberPrivateKey: formResult.memberPrivateKey ?? null, Type: 'c', FounderOwnerKey: null, FounderPeerId: null };
		await joiner.addStrand({ strandRow, sAppConfig: sApp, awaitFirstSync: false });
		const joined = await joiner.whenStrandWritable(strandId, { timeoutMs: WRITABLE_MS });

		/** Write as the joiner; resolve with how long until another machine held it, or throw. */
		const writeAndAwaitHeld = async (id: string): Promise<number> => {
			const t = Date.now();
			// One statement is one commit, and its `returning` hands back that commit's id.
			const written = await joined.database!.getDatabase()
				.get(`insert into App.Message (Id, Body) values ('${id}', 'from the joiner') returning StampId() as Tx`);
			const tx = String(written!.Tx);
			log(`the joiner committed ${id} after ${since(t)}`);
			await waitUntil(() => heldAt.has(tx), { timeoutMs: HELD_MS, intervalMs: 250, description: `${id} held by another machine` });
			return heldAt.get(tx)! - t;
		};
		log(`m1 held elsewhere after ${await writeAndAwaitHeld('m1')} ms`);

		for (let round = 1; round <= RESTART_ROUNDS; round++) {
			// ── 3. The always-on machine restarts over what it kept ──
			const before = alwaysOn.getStrands().get(strandId)?.database ? 'with database' : 'no database';
			log(`round ${round}: before the restart its strand node listens on ${strandAddrs(alwaysOn, strandId).join(', ') || '(unknown)'}`);
			const portBefore = strandDirectPort(alwaysOn, strandId);
			const controlAddr = sameListenAddr(alwaysOn);
			await alwaysOn.stop();
			if (DOWN_MS > 0) await sleep(DOWN_MS);
			if (FORGET_NETWORK) kept.strandNetworkState = new MemoryStrandNetworkStateStore(partyId);
			const tRestart = Date.now();
			alwaysOn = new CadreNode(alwaysOnConfig([controlAddr]));
			nodes.push(alwaysOn);
			await alwaysOn.start();
			await waitUntil(() => !!alwaysOn.getStrands().get(strandId)?.database, {
				timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'the restarted always-on machine relaunches the strand',
			});
			log(`round ${round}: the always-on machine restarted (${before} before) and relaunched the strand after ${since(tRestart)}`);
			log(`round ${round}: its strand node listens on ${strandAddrs(alwaysOn, strandId).join(', ') || '(unknown)'}`);
			if (publicMode) {
				// The arm's evidence for the mechanism itself, for the reason the arm's own comment
				// gives. It also trips when the remembered port could not be rebound and the
				// mechanism's bounded re-attempt took a fresh one, which is a pass for the write
				// whenever the machine can still dial the joiner back, and a result worth failing on
				// either way: the addresses the joiner holds have stopped naming the right place.
				const portAfter = strandDirectPort(alwaysOn, strandId);
				log(`round ${round}: strand node direct port ${portBefore} → ${portAfter}`);
				expect(portBefore, 'the strand node bound a direct port before the restart').toBeTypeOf('number');
				expect(portAfter, 'the restarted strand node rebound the port it last bound').toBe(portBefore);
				// The port came out of the configured block, which is the part a manager depends on: it
				// has to open the ports before the node exists, so a port from anywhere else is one
				// nothing outside this machine can reach.
				expect(portAfter, `the strand node's port lies in the configured range`)
					.toBeGreaterThanOrEqual(STRAND_PORT_RANGE.start);
				expect(portAfter, `the strand node's port lies in the configured range`)
					.toBeLessThanOrEqual(STRAND_PORT_RANGE.end);
			}

			// ── 4. The joiner writes again ──
			const id = `m${round + 1}`;
			let heldMs: number | undefined;
			try {
				heldMs = await writeAndAwaitHeld(id);
			} catch (err) {
				const copy = joiner.getStrands().get(strandId);
				log(`round ${round}: ${id} NOT held elsewhere within ${HELD_MS} ms; the joiner's copy: ${copy?.status}, peers ${copy?.connectedPeers}`);
				throw err;
			}
			log(`round ${round}: ${id} held elsewhere after ${heldMs} ms; the joiner's strand connections: ${strandConnections(joiner, strandId).join(', ') || '(none)'}`);
		}
	} finally {
		for (const node of nodes.reverse()) await node.stop().catch(() => {});
		await relay?.stop().catch(() => {});
		release?.();
		link?.restore();
	}
}

const BUDGET_MS = 900_000 + RESTART_ROUNDS * 3 * 120_000;

describe("a joiner's write after the inviter's always-on machine restarts, the inviter off", () => {
	it('always-on with a relay reservation: the write reaches it', () => runWriteAfterRestart(false), BUDGET_MS);

	// The reported failure, and what closed it. With the phone off the always-on machine is the
	// only machine that can hold the write, and in public mode its own addresses are all the
	// joiner has to dial. On 2.1.0 the restarted strand node took a fresh operating-system port,
	// so every address the joiner held named the right peer at the wrong place, the write
	// committed with no other holder and was never forwarded, and the arm failed about eleven runs
	// in twelve. Now the strand node rebinds the port it last bound.
	//
	// What the write landing does NOT prove is that it travelled over that port. The machine can
	// dial the joiner's circuit address when its kept strand network state still names it, and on
	// runs where it does the logged connection direction is `inbound` — a route that would
	// deliver the write whatever the port became, and the reason one run in twelve passed before
	// the fix. The port assertion inside the round is therefore this arm's only evidence for the
	// fix itself; `FORGET_NETWORK=1` is the profile where nothing on the machine names the joiner
	// and the joiner's own dial is the only route left.
	it('always-on in public mode: the write reaches it', () => runWriteAfterRestart(true), BUDGET_MS);
});
