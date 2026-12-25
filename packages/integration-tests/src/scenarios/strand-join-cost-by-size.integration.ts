/**
 * Strand JOIN COST by strand size MEASUREMENT — opt-in, and never part of `yarn test`.
 *
 * It answers one question: how do the time, the bytes and the storage a new member spends on
 * joining a closed strand grow with the number of members the strand already has, for a joiner that
 * stores the strand's blocks and for one that does not (`roles: { strandCohortMember: false }`)?
 *
 * ── The topology ──
 *
 * Founder A is one `server` node on a loopback WebSocket listener. It founds a CLOSED strand on the
 * reference chat schema (`schemas/chat-simple.qsql`) and fills it by ordinary writes on its own
 * database: for each synthetic member an invitation, its redemption, the member's machine binding,
 * one `App.Participant` row and `JOIN_COST_MESSAGES` `App.Message` rows, one commit each. Joiner B
 * is another party on one `device` node. It forms against an invitation bound to the strand and
 * launches the strand, as an app does. No relay: the report this was written to check was direct.
 *
 * B listens nowhere, so B dialed every connection between the two, which is what lets
 * `harness/ws-byte-counter.ts` see all of B's strand traffic by the port of A's strand node.
 *
 * ── The arms ──
 *
 * One arm is one member count, one kind of joiner and one kind of storage. Each has its own
 * founder, fill, joiner and temporary directory, so no arm inherits anything from another.
 *
 * ── What is reported ──
 *
 * One line per checkpoint, relative to the `formStrand` call: `formed` (`formStrand` returned),
 * `writable` (`addStrand` resolved), `first-read` (one `App.Participant` row), `full-read` (every
 * `App.Message` row, its count checked), `first-write` (one insert by B committed) and `later`
 * (`JOIN_COST_LATER_S` after the first write). First and full read are apart because a full scan is
 * the app's own choice and grows with the data whatever the joiner is.
 *
 * Under each line, the streams and bytes per protocol since the checkpoint before it, by the node
 * that opened the stream: `A block-transfer` is what the founder pushed, `B sync` and `B repo` are
 * B's block reads, `B cluster` its commits. `received` is always B's side.
 *
 * Each arm ends with one `RESULT` line. `cpu` is the process CPU time from `formStrand` to the
 * first write: founder and joiner together, but not other programs. `load` is the whole machine's
 * CPU use just before `formStrand` and just after the first write; an arm above
 * `JOIN_COST_MAX_LOAD` in either is marked `BUSY, DISCARD TIMES`. Counts and bytes stay valid then.
 *
 * ── Limits ──
 *
 * - One founder signs everything, so a commit proof is smaller than in a strand with four storing
 *   machines, and only one machine offers the joiner its store.
 * - Founder and joiner share one process and one event loop, over loopback.
 * - The members are rows. None of them runs a machine.
 *
 * ── Running it ──
 *
 *   JOIN_COST_MEASURE=1 JOIN_COST_MEMBERS=10,100 JOIN_COST_STORAGE=memory \
 *     yarn workspace @serfab/integration-tests exec vitest run strand-join-cost-by-size
 *
 * `JOIN_COST_MEMBERS` (default `10,100,300`), `JOIN_COST_JOINERS` (`storing,client`) and
 * `JOIN_COST_STORAGE` (`memory,file`) select the arms. `JOIN_COST_RUNS` repeats each arm,
 * `JOIN_COST_MESSAGES` sets messages per member (default 1), `JOIN_COST_LATER_S` the last wait
 * (default 120) and `JOIN_COST_MAX_LOAD` the busy mark (default 35, in percent).
 *
 * `JOIN_COST_BREAKDOWN=1` adds what the bytes are: before the join, the founder's store by
 * collection, and under each checkpoint, the joiner's block reads by collection and by the
 * cadre-core code that asked. It encodes every block read again, so take no time from such a run.
 * `DEBUG=sereus:cadre:peer-join-backfill` logs each push's blocks and bytes.
 *
 * Nothing here asserts a count or a duration. An arm fails only when what it measured was not a
 * join: nothing was received, a connection was not B's, a client stored a block, a storing joiner
 * stored none, or the full read came back short.
 *
 * MEASURED_ON 2026-12-24 (`debt-cost-of-joining-a-large-strand-unmeasured`; sereus `ff548de9` plus
 * this file). `@optimystic/*` linked at `2d75fd2d`: past `v1.36.0`, and with `410f0a6a`, which
 * stops the file store trying one file name per revision, so the file rows do NOT describe the
 * published 1.36.0. Quereus linked and rebuilt by its own ticket runner between runs, from working
 * trees between `8b096084f` and `433af2e6d`. Node 24.2.0, Windows 10, Xeon E3-1505M v6 (8 threads),
 * 32 GB. One message per member. MB is 10^6 bytes. "Later" is 1 to 30 s after the first write
 * (`JOIN_COST_LATER_S`); every row has a run of 30 s except the 100-member storing file row with one run,
 * which waited 10 s.
 *
 *                          B received, MB                           B sent    machine load,
 *   members joiner  store  writable   first write  later      by then    before and after   runs
 *   10      storing memory 0.40-0.51  0.44-0.55    0.45-0.58  0.07-0.18  15-92%             13
 *   10      client  memory 0.55       0.80         0.85-0.90  0.08-0.09  43-100%            9
 *   10      storing file   0.62-0.70  0.66-0.73    0.80-0.86  0.09-0.11  37-78%             4
 *     reads sent to A      0.83-0.96  1.21-1.40    1.65-1.87  0.16-0.18  29-90%             4
 *   10      client  file   0.55       0.80         0.85-0.90  0.08-0.09  25-97%             4
 *   100     storing memory 1.43-1.57  1.52-1.69    1.54-1.73  0.11-0.46  40-100%            8
 *   100     client  memory 1.08-1.09  1.43-1.45    1.47-1.52  0.24-0.26  34-100%            9
 *   100     storing file   2.34       2.40         2.75       0.13       50-68%             1
 *     reads sent to A      1.69-1.82  2.14-2.28    3.44-4.42  0.36-0.41  13-100%            8
 *   100     client  file   1.09       1.44-1.45    1.51-1.52  0.25-0.26  40-100%            3
 *   300     storing memory 4.00-4.13  4.10-4.18    4.20-4.21  0.20-1.00  39-100%            2
 *   300     client  memory 2.47       3.21         3.31-3.36  1.17-1.25  24-94%             3
 *   300     storing file   6.09       7.23         7.50       0.24       54-56%             1
 *   300     client  file   2.47       3.21         3.36       1.26       65-99%             1
 *
 * "Reads sent to A" are runs in which the storing joiner declined to read its own store and read from
 * the founder over `repo`, as a client does; they show `B repo` lines. The cause is upstream
 * (`report-first-size-guess-sends-a-machines-reads-elsewhere`): on connecting, a node keeps its first
 * estimate of the network's size as the largest it has seen, although that estimate's confidence is
 * 0.06 to 0.13. It was between 2 and 60 for these two machines. When a later one is less than half of it, the
 * node's own replica is passed over. The joiner did this in 12 of the 17 file runs at 10 and 100
 * members and in no memory run whose streams were logged. The founder can do it too, and then reads
 * from the joiner: one 10-member memory run was logged doing so, and it sent 0.17 MB where the other
 * three logged that way sent 0.07-0.08.
 *
 * TIMES ARE MISSING for every arm but one. Other repositories' runners held the machine above the
 * 35% mark in the others. The two quiet runs without debug logging, 10 members, storing, memory:
 * formed 159 and 190 ms, writable 872 and 915 ms, first write 1099 and 1063 ms, process CPU 1188 and
 * 1172 ms.
 *
 * Founder's store:  45 blocks at 10 members, 86 at 100, 176-180 at 300, highest revision 11, 101 and
 * 301. A push carried 0.20, 0.95 and 2.61 MB of them, so blocks get larger as well as more numerous.
 * The push's limit is 10,000 blocks. On disk before the join and 30 s after it: 2.4 and 0.7 MB, 29 and
 * 4.6 MB, 36 and 13.5 MB. The storing joiner's own: 0.5, 2.0 and 5.6 MB.
 *
 * Why it grows (`JOIN_COST_BREAKDOWN=1`):
 * - Change history. Log blocks (type `LGD`) of the four membership tables, their two unique indexes and
 *   the two app tables were 0.67 of the founder's 0.95 MB at 100 members and 2.00 of 2.61 MB at 300.
 *   Optimystic writes no log checkpoint, so a storing joiner is pushed all of it and a client reads all
 *   of a collection's log when it first opens it: at 300, `select ... from App.Participant limit 1` read
 *   160 KB, all of it log.
 * - What a client sends. Each block request to a collection already open lists the commits the reader
 *   knows of. Up to writable the requests were 106 KB at 100 members (91 calls) and 759 KB at 300 (148).
 *   With `JOIN_COST_MESSAGES=10` at 100 members, reading the 1,000 messages sent 1.17 MB to receive 1.07.
 * - A fixed cost for a client: the schema catalog, 48 KB a time, fetched again by each of the join's
 *   transactions. It is why the client was no cheaper at 10 members.
 * - The storing joiner's overlap. The push carries each block once, and the joiner's own first-sync
 *   probe fetches blocks while it is on its way. Pushed and fetched, in memory: 1.17 and 0.30-0.42 MB at
 *   100, 3.05 and 1.08 MB at 300. On files the push is slower and the probe fetches nearly everything
 *   as well: 1.17 and 1.50 MB at 100, 3.68 and 3.70 MB at 300 (runs that read their own store).
 * - Reads sent to A. Such a joiner fetches the schema catalog again for each transaction, as a client
 *   does, and its revocation enforcer reads over the network what it already stores: 17 refreshes while
 *   the push arrived cost 0.38 MB at 100 members, all of it blocks already read at the same revision.
 * - App data. Ten messages per member and not one, at 100 members in memory: storing 2.75 MB at later
 *   (from 1.6), client 1.09 at writable (unchanged) and 2.37 at later (from 1.5), once it read them.
 */

import { describe, it } from 'vitest';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { generatePrivateKey, getPublicKey } from '@optimystic/quereus-plugin-crypto';
import { fileNodeStorage } from '@optimystic/db-p2p-storage-fs';
import { jsonEncodedBytes } from '@optimystic/db-core';
import type { IRawStorage } from '@optimystic/db-p2p';
import type { Libp2p } from 'libp2p';
import type { Database } from '@quereus/quereus';
import {
	CadreNode,
	consumeInvite,
	generateStrandMemberKey,
	issueInvite,
	registerMemberPeer,
	strandMemberKeyPair,
} from '@serfab/cadre-core';
import type { Ed25519KeyPair, StrandInstance, StrandRow } from '@serfab/cadre-core';
import {
	awaitPartyKey,
	captureRawStorage,
	controlNodeConfig,
	countDialedWsBytes,
	countOutboundStreams,
	createSignedSAppConfig,
	errorChainText,
	makeOwnOwner,
	publishBoundInvitation,
	randomPeerId,
	readBlockIndex,
	readDurableBlockIds,
	sampleCpuLoad,
	sleep,
	tallyBlockReads,
	type BlockReads,
	type BlockReadTally,
	type RawStorageCapture,
	type StreamTally,
	type WsByteCounter,
} from '../harness/index.js';
import { loadChatSimpleSchema } from '../fixtures/index.js';

const MEASURE = process.env.JOIN_COST_MEASURE === '1';

type Joiner = 'storing' | 'client';
type StorageKind = 'memory' | 'file';
const JOINERS: readonly Joiner[] = ['storing', 'client'];
const STORAGE_KINDS: readonly StorageKind[] = ['memory', 'file'];

/** The variable's value, read only under `MEASURE` so a stray one cannot fail the skipped run. */
function env(name: string): string | undefined {
	const raw = process.env[name]?.trim();
	return MEASURE && raw ? raw : undefined;
}

function integer(name: string, raw: string, min: number): number {
	const value = Number(raw);
	if (!Number.isInteger(value) || value < min) {
		throw new Error(`${name} must be an integer >= ${min}, not ${JSON.stringify(raw)}`);
	}
	return value;
}

function integerEnv(name: string, min: number, fallback: number): number {
	const raw = env(name);
	return raw === undefined ? fallback : integer(name, raw, min);
}

function listEnv<T extends string>(name: string, known: readonly T[]): readonly T[] {
	const raw = env(name);
	if (raw === undefined) return known;
	return raw.split(',').map((entry) => {
		const found = known.find((name) => name === entry.trim());
		if (found === undefined) throw new Error(`${name} names no such arm: ${JSON.stringify(entry)} (have: ${known.join(', ')})`);
		return found;
	});
}

const MEMBER_COUNTS = (env('JOIN_COST_MEMBERS') ?? '10,100,300').split(',').map((entry) => integer('JOIN_COST_MEMBERS', entry, 1));
const SELECTED_JOINERS = listEnv('JOIN_COST_JOINERS', JOINERS);
const SELECTED_STORAGE = listEnv('JOIN_COST_STORAGE', STORAGE_KINDS);
const RUNS = integerEnv('JOIN_COST_RUNS', 1, 1);
const MESSAGES = integerEnv('JOIN_COST_MESSAGES', 1, 1);
const LATER_MS = integerEnv('JOIN_COST_LATER_S', 0, 120) * 1000;
const BREAKDOWN = env('JOIN_COST_BREAKDOWN') === '1';
const MAX_LOAD = integerEnv('JOIN_COST_MAX_LOAD', 0, 35);

/** Well above any join seen, so that a slow one is reported and not cut off. */
const WRITABLE_WAIT_MS = 900_000;
/** Per arm: a fill of several minutes on file storage, the join and the last wait. */
const ARM_TIMEOUT_MS = 2 * WRITABLE_WAIT_MS + LATER_MS;
const FILL_PROGRESS_EVERY = 25;
const LATER_PROGRESS_MS = 30_000;
/** Lines printed per breakdown, largest first; the rest are summed into one. */
const BREAKDOWN_LINES = 14;

type Say = (message: string) => void;

const mb = (bytes: number): string => `${(bytes / 1_000_000).toFixed(2)}MB`;

// ── Fill ─────────────────────────────────────────────────────────────────────

function newMemberKeyPair(): Ed25519KeyPair {
	const privateKeyB64 = generatePrivateKey('ed25519', 'base64url') as string;
	return { privateKeyB64, publicKeyB64: getPublicKey(privateKeyB64, 'ed25519', 'base64url', 'base64url') as string };
}

async function insertParticipant(db: Database, id: string): Promise<void> {
	await db.exec('insert into App.Participant (Id, Name) values (?, ?)', [id, id]);
}

async function insertMessage(db: Database, participantId: string, n: number): Promise<void> {
	await db.exec('insert into App.Message (Id, ParticipantId, Content, Timestamp) values (?, ?, ?, ?)',
		[crypto.randomUUID(), participantId, `message ${n} from ${participantId}`, new Date().toISOString()]);
}

/** One member's rows, one commit each: what the strand gains when a real person joins and speaks. */
async function addSyntheticMember(db: Database, managerKeyPair: Ed25519KeyPair, n: number): Promise<void> {
	const member = newMemberKeyPair();
	const invite = await issueInvite(db, { managerKeyPair });
	await consumeInvite(db, { ...invite, memberKey: member.publicKeyB64 });
	await registerMemberPeer(db, { memberKeyPair: member, peerId: await randomPeerId() });
	const participantId = `member-${n}`;
	await insertParticipant(db, participantId);
	for (let i = 1; i <= MESSAGES; i++) await insertMessage(db, participantId, i);
}

/** A refused write ends the arm: a silent retry would change the revision counts being measured. */
async function fillStrand(db: Database, managerKeyPair: Ed25519KeyPair, members: number, say: Say): Promise<number> {
	const started = Date.now();
	for (let n = 1; n <= members; n++) {
		try {
			await addSyntheticMember(db, managerKeyPair, n);
		} catch (error) {
			throw new Error(`the fill was refused at member ${n} of ${members}: ${errorChainText(error)}`, { cause: error });
		}
		if (n % FILL_PROGRESS_EVERY === 0) say(`filled ${n}/${members} members in ${Date.now() - started} ms`);
	}
	return Date.now() - started;
}

// ── Breakdown ────────────────────────────────────────────────────────────────

/** Largest first by `bytes`, the tail as one line. */
function sayLargest(say: Say, entries: readonly { bytes: number; text: string }[]): void {
	const sorted = [...entries].sort((a, b) => b.bytes - a.bytes);
	for (const { bytes, text } of sorted.slice(0, BREAKDOWN_LINES)) say(`      ${bytes} bytes: ${text}`);
	const rest = sorted.slice(BREAKDOWN_LINES);
	if (rest.length > 0) say(`      ${rest.reduce((sum, { bytes }) => sum + bytes, 0)} bytes: ${rest.length} more`);
}

/** The latest content of every block a store holds, by collection and block type: what a push of it carries. */
async function sayStoreComposition(blocks: IRawStorage, say: Say): Promise<void> {
	const groups = new Map<string, { count: number; bytes: number }>();
	for (const [blockId, { actionId }] of await readBlockIndex(blocks)) {
		const block = await blocks.getMaterializedBlock(blockId, actionId);
		const key = block ? `${block.header.collectionId} ${block.header.type}` : 'not materialized';
		const group = groups.get(key) ?? { count: 0, bytes: 0 };
		groups.set(key, { count: group.count + 1, bytes: group.bytes + (block ? jsonEncodedBytes(block) : 0) });
	}
	say('    founder store by collection and block type:');
	sayLargest(say, [...groups].map(([key, { count, bytes }]) => ({ bytes, text: `${key}, ${count} blocks` })));
}

function sayReads(reads: ReadonlyMap<string, BlockReads>, say: Say): void {
	const all = [...reads.values()];
	const total = (field: keyof BlockReads): number => all.reduce((sum, entry) => sum + entry[field], 0);
	say(`    joiner block reads: ${total('calls')} calls asking ${total('askedBytes')} bytes, ${total('blocks')} blocks, ${total('bytes')} bytes, ${total('repeatBytes')} of them read before at the same revision`);
	sayLargest(say, [...reads].map(([key, { calls, askedBytes, blocks, bytes, repeatBytes }]) => ({
		bytes, text: `${key.replace('\t', ' by ')}, ${calls} calls asking ${askedBytes}, ${blocks} blocks, ${repeatBytes} repeated`,
	})));
}

// ── Storage readings ─────────────────────────────────────────────────────────

interface StoreReading { blocks: number; durable: number; maxRev: number; files: number; diskBytes: number }

async function diskUse(dir: string): Promise<{ files: number; diskBytes: number }> {
	let files = 0;
	let diskBytes = 0;
	for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
		if (!entry.isFile()) continue;
		// The store deletes files while this walks, so one that is gone counts as absent.
		const size = await stat(join(entry.parentPath, entry.name)).then((s) => s.size, () => undefined);
		if (size === undefined) continue;
		files++;
		diskBytes += size;
	}
	return { files, diskBytes };
}

function formatStore(label: string, reading: StoreReading): string {
	const disk = reading.files > 0 ? `, ${reading.files} files ${mb(reading.diskBytes)}` : '';
	return `${label} store: ${reading.blocks} blocks (${reading.durable} with any state), highest rev ${reading.maxRev}${disk}`;
}

/** One node's storage: what its config opens, and how to read what is in its strand scope. */
class NodeStore {
	readonly capture: RawStorageCapture;
	readonly #dirFor: ((scope: string) => string) | undefined;

	constructor(home: string | undefined, who: string) {
		// A control scope's name is not a legal Windows directory name as it stands.
		const dirFor = home === undefined ? undefined : (scope: string) => join(home, who, encodeURIComponent(scope));
		this.#dirFor = dirFor;
		this.capture = captureRawStorage(dirFor && ((scope) => fileNodeStorage(dirFor(scope))));
	}

	async read(strandId: string): Promise<StoreReading> {
		const blocks = this.capture.forStrand(strandId);
		const index = await readBlockIndex(blocks);
		return {
			blocks: index.size,
			durable: (await readDurableBlockIds(blocks)).length,
			maxRev: Math.max(0, ...[...index.values()].map(({ rev }) => rev)),
			...(this.#dirFor ? await diskUse(this.#dirFor(strandId)) : { files: 0, diskBytes: 0 }),
		};
	}
}

// ── Traffic ──────────────────────────────────────────────────────────────────

/** B's side of one protocol's traffic in one window, for streams opened by `opener`. */
interface ProtocolTraffic { opener: 'A' | 'B'; protocol: string; streams: number; received: number; sent: number }

/** The network's own prefix off, so `/optimystic/strand-<id>/db-p2p/block-transfer/1.0.0` reads `block-transfer`. */
function shortProtocol(protocol: string, strandId: string): string {
	return protocol.split('/').filter((part) => part !== '' && !part.includes(strandId) && !/^\d+\.\d+\.\d+$/.test(part)).join('/')
		.replace(/^optimystic\/(db-p2p\/)?/, '');
}

/** Everything the two strand nodes exchange, read as windows between checkpoints. */
class StrandTraffic {
	readonly #tallies = new Map<'A' | 'B', StreamTally>();
	#joinerPeerId = '';

	constructor(
		private readonly ws: WsByteCounter,
		private readonly port: number,
		private readonly strandId: string,
		private readonly blockReads: BlockReadTally | undefined,
	) {}

	watch(who: 'A' | 'B', node: Libp2p): void {
		if (who === 'B') this.#joinerPeerId = node.peerId.toString();
		// Upkeep is counted too, so that what the socket carried can be accounted for in full.
		if (!this.#tallies.has(who)) this.#tallies.set(who, countOutboundStreams([[who, node]], { ignore: () => false }));
	}

	total(): { received: number; sent: number } {
		const { received, sent } = this.ws.read(this.port);
		return { received, sent };
	}

	take(): ProtocolTraffic[] {
		return [...this.#tallies].flatMap(([opener, tally]) => {
			const streams = tally.take();
			const bytes = tally.takeBytes();
			return [...new Set([...streams.keys(), ...bytes.keys()])].map((key) => {
				const moved = bytes.get(key) ?? { sent: 0, received: 0 };
				return {
					opener,
					protocol: shortProtocol(key.slice(key.indexOf(' ') + 1), this.strandId),
					streams: streams.get(key) ?? 0,
					// What A sends on a stream it opened, B receives.
					received: opener === 'B' ? moved.received : moved.sent,
					sent: opener === 'B' ? moved.sent : moved.received,
				};
			});
		}).sort((a, b) => b.received - a.received);
	}

	/** B's block reads in the window; undefined unless `JOIN_COST_BREAKDOWN` is on. */
	takeReads(): ReadonlyMap<string, BlockReads> | undefined {
		return this.blockReads?.take(this.#joinerPeerId);
	}

	stop(): void {
		for (const tally of this.#tallies.values()) tally.stop();
	}
}

/** Watch B's strand node from the moment its launch creates it, which is before `addStrand` returns. */
function watchJoinerOnLaunch(B: CadreNode, strandId: string, traffic: StrandTraffic): () => void {
	const timer = setInterval(() => {
		const node = B.getStrands().get(strandId)?.libp2pNode;
		if (!node) return;
		clearInterval(timer);
		traffic.watch('B', node);
	}, 5);
	return () => { clearInterval(timer); };
}

// ── Checkpoints ──────────────────────────────────────────────────────────────

interface Checkpoint { name: string; ms: number; received: number; sent: number }

/** Prints a line per checkpoint with the traffic since the one before, and keeps the totals. */
class JoinClock {
	readonly checkpoints: Checkpoint[] = [];
	readonly #start = performance.now();
	readonly #startCpu = process.cpuUsage();

	constructor(private readonly traffic: StrandTraffic, private readonly say: Say) {}

	mark(name: string): Checkpoint {
		const { received, sent } = this.traffic.total();
		const checkpoint = { name, ms: Math.round(performance.now() - this.#start), received, sent };
		const previous = this.checkpoints.at(-1) ?? { received: 0, sent: 0 };
		this.checkpoints.push(checkpoint);
		const window = this.traffic.take();
		this.say(`${name} at ${checkpoint.ms} ms: received ${mb(received)}, sent ${mb(sent)}`);
		for (const { opener, protocol, streams, received: rx, sent: tx } of window) {
			this.say(`    ${opener} ${protocol}: ${streams} streams, received ${rx}, sent ${tx}`);
		}
		const attributed = window.reduce((sum, entry) => sum + entry.received, 0);
		this.say(`    not in any counted stream: received ${received - previous.received - attributed}`);
		const reads = this.traffic.takeReads();
		if (reads) sayReads(reads, this.say);
		return checkpoint;
	}

	cpuMs(): number {
		const { user, system } = process.cpuUsage(this.#startCpu);
		return Math.round((user + system) / 1000);
	}
}

// ── One arm ──────────────────────────────────────────────────────────────────

interface Arm { members: number; joiner: Joiner; storage: StorageKind }

/** db-p2p attaches this to the node; it is not on libp2p's own type. */
type StrandNode = Libp2p & { servesBlocks?: boolean };

function databaseOf(instance: StrandInstance): Database {
	if (!instance.database) throw new Error(`the strand has no published database (status '${instance.status}')`);
	return instance.database.getDatabase();
}

/** The port of A's strand listener, which selects the strand's sockets out of all that B dials. */
function strandPort(founder: Libp2p, control: Libp2p): number {
	const portsOf = (node: Libp2p): Set<number> => new Set(node.getMultiaddrs()
		.map((addr) => /\/tcp\/(\d+)\//.exec(addr.toString())?.[1]).filter((port) => port !== undefined).map(Number));
	const ports = [...portsOf(founder)];
	if (ports.length !== 1) throw new Error(`A's strand node listens on ${ports.length} ports, so its traffic cannot be told apart by one`);
	if (portsOf(control).has(ports[0]!)) throw new Error("A's strand and control nodes share a port, so their traffic cannot be told apart");
	return ports[0]!;
}

function requireOnlyDialedByJoiner(joiner: Libp2p, founder: Libp2p): void {
	const inbound = joiner.getConnections(founder.peerId).filter(({ direction }) => direction !== 'outbound');
	if (inbound.length > 0) throw new Error(`A opened ${inbound.length} connection(s) to B, whose bytes were not counted`);
}

function requireJoinerKind(arm: Arm, node: StrandNode, store: StoreReading): void {
	if (arm.joiner === 'client') {
		if (node.servesBlocks !== false) throw new Error('the client arm\'s strand node is not a client');
		if (store.durable > 0) throw new Error(`the client stored ${store.durable} block(s)`);
	} else if (store.blocks === 0) {
		throw new Error('the storing joiner holds no block');
	}
}

async function countRows(db: Database, sql: string): Promise<number> {
	let rows = 0;
	for await (const _row of db.eval(sql)) rows++;
	return rows;
}

async function waitForLater(say: Say): Promise<void> {
	for (let waited = 0; waited < LATER_MS;) {
		const step = Math.min(LATER_PROGRESS_MS, LATER_MS - waited);
		await sleep(step);
		waited += step;
		say(`waited ${waited / 1000} of ${LATER_MS / 1000} s for the later reading`);
	}
}

async function measureArm(arm: Arm, label: string): Promise<void> {
	const say: Say = (message) => { console.log(`[JOIN-COST ${label}] ${message}`); };
	const tag = Date.now();
	const strandId = `strand-join-cost-${tag}`;
	const sApp = createSignedSAppConfig(await loadChatSimpleSchema(), '1.0.0');
	const home = arm.storage === 'file' ? await mkdtemp(join(tmpdir(), 'sereus-join-cost-')) : undefined;
	const aStore = new NodeStore(home, 'a');
	const bStore = new NodeStore(home, 'b');

	const ws = countDialedWsBytes();
	let traffic: StrandTraffic | undefined;
	let blockReads: BlockReadTally | undefined;
	let stopWatching: (() => void) | undefined;
	let A: CadreNode | undefined;
	let B: CadreNode | undefined;
	try {
		A = new CadreNode(controlNodeConfig({
			partyId: `join-cost-a-${tag}`, privateKey: await generateKeyPair('Ed25519'), nodeClass: 'server',
			enableRelay: false, storageProvider: aStore.capture.open,
		}));
		await A.start();
		await makeOwnOwner(A);
		const founded = await A.foundStrand({ strandId, type: 'c', memberPrivateKey: await generateStrandMemberKey(), sAppConfig: sApp });
		const aStrandNode = founded.instance.libp2pNode!;
		const managerKeyPair = strandMemberKeyPair(await awaitPartyKey(A, strandId, 'A'));
		const fillMs = await fillStrand(databaseOf(founded.instance), managerKeyPair, arm.members, say);

		B = new CadreNode(controlNodeConfig({
			partyId: `join-cost-b-${tag}`, privateKey: await generateKeyPair('Ed25519'), nodeClass: 'device',
			enableRelay: false, listenAddrs: [], storageProvider: bStore.capture.open,
			strandFirstSync: { timeoutMs: WRITABLE_WAIT_MS },
			...(arm.joiner === 'client' ? { roles: { strandCohortMember: false } } : {}),
		}));
		await B.start();
		await makeOwnOwner(B);
		const invitation = await publishBoundInvitation(A, strandId, 'sapp-join-cost');

		const founderBefore = await aStore.read(strandId);
		say(`${formatStore('founder', founderBefore)}; filled in ${fillMs} ms`);
		if (BREAKDOWN) {
			await sayStoreComposition(aStore.capture.forStrand(strandId), say);
			blockReads = tallyBlockReads();
		}
		traffic = new StrandTraffic(ws, strandPort(aStrandNode, A.getControlNode()!), strandId, blockReads);
		traffic.watch('A', aStrandNode);
		stopWatching = watchJoinerOnLaunch(B, strandId, traffic);
		const loadBefore = await sampleCpuLoad();

		const clock = new JoinClock(traffic, say);
		const formed = await B.formStrand(B.decodeInvitation(A.encodeInvitation(invitation)), {
			partyId: `join-cost-b-${tag}`, purpose: 'strand join cost measurement',
		});
		clock.mark('formed');
		const strandRow: StrandRow = {
			Id: strandId, MemberPrivateKey: formed.memberPrivateKey ?? null, Type: 'c', FounderOwnerKey: null, FounderPeerId: null,
		};
		const instance = await B.addStrand({ strandRow, sAppConfig: sApp });
		const bStrandNode = instance.libp2pNode! as StrandNode;
		if (clock.mark('writable').received === 0) throw new Error('B became writable with nothing received on the counted port');
		requireOnlyDialedByJoiner(bStrandNode, aStrandNode);

		const bDb = databaseOf(instance);
		await countRows(bDb, 'select Id from App.Participant limit 1');
		clock.mark('first-read');
		const messages = await countRows(bDb, 'select Id, ParticipantId, Content, Timestamp from App.Message');
		clock.mark('full-read');
		if (messages !== arm.members * MESSAGES) throw new Error(`the full read returned ${messages} of ${arm.members * MESSAGES} messages`);
		await insertParticipant(bDb, 'joiner');
		clock.mark('first-write');
		const cpuMs = clock.cpuMs();
		const loadAfter = await sampleCpuLoad();
		say(formatStore('joiner', await bStore.read(strandId)));

		await waitForLater(say);
		clock.mark('later');
		requireOnlyDialedByJoiner(bStrandNode, aStrandNode);
		const [founderLater, joinerLater] = [await aStore.read(strandId), await bStore.read(strandId)];
		say(formatStore('founder', founderLater));
		say(formatStore('joiner', joinerLater));
		requireJoinerKind(arm, bStrandNode, joinerLater);

		const busy = Math.max(loadBefore, loadAfter) > MAX_LOAD ? ' BUSY, DISCARD TIMES' : '';
		const steps = clock.checkpoints.map(({ name, ms, received, sent }) => `${name} ${ms}ms rx=${mb(received)} tx=${mb(sent)}`);
		say(`RESULT members=${arm.members} joiner=${arm.joiner} storage=${arm.storage} messages=${MESSAGES}`
			+ ` | load ${loadBefore}%/${loadAfter}%${busy} | cpu ${cpuMs}ms | fill ${fillMs}ms | ${steps.join(' | ')}`
			+ ` | ${formatStore('founder before', founderBefore)} | ${formatStore('founder later', founderLater)} | ${formatStore('joiner later', joinerLater)}`);
	} finally {
		stopWatching?.();
		traffic?.stop();
		blockReads?.restore();
		await Promise.allSettled([B?.stop(), A?.stop()]);
		ws.restore();
		if (home !== undefined) {
			// Windows can hold a file for a moment after the store closes it.
			await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
				.catch((error: unknown) => { say(`could not delete ${home}: ${errorChainText(error)}`); });
		}
	}
}

describe.runIf(MEASURE)('strand join cost by strand size (opt-in: JOIN_COST_MEASURE=1)', () => {
	const arms: Arm[] = MEMBER_COUNTS.flatMap((members) =>
		SELECTED_STORAGE.flatMap((storage) => SELECTED_JOINERS.map((joiner) => ({ members, joiner, storage }))));
	for (const arm of arms) {
		for (let run = 1; run <= RUNS; run++) {
			const label = `${arm.members}/${arm.joiner}/${arm.storage}${RUNS === 1 ? '' : `/run${run}`}`;
			it(label, () => measureArm(arm, label), ARM_TIMEOUT_MS);
		}
	}
});
