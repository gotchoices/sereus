/**
 * The tables the runner keeps, as table declarations an app places inside its own extension's
 * `declare schema <id> { … }` (docs/cadre/tasks.md → "Tables"). They live in the app's
 * extension rather than one of their own, so a party installs one extension per app, and one
 * app's tasks are not visible to another.
 *
 * One writer per row, except where a row is keyed by the task alone and the writer is whoever
 * recorded it (docs/cadre/extensions.md → "Give each row one writer").
 *
 * The app's extension carries the version tag, on a table of its own. A change here changes the
 * app's schema, so the app raises its version when {@link TASK_TABLES_VERSION} changes.
 */

/** Raised with every change to {@link TASK_TABLES}. */
export const TASK_TABLES_VERSION = 2;

/** The table names, unqualified. Prefixed so they cannot meet an app's own tables. */
export const TASK_TABLE = {
	worker: 'TaskWorker',
	task: 'TaskRecord',
	attempt: 'TaskAttempt',
	done: 'TaskDone',
} as const;

export const TASK_TABLES = `
	table ${TASK_TABLE.worker} (
		Machine text,
		AlwaysOn integer not null,
		Types text not null,
		At integer not null,
		primary key (Machine)
	);
	table ${TASK_TABLE.task} (
		Key text,
		Type text not null,
		Affinity text not null,
		Payload text not null,
		NotBefore integer not null,
		Deadline integer not null,
		Eligible text null,
		RecordedBy text not null,
		At integer not null,
		primary key (Key)
	);
	table ${TASK_TABLE.attempt} (
		Key text,
		Machine text,
		At integer not null,
		Until integer not null,
		primary key (Key, Machine)
	);
	table ${TASK_TABLE.done} (
		Key text,
		Machine text,
		At integer not null,
		Outcome text,
		Detail text null,
		primary key (Key, Machine, Outcome)
	);
`;

/** A machine that runs task handlers, written by that machine. `Types` is a JSON array of type names. */
export interface WorkerRow {
	Machine: string;
	AlwaysOn: number;
	Types: string;
	At: number;
}
/** A recorded task, written by whoever recorded it. `Payload` is JSON; `Eligible`, when present, a JSON array of machine ids. */
export interface TaskRow {
	Key: string;
	Type: string;
	Affinity: string;
	Payload: string;
	NotBefore: number;
	Deadline: number;
	Eligible: string | null;
	RecordedBy: string;
	At: number;
}
/** One machine's attempt at a task, written by that machine. */
export interface AttemptRow {
	Key: string;
	Machine: string;
	At: number;
	Until: number;
}
export type DoneOutcome = 'done' | 'failed' | 'abandoned';
/** One machine's result for a task, written by that machine: one row per outcome, so recording a task given up keeps the failure before it. */
export interface DoneRow {
	Key: string;
	Machine: string;
	At: number;
	Outcome: DoneOutcome;
	Detail: string | null;
}
