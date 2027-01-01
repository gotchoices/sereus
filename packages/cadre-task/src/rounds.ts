/**
 * Keys for work done again and again: `<prefix><round>`, where each round is one task
 * (packages/cadre-task/README.md → "Choosing keys").
 */
import type { DoneRow } from './schema.js';

/**
 * The round of the next task under `keyPrefix`: one past the highest round settled (done or given
 * up) among `results`, or 0. A machine that missed an earlier round counts on from the latest one
 * it knows, so machines that know the latest round agree, whatever else each has missed. Keys
 * under the prefix that do not end in a round are ignored.
 */
export function nextRound(results: readonly DoneRow[], keyPrefix: string): number {
	let next = 0;
	for (const r of results) {
		const suffix = r.Key.startsWith(keyPrefix) ? r.Key.slice(keyPrefix.length) : '';
		if (r.Outcome !== 'failed' && /^\d+$/.test(suffix)) {
			next = Math.max(next, Number(suffix) + 1);
		}
	}
	return next;
}
