/**
 * What a commit's durability report says about the machines that hold it: the rules strand commits
 * (`strand-commit-durability.ts`) and control commits (`control-commit-durability.ts`) share.
 */
import { durabilityRank } from '@optimystic/db-core';
import type { WriteDurability } from '@optimystic/db-core';

/**
 * `majority` counts: a strict majority of a cohort of at least two is at least two machines, so
 * the write survives this one stopping. A torn commit does not, though it can succeed as `majority`
 * (Optimystic clamps a torn `full` to it): its abandoned blocks are held by nobody. The one place
 * this rule lives; apps read the field.
 */
export function isHeldElsewhere(overall: WriteDurability | undefined): boolean {
	return overall !== undefined
		&& durabilityRank(overall.quorum) >= durabilityRank('majority')
		&& (overall.torn?.length ?? 0) === 0;
}

/** Whether the answer says this member holds the write: it is in the cohort, and not among those that did not confirm. */
export function isConfirmedBy(answer: WriteDurability | undefined, peerId: string): boolean {
	return answer?.cohortPeerIds?.includes(peerId) === true && answer.unconfirmed?.includes(peerId) !== true;
}

/**
 * Those of `machines` not confirmed to hold the commit: none once it is {@link isHeldElsewhere}.
 * With no `cohortPeerIds` the answering layer could not name the cohort, so no machine is
 * confirmed and every one is listed. `peerIdOf` gives a machine's id in the network the commit ran on.
 *
 * NOTE: reads the scalars, which describe the weakest answer, and ignores `otherCohorts`, so a
 * machine that another cohort's answer shows holding one block can be listed although that block
 * reached it. The list over-reports; {@link isHeldElsewhere} stays the answer to survival. If an
 * app ever needs the list per block, walk `otherCohorts` here.
 */
export function machinesAwaited<T>(
	overall: WriteDurability | undefined,
	machines: readonly T[],
	peerIdOf: (machine: T) => string
): readonly T[] {
	if (isHeldElsewhere(overall)) {
		return Object.freeze([]);
	}
	return Object.freeze(machines.filter((machine) => !isConfirmedBy(overall, peerIdOf(machine))));
}
