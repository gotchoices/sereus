import { describe, it, expect } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { CadreNode } from '../src/cadre-node.js';
import type { PeerJoinBackfillResult } from '../src/peer-join-backfill.js';

/**
 * **What this protects: a control block the claimed node REFUSED is not forgotten by the retry
 * `CadreNode.claimNode` makes after it.**
 *
 * The claim waits for the claimed node to take this machine's control database and reports
 * whether it did, retrying a run that left blocks unaccounted for (a chunk whose transport
 * failed). A refusal is a different answer, and `PeerJoinBackfill` remembers it: a refused
 * revision is not offered to that peer again until the local revision moves, and counts as
 * `alreadyHeld` on every later run, told apart only by `refusedEarlier`. So the retry's own run
 * reports every block it offered accepted, with the refused one still absent on the node — and an
 * implementation that did not read that count would report `holdsControlDatabase: true` over a node
 * that cannot write.
 *
 * Driven on the private method with a `PeerJoinBackfill` double, because the refusal cannot be
 * provoked from outside: a real receiver refuses a block only on a malformed push or a commit
 * proof it rejects. `peer-join-backfill.spec.ts` owns the memo rule this depends on.
 */
describe('claimNode carries a refused control block across the catch-up retry', () => {
	const clean = (over: Partial<PeerJoinBackfillResult> = {}): PeerJoinBackfillResult => ({
		offered: 0, alreadyHeld: 0, refusedEarlier: 0, accepted: 0, rejected: [], uncommitted: 0, unmaterialized: 0,
		capped: 0, oversized: [], denied: false, failed: false, ...over,
	});

	it('reports blocks-refused when a later run reports the store fully accepted', async () => {
		const claimed = peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
		// A refusal beside a chunk that never landed: 3 offered, 1 accepted, 1 refused — so one block
		// got no verdict and the run IS worth retrying. The retry then pushes that block and nothing
		// else, and the refused one is among its `alreadyHeld`.
		const runs: PeerJoinBackfillResult[] = [
			clean({ offered: 3, accepted: 1, rejected: ['refused-block'] }),
			clean({ offered: 1, accepted: 1, alreadyHeld: 2, refusedEarlier: 1 }),
		];
		const node = new CadreNode({ controlNetwork: { partyId: 'p', bootstrapNodes: [] }, nodeClass: 'device' });
		const internals = node as unknown as {
			_running: boolean;
			controlBackfill: { forceCatchUpPeer: () => Promise<PeerJoinBackfillResult> };
			identifiedControlPeers: Set<string>;
			pushControlDatabaseToClaimedNode(peerId: string, endsAt: number): Promise<unknown>;
		};
		internals._running = true;
		internals.controlBackfill = { forceCatchUpPeer: async () => runs.shift() ?? clean() };
		// The node is already back: what this case drives is the push, not the wait for the restart.
		internals.identifiedControlPeers.add(claimed);

		const result = await internals.pushControlDatabaseToClaimedNode(claimed, Date.now() + 30_000);

		expect(runs).toHaveLength(0); // the retry ran, and it is the run that itself had nothing refused
		expect(result).toEqual({ holdsControlDatabase: false, incomplete: 'blocks-refused', offered: 4, accepted: 2 });
	});
});
