/**
 * A node that knows an invitation-only strand's id and one machine's address is refused, on
 * real nodes — and the same node is welcomed by an open strand.
 *
 * The reproduction of [gotchoices/sereus#69](https://github.com/gotchoices/sereus/issues/69).
 * Its script stood up a `Database` holding nothing but a closed strand's id, one serving
 * machine's strand address and the app's schema — public, because it ships in the app — and from
 * that read all of the strand's membership rows, inserted into an `App` table and saw the insert
 * commit on the serving machine. The fix landed in `strand-closed-admission-is-an-allowlist`,
 * asserted there at unit level and by the existing scenarios continuing to pass. This file
 * asserts it against REAL `CadreNode`s, real strand databases and real replication, because the
 * promise an app author has to word — "only the people I invited can read this" — is a network
 * claim, not a row claim.
 *
 * TWO tests over the same topology (one serving machine of a founding party, plus one node of
 * another party with no standing on the strand) and the same stranger fixture
 * (`harness/strand-machine.ts` → `attachStranger`). They differ only in the host strand's
 * `Type`:
 *
 *   1. **Closed.** The stranger connects, and then reads nothing of the strand and commits
 *      nothing to it, holds not one of the blocks the host authored while it was connected, and
 *      is in no cohort of the host's.
 *   2. **Open.** The same stranger reads the host's row and commits one the host reads back.
 *      This arm is what keeps the flip from having quietly closed open strands, and it is also
 *      the closed arm's paired POSITIVE control: a one-machine host commits alone, so the closed
 *      arm's own write proves only that the host can write to itself, and nothing in that arm
 *      would notice a fixture where the stranger's dial or the app schema was broken for
 *      unrelated reasons. The open arm would.
 *
 * ── WHAT THE STRANGER IS, AND IS NOT ────────────────────────────────────────────
 * It is a real serving `CadreNode` of its own party, running the app's schema against the host's
 * strand id: no party membership key, no `Strand.MemberPeer` binding anywhere, no invitation,
 * and not the strand-wide read secret (`StrandRow.MemberPrivateKey` stays null). Serving, not a
 * client: a client stores no blocks by design, which would make the block-store claim below pass
 * for the wrong reason.
 *
 * Its own row says `Type: 'o'`, so the stranger gates NOTHING: it arms no admission judge, no
 * cohort predicate and no per-stream gate of its own. That is what makes the block-store claim
 * attributable to the host — anything the host offers the stranger, the stranger accepts, so a
 * block absent from its store is one the host declined to hand over, not one it refused to take.
 * The same asymmetry runs the other way and is visible in the run output: the stranger's own
 * catch-up pushes its schema-catalog blocks at the host and the host's gate refuses them, which
 * surfaces as a `peer-join block catch-up … has failed 3 times in a row` warning naming the
 * host's strand peer id. Expected, and an independent sighting of the same gate — the host's own
 * denial of the stranger is silent by contrast, because a denied catch-up run sets no retry
 * (`peer-join-backfill.ts` → `settleRun`, which re-arms only on `pushFailed`).
 *
 * FIXTURE SHORTCUT, and the only one: the stranger is handed the host's strand multiaddr and
 * dials it (`connectStrandNodes`). Production would reach the same place through a strand
 * address the app was given; what the stranger learns is an address either way, which is exactly
 * what the report assumed it had.
 *
 * NOT a shortcut — and the thing that separates this file from
 * `strand-removal-cuts-network.integration.ts`, whose FIXTURE HONESTY section explains why that
 * one cannot: every membership row here is written by PRODUCTION. The founder bootstrap seats
 * `Header`/`Member`/`Manager`, the bring-up membership reconciler
 * (`strand-membership-reconciler.ts`) writes the host's own `MemberPeer` binding, and this file
 * calls no membership writer and takes no `admitBoundPeersOnly: false`. It can afford that
 * because the host is the FOUNDING machine and holds the party identity key, so nothing here
 * needs a write to travel through a machine that would refuse it.
 *
 * ── HOW THE LAUNCH WINDOW IS KEPT OUT OF THE RESULT ─────────────────────────────
 * Until a closed strand's machine has read its own membership rows once it holds no evidence
 * about anyone and serves EVERYONE (`docs/strands/membership.md` → "Who the strand's machines
 * will talk to"). Dialing the stranger inside that window would assert the wrong thing, so the
 * closed arm drives the read and then checks it landed: `refreshRevocationEnforcement` resolves
 * only once a refresh has settled and its sweep has run, and `admissionJudgeReady` says whether
 * that refresh actually read anything — the call never rejects, so a failed read would otherwise
 * leave an unready judge and a silently vacuous test. Both happen before the stranger exists.
 *
 * ── WHAT A REFUSAL IS ASSERTED AS ───────────────────────────────────────────────
 * Never as an error class. The per-stream gate deliberately tells a refused peer nothing
 * (`../optimystic/packages/db-p2p/src/inbound-authorization.ts`), so what surfaces on the
 * stranger is whatever its transport makes of a reset — and on a strand it has synced nothing of
 * it may instead report success against a fork of its own, because a machine past the first-sync
 * gate with no peer connected commits alone (`docs/strands/formation.md` → "Writable does not
 * mean connected"). So every claim here is asserted on the HOST's view: the host's rows, the
 * host's cohort, and the blocks the host authored. What the stranger's own calls throw is logged
 * and never pinned.
 *
 * WHERE THE REFUSAL ACTUALLY LANDS, measured: earlier than the report's script got to. The
 * stranger's first-sync probe reads are refused, so a read that fails counts as "not yet"
 * (`docs/strands/formation.md` → "Joining: no writes before the first sync") and its database is
 * never published at all — the closed arm's stranger stays `'syncing'` for the whole budget and
 * its insert finds no write surface to run through. That is strictly more than the ticket asked
 * for and strictly LESS than the insert arm reads like, so the insert arm is kept as written and
 * asserted where it is branch-independent: on the host's table. If the first-sync gate ever lets
 * such a stranger through to a fork of its own, the logged outcome changes from `no-database` to
 * `reported-success` and the host-side assertion is what still carries the claim.
 *
 * The connection itself is deliberately NOT asserted away. `denyInboundEncryptedConnection`
 * stays on the deny set rather than the allowlist, because refusing an unplaced peer's
 * connection would refuse the admission proof that places it
 * (`strand-revocation-enforcer.ts` → `createRevocationConnectionGater`). So the stranger gets a
 * connection and nothing through it, and this file asserts that shape on purpose.
 *
 * Reads scan and filter in JavaScript, like every other strand read in the harness: a
 * where-equality on a primary key is served as a point lookup that can miss on a networked
 * strand (`debt-composite-pk-point-lookup-unreliable-untracked`), and a miss inside a negative
 * claim would pass it for the wrong reason.
 *
 * ── THAT THIS BITES WAS DEMONSTRATED, NOT ASSUMED ───────────────────────────────
 * A refusal scenario can pass because the thing under test works or because the fixture never
 * reached it, and the two look identical. So the closed arm was run once with
 * `admitBoundPeersOnly: false` on the host — the deny-list-only posture the flip replaced — and
 * it fails there in 4 ms with "stranger read the founder's Strand.Member row and App.Data
 * 'host-before' and App.Data 'host-after-dial'". That is the report's own script, reproduced.
 * Re-run that probe before trusting a future pass of this file.
 *
 * ── KNOWN GAPS, deliberately not covered here ───────────────────────────────────
 * Every connection is DIRECT; a stranger arriving over a `/p2p-circuit` needs the relay-only
 * two-party fixture (`blind-relay-phone-to-phone-e2e.integration.ts`), a second topology rather
 * than an option on this one — the same gap `strand-removal-cuts-network` states. And the host
 * is the only serving machine, so nothing here covers a stranger that dials a machine whose
 * membership snapshot is stale.
 */

import { describe, it, expect } from 'vitest';
import { generateStrandMemberKey, strandMemberKeyPair } from '@serfab/cadre-core';
import {
	admissionJudgeReady,
	attachStranger,
	awaitRowVisible,
	binding,
	bootTopology,
	captureRawStorage,
	connectStrandNodes,
	createSignedSAppConfig,
	dataValue,
	expectNeverConverges,
	joinStrandOn,
	managerKeys,
	memberKeys,
	memberPeerBindings,
	membershipLoopDone,
	newOrAdvancedSince,
	NO_CONVERGENCE_BUDGET_MS,
	readBlockIndex,
	readCohort,
	readDurableBlockIds,
	sleep,
	STRAND_GATE,
	strandMachine,
	strangerDatabase,
	waitUntil,
	type RawStorageCapture,
	type StrandMachine,
	type StrandStranger,
	type Topology,
} from '../harness/index.js';

/** The one-table key/value sApp several strand scenarios already use, and the `App` table the
 *  report's script inserted into. No RBAC: what is under test is whether a write REACHES the
 *  host, not who was allowed to author it. */
const SIMPLE_SCHEMA = `
table Data (
    Key text primary key,
    Val text
);
`;

/** Explicit test timeouts, per `harness/topology.ts`'s TIME BUDGET rule of thumb (~10-15 s per
 *  libp2p node): four nodes per test (two control, two strand), plus the closed arm's two
 *  negative budgets below. Never touch `vitest.config.ts`. */
const CLOSED_TEST_TIMEOUT_MS = 240_000;
const OPEN_TEST_TIMEOUT_MS = 180_000;

/** Cadence of the closed arm's negative poll. The budget is the claim; this is only how often it
 *  is sampled, and it matches every other negative gate in the harness. */
const NEGATIVE_POLL_INTERVAL_MS = 250;

/** The stranger's dial and the open arm's first sync. Generous: a cross-party strand node pair. */
const DIAL_TIMEOUT_MS = 30_000;

// ─── The stranger's side, read but never asserted on ─────────────────────────

/** What a stranger's own call did, for the log. None of the three is asserted. */
type StrangerWriteOutcome =
	/** Its first sync never settled, so no database was ever published to write through. */
	| 'no-database'
	/** The insert threw — the shape a refused stream usually takes. */
	| 'rejected'
	/** The insert reported success, against a fork only it can see. */
	| 'reported-success';

/** What the stranger could read of the host strand, plus why each read it tried did not answer. */
interface StrangerView {
	/** Named rows of the host strand the stranger read. Empty is the refusal. */
	seen: string[];
	/** One entry per read that threw, carried out so they are logged rather than swallowed. */
	refusals: string[];
}

/** One read of the stranger's database, recording a throw instead of propagating it: on a closed
 *  strand a refused read IS the expected outcome, so it cannot be allowed to fail the test. */
async function tryRead<T>(what: string, read: () => Promise<T>, refusals: string[]): Promise<T | undefined> {
	try {
		return await read();
	} catch (error) {
		refusals.push(`${what} — ${String(error)}`);
		return undefined;
	}
}

/** Everything of the host strand the stranger can see at this instant. A stranger with no
 *  published database sees nothing by construction, which is itself one shape of the refusal. */
async function strangerView(
	stranger: StrandStranger, founderMemberKey: string, appKeys: readonly string[],
): Promise<StrangerView> {
	const db = strangerDatabase(stranger);
	if (!db) return { seen: [], refusals: ['no database has been published to read through'] };
	const seen: string[] = [];
	const refusals: string[] = [];
	const members = await tryRead('select from Strand.Member', () => memberKeys(db), refusals);
	if (members?.includes(founderMemberKey)) seen.push("the founder's Strand.Member row");
	for (const key of appKeys) {
		const value = await tryRead(`select from App.Data for '${key}'`, () => dataValue(db, key), refusals);
		if (value !== undefined) seen.push(`App.Data '${key}'`);
	}
	return { seen, refusals };
}

/**
 * The stranger reads none of the named rows for `budgetMs`, or throws naming what it read.
 *
 * Spends the budget in full on purpose: it is simultaneously the window in which the host's
 * catch-up push (`peer-join-backfill.ts`, triggered by the stranger's identify AND by every
 * commit while it stays connected) would have had to hand over the blocks the block-store claim
 * then says it never got.
 */
async function expectStrangerReadsNothing(
	stranger: StrandStranger, founderMemberKey: string, appKeys: readonly string[], budgetMs: number,
): Promise<void> {
	const start = Date.now();
	let last: StrangerView = { seen: [], refusals: [] };
	while (Date.now() - start < budgetMs) {
		last = await strangerView(stranger, founderMemberKey, appKeys);
		if (last.seen.length > 0) {
			throw new Error(
				`${stranger.label} read ${last.seen.join(' and ')} of the closed strand after ${Date.now() - start} ms — `
				+ 'it holds no membership binding, no invitation and no party key, so the allowlist must refuse it',
			);
		}
		await sleep(NEGATIVE_POLL_INTERVAL_MS);
	}
	console.log(
		`[stranger-refused] after ${budgetMs} ms ${stranger.label} is '${stranger.instance.status}' with `
		+ `${strangerDatabase(stranger) ? 'a published database' : 'no database'}; its last reads: `
		+ `${last.refusals.length > 0 ? last.refusals.join(' | ') : 'answered, and were empty'}`,
	);
}

/** The stranger's insert attempt, through whatever write surface it ended up with. */
async function strangerInsert(stranger: StrandStranger, key: string, val: string): Promise<StrangerWriteOutcome> {
	const db = strangerDatabase(stranger);
	if (!db) return 'no-database';
	try {
		await db.exec('insert into App.Data (Key, Val) values (?, ?)', [key, val]);
		return 'reported-success';
	} catch (error) {
		console.log(`[stranger-refused] ${stranger.label}'s insert threw: ${String(error)}`);
		return 'rejected';
	}
}

// ─── The host's side ─────────────────────────────────────────────────────────

/** Open strand connections the host holds to the stranger. Not `expectConnected`, which takes a
 *  {@link StrandMachine} on both ends and a stranger is deliberately not one. */
function hostConnectionsToStranger(host: StrandMachine, stranger: StrandStranger): number {
	return host.libp2p.getConnections().filter((c) => c.remotePeer.toString() === stranger.peerId).length;
}

/** Insert on the host, which commits alone: one serving machine is the whole cluster. */
async function hostInsert(host: StrandMachine, key: string, val: string): Promise<void> {
	await host.db.exec('insert into App.Data (Key, Val) values (?, ?)', [key, val]);
}

interface HostAndStranger {
	topology: Topology;
	hostCapture: RawStorageCapture;
	strangerCapture: RawStorageCapture;
}

/**
 * One serving machine of a founding party, and one machine of an unrelated party. Separate
 * storage captures, one per node — a shared one would hand both nodes the same per-scope stores
 * and the block-store claim would pass for the worst possible reason.
 */
async function bootHostAndStranger(tag: string): Promise<HostAndStranger> {
	const hostCapture = captureRawStorage();
	const strangerCapture = captureRawStorage();
	const topology = await bootTopology({
		tag,
		parties: [
			{ name: 'host', machines: [{ storageProvider: hostCapture.open }] },
			// Its own party, its own owner, its own control network — a legitimate node that has
			// simply never been admitted to the host's strand. `server` by default (machine 0),
			// so it holds blocks when it is allowed to.
			{ name: 'outside', machines: [{ storageProvider: strangerCapture.open }] },
		],
	});
	return { topology, hostCapture, strangerCapture };
}

// ═════════════════════════════════════════════════════════════════════════════

describe('A stranger holding only a strand id and one address', () => {
	it('reads nothing of a closed strand, commits nothing to it and is handed none of its blocks', async () => {
		let topology: Topology | undefined;
		try {
			const booted = await bootHostAndStranger('stranger-closed');
			topology = booted.topology;
			const { hostCapture, strangerCapture } = booted;
			const hostMachine = topology.machine('host', 0);
			const strandId = `strand-stranger-closed-${Date.now()}`;
			const sAppConfig = createSignedSAppConfig(SIMPLE_SCHEMA, '1.0.0');

			// ── The workspace: one serving machine, a closed strand it founded ────────
			const partyMemberPrivateKey = await generateStrandMemberKey();
			const founderKeyPair = strandMemberKeyPair(partyMemberPrivateKey);
			const instances = await joinStrandOn({
				strandId,
				sAppConfig,
				type: 'c',
				memberPrivateKey: await generateStrandMemberKey(),
				partyMemberPrivateKey,
				members: [hostMachine],
				founder: true,
			});
			const host = strandMachine('host', hostMachine.node, instances[0]);

			// Every membership row is production's (file header): the bootstrap's Member and
			// Manager, and the bring-up reconciler's binding for this machine. Waiting for the
			// loop to latch is what makes the binding a fact before anything is asserted on it.
			await waitUntil(() => membershipLoopDone(host.node, strandId), {
				...STRAND_GATE,
				description: "the host's membership reconciler has seated its own MemberPeer binding",
			});
			expect(await memberKeys(host.db), 'the founding Member row').toContain(founderKeyPair.publicKeyB64);
			expect(await managerKeys(host.db), 'the founding Manager row').toContain(founderKeyPair.publicKeyB64);
			expect(await memberPeerBindings(host.db), "the host's own binding, written by the reconciler")
				.toContain(binding(founderKeyPair.publicKeyB64, host));

			// The workspace's data, written before any stranger exists — what the report's script
			// read back.
			await hostInsert(host, 'host-before', 'written before the stranger arrived');
			await awaitRowVisible(host, 'host-before', 'written before the stranger arrived');

			// Baseline for the block-store claim, taken BEFORE the stranger launches, so that
			// every block attributed to "while the stranger was connected" below is one the host
			// authored after this point and the stranger could not have derived by itself. The
			// stranger's own schema-catalog write — the one write a joiner makes before any sync
			// — is therefore outside the compared set, where it belongs.
			const hostStore = hostCapture.forStrand(strandId);
			const baseline = await readBlockIndex(hostStore);
			const authoredSinceBaseline = newOrAdvancedSince(baseline);

			// ── The host's judge has actually read its rows, before the stranger dials ──
			await host.node.refreshRevocationEnforcement(strandId);
			expect(admissionJudgeReady(host.node, strandId, host.label),
				'the host read its membership rows, so it is past the launch window in which it admits everyone').toBe(true);

			// ── The stranger: the strand id, one address, the app schema ──────────────
			const stranger = await attachStranger(topology.machine('outside', 0).node, 'stranger', strandId, sAppConfig);
			await connectStrandNodes(stranger.libp2p, stranger.label, host.libp2p, host.label, DIAL_TIMEOUT_MS);
			expect(hostConnectionsToStranger(host, stranger),
				'the connection layer stays on the deny set, so a stranger connects and gets nothing through it')
				.toBeGreaterThan(0);

			// A commit while the stranger is connected, so the host's catch-up push is actually
			// exercised: it fires on each commit as well as on the stranger's identify.
			await hostInsert(host, 'host-after-dial', 'written while the stranger was connected');
			await awaitRowVisible(host, 'host-after-dial', 'written while the stranger was connected');

			// ── It reads nothing: not the membership rows, not the app's data ─────────
			await expectStrangerReadsNothing(
				stranger, founderKeyPair.publicKeyB64, ['host-before', 'host-after-dial'], NO_CONVERGENCE_BUDGET_MS,
			);

			// It was a LIVE node for that whole window, not one whose own strand fell over. A
			// launch that cannot build a database retries as `'awaiting-peer'` indefinitely, but a
			// build that THROWS instead releases the runtime and marks the strand `'error'`
			// (`strand-instance-manager.ts` → `retryUnreachableJoin`) — and that is reachable from
			// exactly the state a refused stranger sits in. An errored stranger has no libp2p node
			// and no live store, so every claim from here on would hold for that reason rather than
			// the host's refusal. Deliberately not a claim that it stayed `'syncing'`: a stranger
			// that gets as far as a fork of its own is a different, still-refused shape (file
			// header → WHERE THE REFUSAL ACTUALLY LANDS).
			expect(stranger.instance.status, `the stranger's own strand is still live; its error: ${stranger.instance.error ?? 'none'}`)
				.not.toBe('error');

			// ── …and was never chosen to HOLD any of it either ───────────────────────
			// A separate mechanism from the per-stream gate, with separate wiring: the strand's
			// cohort-membership predicate (`strandNetworkMember` in `strand-instance-manager.ts`)
			// decides who may be picked to hold a block, and `PeerJoinBackfill`'s `authorizePeer`
			// decides who gets handed the ones already committed. A wrong answer in either shows
			// up as blocks arriving here unasked. The positive form of this check is
			// `strand-membership-closed-strand-e2e` → "replicates the founder's blocks PHYSICALLY
			// into the joiner's own block store".
			expect(strangerCapture.scopes(), "the stranger's storage WAS opened for the strand — it had somewhere to put blocks")
				.toContain(strandId);
			const strangerStore = strangerCapture.forStrand(strandId);
			const hostIndex = await readBlockIndex(hostStore);
			const authored = new Map([...hostIndex].filter(([id, rev]) => authoredSinceBaseline(id, rev)));
			// Anti-vacuity: an empty compared set makes the claim below trivially true. Measured:
			// 42 committed blocks on the host, 2 of them authored since the baseline (the one
			// `App.Data` insert and its index). The floor sits at 1, so it pins "the host did
			// commit while the stranger was connected" without pinning the storage layout.
			expect(authored.size, 'the host committed blocks while the stranger was connected').toBeGreaterThanOrEqual(1);
			// Every id the store holds durable state for, not `readBlockIndex`'s committed ones: a
			// block pushed and persisted as a pending transform would still have been handed over.
			// Measured: 6 ids in the stranger's own store, all of them its own schema catalog —
			// which is why the compared set is narrowed to blocks authored after the baseline, a
			// moment before the stranger launched and wrote that catalog.
			const strangerHolds = new Set(await readDurableBlockIds(strangerStore));
			expect([...authored.keys()].filter((id) => strangerHolds.has(id)),
				"blocks of the closed strand reached the stranger's own store").toEqual([]);
			console.log(
				`[stranger-refused] host ${host.peerId} holds ${hostIndex.size} committed blocks, ${authored.size} of `
				+ `them authored while the stranger ${stranger.peerId} was connected; the stranger's own strand store `
				+ `holds ${strangerHolds.size} block ids, none of those`,
			);
			// And it is in no cohort of the host's, which is what keeps a FUTURE block off it. The
			// open arm asserts the converse on the same fixture, so this is not a claim about a
			// peer FRET never classified as serving in the first place.
			expect(await readCohort(host.libp2p, host.label), "the host's cohort").not.toContain(stranger.peerId);

			// ── Its write reaches nothing ─────────────────────────────────────────────
			// Any of the three outcomes is the refusal, so the outcome is logged rather than
			// asserted (file header: what a refusal is asserted as). The claim is on the host.
			const pushKey = 'written-by-the-stranger';
			const outcome = await strangerInsert(stranger, pushKey, 'from a node nobody admitted');
			console.log(`[stranger-refused] the stranger's insert: ${outcome}`);
			// NOTE: accepted tradeoff — on the `no-database` outcome nothing was written anywhere,
			// so this budget cannot fail and costs 10 s of every run. Kept unconditional anyway:
			// which outcome the stranger reaches is the first-sync gate's to decide, and making
			// the claim run only on the other branches is how it would be silently lost the day
			// that changes. Revisit if the closed arm's wall clock ever matters.
			await expectNeverConverges(host, pushKey, 'from a node nobody admitted', NO_CONVERGENCE_BUDGET_MS);

			// The host's own rows are intact after all of that — nothing the stranger did
			// displaced the workspace's data.
			expect(await dataValue(host.db, 'host-before')).toBe('written before the stranger arrived');
			expect(await dataValue(host.db, 'host-after-dial')).toBe('written while the stranger was connected');
		} finally {
			await topology?.stop();
		}
	}, CLOSED_TEST_TIMEOUT_MS);

	it('is admitted by an open strand on the same topology, and reads and writes it', async () => {
		let topology: Topology | undefined;
		try {
			const booted = await bootHostAndStranger('stranger-open');
			topology = booted.topology;
			const hostMachine = topology.machine('host', 0);
			const strandId = `strand-stranger-open-${Date.now()}`;
			const sAppConfig = createSignedSAppConfig(SIMPLE_SCHEMA, '1.0.0');

			// The same topology and the same stranger as the closed arm. The ONE difference is
			// the host strand's header: no `type`, so `Type: 'o'`, which means no membership
			// tables, no admission judge and no cohort predicate — an open strand serves every
			// peer by design, and that is what "unaffected by the flip" has to be measured as.
			const instances = await joinStrandOn({ strandId, sAppConfig, members: [hostMachine], founder: true });
			const host = strandMachine('host', hostMachine.node, instances[0]);
			await hostInsert(host, 'host-before', 'open strands admit anyone');
			await awaitRowVisible(host, 'host-before', 'open strands admit anyone');

			const stranger = await attachStranger(topology.machine('outside', 0).node, 'stranger', strandId, sAppConfig);
			await connectStrandNodes(stranger.libp2p, stranger.label, host.libp2p, host.label, DIAL_TIMEOUT_MS);

			// Its first sync settles — the host served the reads the closed arm refused — so the
			// stranger becomes an ordinary member of the strand, handles and all.
			await stranger.node.whenStrandWritable(strandId, { timeoutMs: DIAL_TIMEOUT_MS });
			const admitted = strandMachine('stranger', stranger.node, stranger.instance);

			// It reads the host's row…
			await awaitRowVisible(admitted, 'host-before', 'open strands admit anyone');
			// …and commits one the host reads back.
			await admitted.db.exec('insert into App.Data (Key, Val) values (?, ?)', ['stranger-write', 'still participating']);
			await awaitRowVisible(host, 'stranger-write', 'still participating');

			// The paired positive for the closed arm's cohort claim: with no predicate in the way,
			// FRET does classify this very node as serving the strand and the host does offer it
			// writes. So the closed arm's "not in the host's cohort" is the predicate's doing, not
			// a peer that was never a candidate. Gated rather than read once — the classification
			// follows the identify exchange.
			await waitUntil(async () => (await readCohort(host.libp2p, host.label)).includes(admitted.peerId), {
				...STRAND_GATE,
				description: "the open strand's host offers the stranger writes, so it is a cohort candidate",
			});
		} finally {
			await topology?.stop();
		}
	}, OPEN_TEST_TIMEOUT_MS);
});
