/**
 * The runner: one per app per machine. It publishes this machine's worker row, takes tasks as
 * they are derived or recorded, waits each one's turn, and runs the handler when the turn comes
 * and nobody has done the task (docs/cadre/tasks.md → "Doing a task").
 */
import { describeThrown } from '@serfab/cadre-core';
import { rankMachines } from './rank.js';
import { TASK_DEFAULTS } from './defaults.js';
import { decideTurn, type TurnDecision } from './turn.js';
import type { DoneOutcome, TaskRow, WorkerRow } from './schema.js';
import type { TaskStore } from './store.js';
import type { Clock, Logger, Task, TaskContext, TaskResult, TaskSpec, TaskStatus, TaskType } from './types.js';

export interface TaskRunnerOptions {
	readonly store: TaskStore;
	/** This machine's id, as other machines' rankings name it. */
	readonly machine: string;
	/** Whether this machine is always on, for task types whose eligibility is `always-on`. */
	readonly alwaysOn: boolean;
	/** The task types this machine runs. Another machine's types may differ. */
	/** Each type has its own payload type; the runner passes payloads through untouched. */
	readonly types: readonly TaskType<never>[];
	readonly clock: Clock;
	/** The wait per rank for a type that sets none. */
	readonly slotMs?: number;
	/** How often the runner re-reads recorded tasks with no change heard. */
	readonly backstopMs?: number;
	/** Whether another machine counts as up. Absent: every machine does. */
	readonly isUp?: (machine: string) => boolean;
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

/** One task this machine is following. */
interface Followed {
	readonly task: Task;
	readonly type: TaskType<unknown>;
	timer?: unknown;
	/** A turn is being taken now; a wake that arrives meanwhile runs once after it. */
	busy: boolean;
	again: boolean;
}

const silent: Logger = { log: () => undefined, warn: () => undefined };

export function createTaskRunner(options: TaskRunnerOptions): TaskRunner {
	return new Runner(options);
}

class Runner implements TaskRunner {
	private readonly types = new Map<string, TaskType<unknown>>();
	private readonly followed = new Map<string, Followed>();
	/** Keys settled here, with the deadline after which they are forgotten. */
	private readonly settled = new Map<string, number>();
	private readonly running = new Set<Promise<void>>();
	private readonly stopping = new AbortController();
	private readonly log: Logger;
	private unwatch?: () => void;
	private backstop?: unknown;

	constructor(private readonly options: TaskRunnerOptions) {
		for (const type of options.types) {
			if (this.types.has(type.name)) {
				throw new Error(`cadre-task: two task types are named '${type.name}'`);
			}
			this.types.set(type.name, type as unknown as TaskType<unknown>);
		}
		this.log = options.log ?? silent;
	}

	async start(): Promise<void> {
		await this.options.store.putWorker(this.workerRow());
		this.unwatch = this.options.store.watch(() => this.onChange());
		await this.pickUpRecorded();
		this.armBackstop();
	}

	derive(spec: TaskSpec): void {
		this.follow(spec, 'derived');
	}

	async record(spec: TaskSpec): Promise<void> {
		const row: TaskRow = {
			Key: spec.key,
			Type: spec.type,
			Affinity: spec.affinity ?? spec.key,
			Payload: JSON.stringify(spec.payload ?? null),
			NotBefore: spec.notBefore ?? this.now(),
			Deadline: spec.deadline,
			PinnedTo: spec.pinnedTo ?? null,
			RecordedBy: this.options.machine,
			At: this.now(),
		};
		await this.options.store.putTask(row);
		this.follow(specFromRow(row), 'recorded');
	}

	async status(key: string): Promise<TaskStatus> {
		const [results, attempts] = await Promise.all([this.options.store.results(key), this.options.store.attempts(key)]);
		const settled = results.find((r) => r.Outcome !== 'failed');
		if (settled) {
			return { key, state: settled.Outcome, machine: settled.Machine, at: settled.At, ...(settled.Detail ? { detail: settled.Detail } : {}) };
		}
		const live = attempts.filter((a) => a.Until > this.now() && !results.some((r) => r.Machine === a.Machine));
		if (live.length > 0) {
			const latest = live.reduce((a, b) => (b.At > a.At ? b : a));
			return { key, state: 'attempting', machine: latest.Machine, at: latest.At };
		}
		const failed = results.filter((r) => r.Outcome === 'failed');
		if (failed.length > 0) {
			const latest = failed.reduce((a, b) => (b.At > a.At ? b : a));
			return { key, state: 'failed', machine: latest.Machine, at: latest.At, ...(latest.Detail ? { detail: latest.Detail } : {}) };
		}
		return { key, state: 'waiting' };
	}

	async stop(): Promise<void> {
		this.stopping.abort(new Error('cadre-task: the runner stopped'));
		this.unwatch?.();
		if (this.backstop !== undefined) {
			this.options.clock.clearTimer(this.backstop);
		}
		for (const f of this.followed.values()) {
			this.clearWake(f);
		}
		this.followed.clear();
		await Promise.all([...this.running]);
	}

	private now(): number {
		return this.options.clock.now();
	}

	private workerRow(): WorkerRow {
		return {
			Machine: this.options.machine,
			AlwaysOn: this.options.alwaysOn ? 1 : 0,
			Types: JSON.stringify([...this.types.keys()].sort()),
			At: this.now(),
		};
	}

	/** Start following a task, unless this machine already is, settled it, or cannot run it. */
	private follow(spec: TaskSpec, origin: Task['origin']): void {
		if (this.stopping.signal.aborted || this.followed.has(spec.key) || this.settled.has(spec.key)) {
			return;
		}
		const type = this.types.get(spec.type);
		if (!type) {
			this.log.log('task %s: this machine does not run type %s', spec.key, spec.type);
			return;
		}
		if (!this.eligibleHere(spec, type)) {
			return;
		}
		// With no not-before time, turns count from when this machine learned of the task.
		const f: Followed = { task: { ...spec, notBefore: spec.notBefore ?? this.now(), origin, failures: 0 }, type, busy: false, again: false };
		this.followed.set(spec.key, f);
		this.wake(f);
	}

	private eligibleHere(spec: TaskSpec, type: TaskType<unknown>): boolean {
		if (spec.pinnedTo !== undefined) {
			return spec.pinnedTo === this.options.machine;
		}
		return (type.eligibility ?? 'always-on') === 'any' || this.options.alwaysOn;
	}

	/** Take a turn now, or once the turn in progress ends. */
	private wake(f: Followed): void {
		if (f.busy) {
			f.again = true;
			return;
		}
		this.clearWake(f);
		f.busy = true;
		this.track(this.takeTurn(f).finally(() => {
			f.busy = false;
			if (f.again && this.followed.get(f.task.key) === f) {
				f.again = false;
				this.wake(f);
			}
		}));
	}

	private track(work: Promise<void>): void {
		const settled = work.catch((error: unknown) => this.log.warn('cadre-task: a turn failed: %s', describeThrown(error)));
		this.running.add(settled);
		void settled.finally(() => this.running.delete(settled));
	}

	private clearWake(f: Followed): void {
		if (f.timer !== undefined) {
			this.options.clock.clearTimer(f.timer);
			delete f.timer;
		}
	}

	private async takeTurn(f: Followed): Promise<void> {
		if (this.stopping.signal.aborted) {
			return;
		}
		const decision = await this.decide(f);
		if (this.stopping.signal.aborted) {
			return;
		}
		switch (decision.kind) {
			case 'wait':
				f.timer = this.options.clock.setTimer(Math.max(0, decision.at - this.now()), () => this.wake(f));
				return;
			case 'drop':
				this.log.log('task %s: %s', f.task.key, decision.reason);
				this.forget(f);
				return;
			case 'abandon':
				await this.writeResult(f, 'abandoned', decision.reason);
				this.forget(f);
				return;
			case 'act':
				await this.act(f);
				return;
		}
	}

	private async decide(f: Followed): Promise<TurnDecision> {
		const { store } = this.options;
		const [workers, attempts, results] = await Promise.all([store.workers(), store.attempts(f.task.key), store.results(f.task.key)]);
		const order = rankMachines(f.task.affinity ?? f.task.key, this.eligibleMachines(f, workers));
		return decideTurn({
			me: this.options.machine,
			order,
			notBefore: f.task.notBefore ?? this.now(),
			deadline: f.task.deadline,
			attempts,
			results,
			now: this.now(),
			slotMs: f.type.slotMs ?? this.options.slotMs ?? TASK_DEFAULTS.slotMs,
			maxFailures: f.type.maxFailures ?? order.length,
			derived: f.task.origin === 'derived',
			...(this.options.isUp ? { isUp: this.options.isUp } : {}),
		});
	}

	/** The machines that may do this task, by their worker rows. This machine counts whether or not its own row has been read back. */
	private eligibleMachines(f: Followed, workers: readonly WorkerRow[]): string[] {
		if (f.task.pinnedTo !== undefined) {
			return [f.task.pinnedTo];
		}
		const anyMachine = (f.type.eligibility ?? 'always-on') === 'any';
		const others = workers
			.filter((w) => w.Machine !== this.options.machine)
			.filter((w) => runsType(w, f.task.type) && (anyMachine || w.AlwaysOn === 1))
			.map((w) => w.Machine);
		return [...others, this.options.machine];
	}

	private async act(f: Followed): Promise<void> {
		const started = this.now();
		const until = started + f.type.attemptMs;
		await this.options.store.putAttempt({ Key: f.task.key, Machine: this.options.machine, At: started, Until: until });
		const results = await this.options.store.results(f.task.key);
		if (this.stopping.signal.aborted) {
			// Stopped before the work began: the attempt runs out, as for a machine that died.
			return;
		}
		const task: Task = { ...f.task, failures: results.filter((r) => r.Outcome === 'failed').length };
		const result = await this.runHandler(f.type, task, until);
		await this.writeResult(f, result.outcome, result.detail);
		if (result.outcome === 'done') {
			this.log.log('task %s: done', f.task.key);
			this.forget(f);
			return;
		}
		this.log.warn('task %s failed here: %s', f.task.key, result.detail);
		// Decide once more: this machine drops a recorded task, and stays with a derived one until
		// another machine settles it or it is this machine's turn to record it given up.
		f.again = true;
	}

	/** Runs the handler under a signal that aborts when the runner stops or the attempt's time runs out. */
	private async runHandler(type: TaskType<unknown>, task: Task, until: number): Promise<TaskResult> {
		const attempt = new AbortController();
		const onStop = (): void => attempt.abort(this.stopping.signal.reason);
		this.stopping.signal.addEventListener('abort', onStop, { once: true });
		const timer = this.options.clock.setTimer(Math.max(0, until - this.now()), () => attempt.abort(new Error('cadre-task: the attempt ran out of time')));
		const context: TaskContext = {
			machine: this.options.machine,
			clock: this.options.clock,
			signal: attempt.signal,
			log: (message, ...args) => this.log.log(`[${task.type}] ${message}`, ...args),
			warn: (message, ...args) => this.log.warn(`[${task.type}] ${message}`, ...args),
		};
		try {
			return await type.handle(task, context);
		} catch (error) {
			return { outcome: 'failed', detail: describeThrown(error) };
		} finally {
			this.options.clock.clearTimer(timer);
			this.stopping.signal.removeEventListener('abort', onStop);
		}
	}

	private async writeResult(f: Followed, outcome: DoneOutcome, detail: string | undefined): Promise<void> {
		await this.options.store.putResult({ Key: f.task.key, Machine: this.options.machine, At: this.now(), Outcome: outcome, Detail: detail ?? null });
	}

	private forget(f: Followed): void {
		this.clearWake(f);
		if (this.followed.get(f.task.key) === f) {
			this.followed.delete(f.task.key);
		}
		this.settled.set(f.task.key, f.task.deadline);
	}

	/** Another machine's rows may have arrived: pick up new recorded tasks, and re-decide the ones followed. */
	private onChange(): void {
		if (this.stopping.signal.aborted) {
			return;
		}
		this.track(this.pickUpRecorded());
		for (const f of this.followed.values()) {
			this.wake(f);
		}
	}

	private async pickUpRecorded(): Promise<void> {
		this.forgetExpired();
		for (const row of await this.options.store.openTasks()) {
			this.follow(specFromRow(row), 'recorded');
		}
	}

	private forgetExpired(): void {
		const now = this.now();
		for (const [key, deadline] of this.settled) {
			if (deadline < now) {
				this.settled.delete(key);
			}
		}
	}

	private armBackstop(): void {
		const every = this.options.backstopMs ?? TASK_DEFAULTS.backstopMs;
		this.backstop = this.options.clock.setTimer(every, () => {
			this.onChange();
			if (!this.stopping.signal.aborted) {
				this.armBackstop();
			}
		});
	}
}

function runsType(worker: WorkerRow, type: string): boolean {
	try {
		const types: unknown = JSON.parse(worker.Types);
		return Array.isArray(types) && types.includes(type);
	} catch {
		// A row this machine cannot read names no type it can rely on; the task is ranked without that machine.
		return false;
	}
}

function specFromRow(row: TaskRow): TaskSpec {
	return {
		type: row.Type,
		key: row.Key,
		affinity: row.Affinity,
		payload: JSON.parse(row.Payload) as unknown,
		notBefore: row.NotBefore,
		deadline: row.Deadline,
		...(row.PinnedTo !== null ? { pinnedTo: row.PinnedTo } : {}),
	};
}
