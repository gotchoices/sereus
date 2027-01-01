/**
 * The runner: one per app per machine. It publishes this machine's worker row, takes tasks as
 * they are derived or recorded, waits each one's turn, and runs the handler when the turn comes
 * and nobody has done the task (docs/cadre/tasks.md → "Doing a task"). Given peers, it also tells
 * the reachable machines what it starts and finishes, and asks before acting
 * (docs/cadre/tasks.md → "Messages between machines").
 */
import { describeThrown } from '@serfab/cadre-core';
import { rankMachines } from './rank.js';
import { TASK_DEFAULTS } from './defaults.js';
import { decideTurn, type TurnDecision } from './turn.js';
import type { AttemptRow, DoneOutcome, DoneRow, TaskRow, WorkerRow } from './schema.js';
import { decodeTaskMessage, decodeTaskRows, encodeTaskMessage, type TaskPeers, type TaskRows } from './peers.js';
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
	/** The party's other machines, for messages that reach them before the rows do. Absent: rows only. */
	readonly peers?: TaskPeers;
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
	/** What the party's records say about a task, with what other machines sent that the store does not have yet. */
	status(key: string): Promise<TaskStatus>;
	/**
	 * Every result this machine knows of for the keys that start with `keyPrefix`: its store's rows,
	 * and those other machines sent by message that the store does not have yet. Count rounds from
	 * this rather than from the store alone (docs/cadre/tasks.md → "Choosing keys").
	 */
	results(keyPrefix: string): Promise<DoneRow[]>;
	/**
	 * Replaces the task types this machine runs, as when an app's code arrives or changes, and
	 * republishes its worker row so the other machines rank it for exactly these. It stops
	 * following tasks of a type no longer run, leaving them to the next machine; a handler already
	 * running finishes.
	 */
	setTypes(types: readonly TaskType<never>[]): Promise<void>;
	/** Stops waiting and aborts running handlers. Resolves when they have returned. */
	stop(): Promise<void>;
}

/** One task this machine is following. */
interface Followed {
	readonly task: Task;
	type: TaskType<unknown>;
	timer?: unknown;
	/** A turn is being taken now; a wake that arrives meanwhile runs once after it. */
	busy: boolean;
	again: boolean;
	/** The eligible machines in rank order, as the last decision saw them: whom messages go to. */
	order: readonly string[];
}

/**
 * Rows another machine sent, by task key, kept beside the store's until replication catches up. A
 * result is kept until the store holds it: the machine that sent it may stop before its rows reach
 * anyone, and a key counted from the store alone would then name a task already done.
 */
interface Heard {
	readonly attempts: Map<string, AttemptRow>;
	readonly results: Map<string, DoneRow>;
	/** When the last of them arrived, by this machine's clock. */
	at: number;
}

/** How many backstop periods a heard attempt is kept with no task here to use it. */
const HEARD_KEPT_BACKSTOPS = 10;

const silent: Logger = { log: () => undefined, warn: () => undefined };

export function createTaskRunner(options: TaskRunnerOptions): TaskRunner {
	return new Runner(options);
}

class Runner implements TaskRunner {
	private types: ReadonlyMap<string, TaskType<unknown>>;
	private readonly followed = new Map<string, Followed>();
	/** Keys settled here, with the deadline after which they are forgotten. */
	private readonly settled = new Map<string, number>();
	private readonly running = new Set<Promise<void>>();
	private readonly heard = new Map<string, Heard>();
	private readonly stopping = new AbortController();
	private readonly log: Logger;
	private unwatch?: () => void;
	private backstop?: unknown;

	constructor(private readonly options: TaskRunnerOptions) {
		this.types = typesByName(options.types);
		this.log = options.log ?? silent;
	}

	async start(): Promise<void> {
		await this.options.peers?.serve((from, message) => this.answer(from, message));
		await this.options.store.putWorker(this.workerRow());
		this.unwatch = this.options.store.watch(() => this.onChange());
		await this.pickUpRecorded();
		this.armBackstop();
	}

	derive(spec: TaskSpec): void {
		this.follow(spec, 'derived');
	}

	async record(spec: TaskSpec): Promise<void> {
		const row = taskRowOf(spec, this.options.machine, this.now());
		await this.options.store.putTask(row);
		this.follow(specFromRow(row), 'recorded');
	}

	async status(key: string): Promise<TaskStatus> {
		const [storedResults, stored] = await Promise.all([this.options.store.results(key), this.options.store.attempts(key)]);
		const { attempts, results } = this.withHeard(key, { attempts: stored, results: storedResults });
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

	async results(keyPrefix: string): Promise<DoneRow[]> {
		const byId = new Map((await this.options.store.resultsUnder(keyPrefix)).map((r) => [resultId(r), r]));
		for (const [key, entry] of this.heard) {
			if (!key.startsWith(keyPrefix)) continue;
			for (const r of entry.results.values()) {
				if (!byId.has(resultId(r))) byId.set(resultId(r), { ...r });
			}
		}
		return [...byId.values()];
	}

	async setTypes(types: readonly TaskType<never>[]): Promise<void> {
		this.types = typesByName(types);
		for (const f of [...this.followed.values()]) {
			const type = this.types.get(f.task.type);
			if (type) {
				f.type = type;
			} else {
				this.clearWake(f);
				this.followed.delete(f.task.key);
			}
		}
		if (this.stopping.signal.aborted) {
			return;
		}
		await this.options.store.putWorker(this.workerRow());
		await this.pickUpRecorded();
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
		if (this.stopping.signal.aborted || this.followed.has(spec.key)) {
			return;
		}
		if (this.settled.has(spec.key)) {
			// Derived again after it settled: the deriving code counted from rows that lag what this
			// machine knows. A recorded task read again after this machine dropped it is not news.
			if (origin === 'derived') this.log.log('task %s: already settled here', spec.key);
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
		const f: Followed = { task: { ...spec, notBefore: spec.notBefore ?? this.now(), origin, failures: 0 }, type, busy: false, again: false, order: [] };
		this.followed.set(spec.key, f);
		this.wake(f);
	}

	private eligibleHere(spec: TaskSpec, type: TaskType<unknown>): boolean {
		if (spec.eligible !== undefined) {
			return spec.eligible.includes(this.options.machine);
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
		let decision = await this.decide(f);
		if (decision.kind === 'act' && this.options.peers) {
			// The rows of a machine ranked above may not have arrived yet: ask it, then decide again.
			await this.askAbove(f);
			decision = await this.decide(f);
		}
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
		const [workers, stored, storedResults] = await Promise.all([store.workers(), store.attempts(f.task.key), store.results(f.task.key)]);
		const { attempts, results } = this.withHeard(f.task.key, { attempts: stored, results: storedResults });
		const order = rankMachines(f.task.affinity ?? f.task.key, this.eligibleMachines(f, workers));
		f.order = order;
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

	/**
	 * The machines that may do this task, by their worker rows: those the task names, or else those
	 * its type's eligibility admits. This machine counts whether or not its own row has been read back.
	 */
	private eligibleMachines(f: Followed, workers: readonly WorkerRow[]): string[] {
		const named = f.task.eligible ? new Set(f.task.eligible) : undefined;
		const anyMachine = (f.type.eligibility ?? 'always-on') === 'any';
		const admits = (w: WorkerRow): boolean => (named ? named.has(w.Machine) : anyMachine || w.AlwaysOn === 1);
		const others = workers
			.filter((w) => w.Machine !== this.options.machine)
			.filter((w) => runsType(w, f.task.type) && admits(w))
			.map((w) => w.Machine);
		return [...others, this.options.machine];
	}

	private async act(f: Followed): Promise<void> {
		const started = this.now();
		const until = started + f.type.attemptMs;
		const attempt: AttemptRow = { Key: f.task.key, Machine: this.options.machine, At: started, Until: until };
		await this.options.store.putAttempt(attempt);
		this.tell(f, { attempts: [attempt], results: [] });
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
		const row: DoneRow = { Key: f.task.key, Machine: this.options.machine, At: this.now(), Outcome: outcome, Detail: detail ?? null };
		await this.options.store.putResult(row);
		this.tell(f, { attempts: [], results: [row] });
	}

	/** The reachable machines in a task's order, other than this one. */
	private peersFor(f: Followed): string[] {
		const reachable = new Set(this.options.peers?.reachable() ?? []);
		return f.order.filter((m) => m !== this.options.machine && reachable.has(m));
	}

	/** Tells the task's reachable machines of rows this machine wrote. Not awaited: the rows are the record. */
	private tell(f: Followed, rows: TaskRows): void {
		const peers = this.options.peers;
		if (!peers) {
			return;
		}
		const message = encodeTaskMessage({ kind: 'rows', ...rows });
		for (const machine of this.peersFor(f)) {
			void peers.send(machine, message).catch((error: unknown) => this.log.log('task %s: %s did not hear of it: %s', f.task.key, machine, describeThrown(error)));
		}
	}

	/** Asks the reachable machines ranked above this one what they know of the task, and keeps their answers. */
	private async askAbove(f: Followed): Promise<void> {
		const peers = this.options.peers;
		const mine = f.order.indexOf(this.options.machine);
		if (!peers || mine <= 0) {
			return;
		}
		const above = new Set(f.order.slice(0, mine));
		const message = encodeTaskMessage({ kind: 'ask', key: f.task.key });
		await Promise.all(this.peersFor(f).filter((m) => above.has(m)).map(async (machine) => {
			try {
				this.hear(f.task.key, decodeTaskRows(await peers.send(machine, message)));
			} catch (error) {
				// No answer: decide from the rows, as without messages.
				this.log.log('task %s: %s did not answer: %s', f.task.key, machine, describeThrown(error));
			}
		}));
	}

	/** Another machine's message. A machine is believed only about its own rows, except in a reply this machine asked for. */
	private async answer(from: string, bytes: Uint8Array): Promise<Uint8Array> {
		const message = decodeTaskMessage(bytes);
		if (message?.kind === 'ask') {
			const { store } = this.options;
			const [attempts, results] = await Promise.all([store.attempts(message.key), store.results(message.key)]);
			return encodeTaskMessage(this.withHeard(message.key, { attempts, results }));
		}
		if (message?.kind === 'rows') {
			const own = (r: { readonly Machine: string }): boolean => r.Machine === from;
			for (const key of new Set([...message.attempts, ...message.results].filter(own).map((r) => r.Key))) {
				this.hear(key, { attempts: message.attempts.filter((r) => own(r) && r.Key === key), results: message.results.filter((r) => own(r) && r.Key === key) });
				const f = this.followed.get(key);
				if (f) {
					this.wake(f);
				}
			}
		}
		return encodeTaskMessage({ attempts: [], results: [] });
	}

	/** Keeps rows another machine sent for one task. */
	private hear(key: string, rows: TaskRows): void {
		if (rows.attempts.length === 0 && rows.results.length === 0) {
			return;
		}
		const entry = this.heard.get(key) ?? { attempts: new Map(), results: new Map(), at: this.now() };
		for (const a of rows.attempts) {
			const prior = entry.attempts.get(a.Machine);
			if (!prior || a.At >= prior.At) entry.attempts.set(a.Machine, a);
		}
		for (const r of rows.results) {
			entry.results.set(`${r.Machine}\u0000${r.Outcome}`, r);
		}
		entry.at = this.now();
		this.heard.set(key, entry);
	}

	/** The store's rows for a task, with what other machines sent that the store does not have yet. */
	private withHeard(key: string, stored: TaskRows): { attempts: AttemptRow[]; results: DoneRow[] } {
		const entry = this.heard.get(key);
		if (!entry) {
			return { attempts: [...stored.attempts], results: [...stored.results] };
		}
		const attempts = new Map(stored.attempts.map((a) => [a.Machine, a]));
		for (const a of entry.attempts.values()) {
			const prior = attempts.get(a.Machine);
			if (!prior || a.At > prior.At) attempts.set(a.Machine, a);
		}
		const results = new Map(stored.results.map((r) => [`${r.Machine}\u0000${r.Outcome}`, r]));
		for (const [k, r] of entry.results) {
			if (!results.has(k)) results.set(k, r);
		}
		return { attempts: [...attempts.values()], results: [...results.values()] };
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
		await this.forgetExpired();
		for (const row of await this.options.store.openTasks()) {
			this.follow(specFromRow(row), 'recorded');
		}
	}

	private async forgetExpired(): Promise<void> {
		const now = this.now();
		for (const [key, deadline] of this.settled) {
			if (deadline < now) {
				this.settled.delete(key);
			}
		}
		const keptFor = HEARD_KEPT_BACKSTOPS * (this.options.backstopMs ?? TASK_DEFAULTS.backstopMs);
		for (const [key, entry] of [...this.heard]) {
			if (now - entry.at > keptFor && !this.followed.has(key)) {
				await this.forgetHeard(key, entry);
			}
		}
	}

	/** Drops a task's heard attempts, and the heard results the store now holds. */
	private async forgetHeard(key: string, entry: Heard): Promise<void> {
		entry.attempts.clear();
		if (entry.results.size > 0) {
			const stored = new Set((await this.options.store.results(key)).map((r) => `${r.Machine}\u0000${r.Outcome}`));
			for (const id of [...entry.results.keys()].filter((k) => stored.has(k))) {
				entry.results.delete(id);
			}
		}
		if (entry.results.size === 0 && this.heard.get(key) === entry) {
			this.heard.delete(key);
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

/** The `TaskRecord` row that records `spec`, written by `recordedBy` at `now`. */
export function taskRowOf(spec: TaskSpec, recordedBy: string, now: number): TaskRow {
	return {
		Key: spec.key,
		Type: spec.type,
		Affinity: spec.affinity ?? spec.key,
		Payload: JSON.stringify(spec.payload ?? null),
		NotBefore: spec.notBefore ?? now,
		Deadline: spec.deadline,
		Eligible: spec.eligible ? JSON.stringify(spec.eligible) : null,
		RecordedBy: recordedBy,
		At: now,
	};
}

function typesByName(types: readonly TaskType<never>[]): Map<string, TaskType<unknown>> {
	const byName = new Map<string, TaskType<unknown>>();
	for (const type of types) {
		if (byName.has(type.name)) {
			throw new Error(`cadre-task: two task types are named '${type.name}'`);
		}
		byName.set(type.name, type as unknown as TaskType<unknown>);
	}
	return byName;
}

function resultId(r: DoneRow): string {
	return `${r.Key}\u0000${r.Machine}\u0000${r.Outcome}`;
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

/** A row's `Eligible` list. One no machine can read names no machine, so nobody does the task. */
function machineList(text: string): string[] {
	try {
		const list: unknown = JSON.parse(text);
		return Array.isArray(list) ? list.filter((m): m is string => typeof m === 'string') : [];
	} catch {
		return [];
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
		...(row.Eligible !== null ? { eligible: machineList(row.Eligible) } : {}),
	};
}
