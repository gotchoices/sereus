/**
 * A party's own private tables, over two real machines: the two things applications asked a
 * party-private replicated store for (docs/cadre/extensions.md).
 *
 * ── The machines ──
 *
 * One party of two machines, both on FILE-backed storage in a temp directory, one directory per
 * machine and one subdirectory per storage scope. File-backed is not a convenience: an extension's
 * write queue is always on, so every write is acknowledged out of its journal, and the journal is
 * the control scope's own key-value store — the composition refuses a `MemoryKVStore` outright,
 * which means a memory-backed party cannot run extensions at all.
 *
 *  - **A** is the party's owner (`server`, listens on loopback): the machine that installs, and the
 *    only one that can, since an install is an owner-signed control row.
 *  - **B** is a second machine (`device`, listening so the owner can deliver it a seed), admitted
 *    the production way — `addDrone` plus a delivered seed (`admitMember`).
 *
 * Both machines pin the party's owner key, which is load-bearing on the machine that RESTARTS: the
 * trusted-owner anchor is node-local and in memory here, so a restarted machine that pinned
 * nothing would come back authorizing nobody — and a machine that authorizes nobody does not
 * believe the party has machines it cannot reach, so the queue gate the second test depends on
 * would stand open and the held write would commit alone.
 *
 * Every row either test asserts is committed with BOTH machines in the cohort. That is deliberate:
 * a control-network block committed by a one-member cohort is not reliably readable on a machine
 * that joined after it (`control-db-cross-node-convergence-halted`), so the install — which commits
 * the extension's empty collections and its table records in the network's catalog — runs only
 * once B is admitted and connected. The second test's write while alone is not an exception: the
 * queue HOLDS it rather than committing it alone, which is the whole point of that test.
 *
 * ── What each test is evidence for ──
 *
 *  1. **An invitation note reaches the party's other machine** (gotchoices/sereus#24). A free-text
 *     label on one of the app's own formation invitations, written on A, read on B. This is the
 *     end-to-end proof that an extension works at all across two real nodes: install, write,
 *     replicate, open elsewhere, read. B's open is its first on that machine, so it happens with A
 *     reachable — that ordering is part of what the test shows, and it is what an app has to do.
 *  2. **A reading position written while alone is held, survives a restart, and lands** (#6). The
 *     queue is the subject: with no sibling connected the write is acknowledged and nothing is
 *     committed; A is then stopped with the transaction still in its journal, started again, and
 *     once B is reachable the transaction drains and the row reads back on B. A local
 *     acknowledgement that a restart loses would be a broken promise, and this is the cheapest
 *     place to hold it.
 *
 * The refusals themselves are not re-proved here — an install while alone, and a machine's first
 * open while alone, are `cadre-core`'s `extension-manager.spec.ts`, which can drive the party's
 * reachability directly instead of arranging it over a network.
 *
 * ── Both tables give each row one writer ──
 *
 * Which is the one piece of design guidance an extension author needs
 * (docs/cadre/extensions.md → "Give each row one writer"), so these two tables are also the worked
 * examples:
 *
 *  - the note is keyed by the invitation token, which only the machine that minted the invitation
 *    has, so only that machine ever writes that row;
 *  - the reading position is keyed by strand id AND the writing machine's own control peer id, so
 *    two machines reading the same strand write two rows and never one.
 *
 * Neither table needs a real strand: the keys are opaque strings to the extension, and standing a
 * strand up would prove nothing about the store under test.
 *
 * ── Running it ──
 *
 *   yarn workspace @serfab/integration-tests exec vitest run extension-rows-converge
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import type { PrivateKey } from '@libp2p/interface';
import type { OpenNodeStorage } from '@optimystic/db-p2p';
import { fileNodeStorage } from '@optimystic/db-p2p-storage-fs';
import { CadreNode, EXTENSION_SCHEMA_VERSION_TAG } from '@serfab/cadre-core';
import type { ExtensionDefinition, ExtensionHandle } from '@serfab/cadre-core';
import {
	admitMember,
	captureRawStorage,
	connectControlNodes,
	controlNodeConfig,
	createTestOwnerKey,
	makeOwnOwner,
	readCohort,
	sleep,
	waitUntil,
	type RawStorageCapture,
	type TestOwnerKey,
} from '../harness/index.js';

/** gotchoices/sereus#24 — the app's private label on one of its own formation invitations. */
const INVITE_NOTES: ExtensionDefinition = {
	id: 'invitenotes',
	schemaVersion: 1,
	schema: `
		declare schema invitenotes {
			table Note (
				Token text primary key,
				Note text,
				WrittenBy text
			) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = 1);
		}
	`,
};

/** gotchoices/sereus#6 — how far through a strand's messages each of the party's machines has read. */
const READING: ExtensionDefinition = {
	id: 'reading',
	schemaVersion: 1,
	schema: `
		declare schema reading {
			table Position (
				StrandId text,
				Machine text,
				MessageId text,
				primary key (StrandId, Machine)
			) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = 1);
		}
	`,
};

/** Bring-up of two control nodes, the drone seed, and the cohort forming over loopback. */
const STARTUP_MS = 60_000;
/** An extension's install or open, or a row crossing an open control connection. */
const CONVERGE_MS = 60_000;
/** How long the queued transaction is watched for a commit nothing should make: past the queue's 1 s re-check base. */
const HOLD_MS = 5_000;
/** Two machines, an install, a stop and a restart. */
const CASE_MS = 300_000;
/** The reconcile backstop both machines run on, so a pass after a restart lands in seconds. */
const RECONCILE_MS = 2_000;

/** The identities and the owner key of one run's party: fixed, so a restarted machine comes back as itself. */
interface PartyKeys {
	readonly partyId: string;
	readonly aKey: PrivateKey;
	readonly bKey: PrivateKey;
	readonly aPeerId: string;
	readonly bPeerId: string;
	readonly ownerKey: TestOwnerKey;
}

async function drawPartyKeys(tag: string): Promise<PartyKeys> {
	const aKey = await generateKeyPair('Ed25519');
	const bKey = await generateKeyPair('Ed25519');
	return {
		partyId: `ext-rows-${tag}-${Date.now()}`,
		aKey,
		bKey,
		aPeerId: peerIdFromPrivateKey(aKey).toString(),
		bPeerId: peerIdFromPrivateKey(bKey).toString(),
		ownerKey: createTestOwnerKey(),
	};
}

/**
 * One run's two machines, as this file builds and rebuilds them.
 *
 * The two storage captures outlive their nodes: each memoizes one `NodeStorage` per scope, so a
 * machine started a second time reads what the first one wrote — the same seam a production
 * restart has, where the platform owns the handle and cadre-core closes nothing it was handed.
 */
interface Machines {
	readonly keys: PartyKeys;
	/** Build (not start) A or B, as itself, on its own storage. */
	buildA(): CadreNode;
	buildB(): CadreNode;
}

/** Build the two machine factories over `home`, pushing every store they open onto `opened`. */
function machinesOn(keys: PartyKeys, home: string, opened: OpenNodeStorage[]): Machines {
	const { partyId, aKey, bKey, ownerKey } = keys;
	const captureFor = (machine: 'a' | 'b'): RawStorageCapture =>
		captureRawStorage((scope) => {
			const storage = fileNodeStorage(join(home, machine, scope));
			opened.push(storage);
			return storage;
		});
	const captureA = captureFor('a');
	const captureB = captureFor('b');
	return {
		keys,
		buildA: () => new CadreNode(controlNodeConfig({
			partyId, privateKey: aKey, nodeClass: 'server', pinnedOwnerKeys: [ownerKey.publicKey],
			storageProvider: captureA.open, reconcileMs: RECONCILE_MS,
		})),
		// Listening, unlike a phone, because the owner delivers its seed to an address of its own.
		buildB: () => new CadreNode(controlNodeConfig({
			partyId, privateKey: bKey, nodeClass: 'device', pinnedOwnerKeys: [ownerKey.publicKey],
			storageProvider: captureB.open, reconcileMs: RECONCILE_MS,
		})),
	};
}

/** What a test flow is handed: the factories, the two running nodes, and how it reports a replacement. */
interface Party {
	readonly machines: Machines;
	readonly A: CadreNode;
	readonly B: CadreNode;
	/** Say which node is live as A, so the teardown stops that one; `undefined` while none is. */
	setA(node: CadreNode | undefined): void;
	/** As {@link setA}, for B. */
	setB(node: CadreNode | undefined): void;
}

/** Wait until both machines offer a control write to a cohort that spans them. */
async function awaitPairCohort(A: CadreNode, B: CadreNode): Promise<void> {
	for (const [node, label] of [[A, 'A'], [B, 'B']] as const) {
		await waitUntil(async () => (await readCohort(node.getControlNode()!, `machine ${label}`)).length >= 2, {
			timeoutMs: STARTUP_MS, intervalMs: 250, description: `machine ${label}'s control cohort spans both machines`,
		});
	}
}

/**
 * Run `flow` over a fresh two-machine party with both machines up, connected and in one cohort,
 * then stop whatever is still running and delete the storage.
 */
async function withParty(tag: string, flow: (party: Party) => Promise<void>): Promise<void> {
	const keys = await drawPartyKeys(tag);
	const home = mkdtempSync(join(tmpdir(), `sereus-ext-rows-${tag}-`));
	const opened: OpenNodeStorage[] = [];
	const machines = machinesOn(keys, home, opened);
	let liveA: CadreNode | undefined;
	let liveB: CadreNode | undefined;
	try {
		liveA = machines.buildA();
		await liveA.start();
		// The owner key before B exists: an install is owner-signed, so the party needs its one
		// owner before the machine that will install anything can sign.
		await makeOwnOwner(liveA, 'extension-owner', keys.ownerKey);

		liveB = machines.buildB();
		await liveB.start();
		await liveB.enableSeedListener();
		await admitMember(liveA, { node: liveB, peerId: keys.bPeerId, key: keys.bKey }, STARTUP_MS);
		await awaitPairCohort(liveA, liveB);

		await flow({
			machines,
			A: liveA,
			B: liveB,
			setA: (node) => { liveA = node; },
			setB: (node) => { liveB = node; },
		});
	} finally {
		// Settled, not `all`: one machine failing to stop must not leave the other running.
		await Promise.allSettled([liveB?.stop(), liveA?.stop()]);
		// Only now, and only the stores this run opened: cadre-core closes nothing it was handed,
		// so these still hold their write-ahead logs and their directory locks. One `close()` per
		// store, then one removal of a directory this process created in the OS temp area — never a
		// tree that could hold a `node_modules` junction.
		await Promise.allSettled(opened.map((storage) => storage.close()));
		// NOTE: retried because a background task can outlive `stop()` and `close()` by a few hundred
		// milliseconds — a ledger write, a lock release — and on Windows the removal then fails on a
		// file still held; without the retries a run leaves its storage behind in the temp area. If
		// the retries ever stop being enough, the thing to find is which task outlives
		// `CadreNode.stop()`, as the same NOTE in `strand-offline-waits-for-party-machine` asks.
		rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
	}
}

/** `handle`'s one queued transaction, or undefined — these tests write one at a time. */
function onlyQueued(handle: ExtensionHandle): { transactionId: string; persisted: boolean } | undefined {
	const [entry, ...rest] = handle.offline.entries();
	if (rest.length > 0) {
		throw new Error(`the queue holds ${rest.length + 1} transactions; this scenario writes one at a time`);
	}
	return entry && { transactionId: entry.transactionId, persisted: entry.persisted };
}

describe('Control database extension rows across a party', () => {
	it('an invitation note written on the owner machine is read on the party\'s other machine', async () => {
		await withParty('note', async ({ A, B }) => {
			// ── Install with B connected, so the collections and the catalog records the install
			// commits are offered to a cohort that spans both machines ──
			const handleA = await A.installExtension(INVITE_NOTES);
			expect(handleA.id).toBe('invitenotes');
			expect(A.hasReachableControlSibling()).toBe(true);

			// The row an app writes when the user labels an invitation they just minted. The token is
			// the invitation's; only the machine that minted it holds one, so only that machine ever
			// writes this row.
			const token = `tok-${Date.now()}`;
			await handleA.database.exec(
				'insert into invitenotes.Note (Token, Note, WrittenBy) values (?, ?, ?)',
				[token, 'for Bob', A.peerId!.toString()]
			);
			// Every extension commit is acknowledged out of the queue, so the send is what has to
			// finish before another machine can read the row.
			await handleA.offline.whenDrained();

			// ── B: the party's row arrives, then B opens the extension for the first time ──
			await waitUntil(async () => (await B.listExtensions()).some((installed) => installed.id === 'invitenotes'), {
				timeoutMs: CONVERGE_MS, intervalMs: 250, description: "B observes the party's Extension row for invitenotes",
			});
			// With A reachable, which is what a FIRST open on a machine needs: it has to put the
			// extension's tables in B's own catalog, and doing that while alone could invent a second
			// copy of the collections A created.
			const handleB = await B.openExtension(INVITE_NOTES);
			expect(handleB.schemaVersion).toBe(1);

			await waitUntil(
				async () => (await handleB.database.get('select Note from invitenotes.Note where Token = ?', [token]))?.Note === 'for Bob',
				{ timeoutMs: CONVERGE_MS, intervalMs: 250, description: "B reads the note A wrote on the party's invitation" }
			);
			const read = await handleB.database.get('select Note, WrittenBy from invitenotes.Note where Token = ?', [token]);
			expect(read?.WrittenBy).toBe(A.peerId!.toString());
			// One handle per id per node: a second open answers with the same one, so two parts of one
			// app share it and neither can release it under the other.
			expect(await B.openExtension(INVITE_NOTES)).toBe(handleB);
		});
	}, CASE_MS);

	it('a reading position written while alone is held, survives a restart, and lands on the other machine', async () => {
		await withParty('read', async ({ machines, A, B, setA, setB }) => {
			const { aPeerId, ownerKey } = machines.keys;
			const strandId = 'strand-for-the-reading-position';

			const handleA = await A.installExtension(READING);

			// ── Alone: B stops. A's own answer about reachable siblings is what the queue's gate
			// reads, so wait for that rather than for a connection count ──
			await B.stop();
			setB(undefined);
			await waitUntil(() => !A.hasReachableControlSibling(), {
				timeoutMs: CONVERGE_MS, intervalMs: 250, description: "A reaches none of the party's other machines",
			});

			// The write an app makes when the user puts the book down. Keyed by strand AND by this
			// machine's control peer id, so B's own position is a different row.
			const inserted = await handleA.database.get(
				'insert into reading.Position (StrandId, Machine, MessageId) values (?, ?, ?) returning StampId() as Tx',
				[strandId, aPeerId, 'msg-42']
			);
			const transactionId = inserted?.Tx as string;
			expect(typeof transactionId).toBe('string');

			// Acknowledged and journaled rather than committed. `waitingFor` is not asserted here: the
			// commit resolves as soon as the transaction is queued, which is before the drain has
			// asked the gate anything, so the reason is not known yet.
			expect(handleA.offline.status(transactionId)).toMatchObject({ kind: 'queued', persisted: true });
			// The app reads its own write back at once, out of the queue.
			expect((await handleA.database.get(
				'select MessageId from reading.Position where StrandId = ? and Machine = ?', [strandId, aPeerId]
			))?.MessageId).toBe('msg-42');
			// And nothing commits it while A stays alone: past the queue's re-check base it is still
			// queued, and now says what for — the party has a machine A cannot reach, and a
			// control-network collection two machines wrote while apart cannot be healed.
			await sleep(HOLD_MS);
			expect(handleA.offline.status(transactionId)).toMatchObject({ kind: 'queued', waitingFor: 'cohort' });

			// ── A restarts with the transaction still in its journal ──
			await A.stop();
			setA(undefined);
			const restarted = machines.buildA();
			setA(restarted);
			await restarted.start();
			// What an app does on every start; nothing here needs it, but a restarted owner machine
			// that could not sign would be an unrealistic one to re-open an extension on.
			await restarted.useOwnerSigner(ownerKey.signer);
			expect(restarted.hasReachableControlSibling()).toBe(false);

			// The app re-opens its extension after every start. This machine's catalog already holds
			// the tables, so the open needs nobody; the connect's hydrate is what puts the journaled
			// transaction back in the queue.
			const handleRestarted = await restarted.openExtension(READING);
			await waitUntil(() => handleRestarted.offline.status(transactionId)?.kind === 'queued', {
				timeoutMs: CONVERGE_MS, intervalMs: 250, description: "the journaled transaction is back in the restarted machine's queue",
			});
			expect(onlyQueued(handleRestarted)).toEqual({ transactionId, persisted: true });

			// ── B comes back; the queue drains and the row lands ──
			const returned = machines.buildB();
			setB(returned);
			await returned.start();
			// A hand-dial, as every two-machine control scenario in this suite uses: a restarted
			// machine listens on a fresh port, so the address the party's rows carry for it is stale.
			// The dial only forms the cohort; the drain that follows is the behaviour under test.
			await connectControlNodes(returned, restarted);
			await awaitPairCohort(restarted, returned);

			await waitUntil(() => handleRestarted.offline.status(transactionId)?.kind === 'committed', {
				timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'the held transaction commits once a sibling is reachable',
			});

			const handleB = await returned.openExtension(READING);
			await waitUntil(
				async () => (await handleB.database.get(
					'select MessageId from reading.Position where StrandId = ? and Machine = ?', [strandId, aPeerId]
				))?.MessageId === 'msg-42',
				{ timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'B reads the reading position A wrote while it was alone' }
			);
		});
	}, CASE_MS);
});
