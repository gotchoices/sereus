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
 * Rows shared by every runner given a view of it, standing for replication: a row reaches every
 * machine that is joined and stays there. A machine may be cut off, to stand for a machine the
 * others cannot reach: it keeps the rows it has, no new row reaches it, and none of its own reaches
 * the others, until it is joined again.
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
	/** Not yet sent to other machines: written while its writer's rows were held. */
	held: boolean;
	/** The machines this version of the row has reached, its writer among them. */
	readonly reached: Set<string>;
}

/**
 * One table: rows by key, each remembering which machine wrote it and which machines it has
 * reached. A later write of a key replaces the earlier where it reaches; a machine it has not
 * reached keeps the earlier.
 */
class Table<R> {
	private readonly rows = new Map<string, Written<R>[]>();
	constructor(private readonly keyOf: (row: R) => string) {}
	put(writer: string, row: R, held: boolean): void {
		const key = this.keyOf(row);
		this.rows.set(key, [...(this.rows.get(key) ?? []), { writer, row, held, reached: new Set([writer]) }]);
	}
	visible(machine: string): R[] {
		const out: R[] = [];
		for (const versions of this.rows.values()) {
			const latest = lastWhere(versions, (w) => w.reached.has(machine));
			if (latest >= 0) out.push({ ...versions[latest]!.row });
		}
		return out;
	}
	/** Sends each row not held back from a joined writer to the joined machines. */
	deliver(joined: (machine: string) => boolean, machines: Iterable<string>): void {
		const all = [...machines];
		const to = all.filter(joined);
		for (const [key, versions] of this.rows) {
			for (const w of versions.filter((v) => !v.held && joined(v.writer))) {
				for (const m of to) w.reached.add(m);
			}
			// A version every machine has hides the ones before it everywhere.
			const everywhere = lastWhere(versions, (v) => all.every((m) => v.reached.has(m)));
			if (everywhere > 0) this.rows.set(key, versions.slice(everywhere));
		}
	}
	release(writer: string): void {
		for (const versions of this.rows.values()) {
			for (const w of versions) {
				if (w.writer === writer) w.held = false;
			}
		}
	}
}

/** The index of the last item that passes `test`, or -1. */
function lastWhere<T>(items: readonly T[], test: (item: T) => boolean): number {
	for (let i = items.length - 1; i >= 0; i--) {
		if (test(items[i]!)) return i;
	}
	return -1;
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
	const machines = new Set<string>();
	const tables = [workers, tasks, attempts, results] as Table<unknown>[];
	const changed = (): void => {
		for (const table of tables) table.deliver((m) => !isolated.has(m), machines);
		for (const l of [...listeners]) l();
	};
	const view = (machine: string): TaskStore => {
		machines.add(machine);
		changed();
		const write = <R>(table: Table<R>, row: R): Promise<void> => {
			table.put(machine, row, holding.has(machine));
			changed();
			return Promise.resolve();
		};
		return {
			workers: async () => workers.visible(machine),
			putWorker: (row) => write(workers, row),
			openTasks: async () => {
				const settled = new Set(results.visible(machine).filter((r) => r.Outcome !== 'failed').map((r) => r.Key));
				return tasks.visible(machine).filter((t) => !settled.has(t.Key));
			},
			putTask: (row) => write(tasks, row),
			attempts: async (key) => attempts.visible(machine).filter((r) => r.Key === key),
			putAttempt: (row) => write(attempts, row),
			results: async (key) => results.visible(machine).filter((r) => r.Key === key),
			resultsUnder: async (prefix) => results.visible(machine).filter((r) => r.Key.startsWith(prefix)),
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
			for (const table of tables) {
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
	/** Make each message `machine` sends, and the reply to it, take `ms` each way. Needs the network's clock. */
	delayFrom(machine: string, ms: number): void;
	/** How many messages have been sent, by any machine. */
	readonly sent: number;
}

/** `clock` times delayed messages ({@link MemoryTaskNetwork.delayFrom}). */
export function createMemoryTaskNetwork(options: { readonly clock?: Clock } = {}): MemoryTaskNetwork {
	const handlers = new Map<string, (from: string, message: Uint8Array) => Promise<Uint8Array>>();
	const isolated = new Set<string>();
	const losing = new Set<string>();
	const delays = new Map<string, number>();
	let sent = 0;
	const linked = (a: string, b: string): boolean => !isolated.has(a) && !isolated.has(b);
	const travel = async (machine: string): Promise<void> => {
		const ms = delays.get(machine) ?? 0;
		if (ms <= 0) return;
		const clock = options.clock;
		if (!clock) throw new Error('cadre-task testing: a delayed network needs a clock');
		await new Promise<void>((resolve) => { clock.setTimer(ms, resolve); });
	};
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
				await travel(machine);
				const reply = await handler(machine, message);
				await travel(machine);
				return reply;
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
		delayFrom: (machine, ms) => { delays.set(machine, ms); },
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

/** A machine's view of a shared clock, `offsetMs` ahead of it (behind when negative): its timers run on the shared one. */
export function skewedClock(clock: Clock, offsetMs: number): Clock {
	return {
		now: () => clock.now() + offsetMs,
		setTimer: (ms, fire) => clock.setTimer(ms, fire),
		clearTimer: (handle) => clock.clearTimer(handle),
	};
}

/** Lets promise chains started by a timer run to their next real wait. */
async function settle(): Promise<void> {
	for (let i = 0; i < 3; i++) {
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
	}
}
