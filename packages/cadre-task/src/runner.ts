/**
 * The runner: one per app per machine. It publishes this machine's worker row, takes tasks as
 * they are derived or recorded, waits each one's turn, and runs the handler when the turn comes
 * and nobody has done the task (docs/design/cadre-task.md → "Doing a task").
 */
import type { Clock, Logger, TaskSpec, TaskStatus, TaskType } from './types.js';
import type { TaskStore } from './store.js';

export interface TaskRunnerOptions {
	readonly store: TaskStore;
	/** This machine's id, as other machines' rankings name it. */
	readonly machine: string;
	/** Whether this machine is always on, for task types whose eligibility is `always-on`. */
	readonly alwaysOn: boolean;
	/** The task types this machine runs. Another machine's types may differ. */
	readonly types: readonly TaskType<never>[];
	readonly clock: Clock;
	/** The wait per rank for a type that sets none. */
	readonly slotMs?: number;
	readonly log?: Logger;
}

export interface TaskRunner {
	/** Publishes this machine's worker row and picks up recorded tasks already waiting. */
	start(): Promise<void>;
	/**
	 * A task this machine computed from data every machine holds. The others compute the same
	 * spec and key; nothing is written until a machine attempts it.
	 */
	derive(spec: TaskSpec): void;
	/** Writes the task down, for whichever machine's turn comes first. */
	record(spec: TaskSpec): Promise<void>;
	/** What the party's records say about a task. */
	status(key: string): Promise<TaskStatus>;
	/** Stops waiting and aborts running handlers. Resolves when they have returned. */
	stop(): Promise<void>;
}

export function createTaskRunner(_options: TaskRunnerOptions): TaskRunner {
	throw new Error('cadre-task: createTaskRunner is not implemented yet');
}
