/**
 * The order of machines for a task, by rendezvous hashing (docs/design/cadre-task.md → "Who does a
 * task"): each machine's score is a hash of the affinity key and the machine id, highest first.
 * Every machine computes the same order from the same inputs, with no messages.
 */

/** The machine ids in the order they act on a task with this affinity key. Ties break by id. */
export function rankMachines(_affinity: string, _machines: readonly string[]): string[] {
	throw new Error('cadre-task: rankMachines is not implemented yet');
}

/**
 * How long `machine` waits past a task's not-before time: one slot for each machine ranked above
 * it that this machine counts as up. Undefined when `machine` is not in the order.
 */
export function turnDelay(_order: readonly string[], _machine: string, _slotMs: number, _isUp?: (machine: string) => boolean): number | undefined {
	throw new Error('cadre-task: turnDelay is not implemented yet');
}
