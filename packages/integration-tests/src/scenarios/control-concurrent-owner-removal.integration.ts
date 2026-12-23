/**
 * Two owners, each on its own connected machine, remove each other's owner key at the same time:
 * exactly one removal commits, the other is refused by name, and the cadre keeps an owner.
 *
 * `OwnerKey.MinOneOwner` counts the rows the writing machine holds, so before the removals reach
 * each other both pass it. What makes them conflict is the removal number each claims in
 * `Revocation` (`ControlDatabase.deleteOwnerKey`), so this needs two real machines of one control
 * cohort. WHICH ONE WINS IS NOT DETERMINISTIC: nothing here names a winner.
 */

import { describe, it, expect } from 'vitest';
import type { CadreNode } from '@serfab/cadre-core';
import { bootConnectedPair, createTestOwnerKey, describeOutcomes, waitUntil } from '../harness/index.js';

/** Cross-machine convergence budget; the wait's timeout is the failure. */
const CONVERGE_MS = 30_000;

const ownersOf = async (node: CadreNode): Promise<string[]> => [...await node.getControlDatabase()!.getOwnerKeys()].sort();

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Boot a pair in which A and B each sign with an owner key of their own, and both list both keys. */
async function withTwoOwners(label: string, body: (a: CadreNode, b: CadreNode, keyA: string, keyB: string) => Promise<void>): Promise<void> {
	const pair = await bootConnectedPair(label);
	try {
		const ownerB = createTestOwnerKey();
		const keyA = pair.A.getOwnerSigner()!.publicKey;
		expect(await pair.A.addOwner(ownerB.publicKey)).toBe(true);
		const both = [keyA, ownerB.publicKey].sort();
		await waitUntil(async () => JSON.stringify([await ownersOf(pair.A), await ownersOf(pair.B)]) === JSON.stringify([both, both]), {
			timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'both machines list both owner keys',
		});
		await pair.B.useOwnerSigner(ownerB.signer);
		await body(pair.A, pair.B, keyA, ownerB.publicKey);
	} finally {
		await Promise.allSettled([pair.B.stop(), pair.A.stop()]);
	}
}

/** `node` removes `key` as an app's confirm step does, keeping every row the key vouched. */
async function removeKeepingDependents(node: CadreNode, key: string): Promise<boolean> {
	const plan = await node.planOwnerKeyRemoval(key);
	return (await node.removeOwner(key, { revouch: plan.dependents })).removed;
}

/** One removal committed, the other was refused by name, and both machines settle on the one owner left. */
async function expectOneOwnerLeft(a: CadreNode, b: CadreNode, outcomes: PromiseSettledResult<boolean>[]): Promise<void> {
	await waitUntil(async () => {
		const [ownersA, ownersB] = [await ownersOf(a), await ownersOf(b)];
		return ownersA.length <= 1 && JSON.stringify(ownersA) === JSON.stringify(ownersB);
	}, { timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'both machines agree on the owners left' });
	expect(await ownersOf(a), describeOutcomes(outcomes)).toHaveLength(1);

	const refused = outcomes.filter((outcome) => outcome.status === 'rejected');
	expect(refused, describeOutcomes(outcomes)).toHaveLength(1);
	expect(refused[0]!.reason).toMatchObject({
		name: 'OwnerKeyRemovalRefusedError', code: expect.stringMatching(/^(not-an-owner|last-owner)$/),
	});
}

describe('Two owners remove each other at the same time', () => {
	it('keeps one owner when both removals start in the same tick', async () => {
		await withTwoOwners('mutual-owner-removal', async (a, b, keyA, keyB) => {
			const signerA = a.getOwnerSigner()!;
			const signerB = b.getOwnerSigner()!;
			const remove = (node: CadreNode, signer: typeof signerA, key: string): Promise<boolean> =>
				signer.approve({ partyId: node.partyId, action: 'remove the other owner' }, (sign) =>
					node.getControlDatabase()!.deleteOwnerKey(key, signer.publicKey, sign));
			await expectOneOwnerLeft(a, b, await Promise.allSettled([remove(a, signerA, keyB), remove(b, signerB, keyA)]));
		});
	}, 150_000);

	// B re-vouches its own machine row before it removes A's key, so A starts later to meet it (GitHub #92).
	it.each([0, 100])('keeps one owner when removeOwner starts on A %i ms after B', async (delayMs) => {
		await withTwoOwners(`mutual-remove-owner-${delayMs}`, async (a, b, keyA, keyB) => {
			await expectOneOwnerLeft(a, b, await Promise.allSettled([
				removeKeepingDependents(b, keyA),
				sleep(delayMs).then(() => removeKeepingDependents(a, keyB)),
			]));
		});
	}, 150_000);
});
