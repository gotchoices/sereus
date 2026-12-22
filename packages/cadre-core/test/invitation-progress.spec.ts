import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionProgressTracker, ENDED_ACTION_RETENTION_MS } from '../src/action-progress.js';
import { MemoryActionProgressStore } from '../src/action-progress-store.js';
import type { FormationReadinessOutcome } from '../src/formation-readiness-protocol.js';
import {
	INVITATION_ASK_MAX_MS,
	INVITATION_ASK_OFTEN_MS,
	InvitationProgress,
	invitationActionId,
	MAX_INVITATIONS_ASKED_AT_ONCE
} from '../src/invitation-progress.js';
import type { FormationReadinessGap } from '../src/types.js';

/** docs/cadre/action-progress.md → "Invitations". */

const SELF = '12D3KooWBvpz6JpSf4vTeT7v1weVcGJVjhBVHHE4j2VrcKeqDFHS';
const SERVER = '12D3KooWHA9QDCHrzvezCn4oHuqUfDgdwwQaRdn7bMAyenKmofdM';
const LAPTOP = '12D3KooWMD7E7UH4rkCqiFE69n7FNqrKo1Xx3yDUU8JvwtaH39bD';
const HOUR_MS = 60 * 60 * 1_000;

const addrOf = (peerId: string): string => `/dns4/m.example.com/tcp/443/wss/p2p/${peerId}`;

interface Answer {
	outcome: FormationReadinessOutcome;
	gaps: FormationReadinessGap[];
}

const answer = (outcome: FormationReadinessOutcome, ...gaps: FormationReadinessGap[]): Answer => ({ outcome, gaps });

describe('InvitationProgress', () => {
	const store = new MemoryActionProgressStore('party');
	let tracker: ActionProgressTracker;
	let invitations: InvitationProgress;
	let answers: Map<string, Answer | Promise<Answer>>;
	let asked: { at: number; peerId: string }[];

	/** The node as it starts over the records an earlier run kept. */
	function start(): void {
		tracker = new ActionProgressTracker(store, () => {});
		invitations = new InvitationProgress({
			tracker,
			selfPeerId: SELF,
			askSelf: async () => ({ peerId: SELF, self: true, ...await (answers.get(SELF) ?? answer('answerable')) }),
			ask: async (peerId) => {
				asked.push({ at: Date.now(), peerId });
				return { peerId, self: false, ...await (answers.get(peerId) ?? answer('unreachable')) };
			}
		});
		invitations.start();
	}

	/** Publish an invitation naming this machine and `peerIds`, its row held by another machine as it commits. */
	function publish(token: string, peerIds: string[], expiresAtMs?: number): string {
		invitations.names({ token, bootstrap: [SELF, ...peerIds].map(addrOf) });
		invitations.begin(token, expiresAtMs);
		tracker.committedHeld(invitationActionId({ token }));
		return invitations.published(token, expiresAtMs);
	}

	beforeEach(async () => {
		vi.useFakeTimers();
		await store.remove(store.all().keys());
		answers = new Map();
		asked = [];
		start();
	});

	afterEach(() => {
		invitations.stop();
		vi.useRealTimers();
	});

	it('asks often at first and ever less often later, and starts over when a machine it names comes online', async () => {
		publish('t', [SERVER]);
		const begun = Date.now();
		await vi.advanceTimersByTimeAsync(HOUR_MS);
		const waits = asked.map(({ at }, index) => at - (asked[index - 1]?.at ?? begun));
		expect(waits.slice(0, 6)).toEqual([0, 2_000, 4_000, 8_000, 15_000, 15_000]);
		const often = asked.filter(({ at }) => at - begun < INVITATION_ASK_OFTEN_MS).length;
		expect(waits.slice(often, often + 6)).toEqual([15_000, 30_000, 60_000, 120_000, 240_000, INVITATION_ASK_MAX_MS]);

		asked = [];
		const online = Date.now();
		invitations.machineOnline(LAPTOP);
		invitations.machineOnline(SERVER);
		await vi.advanceTimersByTimeAsync(6_000);
		expect(asked.map(({ at }) => at - online)).toEqual([2_000, 6_000]);
	});

	it('finishes on a machine\'s word while the row\'s blocks are still awaited, and settles them for no other action', async () => {
		const block = { scope: 'control', blockId: 'row', rev: 1 };
		const other = tracker.begin('control-writes', 'control', 'held').id;
		tracker.awaitBlocks(other, [block]);
		answers.set(SERVER, answer('gaps', 'invitation-record'));
		invitations.names({ token: 't', bootstrap: [SELF, SERVER, LAPTOP].map(addrOf) });
		invitations.begin('t', undefined);
		const id = invitationActionId({ token: 't' });
		tracker.awaitBlocks(id, [block]);
		invitations.published('t', undefined);
		await vi.advanceTimersByTimeAsync(0);
		// What the asking of the other machines about the block finds must not displace what these two lack.
		tracker.machinesAsked('control', []);
		expect(tracker.get(id)).toMatchObject({
			reached: 'local', pursuing: true, awaiting: [
				{ gap: 'blocks-unheld', count: 1 }, { gap: 'invitation-record', peerId: SERVER }, { gap: 'machine-unreachable', peerId: LAPTOP }
			]
		});

		answers.set(SERVER, answer('answerable'));
		await vi.advanceTimersByTimeAsync(2_000);
		expect(tracker.get(id)).toMatchObject({ reached: 'answerable', outcome: 'finished', awaiting: [], pursuing: false });
		expect(tracker.get(other)).toMatchObject({ reached: 'local', awaiting: [{ gap: 'blocks-unheld', count: 1 }] });
	});

	it('ends an invitation that is used up or out of time, also one that ran out while the node was stopped', async () => {
		const used = publish('used', []);
		expect(tracker.get(used)).toMatchObject({ reached: 'held', awaiting: [{ gap: 'no-other-machine' }], pursuing: false });
		answers.set(SELF, answer('spent'));
		await vi.advanceTimersByTimeAsync(2_000);
		expect(tracker.get(used)).toMatchObject({ outcome: 'expired', reason: 'spent' });

		answers.delete(SELF);
		const late = publish('late', [SERVER], Date.now() + 5_000);
		const later = publish('later', [SERVER], Date.now() + HOUR_MS);
		await vi.advanceTimersByTimeAsync(14_000);
		expect(tracker.get(late)).toMatchObject({ outcome: 'expired', reason: 'expired' });

		invitations.stop();
		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(tracker.get(later)?.outcome).toBeUndefined();
		start();
		expect(tracker.get(later)).toMatchObject({ outcome: 'expired', reason: 'expired' });
	});

	it('waits for a machine it names that the cadre does not count yet, as one just claimed', async () => {
		answers.set(SERVER, answer('gaps', 'invitation-record'));
		invitations.names({ token: 't', bootstrap: [SELF, SERVER].map(addrOf) });
		invitations.begin('t', undefined);
		const id = invitationActionId({ token: 't' });
		tracker.setHasOtherMachine(false);
		tracker.awaitBlocks(id, [{ scope: 'control', blockId: 'row', rev: 1 }]);
		tracker.setHasOtherMachine(false);
		expect(tracker.get(id)).toMatchObject({ awaiting: [{ gap: 'blocks-unheld', count: 1 }], pursuing: true });
		invitations.published('t', undefined);
		await vi.advanceTimersByTimeAsync(0);
		expect(tracker.get(id)).toMatchObject({
			awaiting: [{ gap: 'blocks-unheld', count: 1 }, { gap: 'invitation-record', peerId: SERVER }], pursuing: true
		});
	});

	it('stays on record as ready for as long as it can be redeemed', async () => {
		answers.set(SERVER, answer('answerable'));
		const id = publish('t', [SERVER], Date.now() + 2 * ENDED_ACTION_RETENTION_MS);
		await vi.advanceTimersByTimeAsync(ENDED_ACTION_RETENTION_MS + HOUR_MS);
		start();
		expect(tracker.get(id)?.outcome).toBe('finished');
		await vi.advanceTimersByTimeAsync(ENDED_ACTION_RETENTION_MS);
		start();
		expect(tracker.get(id)).toBeUndefined();
	});

	it('asks about at most eight invitations at once', async () => {
		let release!: (given: Answer) => void;
		answers.set(SERVER, new Promise((resolve) => { release = resolve; }));
		const ids = Array.from({ length: MAX_INVITATIONS_ASKED_AT_ONCE + 2 }, (_, index) => publish(`t${index}`, [SERVER]));
		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(asked).toHaveLength(MAX_INVITATIONS_ASKED_AT_ONCE);
		release(answer('answerable'));
		await vi.advanceTimersByTimeAsync(0);
		expect(ids.map((id) => tracker.get(id)?.outcome)).toEqual(ids.map(() => 'finished'));
	});

	it('takes only the word of machines the invitation still names, asking again after it had finished', async () => {
		answers.set(SERVER, answer('answerable'));
		const id = publish('t', [SERVER]);
		await vi.advanceTimersByTimeAsync(0);
		expect(tracker.get(id)?.outcome).toBe('finished');

		invitations.names({ token: 't', bootstrap: [LAPTOP].map(addrOf) });
		expect(tracker.get(id)).toMatchObject({ reached: 'held', pursuing: true });
		let release!: (given: Answer) => void;
		answers.set(LAPTOP, new Promise((resolve) => { release = resolve; }));
		await vi.advanceTimersByTimeAsync(2_000);
		invitations.names({ token: 't', bootstrap: [SELF].map(addrOf) });
		release(answer('answerable'));
		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(tracker.get(id)).toMatchObject({ reached: 'held', awaiting: [{ gap: 'no-other-machine' }], pursuing: false });
		expect(tracker.get(id)?.outcome).toBeUndefined();
	});
});
