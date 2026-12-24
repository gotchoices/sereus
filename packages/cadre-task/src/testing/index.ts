/**
 * `@serfab/cadre-task/testing`: an in-memory store several runners can share, standing in for a
 * party's replicated extension tables, a network for the messages between them, and a virtual
 * clock. For an app's own tests of its task types, and this package's.
 */
import type { TaskStore } from '../store.js';
import type { TaskPeers } from '../peers.js';
import type { AttemptRow, DoneRow, TaskRow, WorkerRow } from '../schema.js';
import type { Clock } from '../types.js';

/**
 * Rows shared by every runner given a view of it. A machine may be cut off, to stand for a
 * machine the others cannot reach: it sees only its own writes, and the others see none of them,
 * until it is joined again.
 */
export interface MemoryTaskStore {
	/** The store one machine's runner uses. */
	view(machine: string): TaskStore;
	/** Cut `machine` off from the others, or join it again. */
	partition(machine: string, isolated: boolean): void;
	/**
	 * Hold back the rows `machine` writes from now on, as replication slower than a slot does: the
	 * others see none of them until it is released, when they all arrive at once.
	 */
	holdRows(machine: string, held: boolean): void;
	/** Every result row written, by any machine, in write order. */
	readonly allResults: readonly DoneRow[];
}

interface Written<R> {
	readonly writer: string;
	readonly row: R;
	/** Not yet seen by other machines: written while its writer's rows were held. */
	held: boolean;
}

/** One table: rows by key, each remembering which machine wrote it. A later write of a key replaces the earlier. */
class Table<R> {
	private readonly rows = new Map<string, Written<R>>();
	constructor(private readonly keyOf: (row: R) => string) {}
	put(writer: string, row: R, held: boolean): void {
		this.rows.set(this.keyOf(row), { writer, row, held });
	}
	visible(machine: string, sees: (writer: string) => boolean): R[] {
		return [...this.rows.values()].filter((w) => w.writer === machine || (!w.held && sees(w.writer))).map((w) => ({ ...w.row }));
	}
	release(writer: string): void {
		for (const w of this.rows.values()) {
			if (w.writer === writer) w.held = false;
		}
	}
}

export function createMemoryTaskStore(): MemoryTaskStore {
	const isolated = new Set<string>();
	const holding = new Set<string>();
	const listeners = new Set<() => void>();
	const workers = new Table<WorkerRow>((r) => r.Machine);
	const tasks = new Table<TaskRow>((r) => r.Key);
	const attempts = new Table<AttemptRow>((r) => `${r.Key}\u0000${r.Machine}`);
	const results = new Table<DoneRow>((r) => `${r.Key}\u0000${r.Machine}\u0000${r.Outcome}`);
	const allResults: DoneRow[] = [];
	const changed = (): void => { for (const l of [...listeners]) l(); };
	const seesFor = (machine: string) => (writer: string): boolean =>
		writer === machine || (!isolated.has(machine) && !isolated.has(writer));
	const view = (machine: string): TaskStore => {
		const sees = seesFor(machine);
		const write = <R>(table: Table<R>, row: R): Promise<void> => {
			table.put(machine, row, holding.has(machine));
			changed();
			return Promise.resolve();
		};
		return {
			workers: async () => workers.visible(machine, sees),
			putWorker: (row) => write(workers, row),
			openTasks: async () => {
				const settled = new Set(results.visible(machine, sees).filter((r) => r.Outcome !== 'failed').map((r) => r.Key));
				return tasks.visible(machine, sees).filter((t) => !settled.has(t.Key));
			},
			putTask: (row) => write(tasks, row),
			attempts: async (key) => attempts.visible(machine, sees).filter((r) => r.Key === key),
			putAttempt: (row) => write(attempts, row),
			results: async (key) => results.visible(machine, sees).filter((r) => r.Key === key),
			putResult: (row) => {
				allResults.push({ ...row });
				return write(results, row);
			},
			watch: (onChange) => {
				listeners.add(onChange);
				return () => listeners.delete(onChange);
			},
		};
	};
	return {
		view,
		partition: (machine, cut) => {
			if (cut) {
				isolated.add(machine);
			} else {
				isolated.delete(machine);
			}
			changed();
		},
		holdRows: (machine, held) => {
			if (held) {
				holding.add(machine);
				return;
			}
			holding.delete(machine);
			for (const table of [workers, tasks, attempts, results] as Table<unknown>[]) {
				table.release(machine);
			}
			changed();
		},
		allResults,
	};
}

/**
 * Messages between runners, standing in for the party's connections: each machine's runner gets
 * its `peers(machine)`. A machine cut off reaches nobody and nobody reaches it.
 */
export interface MemoryTaskNetwork {
	peers(machine: string): TaskPeers;
	/** Cut `machine` off, or join it again. */
	cut(machine: string, isolated: boolean): void;
	/** Lose every message `machine` sends, while it still answers those sent to it. */
	loseFrom(machine: string, losing: boolean): void;
	/** How many messages have been sent, by any machine. */
	readonly sent: number;
}

export function createMemoryTaskNetwork(): MemoryTaskNetwork {
	const handlers = new Map<string, (from: string, message: Uint8Array) => Promise<Uint8Array>>();
	const isolated = new Set<string>();
	const losing = new Set<string>();
	let sent = 0;
	const linked = (a: string, b: string): boolean => !isolated.has(a) && !isolated.has(b);
	return {
		peers: (machine) => ({
			reachable: () => [...handlers.keys()].filter((m) => m !== machine && linked(machine, m)),
			send: async (to, message) => {
				const handler = handlers.get(to);
				if (!handler || !linked(machine, to)) {
					throw new Error(`${to} is not reachable from ${machine}`);
				}
				sent++;
				if (losing.has(machine)) {
					throw new Error(`a message from ${machine} was lost`);
				}
				return handler(machine, message);
			},
			serve: async (handler) => { handlers.set(machine, handler); },
		}),
		cut: (machine, cut) => {
			if (cut) isolated.add(machine);
			else isolated.delete(machine);
		},
		loseFrom: (machine, lose) => {
			if (lose) losing.add(machine);
			else losing.delete(machine);
		},
		get sent() { return sent; },
	};
}

/** A clock that moves only when told to, firing timers in time order. */
export interface VirtualClock extends Clock {
	/** Move time forward, firing each timer that falls due and letting the work it starts settle. */
	advance(ms: number): Promise<void>;
}

interface Timer {
	readonly at: number;
	readonly seq: number;
	readonly fire: () => void;
}

export function createVirtualClock(startMs = 0): VirtualClock {
	let now = startMs;
	let seq = 0;
	const timers = new Map<number, Timer>();
	return {
		now: () => now,
		setTimer: (ms, fire) => {
			const id = ++seq;
			timers.set(id, { at: now + Math.max(0, ms), seq: id, fire });
			return id;
		},
		clearTimer: (handle) => { timers.delete(handle as number); },
		advance: async (ms) => {
			const until = now + ms;
			await settle();
			for (;;) {
				const next = [...timers.values()].filter((t) => t.at <= until).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
				if (!next) {
					break;
				}
				timers.delete(next.seq);
				now = next.at;
				next.fire();
				await settle();
			}
			now = until;
			await settle();
		},
	};
}

/** Lets promise chains started by a timer run to their next real wait. */
async function settle(): Promise<void> {
	for (let i = 0; i < 3; i++) {
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
	}
}
