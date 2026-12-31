/**
 * What a task is, what a task type declares, and what a handler is handed (sereus
 * `docs/cadre/tasks.md`). Stack-free: an app's device and an always-on machine share these.
 */

/** Which of the party's machines may do a task of a type. */
export type Eligibility =
	/** Machines that declare themselves always on: the default. */
	| 'always-on'
	/** Any machine of the party that runs the type's handler, devices included. */
	| 'any';

/** One task, as whoever derives or records it describes it. */
export interface TaskSpec<P = unknown> {
	/** The task type's {@link TaskType.name}. */
	readonly type: string;
	/**
	 * Identifies the task. Two machines that mean the same task must compute the same key; the
	 * runner treats two specs with one key as one task.
	 */
	readonly key: string;
	/** Decides the order of machines. Defaults to {@link key}; give related tasks one value to keep them on one machine. */
	readonly affinity?: string;
	/** The handler's own data. Encoded as JSON when the task is recorded. */
	readonly payload: P;
	/** Epoch ms before which nobody acts. Defaults to now. */
	readonly notBefore?: number;
	/** Epoch ms after which the task is abandoned, done or not. */
	readonly deadline: number;
	/**
	 * The machines that may do this task, by id, in place of its type's {@link Eligibility}: only
	 * those that run the type are ranked. One machine pins the task to it (docs/cadre/tasks.md →
	 * "Naming the eligible machines").
	 */
	readonly eligible?: readonly string[];
}

/** A task as its handler receives it. */
export interface Task<P = unknown> extends TaskSpec<P> {
	/** Derived (computed by every machine) or recorded (a row someone wrote). */
	readonly origin: 'derived' | 'recorded';
	/** How many machines have already tried and failed, by their `TaskDone` rows. */
	readonly failures: number;
}

/** What a handler reports. A throw counts as `failed` with the error's message. */
export type TaskResult =
	| { readonly outcome: 'done'; readonly detail?: string }
	| { readonly outcome: 'failed'; readonly detail: string };

/** Time and timers, injected so a test can run on a virtual clock. */
export interface Clock {
	now(): number;
	setTimer(ms: number, fire: () => void): unknown;
	clearTimer(handle: unknown): void;
}

export interface Logger {
	log(message: string, ...args: unknown[]): void;
	warn(message: string, ...args: unknown[]): void;
}

/**
 * Everything the runner hands a handler. A handler reaches the party's data and the network only
 * through what its app gave the task type when it built it, and through this context, so the
 * same handler can run in an app, in a package an operator loads, or later in a sandbox.
 */
export interface TaskContext extends Logger {
	/** The id of the machine running the handler. */
	readonly machine: string;
	readonly clock: Clock;
	/** Aborted when the runner stops, or the attempt's time runs out. */
	readonly signal: AbortSignal;
}

/** One kind of task an app defines: its rules and its handler. */
export interface TaskType<P = unknown> {
	/** Unique within the app's extension. */
	readonly name: string;
	/** Default `always-on`. */
	readonly eligibility?: Eligibility;
	/**
	 * How long one machine's attempt counts. Another machine waits this long after an attempt
	 * started before trying itself, so it must cover the handler's longest normal run.
	 */
	readonly attemptMs: number;
	/** How many machines may fail before the task is given up. Default: every eligible machine once. */
	readonly maxFailures?: number;
	/** The wait per rank. Defaults to the runner's. */
	readonly slotMs?: number;
	handle(task: Task<P>, context: TaskContext): Promise<TaskResult>;
}

/** What the party's records say about one task. */
export interface TaskStatus {
	readonly key: string;
	readonly state: 'waiting' | 'attempting' | 'done' | 'failed' | 'abandoned';
	/** The machine that did it, is doing it, or failed last. */
	readonly machine?: string;
	readonly at?: number;
	readonly detail?: string;
}
