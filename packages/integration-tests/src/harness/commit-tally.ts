/**
 * What each node commits through Optimystic: every write transaction with the collections it wrote,
 * how long it took and how many times it was tried. Wraps `pend`, `pendMany`, `commit` and
 * `commitMany` on `NetworkTransactor.prototype`, the calls every write of a node goes through.
 *
 * A transaction is the calls of one node under one `actionId`. Optimystic keeps that id when it
 * tries a refused write again: `Collection.syncInternal` mints it once for all attempts of a write to
 * one collection, and `TransactionCoordinator.commit` uses the id of the transaction. An application
 * that repeats a failed statement starts a new transaction.
 *
 * Install it before the first node starts. A pend names the collection of a block only when it
 * creates the block, so the tally learns every block's collection from the pend that created it.
 */

import {
	blockIdsForTransforms,
	NetworkTransactor,
	type BlockId,
	type CommitResult,
	type PendRequest,
	type PendResult,
	type WriteDurability,
} from '@optimystic/db-core';
import { describeThrown } from '@serfab/cadre-core';
import { readCaller } from './block-read-tally.js';
import { transactorPeerId, UNNAMED_NODE } from './transactor-peer.js';

const METHODS = ['pend', 'pendMany', 'commit', 'commitMany'] as const;
export type CommitMethod = typeof METHODS[number];

/**
 * `fallback` is `undefined` from `pendMany` or `commitMany`: the collections could not go as one
 * request, or that request threw, and the caller then sends one request per collection.
 */
export type CommitAnswer = 'accepted' | 'refused' | 'fallback' | 'threw';

export interface CommitCall {
	readonly method: CommitMethod;
	/** `performance.now()`, as every time here. */
	readonly startedAt: number;
	/** Unset while the call runs, and so is `answer`. */
	endedAt?: number;
	answer?: CommitAnswer;
	/** Why it was refused, or the message of what it threw. */
	detail?: string;
	/** Machines in the write's group, by the answer's own account, ones the writer could not reach included. */
	cohort?: number;
	/** Nobody but the writer took part, so the call cost no round trip. */
	alone?: boolean;
}

export interface TalliedTransaction {
	/** Peer id of the writing node. */
	readonly node: string;
	readonly actionId: string;
	/** The cadre-core code that asked for its first call, as {@link readCaller} names it. */
	readonly caller: string;
	readonly startedAt: number;
	/** Unset while a call of it runs. A transaction between two attempts has the end of its last call. */
	readonly endedAt: number | undefined;
	/** Collection ids without their leading `default/`, sorted. They keep the casing the database declared. */
	readonly collections: readonly string[];
	/**
	 * How often it was pended. Pends that overlap are one attempt, since one pend per collection is
	 * sent side by side; a fallback is not an attempt.
	 */
	readonly attempts: number;
	readonly fallbacks: number;
	/**
	 * A commit was accepted. It is the answer the writer got, not proof of what is stored, and it can
	 * be true of a transaction that saved only some of its collections.
	 */
	readonly saved: boolean;
	readonly calls: readonly CommitCall[];
}

export interface CommitTally {
	/**
	 * The transactions that began in the given span, in the order they began. Throws when a write
	 * could not be assigned to any node, since some node's figures would then lack it.
	 */
	transactions(from?: number, to?: number): TalliedTransaction[];
	restore(): void;
}

const UNKNOWN_COLLECTION = '(unknown collection)';

/** One transaction while it is being recorded. */
class TransactionRecord {
	readonly collections = new Set<string>();
	readonly calls: CommitCall[] = [];
	#attempts = 0;

	constructor(readonly node: string, readonly actionId: string, readonly caller: string) {}

	begin(method: CommitMethod): CommitCall {
		if (isPend(method) && !this.calls.some((call) => isPend(call.method) && call.answer === undefined)) this.#attempts++;
		const call: CommitCall = { method, startedAt: performance.now() };
		this.calls.push(call);
		return call;
	}

	end(call: CommitCall, answer: CommitAnswer, extra: Pick<CommitCall, 'detail' | 'cohort' | 'alone'> = {}): void {
		Object.assign(call, { endedAt: performance.now(), answer, ...extra });
		if (isPend(call.method) && answer === 'fallback') this.#attempts--;
	}

	view(): TalliedTransaction {
		const running = this.calls.some(({ endedAt }) => endedAt === undefined);
		return {
			node: this.node,
			actionId: this.actionId,
			caller: this.caller,
			startedAt: this.calls[0]!.startedAt,
			endedAt: running ? undefined : Math.max(...this.calls.map(({ endedAt }) => endedAt!)),
			collections: [...this.collections].sort(),
			attempts: this.#attempts,
			fallbacks: this.calls.filter(({ answer }) => answer === 'fallback').length,
			saved: this.calls.some(({ method, answer }) => !isPend(method) && answer === 'accepted'),
			calls: this.calls,
		};
	}
}

function isPend(method: CommitMethod): boolean {
	return method === 'pend' || method === 'pendMany';
}

/** Every group the write ran on was the writer alone. `quorum` itself describes only the weakest of them. */
function wroteAlone(durability: WriteDurability): boolean {
	return [durability, ...(durability.otherCohorts ?? [])].every(({ quorum }) => quorum === 'local');
}

/** Tally the commits of every node in the process. */
export function tallyCommits(): CommitTally {
	const proto = NetworkTransactor.prototype;
	for (const method of METHODS) {
		if (typeof proto[method] !== 'function') {
			throw new Error(`commit-tally: NetworkTransactor.prototype.${method} is not a function: `
				+ 'renamed or removed in @optimystic/db-core; point the tally at its replacement');
		}
	}
	const { pend, pendMany, commit, commitMany } = proto;
	const records = new Map<string, TransactionRecord>();
	const collectionOf = new Map<BlockId, string>();

	const recordFor = (transactor: NetworkTransactor, actionId: string): TransactionRecord => {
		const node = transactorPeerId(transactor);
		const key = `${node} ${actionId}`;
		const record = records.get(key) ?? new TransactionRecord(node, actionId, readCaller());
		records.set(key, record);
		return record;
	};

	const learnCollections = (record: TransactionRecord, { transforms }: PendRequest): void => {
		for (const [blockId, block] of Object.entries(transforms.inserts ?? {})) {
			collectionOf.set(blockId, block.header.collectionId.replace(/^default\//, ''));
		}
		// One request writes one collection, so any block of it that is known names it.
		const known = blockIdsForTransforms(transforms).map((blockId) => collectionOf.get(blockId)).find((name) => name !== undefined);
		record.collections.add(known ?? UNKNOWN_COLLECTION);
	};

	const run = async <T extends PendResult | CommitResult | undefined>(
		record: TransactionRecord, method: CommitMethod, send: () => Promise<T>,
	): Promise<T> => {
		const call = record.begin(method);
		try {
			const result = await send();
			if (result === undefined) record.end(call, 'fallback');
			else if (result.success) record.end(call, 'accepted', {
				cohort: result.durability.cohort,
				alone: wroteAlone(result.durability),
			});
			else record.end(call, 'refused', { detail: result.reason });
			return result;
		} catch (error) {
			record.end(call, 'threw', { detail: describeThrown(error) });
			throw error;
		}
	};

	proto.pend = function (this: NetworkTransactor, request) {
		const record = recordFor(this, request.actionId);
		learnCollections(record, request);
		return run(record, 'pend', () => pend.call(this, request));
	};
	proto.pendMany = function (this: NetworkTransactor, requests) {
		if (requests.length === 0) return pendMany.call(this, requests);
		const record = recordFor(this, requests[0]!.actionId);
		for (const request of requests) learnCollections(record, request);
		return run(record, 'pendMany', () => pendMany.call(this, requests));
	};
	proto.commit = function (this: NetworkTransactor, request) {
		return run(recordFor(this, request.actionId), 'commit', () => commit.call(this, request));
	};
	proto.commitMany = function (this: NetworkTransactor, requests) {
		if (requests.length === 0) return commitMany.call(this, requests);
		return run(recordFor(this, requests[0]!.actionId), 'commitMany', () => commitMany.call(this, requests));
	};

	return {
		transactions: (from = -Infinity, to = Infinity) => {
			const all = [...records.values()].map((record) => record.view());
			if (all.some(({ node }) => node === UNNAMED_NODE)) {
				throw new Error('commits were made by a transactor whose node cannot be named: has NetworkTransactor.keyNetwork.libp2p changed in Optimystic?');
			}
			return all.filter(({ startedAt }) => startedAt >= from && startedAt <= to).sort((a, b) => a.startedAt - b.startedAt);
		},
		restore: () => { Object.assign(proto, { pend, pendMany, commit, commitMany }); },
	};
}
