/**
 * What one node reads through Optimystic, by the collection each block belongs to and by the
 * cadre-core code that asked. Wraps `NetworkTransactor.prototype.get`, the one call every block
 * read of a node goes through, so it sees a read whether a peer or the node's own store answers
 * it. On a client (`strandCohortMember: false`) nothing is stored, so every one is a remote read.
 */

import type { Libp2p } from 'libp2p';
import { jsonEncodedBytes, NetworkTransactor, type BlockGets, type GetBlockResults } from '@optimystic/db-core';

export interface BlockReads {
	/** Calls to `get`. One call can ask for several blocks. */
	calls: number;
	/** JSON size of the requests: block ids and the read context, which lists past commits. */
	askedBytes: number;
	/** Blocks returned, repeats included. */
	blocks: number;
	/** JSON size of those blocks. The proof and state that travel with each are not in it. */
	bytes: number;
	/** The part of `bytes` that was a block this node had already read at the same revision. */
	repeatBytes: number;
}

export interface BlockReadTally {
	/**
	 * The node's reads since the previous `take()` for it, keyed `<collection id>\t<caller>`. Throws
	 * when a read could not be assigned to any node, since the node's own figures may then lack it.
	 */
	take(peerId: string): Map<string, BlockReads>;
	restore(): void;
}

/**
 * The first cadre-core frames on the stack (async frames included), or the first frame outside
 * the libraries. Call it synchronously from the instrumented function.
 */
export function readCaller(): string {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 80;
	const stack = new Error().stack ?? '';
	Error.stackTraceLimit = limit;
	const frames = stack.split('\n').slice(1).map((line) => line.trim())
		.filter((line) => !line.includes('integration.ts') && !line.includes('block-read-tally'));
	const cadre = frames.filter((line) => /cadre-core[/\\](dist|src)[/\\]/.test(line)).slice(0, 3);
	const chosen = cadre.length > 0
		? cadre
		: [frames.find((line) => !/@optimystic|optimystic[/\\]packages|@quereus|quereus[/\\]packages|node:internal|<anonymous>/.test(line)) ?? '?'];
	return chosen.map((frame) => {
		const named = /at (?:async )?([\w.$<>]+) \(/.exec(frame)?.[1];
		const file = /([\w.-]+\.[mc]?[jt]s):(\d+)/.exec(frame);
		const where = file ? `${file[1]}:${file[2]}` : '?';
		return named && named.length > 2 ? named : `${named ?? ''}@${where}`;
	}).join(' < ');
}

const UNNAMED_READER = '?';

/**
 * Which node a transactor reads for. From its key network and not from `localPeerId`, which is unset
 * on a client's transactor. Both are private, and nothing public on the class names the node.
 */
function readerPeerId(transactor: NetworkTransactor): string {
	const { keyNetwork } = transactor as unknown as { keyNetwork: { libp2p?: Pick<Libp2p, 'peerId'> } };
	return keyNetwork.libp2p?.peerId.toString() ?? UNNAMED_READER;
}

/** Tally the reads of every node in the process, kept apart by the reading node's peer id. */
export function tallyBlockReads(): BlockReadTally {
	const proto = NetworkTransactor.prototype;
	const original = proto.get;
	const seen = new Set<string>();
	const byNode = new Map<string, Map<string, BlockReads>>();

	const count = (reader: string, gets: BlockGets, results: GetBlockResults, caller: string): void => {
		const reads = byNode.get(reader) ?? new Map<string, BlockReads>();
		byNode.set(reader, reads);
		const answers = Object.values(results);
		// One call reads one collection, so any block of the answer names it.
		const collection = answers.find(({ block }) => block)?.block?.header.collectionId ?? '(no block found)';
		const key = `${collection}\t${caller}`;
		const tally = reads.get(key) ?? { calls: 0, askedBytes: 0, blocks: 0, bytes: 0, repeatBytes: 0 };
		reads.set(key, tally);
		tally.calls++;
		tally.askedBytes += jsonEncodedBytes(gets);
		for (const { block, state } of answers) {
			if (!block) continue;
			const bytes = jsonEncodedBytes(block);
			const version = `${reader} ${block.header.id}@${state.latest?.rev ?? '?'}`;
			tally.blocks++;
			tally.bytes += bytes;
			if (seen.has(version)) tally.repeatBytes += bytes;
			seen.add(version);
		}
	};

	proto.get = async function (this: NetworkTransactor, gets: BlockGets): Promise<GetBlockResults> {
		const reader = readerPeerId(this);
		const caller = readCaller();
		const results = await original.call(this, gets);
		count(reader, gets, results, caller);
		return results;
	};
	return {
		take: (peerId) => {
			if (byNode.has(UNNAMED_READER)) {
				throw new Error('block reads were made by a transactor whose node cannot be named: has NetworkTransactor.keyNetwork.libp2p changed in Optimystic?');
			}
			const window = byNode.get(peerId) ?? new Map<string, BlockReads>();
			byNode.delete(peerId);
			return window;
		},
		restore: () => { proto.get = original; },
	};
}
