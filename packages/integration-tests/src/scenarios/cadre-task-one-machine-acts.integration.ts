/**
 * One machine of a party does a task, over three real machines (docs/cadre/tasks.md).
 *
 * ── The machines ──
 *
 * One party of three machines on file-backed storage (an extension's write queue journals into the
 * control scope's key-value store, which a memory store cannot be). A is the owner (`server`); B
 * and C are admitted with a delivered seed. Each machine's operator loaded the same package: an
 * extension whose schema carries the task tables, and one task type run through
 * `@serfab/cadre-task/node`. The party installs the extension once, from A, and the package starts
 * on every machine when the party's row reaches it.
 *
 * Every machine derives the same key for each task at the same moment, as an app's machines do
 * from data they all hold. The handler counts its runs, in this process, across all three.
 *
 * ── What it is evidence for ──
 *
 *  1. **With all three up, the first-ranked machine does the task and nobody else does.** The
 *     others' turns come a slot later, by which time the attempt row has replicated.
 *  2. **A failure is handed on.** The first-ranked machine's handler fails; the second-ranked one
 *     does the task without waiting out the first one's attempt time.
 *  3. **A machine that is down is passed over.** With the first-ranked machine stopped, the
 *     second-ranked one does the task after its slot, over a party of two reachable machines out
 *     of three.
 *
 * What a partition does (both sides act) and what a hung handler does are cadre-task's own specs,
 * over a store that can partition on demand.
 *
 * ── Running it ──
 *
 *   yarn workspace @serfab/integration-tests exec vitest run cadre-task-one-machine-acts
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
import { CadreNode, EXTENSION_SCHEMA_VERSION_TAG, NODE_EXTENSION_API_VERSION } from '@serfab/cadre-core';
import type { ExtensionDefinition, NodeExtensionEntry } from '@serfab/cadre-core';
import { TASK_TABLES, rankMachines, type TaskRunner, type TaskStatus, type TaskType } from '@serfab/cadre-task';
import { startExtensionTaskRunner } from '@serfab/cadre-task/node';
import {
	admitMember,
	captureRawStorage,
	controlNodeConfig,
	createTestOwnerKey,
	makeOwnOwner,
	waitForCohortOn,
	waitUntil,
} from '../harness/index.js';

const CHORES: ExtensionDefinition = {
	id: 'chores',
	schemaVersion: 1,
	schema: `
		declare schema chores {
			table Setting (
				Name text primary key,
				Value text
			) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = 1);
			${TASK_TABLES}
		}
	`,
};

const CHORE_TYPE = 'chore';
/** The default slot, as a party runs it: the wait per rank before a machine takes its turn. */
const SLOT_MS = 4_000;
/** Bring-up of three control nodes, two seeds and the cohort forming over loopback. */
const STARTUP_MS = 90_000;
/** An install, a package's start, or a row crossing an open control connection. */
const CONVERGE_MS = 60_000;
const CASE_MS = 420_000;
const RECONCILE_MS = 2_000;

/** What the three packages share in this process: their runners, and every run of the handler. */
interface Shared {
	readonly runners: Map<string, TaskRunner>;
	readonly runs: Array<{ readonly key: string; readonly machine: string }>;
	/** The machine whose handler fails, per task key. */
	readonly failOn: Map<string, string>;
}

/** The package an operator loads on each machine: the extension, and a runner for one task type. */
function chorePackage(shared: Shared): NodeExtensionEntry {
	const chore: TaskType<Record<string, never>> = {
		name: CHORE_TYPE,
		attemptMs: 60_000,
		handle: async (task, context) => {
			shared.runs.push({ key: task.key, machine: context.machine });
			if (shared.failOn.get(task.key) === context.machine) return { outcome: 'failed', detail: 'told to fail' };
			return { outcome: 'done' };
		},
	};
	return {
		module: '@example/chores',
		exports: {
			hostApiVersion: NODE_EXTENSION_API_VERSION,
			definition: CHORES,
			async start(context) {
				const runner = await startExtensionTaskRunner(context, { types: [chore], slotMs: SLOT_MS });
				shared.runners.set(context.peerId, runner);
				context.signal.addEventListener('abort', () => shared.runners.delete(context.peerId), { once: true });
			},
		},
	};
}

interface Machine {
	readonly label: string;
	readonly key: PrivateKey;
	readonly peerId: string;
	node?: CadreNode;
}

async function drawMachine(label: string): Promise<Machine> {
	const key = await generateKeyPair('Ed25519');
	return { label, key, peerId: peerIdFromPrivateKey(key).toString() };
}

/** Every running machine derives `key` at one moment, as each would from data they all hold. */
function deriveEverywhere(shared: Shared, key: string): void {
	const at = Date.now();
	for (const runner of shared.runners.values()) {
		runner.derive({ type: CHORE_TYPE, key, payload: {}, notBefore: at, deadline: at + 10 * 60_000 });
	}
}

/** Wait until every running machine's records say `key` is done, and answer what they say. */
async function settledEverywhere(shared: Shared, key: string): Promise<TaskStatus> {
	let status: TaskStatus | undefined;
	await waitUntil(async () => {
		const seen = await Promise.all([...shared.runners.values()].map((runner) => runner.status(key)));
		status = seen[0];
		return seen.every((s) => s.state === 'done' && s.machine === seen[0]!.machine);
	}, { timeoutMs: CONVERGE_MS, intervalMs: 250, description: `every running machine reads ${key} as done by one machine` });
	return status!;
}

/** The first key, from `stem`, whose first-ranked machine is `first`. */
function keyRankedFirst(stem: string, machines: readonly string[], first: string): string {
	for (let i = 0; ; i++) {
		const key = `${stem}-${i}`;
		if (rankMachines(key, machines)[0] === first) return key;
	}
}

describe('A cadre task across three real machines', () => {
	it('is done by one machine, handed on after a failure, and passed over a machine that is down', async () => {
		const partyId = `cadre-task-${Date.now()}`;
		const ownerKey = createTestOwnerKey();
		const home = mkdtempSync(join(tmpdir(), 'sereus-cadre-task-'));
		const opened: OpenNodeStorage[] = [];
		const shared: Shared = { runners: new Map(), runs: [], failOn: new Map() };
		const [A, B, C] = await Promise.all([drawMachine('A'), drawMachine('B'), drawMachine('C')]);
		const all = [A!, B!, C!];
		const build = (m: Machine, nodeClass: 'server' | 'device') => new CadreNode(controlNodeConfig({
			partyId, privateKey: m.key, nodeClass, pinnedOwnerKeys: [ownerKey.publicKey], reconcileMs: RECONCILE_MS,
			storageProvider: captureRawStorage((scope) => {
				const storage = fileNodeStorage(join(home, m.label, scope));
				opened.push(storage);
				return storage;
			}).open,
			extensions: [chorePackage(shared)],
		}));
		try {
			// ── The party: A owns it; B and C are admitted, listening so A can deliver their seeds ──
			A!.node = build(A!, 'server');
			await A!.node.start();
			await makeOwnOwner(A!.node, 'cadre-task-owner', ownerKey);
			for (const m of [B!, C!]) {
				m.node = build(m, 'device');
				await m.node.start();
				await m.node.enableSeedListener();
				await admitMember(A!.node, { node: m.node, peerId: m.peerId, key: m.key }, STARTUP_MS);
			}
			for (const m of all) {
				await waitForCohortOn(m.node!.getControlNode()!, 3, {
					label: `machine ${m.label}`, timeoutMs: STARTUP_MS, intervalMs: 250,
					description: `machine ${m.label}'s control cohort spans all three machines`,
				});
			}

			// ── The party installs the extension; the package starts on every machine ──
			await A!.node.installExtension(CHORES);
			await waitUntil(() => all.every((m) => shared.runners.has(m.peerId)), {
				timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'the package is running on all three machines',
			});
			// Each machine ranks the machines whose worker rows it holds, so wait for all three rows
			// everywhere: a machine that knew only itself would rank itself first.
			const workersEverywhere = async () => {
				for (const m of all) {
					const row = await m.node!.openExtension(CHORES)
						.then((handle) => handle.database.get('select count(*) as N from chores.TaskWorker'));
					if (Number(row?.N) < 3) return false;
				}
				return true;
			};
			await waitUntil(workersEverywhere, {
				timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'every machine holds all three worker rows',
			});
			const ids = all.map((m) => m.peerId);

			// ── 1. All up: the first-ranked machine does it, once ──
			const once = 'once';
			deriveEverywhere(shared, once);
			const onceStatus = await settledEverywhere(shared, once);
			expect(onceStatus.machine).toBe(rankMachines(once, ids)[0]);
			expect(shared.runs.filter((r) => r.key === once)).toEqual([{ key: once, machine: onceStatus.machine }]);

			// ── 2. The first-ranked machine fails: the second does it ──
			const handedOn = 'handed-on';
			const handedOrder = rankMachines(handedOn, ids);
			shared.failOn.set(handedOn, handedOrder[0]!);
			deriveEverywhere(shared, handedOn);
			const handedStatus = await settledEverywhere(shared, handedOn);
			expect(handedStatus.machine).toBe(handedOrder[1]);
			expect(shared.runs.filter((r) => r.key === handedOn).map((r) => r.machine)).toEqual(handedOrder.slice(0, 2));

			// ── 3. The first-ranked machine is down: the second does it after its slot ──
			const passedOver = keyRankedFirst('passed-over', ids, C!.peerId);
			await C!.node!.stop();
			C!.node = undefined;
			await waitUntil(() => !shared.runners.has(C!.peerId), {
				timeoutMs: CONVERGE_MS, intervalMs: 250, description: "C's package has stopped",
			});
			// "Down" as a party meets it: gone long enough that the two machines left commit without
			// it. Until they notice, a commit waits for C's approval, a row takes longer than a slot
			// to cross, and the third machine acts too, which is the duplicate the design allows.
			for (const m of [A!, B!]) {
				const handle = await m.node!.openExtension(CHORES);
				await handle.database.exec('insert or replace into chores.Setting (Name, Value) values (?, ?)', [`probe-${m.label}`, 'C is down']);
				await waitUntil(async () => {
					await handle.offline.whenDrained();
					return handle.offline.entries().length === 0;
				}, { timeoutMs: CONVERGE_MS, intervalMs: 250, description: `machine ${m.label} commits without C` });
			}
			const startedAt = Date.now();
			deriveEverywhere(shared, passedOver);
			const passedStatus = await settledEverywhere(shared, passedOver);
			expect(passedStatus.machine).toBe(rankMachines(passedOver, ids)[1]);
			expect(passedStatus.at! - startedAt, 'the second machine waited out the first one\'s slot').toBeGreaterThanOrEqual(SLOT_MS);
			expect(shared.runs.filter((r) => r.key === passedOver).map((r) => r.machine)).toEqual([passedStatus.machine]);
		} finally {
			await Promise.allSettled(all.map((m) => m.node?.stop()));
			await Promise.allSettled(opened.map((storage) => storage.close()));
			rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
		}
	}, CASE_MS);
});
