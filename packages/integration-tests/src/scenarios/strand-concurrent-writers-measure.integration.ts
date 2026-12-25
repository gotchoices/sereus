/**
 * Strand CONCURRENT WRITERS MEASUREMENT: opt-in, and never part of `yarn test`.
 *
 * It answers one question: what does saving a message cost people who share a closed strand over
 * slow links, when one of them saves at a time and when all of them do? For a strand of two
 * machines and of four, which is the size of a default strand's agreement group.
 *
 * ── The topology ──
 *
 * One dedicated loopback relay and N parties, each one `CadreNode` of class `device` that listens
 * nowhere and relays for nobody. The first founds a closed strand on the reference chat schema and
 * the others join it one after another through one invitation. Each party reaches the relay through
 * its own `harness/counting-proxy.ts`, which delays by HALF of `STRAND_WRITERS_DELAY_MS` each way.
 * Any two parties are then that whole delay apart one way, whichever two they are. `distance` at
 * the start of a run is what a ping between each two of them took, there and back.
 *
 * A party may dial the relay only through its own proxy. Without that rule it would also use
 * another's, because a relayed address names the relay as its owner reaches it, and its messages to
 * that owner would then cross the owner's delay twice.
 *
 * ── The arms, in this order on one strand ──
 *
 * - `solo`: the parties save one row each in turn, each after the one before has returned and a
 *   settle window has passed. The uncontended cost in a group of N.
 * - `burst`: every party starts at the same moment and saves its rows back to back, going on after
 *   a failure.
 * - `paced`: every party waits a random time before each row, 5 s on average (exponential), as
 *   people chatting do. `STRAND_WRITERS_SEED` repeats a printed seed's waits.
 *
 * ── What is reported ──
 *
 * One line per insert as it returns, then per arm one `RESULT` line and the lines under it.
 *
 * - A round trip is twice the delay, by definition: 300 ms at the default. The timers of the proxies
 *   add to it. On the Windows machine used here a message and its answer took 313 to 318 ms, both
 *   over one link of 150 ms and over two of 75, so a count of round trips reads about 5% high.
 * - Times are of saved inserts only. A failed one is listed with its own time, its error and the
 *   parties that can read its row anyway. A saved row that a party cannot read is printed `LOST`.
 * - `tries` is how often a saved insert was pended (`harness/commit-tally.ts`): 1 when no write was
 *   refused.
 * - `readable everywhere` is when the last party's scan returned every saved row. Scans start when
 *   the last insert has returned and repeat 250 ms after the one before, which is the resolution.
 * - `group` is the number of machines that voted, from the answers to the commits. The `/cluster`
 *   streams beneath show who asked for the votes, which is the coordinator, and whom it asked.
 * - `load` is the whole machine's CPU use just before and just after the arm and, in brackets,
 *   during it. An arm above `STRAND_WRITERS_MAX_LOAD` before or after is marked `BUSY, DISCARD
 *   TIMES`. Counts stay valid then. `process` is this process's CPU time while the arm was writing,
 *   as a share of one core: all nodes share one thread, so near 100% the arm measured the CPU.
 *
 * ── Limits ──
 *
 * - A writer that finishes early leaves less contention for the last rows of the others.
 * - Every node is in one process, on memory storage and over loopback: no bandwidth limit, no loss.
 * - Reading for convergence costs reads. None happens while an arm writes.
 *
 * ── Running it ──
 *
 *   STRAND_WRITERS_MEASURE=1 STRAND_WRITERS_PARTIES=2 \
 *     yarn workspace @serfab/integration-tests exec vitest run strand-concurrent-writers-measure
 *
 * `STRAND_WRITERS_PARTIES` (default `2,4`) and `STRAND_WRITERS_ARMS` (`solo,burst,paced`) select what
 * runs, `STRAND_WRITERS_ROWS` sets the rows of each party in each arm (4), `STRAND_WRITERS_DELAY_MS`
 * the one-way delay between two parties (150, an even number), `STRAND_WRITERS_RUNS` repeats each N
 * with new nodes, `STRAND_WRITERS_SEED` fixes the waits of `paced`, `STRAND_WRITERS_MAX_LOAD` is the
 * busy mark in percent (35) and `STRAND_WRITERS_CALM_WAIT_S` how long an arm waits at its start for
 * the machine to get under that mark (30). Use one N per command.
 *
 * Nothing here asserts a count or a duration. A run fails only when it did not measure what it
 * claims: a party reached the relay around its own proxy, a proxy accepted no socket, the strand
 * never became writable, an insert never returned, or the commit tally missed a saved insert.
 *
 * MEASURED_ON 2026-12-25 (`strand-concurrent-writers-measured`; sereus `109b41cd` plus this file).
 * `@optimystic/*` linked at `2d75fd2d` (1.36.0), Quereus at `bca125587`, one build throughout. Node
 * 24.2.0, Windows 10, Xeon E3-1505M v6 (8 threads), 32 GB. Four rows per party and arm, 150 ms one way.
 *
 * Milliseconds per saved insert. `quiet` runs began and ended at 35% load or less. `all` has the range
 * over every run, most of them on a machine other programs kept busy, so it is an upper bound. The
 * quiet runs were not idle in between: the machine averaged 17 to 48% during them, and this process
 * was under 5 points of that.
 *
 *   N  arm    runs         median       p90            worst          tries      failed
 *   2  solo   3 quiet      1094-1110    1123-1170      1123-1170      1.00       0 of 24
 *             all 5        1094-1271    1123-1363      1123-1363      1.00       0 of 40
 *      burst  1 quiet      1142         7061           7061           1.38       0 of 8
 *             all 5        1133-1226    6963-7656      6963-7656      1.38       0 of 40
 *      paced  2 quiet      1073-1418    2674-4785      2674-4785      1.25-1.50  0 of 16
 *             all 5        1073-1418    1197-4901      1197-4901      1.00-1.50  0 of 40
 *   4  solo   1 quiet      2339         2403           2413           1.00       0 of 16
 *             all 8        2321-2409    2403-3902      2413-4534      1.00       0 of 128
 *      burst  1 quiet      2898         33786          40810          2.50       0 of 16
 *             all 4        2515-3322    27604-33786    40810-49109    2.07-2.56  1 of 64
 *      paced  none quiet
 *             all 5        3079-5944    14971-30244    23747-31257    2.19-2.63  0 of 80
 *
 * In round trips of 300 ms, the slowest quiet uncontended insert is 3.9 for two parties and 8.0 for
 * four. The quiet medians are 3.7 and 7.8. With no delay an insert took 0.07 s and 0.33 s (medians, the
 * second in a run that ended busy). Take that off the medians, and divide by the 318 ms a round trip
 * really took, and they are 3.2 and 6.3.
 *
 * - In `burst` one party saves all its rows at close to the uncontended speed while the others back
 *   off, then the next one does. A slow insert is nearly always a party's first row, waiting for its
 *   turn. With two parties it always was. With four, three of the 19 refused inserts were later rows, of
 *   parties that lost their turn again (5.3 to 14.6 s).
 * - With four rows for each of two parties one insert in eight is slow, so the 90th percentile IS the
 *   worst. In a quiet run of twelve rows each it was 1169 ms, with one insert of 17.2 s and 7 tries. Read
 *   the worst.
 * - An insert saved at the second try took 2.6 to 3.4 s with two parties and 5.0 to 7.2 s with four, at
 *   the third 4.8 to 4.9 s and 8.2 to 14.3 s.
 * - The one failure used up Optimystic's ten tries in 55.5 s, and no party could read its row. No saved
 *   row was lost. Every party could read every row within 0.8 s of the last return, in every run. From
 *   the start of a burst that was 10.4 to 11.3 s for two parties and 52 to 66 s for four.
 * - Every machine voted: groups of 2 and of 4. Each writer coordinated its own inserts in every run, so
 *   roles do not explain any spread. An uncontended insert opened 3 `/cluster` streams with two parties
 *   and 18 with four (6 to each voter), and moved about 30 KB and 120 to 136 KB over each party's link.
 *   A four-party burst moved 225 to 345 KB for each insert attempted.
 * - The process used 3 to 12% of a core in the delayed `solo` arms and at most 39% in the others. With
 *   no delay a burst used 91 to 104%: it measured the processor, and took up to 13.8 s for an insert.
 * - Nothing but the measured inserts was committed to the strand in any arm.
 *
 * Beside Optimystic's own bench (`concurrent-insert-cost.bench.mjs`, storage layer only, a simulated
 * link of the same delay): an uncontended insert costs 1.1 s here and 1.0 s there with two machines,
 * 2.3 s and 2.0 s with four, so what Sereus adds is small and the count of 3 and 6 rounds holds. Four
 * writers at once behave alike (1 of 64 failed here and 4 of 72 there, worst 49 s and 31 s, 2.4 and 2.8
 * tries). Two do not: there they took turns, for a median of 2.0 s and a worst of 2.2 s, and here one
 * waits for the other, for a median of 1.2 s and a worst of 7.7 s.
 *
 * Do not compare with `relay-round-trip-measure`'s `delayed` configuration before
 * `bug-relay-measurement-joiner-crosses-the-delayed-link` is done: its round trip is 600 ms, not 300.
 */

import { describe, expect, it } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import type { ConnectionGater } from '@libp2p/interface';
import type { Ping } from '@libp2p/ping';
import type { Libp2p } from 'libp2p';
import type { Database } from '@quereus/quereus';
import {
	CadreNode,
	generateStrandMemberKey,
	strandMemberKeyPair,
	summarizeConnectionPaths,
} from '@serfab/cadre-core';
import type { OpenInvitation, SAppConfig } from '@serfab/cadre-core';
import {
	awaitPartyKey,
	BOUND_INVITATION_TTL_MS,
	controlNodeConfig,
	countOutboundStreams,
	createSignedSAppConfig,
	denyDirectPortGate,
	errorChainText,
	makeOwnOwner,
	measureEnv,
	sampleCpuLoad,
	shortProtocol,
	sleep,
	startCountingProxy,
	startCpuLoad,
	startDedicatedRelay,
	strandMachine,
	tallyCommits,
	tcpPortOf,
	waitUntil,
	type CommitTally,
	type CountingProxy,
	type DedicatedRelay,
	type StrandMachine,
	type StreamTally,
	type TalliedTransaction,
} from '../harness/index.js';
import { loadChatSimpleSchema } from '../fixtures/index.js';

const MEASURE = process.env.STRAND_WRITERS_MEASURE === '1';

type Arm = 'solo' | 'burst' | 'paced';
const ARMS: readonly Arm[] = ['solo', 'burst', 'paced'];

const env = measureEnv(MEASURE);
const PARTY_COUNTS = env.integers('STRAND_WRITERS_PARTIES', 2, [2, 4]);
const SELECTED_ARMS = env.list('STRAND_WRITERS_ARMS', ARMS);
const ROWS = env.integer('STRAND_WRITERS_ROWS', 1, 4);
const RUNS = env.integer('STRAND_WRITERS_RUNS', 1, 1);
const DELAY_MS = env.integer('STRAND_WRITERS_DELAY_MS', 0, 150);
const SEED = env.integer('STRAND_WRITERS_SEED', 0, Math.floor(Math.random() * 2 ** 31));
const MAX_LOAD = env.integer('STRAND_WRITERS_MAX_LOAD', 0, 35);
const CALM_WAIT_MS = env.integer('STRAND_WRITERS_CALM_WAIT_S', 0, 30) * 1000;
if (DELAY_MS % 2 !== 0) throw new Error(`STRAND_WRITERS_DELAY_MS must be even, since two proxies share it: ${DELAY_MS}`);

/** As long as `relay-round-trip-measure` leaves after each operation. */
const SETTLE_MS = 3_000;
const PACED_MEAN_GAP_MS = 5_000;
const POLL_MS = 250;
const CONVERGE_BOUND_MS = 90_000;
/** Above the 28 to 55 s Optimystic's own bench saw a write take to use up its retries. */
const INSERT_BOUND_MS = 120_000;
/** Budget of every setup gate: a delayed bring-up is slow by design. */
const GATE = { timeoutMs: 180_000, intervalMs: 250 } as const;
const QUIET_WINDOW_MS = 5_000;
const QUIET_BOUND_MS = 60_000;
/** For a run that hangs. A healthy one takes two to seven minutes. */
const RUN_TIMEOUT_MS = 20 * 60_000;

type Say = (message: string) => void;

interface Party extends StrandMachine {
	proxy: CountingProxy;
	participantId: string;
}

interface Insert {
	party: Party;
	id: string;
	startedAt: number;
	endedAt: number;
	/** Unset when it was saved. */
	failure?: string;
}

const partyLabel = (index: number): string => String.fromCharCode('A'.charCodeAt(0) + index);

// ── Bring-up ─────────────────────────────────────────────────────────────────

/** What a run started, for a teardown that also works when setup threw half way. */
interface Rig {
	relay?: DedicatedRelay;
	proxies: CountingProxy[];
	nodes: CadreNode[];
	tally: CommitTally;
	streams?: StreamTally;
}

async function tearDown(rig: Rig): Promise<void> {
	rig.streams?.stop();
	rig.tally.restore();
	await Promise.allSettled(rig.nodes.map((node) => node.stop()));
	await Promise.allSettled(rig.proxies.map((proxy) => proxy.stop()));
	await rig.relay?.stop();
}

function denyAllPorts(ports: readonly number[]): ConnectionGater {
	const gates = ports.map(denyDirectPortGate);
	return {
		denyDialMultiaddr: async (addr) => (await Promise.all(gates.map((gate) => gate.denyDialMultiaddr?.(addr)))).some(Boolean),
	};
}

/**
 * Party `index`'s node, started and its own owner. It may dial the relay only through its own proxy:
 * the others' circuit addresses name their proxies, whose counts must not include its traffic.
 */
async function startParty(rig: Rig, index: number, tag: number): Promise<CadreNode> {
	const relayPort = tcpPortOf(rig.relay!.dialAddr);
	const own = rig.proxies[index]!;
	const node = new CadreNode(controlNodeConfig({
		partyId: `writers-${partyLabel(index).toLowerCase()}-${tag}`,
		privateKey: await generateKeyPair('Ed25519'),
		nodeClass: 'device',
		enableRelay: false,
		listenAddrs: [],
		relayAddrs: [rig.relay!.dialAddr.replace(`/tcp/${relayPort}/`, `/tcp/${own.port}/`)],
		connectionGater: denyAllPorts([relayPort, ...rig.proxies.filter((proxy) => proxy !== own).map(({ port }) => port)]),
		strandFirstSync: { timeoutMs: GATE.timeoutMs },
	}));
	rig.nodes.push(node);
	await node.start();
	await makeOwnOwner(node);
	return node;
}

async function countRows(db: Database, sql: string): Promise<number> {
	let rows = 0;
	for await (const _row of db.eval(sql)) rows++;
	return rows;
}

async function holdsOwnBinding({ db, peerId }: StrandMachine, memberKey: string): Promise<boolean> {
	for await (const row of db.eval('select MemberKey, PeerId from Strand.MemberPeer')) {
		if (row.MemberKey === memberKey && row.PeerId === peerId) return true;
	}
	return false;
}

/** Form against the invitation, launch the strand, and wait until the join has written its last row. */
async function joinStrand(label: string, node: CadreNode, founder: CadreNode, invitation: OpenInvitation, strandId: string, sAppConfig: SAppConfig): Promise<StrandMachine> {
	const formed = await node.formStrand(node.decodeInvitation(founder.encodeInvitation(invitation)), {
		partyId: `writers-${label.toLowerCase()}`, purpose: 'concurrent writers measurement',
	});
	const instance = await node.addStrand({
		strandRow: { Id: strandId, MemberPrivateKey: formed.memberPrivateKey ?? null, Type: 'c', FounderOwnerKey: null, FounderPeerId: null },
		sAppConfig,
		awaitFirstSync: false,
	});
	await node.whenStrandWritable(strandId, { timeoutMs: GATE.timeoutMs });
	const machine = strandMachine(label, node, instance);
	const memberKey = strandMemberKeyPair(await awaitPartyKey(node, strandId, label, GATE)).publicKeyB64;
	await waitUntil(() => holdsOwnBinding(machine, memberKey), { ...GATE, description: `${label} holds its own MemberPeer row (its join is finished)` });
	return machine;
}

/** The strand with every party in it, each with a participant row that every party can read. */
async function bringUp(rig: Rig, partyCount: number, tag: number, say: Say): Promise<{ parties: Party[]; strandId: string }> {
	const started = performance.now();
	const strandId = `strand-writers-${tag}`;
	const sAppConfig = createSignedSAppConfig(await loadChatSimpleSchema(), '0.1.0');
	rig.relay = await startDedicatedRelay();
	const targetPort = tcpPortOf(rig.relay.dialAddr);
	for (let i = 0; i < partyCount; i++) rig.proxies.push(await startCountingProxy({ targetPort, delayMs: DELAY_MS / 2 }));

	const founder = await startParty(rig, 0, tag);
	const founded = await founder.foundStrand({ strandId, type: 'c', memberPrivateKey: await generateStrandMemberKey(), sAppConfig });
	const machines = [strandMachine(partyLabel(0), founder, founded.instance)];
	const invitation = await founder.createOpenInvitation('sapp-writers', BOUND_INVITATION_TTL_MS);
	await founder.publishFormationInvite(invitation.token, 'sapp-writers', {
		strandId, expiresAtMs: Date.now() + BOUND_INVITATION_TTL_MS, totalUses: partyCount - 1,
	});
	for (let i = 1; i < partyCount; i++) {
		machines.push(await joinStrand(partyLabel(i), await startParty(rig, i, tag), founder, invitation, strandId, sAppConfig));
		say(`${partyLabel(i)} joined at ${seconds(performance.now() - started)}`);
	}

	const parties = machines.map((machine, i): Party => ({ ...machine, proxy: rig.proxies[i]!, participantId: `p-${machine.label}` }));
	for (const { db, participantId, label } of parties) {
		await db.exec('insert into App.Participant (Id, Name) values (?, ?)', [participantId, label]);
	}
	await waitUntil(
		async () => (await Promise.all(parties.map(({ db }) => countRows(db, 'select Id from App.Participant')))).every((rows) => rows === partyCount),
		{ ...GATE, description: 'every party reads every participant' },
	);
	say(`set up in ${seconds(performance.now() - started)}`);
	return { parties, strandId };
}

/** The addresses of the connections a node holds that do not run through the relay. */
function directPaths(node: Libp2p): string[] {
	return summarizeConnectionPaths(node.getConnections()).paths.map(({ remoteAddr }) => remoteAddr).filter((addr) => !addr.includes('/p2p-circuit'));
}

/** A party that reached the relay around its own proxy was not at the distance the results claim. */
function expectOwnLinksOnly(parties: readonly Party[], when: string): void {
	for (const { label, node, libp2p, proxy } of parties) {
		for (const path of [...directPaths(libp2p), ...directPaths(node.getControlNode()!)]) {
			expect(path, `${label} went around its own proxy ${when}`).toContain(`/tcp/${proxy.port}/`);
		}
		expect(proxy.socketCount(), `${label} opened no socket through its proxy`).toBeGreaterThan(0);
	}
}

/** What one message and its answer take between every two parties, by ping: the distance the results are for. */
async function sayDistances(parties: readonly Party[], say: Say): Promise<void> {
	const distances: string[] = [];
	for (const [i, from] of parties.entries()) {
		for (const to of parties.slice(i + 1)) {
			const { ping } = (from.libp2p as Libp2p<{ ping: Ping }>).services;
			let ms = 0;
			// Asked again when refused: a connection carries one ping at a time, and libp2p's own monitor sends them too.
			await waitUntil(async () => {
				ms = await ping.ping(to.libp2p.peerId);
				return true;
			}, { ...GATE, description: `${from.label} pings ${to.label}` });
			distances.push(`${from.label}-${to.label} ${ms} ms`);
		}
	}
	say(`distance there and back: ${distances.join(', ')}`);
}

// ── Writing ──────────────────────────────────────────────────────────────────

/** `work`'s value, or undefined when it has not settled within `boundMs`. */
async function settledWithin<T>(work: Promise<T>, boundMs: number): Promise<{ value: T } | undefined> {
	let timer: NodeJS.Timeout | undefined;
	const bound = new Promise<undefined>((resolve) => { timer = setTimeout(() => { resolve(undefined); }, boundMs); });
	try {
		return await Promise.race([work.then((value) => ({ value })), bound]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * One insert. One that outlasts the bound counts as failed, and is still waited for: its database
 * runs one statement at a time, so the next insert would only queue behind it.
 */
async function insertMessage(party: Party, id: string): Promise<Insert> {
	const startedAt = performance.now();
	const work = party.db.exec(
		'insert into App.Message (Id, ParticipantId, Content, Timestamp) values (?, ?, ?, ?)',
		[id, party.participantId, `A message of ordinary length, sent by ${party.label} as ${id}.`, new Date().toISOString()],
	).then(() => undefined, (error: unknown) => errorChainText(error) || 'an error without a message');
	const inTime = await settledWithin(work, INSERT_BOUND_MS);
	if (inTime) return { party, id, startedAt, endedAt: performance.now(), failure: inTime.value };
	const late = await settledWithin(work, INSERT_BOUND_MS);
	if (!late) throw new Error(`insert ${id} had not returned after ${seconds(performance.now() - startedAt)}, so nothing after it can be measured`);
	return { party, id, startedAt, endedAt: performance.now(), failure: `TIMED OUT, then ${late.value === undefined ? 'reported saved' : `failed: ${late.value}`}` };
}

/** A small seeded generator (mulberry32), so that a printed seed gives the same waits again. */
function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6D2B79F5) >>> 0;
		let mixed = Math.imul(state ^ (state >>> 15), state | 1);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
	};
}

/** Per party and row, how long to wait before the insert. Drawn up front, so no result changes them. */
function pacedGaps(partyCount: number, seed: number): number[][] {
	const random = seededRandom(seed);
	return Array.from({ length: partyCount }, () => Array.from({ length: ROWS }, () => -Math.log(1 - random()) * PACED_MEAN_GAP_MS));
}

type Save = (party: Party, row: number) => Promise<void>;

async function saveInTurn(parties: readonly Party[], save: Save): Promise<void> {
	for (let row = 0; row < ROWS; row++) {
		for (const party of parties) {
			if (row > 0 || party !== parties[0]) await sleep(SETTLE_MS);
			await save(party, row);
		}
	}
}

async function saveTogether(parties: readonly Party[], save: Save, gaps?: readonly (readonly number[])[]): Promise<void> {
	const writers = await Promise.allSettled(parties.map(async (party, i) => {
		for (let row = 0; row < ROWS; row++) {
			if (gaps) await sleep(gaps[i]![row]!);
			await save(party, row);
		}
	}));
	const stuck = writers.find((writer) => writer.status === 'rejected');
	if (stuck) throw stuck.reason;
}

// ── Reading back ─────────────────────────────────────────────────────────────

/** Every message a party can read. By scan: a lookup by key can miss (`debt-composite-pk-point-lookup-unreliable-untracked`). */
async function messageIds(db: Database): Promise<Set<string>> {
	const ids = new Set<string>();
	for await (const row of db.eval('select Id from App.Message')) ids.add(row.Id as string);
	return ids;
}

/** When a scan by `party` first returned every id, or undefined when none did within the bound. */
async function readableAt({ db, label }: Party, ids: readonly string[], say: Say): Promise<number | undefined> {
	const deadline = performance.now() + CONVERGE_BOUND_MS;
	while (performance.now() < deadline) {
		try {
			const seen = await messageIds(db);
			if (ids.every((id) => seen.has(id))) return performance.now();
		} catch (error) {
			say(`  a scan by ${label} failed: ${errorChainText(error)}`);
		}
		await sleep(POLL_MS);
	}
	return undefined;
}

// ── Reporting ────────────────────────────────────────────────────────────────

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const roundTrips = (ms: number): string => (DELAY_MS === 0 ? '-' : (ms / (2 * DELAY_MS)).toFixed(1));
const timed = (ms: number): string => `${Math.round(ms)} ms (${roundTrips(ms)} round trips)`;

/** Nearest rank, so every figure is one that was seen. */
function percentile(sorted: readonly number[], fraction: number): number {
	return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)]!;
}

function formatTimes(inserts: readonly Insert[]): string {
	if (inserts.length === 0) return 'nothing saved';
	const sorted = inserts.map(({ startedAt, endedAt }) => endedAt - startedAt).sort((a, b) => a - b);
	return `median ${timed(percentile(sorted, 0.5))}, p90 ${timed(percentile(sorted, 0.9))}, worst ${timed(sorted.at(-1)!)}`;
}

/** `1×12 2×3` for twelve ones and three twos. */
function histogram(values: Iterable<number | string>): string {
	const counts = new Map<number | string, number>();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	return [...counts].sort(([a], [b]) => String(a).localeCompare(String(b), undefined, { numeric: true })).map(([value, count]) => `${value}×${count}`).join(' ');
}

/** The strand streams each party opened, by protocol, and the parties it asked for their votes. */
function sayStreams(counts: ReadonlyMap<string, number>, strandId: string, say: Say): void {
	const byOpener = new Map<string, Map<string, number>>();
	const votes: string[] = [];
	for (const [key, count] of [...counts].sort(([a], [b]) => a.localeCompare(b))) {
		const [pair, protocolId] = [key.slice(0, key.indexOf(' ')), key.slice(key.indexOf(' ') + 1)];
		const protocol = shortProtocol(protocolId, strandId);
		const opener = pair.split('>')[0]!;
		const protocols = byOpener.get(opener) ?? new Map<string, number>();
		byOpener.set(opener, protocols);
		protocols.set(protocol, (protocols.get(protocol) ?? 0) + count);
		if (protocol === 'cluster') votes.push(`${pair} ${count}`);
	}
	for (const [opener, protocols] of byOpener) say(`  streams ${opener} opened: ${[...protocols].map(([protocol, count]) => `${protocol} ${count}`).join(', ')}`);
	say(`  /cluster streams, coordinator>voter: ${votes.join(', ') || 'none'}`);
}

/** The strand database declares the `App` schema as `app`, and a collection id keeps that spelling. */
const writesMessages = ({ collections }: TalliedTransaction): boolean => collections.includes('app/Message');

/** The write transactions an insert made. More than one would mean the statement was repeated below us. */
function transactionsOf(insert: Insert, tally: CommitTally): TalliedTransaction[] {
	return tally.transactions(insert.startedAt, insert.endedAt).filter((tx) => tx.node === insert.party.peerId && writesMessages(tx));
}

function sayInsert(insert: Insert, tally: CommitTally, say: Say): void {
	const transactions = transactionsOf(insert, tally);
	const tries = transactions.map(({ attempts, fallbacks }) => `${attempts}${fallbacks > 0 ? ` (${fallbacks} fallbacks)` : ''}`).join(' + ') || 'none';
	say(`  ${insert.id} ${timed(insert.endedAt - insert.startedAt)}, tries ${tries}${insert.failure === undefined ? '' : ', FAILED'}`);
}

/** Commits of the strand that were not one of the measured inserts, such as the membership reconciler's. */
function sayOtherCommits(transactions: readonly TalliedTransaction[], parties: readonly Party[], say: Say): void {
	const labels = new Map(parties.map(({ peerId, label }) => [peerId, label]));
	const others = transactions.filter((tx) => labels.has(tx.node) && !writesMessages(tx));
	say(`  other strand commits: ${histogram(others.map((tx) => `${labels.get(tx.node)} ${tx.collections.join(', ')}`)) || 'none'}`);
}

// ── One arm ──────────────────────────────────────────────────────────────────

interface Strand {
	parties: readonly Party[];
	strandId: string;
	tally: CommitTally;
	streams: StreamTally;
	tag: number;
}

/** Wait for a window in which nobody commits and no store is pushed to a joiner. */
async function awaitQuiet({ parties, strandId, tally, streams }: Strand, say: Say): Promise<void> {
	const nodes = new Set(parties.flatMap(({ peerId, node }) => [peerId, node.getControlNode()!.peerId.toString()]));
	const deadline = performance.now() + QUIET_BOUND_MS;
	for (;;) {
		streams.take();
		const from = performance.now();
		await sleep(QUIET_WINDOW_MS);
		const commits = tally.transactions(from).filter(({ node }) => nodes.has(node)).length;
		const pushes = [...streams.take().keys()].filter((key) => shortProtocol(key.slice(key.indexOf(' ') + 1), strandId) === 'block-transfer').length;
		if (commits === 0 && pushes === 0) return;
		if (performance.now() > deadline) {
			say(`NOT QUIET after ${seconds(QUIET_BOUND_MS)}: ${commits} commits and ${pushes} links with block pushes in the last window`);
			return;
		}
	}
}

/** The machine's load once it is under the mark, or as it is when the wait for that is over. */
async function calmLoad(): Promise<number> {
	const deadline = performance.now() + CALM_WAIT_MS;
	for (;;) {
		const load = await sampleCpuLoad();
		if (load <= MAX_LOAD || performance.now() >= deadline) return load;
	}
}

async function measureArm(arm: Arm, strand: Strand, seed: number, say: Say): Promise<void> {
	const { parties, strandId, tally, streams, tag } = strand;
	await awaitQuiet(strand, say);
	const loadBefore = await calmLoad();
	const link = (): { exchanges: number; bytes: number }[] => parties.map(({ proxy }) => ({ exchanges: proxy.exchanges(), bytes: proxy.bytes() }));

	const inserts: Insert[] = [];
	const save: Save = async (party, row) => {
		const insert = await insertMessage(party, `${arm}-${party.label}${row + 1}-${tag}`);
		inserts.push(insert);
		sayInsert(insert, tally, say);
	};
	streams.take();
	const linkBefore = link();
	const cpuBefore = process.cpuUsage();
	const loadDuring = startCpuLoad();
	const startedAt = performance.now();
	if (arm === 'solo') await saveInTurn(parties, save);
	else await saveTogether(parties, save, arm === 'paced' ? pacedGaps(parties.length, seed) : undefined);
	const lastReturn = performance.now();
	const load = loadDuring();
	const cpu = process.cpuUsage(cpuBefore);
	const linkAfter = link();
	const opened = streams.take();

	const saved = inserts.filter(({ failure }) => failure === undefined);
	const seenAt = await Promise.all(parties.map((party) => readableAt(party, saved.map(({ id }) => id), say)));
	const lastSeen = seenAt.every((at) => at !== undefined) ? Math.max(...seenAt) : undefined;
	const linkConverged = link();
	const loadAfter = await sampleCpuLoad();
	const readable = await Promise.all(parties.map(async ({ label, db }) => ({ label, ids: await messageIds(db) })));
	const readersOf = (id: string): string[] => readable.filter(({ ids }) => ids.has(id)).map(({ label }) => label);

	const transactions = tally.transactions(startedAt);
	const savedTransactions = saved.flatMap((insert) => transactionsOf(insert, tally));
	const tries = savedTransactions.map(({ attempts }) => attempts);
	const cohorts = savedTransactions.flatMap(({ calls }) => calls.filter(({ method }) => method.startsWith('commit')).flatMap(({ cohort }) => cohort ?? []));
	const busy = Math.max(loadBefore, loadAfter) > MAX_LOAD ? ' BUSY, DISCARD TIMES' : '';
	say(`RESULT ${arm}: ${inserts.length - saved.length} of ${inserts.length} failed | ${formatTimes(saved)}`
		+ ` | tries per saved insert ${(tries.reduce((sum, n) => sum + n, 0) / Math.max(1, saved.length)).toFixed(2)} (${histogram(tries)})`
		+ ` | readable everywhere ${lastSeen === undefined ? `NOT within ${seconds(CONVERGE_BOUND_MS)}` : `${seconds(lastSeen - lastReturn)} after the last return, ${seconds(lastSeen - startedAt)} after the start`}`
		+ ` | group ${histogram(cohorts)} | load ${loadBefore}%/${loadAfter}% (${load}%)${busy}`
		+ ` | process ${Math.round((cpu.user + cpu.system) / 1000)} ms, ${Math.round((cpu.user + cpu.system) / 10 / (lastReturn - startedAt))}% of a core`);
	for (const { id, failure, startedAt: from, endedAt } of inserts.filter((insert) => insert.failure !== undefined)) {
		say(`  FAILED ${id} after ${timed(endedAt - from)}, readable by ${readersOf(id).join(',') || 'nobody'}: ${failure}`);
	}
	for (const { id } of saved) {
		const missing = parties.filter(({ label }) => !readersOf(id).includes(label)).map(({ label }) => label);
		if (missing.length > 0) say(`  LOST ${id}: reported saved, not readable by ${missing.join(',')}`);
	}
	parties.forEach(({ label }, i) => {
		const [before, after, converged] = [linkBefore[i]!, linkAfter[i]!, linkConverged[i]!];
		say(`  link ${label}: ${after.exchanges - before.exchanges} exchanges, ${((after.bytes - before.bytes) / 1000).toFixed(0)} KB while writing; ${converged.exchanges - after.exchanges}, ${((converged.bytes - after.bytes) / 1000).toFixed(0)} KB more until readable everywhere`);
	});
	sayStreams(opened, strandId, say);
	sayOtherCommits(transactions, parties, say);
	const untallied = saved.filter((insert) => transactionsOf(insert, tally).length === 0);
	if (untallied.length > 0) throw new Error(`the commit tally has no transaction for ${untallied.map(({ id }) => id).join(', ')}`);
}

// ── One run ──────────────────────────────────────────────────────────────────

async function measureRun(partyCount: number, label: string, seed: number): Promise<void> {
	const say: Say = (message) => { console.log(`[WRITERS ${label}] ${message}`); };
	const tag = Date.now();
	say(`${partyCount} parties, ${DELAY_MS} ms one way between any two, ${ROWS} rows each per arm, seed ${seed}`);
	const rig: Rig = { proxies: [], nodes: [], tally: tallyCommits() };
	try {
		const { parties, strandId } = await bringUp(rig, partyCount, tag, say);
		expectOwnLinksOnly(parties, 'at setup');
		await sayDistances(parties, say);
		const labels = new Map(parties.map((party) => [party.peerId, party.label]));
		rig.streams = countOutboundStreams(parties.map((party) => [party.label, party.libp2p]), { remote: (peerId) => labels.get(peerId) ?? 'other' });
		for (const arm of SELECTED_ARMS) await measureArm(arm, { parties, strandId, tally: rig.tally, streams: rig.streams, tag }, seed, say);
		// After everything is printed: a run that went around a proxy is void, and its figures are the only trace of where.
		expectOwnLinksOnly(parties, 'at the end');
	} finally {
		await tearDown(rig);
	}
}

describe.runIf(MEASURE)('strand inserts by one and by all of N parties (opt-in: STRAND_WRITERS_MEASURE=1)', () => {
	for (const partyCount of PARTY_COUNTS) {
		for (let run = 1; run <= RUNS; run++) {
			const label = `N=${partyCount}${RUNS === 1 ? '' : `/run${run}`}`;
			it(label, () => measureRun(partyCount, label, SEED + run - 1), RUN_TIMEOUT_MS);
		}
	}
});
