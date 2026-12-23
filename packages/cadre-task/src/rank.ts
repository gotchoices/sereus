/**
 * The order of machines for a task, by rendezvous hashing (docs/design/cadre-task.md → "Who does a
 * task"): each machine's score is a hash of the affinity key and the machine id, highest first.
 * Every machine computes the same order from the same inputs, with no messages.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const encoder = new TextEncoder();

/** One machine's score for one affinity key, as hex so scores compare as strings. */
function score(affinity: string, machine: string): string {
	return bytesToHex(sha256(encoder.encode(`${affinity}\u0000${machine}`)));
}

/** The machine ids in the order they act on a task with this affinity key. Ties break by id. */
export function rankMachines(affinity: string, machines: readonly string[]): string[] {
	const scored = [...new Set(machines)].map((machine) => ({ machine, score: score(affinity, machine) }));
	scored.sort((a, b) => compareDescending(a.score, b.score) || compareDescending(a.machine, b.machine));
	return scored.map((s) => s.machine);
}

function compareDescending(a: string, b: string): number {
	return a < b ? 1 : a > b ? -1 : 0;
}

/**
 * How long `machine` waits past a task's base time: one slot for each machine ranked above it
 * that this machine counts as up. Undefined when `machine` is not in the order.
 */
export function turnDelay(order: readonly string[], machine: string, slotMs: number, isUp?: (machine: string) => boolean): number | undefined {
	const at = order.indexOf(machine);
	if (at < 0) {
		return undefined;
	}
	const ahead = order.slice(0, at).filter((m) => !isUp || isUp(m)).length;
	return ahead * slotMs;
}
