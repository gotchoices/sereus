/**
 * `/sereus/block-holdings/1.0.0`, on the control network: one machine of a cadre asks another which
 * of a list of blocks it holds, so an action can stop waiting for a block whose arrival nothing
 * will announce (docs/cadre/action-progress.md → "Checking with the other machines").
 * `block-holdings-prober.ts` decides whom to ask and when.
 *
 * The exchange follows `formation-readiness-protocol.ts`: one length-prefixed JSON request and one
 * response on a stream, a cap on inbound streams, and `members` in `control-protocol-guard.ts` as
 * the gate, so no handler here checks membership.
 *
 * The responder reads raw storage and never through the node. A read through the node can fetch the
 * block from the cohort, and the answer would then be true only because it was asked for.
 */
import debug from 'debug';
import type { Connection, Libp2p } from '@libp2p/interface';
import { peerIdFromString } from '@libp2p/peer-id';
import type { IRawStorage } from '@optimystic/db-p2p';
import { type ControlStream, exchangeFrame, replyAndClose, withDeadline } from './control-stream.js';
import { readJsonFrame } from './seed-bootstrap.js';

const log = debug('sereus:cadre:block-holdings');

export const BLOCK_HOLDINGS_PROTOCOL = '/sereus/block-holdings/1.0.0';

/** The most blocks one request may name. */
export const MAX_BLOCKS_PER_HOLDINGS_REQUEST = 512;

/** Room for a full request at 500 bytes a block; a block id is a 43-character digest or a short table path. */
const MAX_HOLDINGS_FRAME_BYTES = 256 * 1024;

// eslint-disable-next-line no-restricted-syntax -- link-independent: a receiver cap on one request frame on a stream the peer already opened; it bounds a peer that opens a stream and never sends, not the dial
const REQUEST_READ_TIMEOUT_MS = 10_000;

/** Inbound streams answered at once. Over it a peer is answered `unavailable` rather than queued. */
const MAX_CONCURRENT_HOLDINGS_STREAMS = 32;

const LABEL = 'Block-holdings';

export interface BlockAtRev {
	readonly blockId: string;
	readonly rev: number;
}

export interface BlockHoldingsRequest {
	/** The storage scope of every block: the control database's, or a strand id. */
	readonly scope: string;
	/** At most {@link MAX_BLOCKS_PER_HOLDINGS_REQUEST}, one per block id, since the answer names ids alone. */
	readonly blocks: readonly BlockAtRev[];
}

export interface BlockHoldingsResponse {
	/** `unavailable`: over the stream cap, an unreadable request, a failed read, or the scope's storage is not open. It says nothing about the blocks. */
	readonly status: 'answered' | 'unavailable';
	/** The ids held at the revision asked or a later one. */
	readonly held: readonly string[];
}

/** `unreachable`: no usable reply. The machine is off, runs a build without this protocol, or refused the asker. */
export type BlockHoldingsAnswer = BlockHoldingsResponse | { readonly status: 'unreachable'; readonly held: readonly [] };

type BlockLatest = Pick<NonNullable<Awaited<ReturnType<IRawStorage['getMetadata']>>>, 'latest'>;

/**
 * Which of `blocks` a machine holds, given what its storage has for them. A block with no committed
 * revision is not held.
 *
 * Only revision numbers are compared, so a forked block, one the two machines took to the same
 * revision with different content, is wrongly reported held (`bug-a-forked-write-reads-as-held`).
 */
export function decideHoldings(metadata: ReadonlyMap<string, BlockLatest | undefined>, blocks: readonly BlockAtRev[]): string[] {
	return blocks
		.filter(({ blockId, rev }) => (metadata.get(blockId)?.latest?.rev ?? -Infinity) >= rev)
		.map(({ blockId }) => blockId);
}

export interface BlockHoldingsServiceOptions {
	/** This machine's raw storage for `scope` if it is open already. Must not open, launch or wake anything. */
	storageOf(scope: string): Pick<IRawStorage, 'getMetadata'> | undefined;
}

/** The answering side, registered on the control node. */
export class BlockHoldingsService {
	private node: Libp2p | undefined;
	private activeStreams = 0;

	constructor(private readonly options: BlockHoldingsServiceOptions) {}

	async initialize(node: Libp2p): Promise<void> {
		// A NAT'd machine is reached over a relayed connection, which libp2p marks limited.
		await node.handle(BLOCK_HOLDINGS_PROTOCOL, async (stream: unknown, connection: unknown) => {
			await this.handleStream(stream as ControlStream, (connection as Connection).remotePeer.toString());
		}, { runOnLimitedConnection: true });
		this.node = node;
	}

	async shutdown(): Promise<void> {
		await this.node?.unhandle(BLOCK_HOLDINGS_PROTOCOL);
		this.node = undefined;
	}

	private async handleStream(stream: ControlStream, remotePeerId: string): Promise<void> {
		if (this.activeStreams >= MAX_CONCURRENT_HOLDINGS_STREAMS) {
			log('refusing %s: %d streams open', remotePeerId, this.activeStreams);
			await replyAndClose(stream, UNAVAILABLE, LABEL);
			return;
		}
		this.activeStreams++;
		try {
			await replyAndClose(stream, await this.answer(stream, remotePeerId), LABEL);
		} finally {
			this.activeStreams--;
		}
	}

	private async answer(stream: ControlStream, remotePeerId: string): Promise<BlockHoldingsResponse> {
		try {
			const request = await readFrame(stream, REQUEST_READ_TIMEOUT_MS);
			if (!isRequest(request)) {
				log('unreadable request from %s', remotePeerId);
				return UNAVAILABLE;
			}
			const storage = this.options.storageOf(request.scope);
			if (!storage) {
				log('%s asked about %s, whose storage is not open here', remotePeerId, request.scope);
				return UNAVAILABLE;
			}
			const held = decideHoldings(await readMetadata(storage, request.blocks), request.blocks);
			log('%s asked about %d block(s) of %s: %d held', remotePeerId, request.blocks.length, request.scope, held.length);
			return { status: 'answered', held };
		} catch (error) {
			log('answering %s failed: %o', remotePeerId, error);
			return UNAVAILABLE;
		}
	}
}

/** Ask the machine with control peer id `peerId`. Never throws: any failure is `unreachable`. */
export async function askBlockHoldings(
	node: Libp2p,
	peerId: string,
	request: BlockHoldingsRequest,
	timeoutMs: number
): Promise<BlockHoldingsAnswer> {
	try {
		return await withDeadline(timeoutMs, `${LABEL} ask of ${peerId}`, async (signal) => {
			const stream = await node.dialProtocol(
				peerIdFromString(peerId), BLOCK_HOLDINGS_PROTOCOL, { runOnLimitedConnection: true, signal });
			const response = await exchangeFrame(
				stream as unknown as ControlStream, signal, request,
				(open) => readFrame(open, timeoutMs), `${LABEL} ask aborted by timeout`);
			if (!isResponse(response)) {
				throw new Error(`Malformed ${LABEL.toLowerCase()} response`);
			}
			return response;
		});
	} catch (error) {
		log('asking %s about %d block(s) of %s failed: %o', peerId, request.blocks.length, request.scope, error);
		return { status: 'unreachable', held: [] };
	}
}

const UNAVAILABLE: BlockHoldingsResponse = { status: 'unavailable', held: [] };

function readFrame(stream: ControlStream, timeoutMs: number): Promise<unknown> {
	return readJsonFrame<unknown>(stream, { maxBytes: MAX_HOLDINGS_FRAME_BYTES, timeoutMs, label: LABEL });
}

async function readMetadata(
	storage: Pick<IRawStorage, 'getMetadata'>,
	blocks: readonly BlockAtRev[]
): Promise<ReadonlyMap<string, BlockLatest | undefined>> {
	return new Map(await Promise.all(blocks.map(
		async ({ blockId }) => [blockId, await storage.getMetadata(blockId)] as const)));
}

function isRequest(value: unknown): value is BlockHoldingsRequest {
	return isObject(value) && typeof value.scope === 'string'
		&& Array.isArray(value.blocks) && value.blocks.length <= MAX_BLOCKS_PER_HOLDINGS_REQUEST
		&& value.blocks.every((block) => isObject(block) && typeof block.blockId === 'string' && typeof block.rev === 'number');
}

function isResponse(value: unknown): value is BlockHoldingsResponse {
	return isObject(value) && (value.status === 'answered' || value.status === 'unavailable')
		&& Array.isArray(value.held) && value.held.every((blockId) => typeof blockId === 'string');
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}
