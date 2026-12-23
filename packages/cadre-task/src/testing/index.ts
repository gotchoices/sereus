/**
 * `@serfab/cadre-task/testing`: an in-memory store several runners can share, standing in for a
 * party's replicated extension tables, and a virtual clock. For an app's own tests of its task
 * types, and this package's.
 */
import type { TaskStore } from '../store.js';
import type { Clock } from '../types.js';

/**
 * Rows shared by every runner given a view of it. A view may be held back from seeing the others'
 * writes, to stand for machines that cannot reach each other or replication that is slow.
 */
export interface MemoryTaskStore {
	/** The store one machine's runner uses. */
	view(machine: string): TaskStore;
	/** Whether `machine` sees writes made by machines other than itself. */
	partition(machine: string, isolated: boolean): void;
}

export function createMemoryTaskStore(): MemoryTaskStore {
	throw new Error('cadre-task: createMemoryTaskStore is not implemented yet');
}

/** A clock that moves only when told to, firing timers in order. */
export interface VirtualClock extends Clock {
	advance(ms: number): Promise<void>;
}

export function createVirtualClock(_startMs?: number): VirtualClock {
	throw new Error('cadre-task: createVirtualClock is not implemented yet');
}
