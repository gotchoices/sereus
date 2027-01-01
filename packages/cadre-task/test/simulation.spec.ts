/**
 * Seeded runs of a party through many rounds of work, with faults between rounds and during them:
 * machines stop and start again, are cut off, have their rows held back longer than a slot, lose the
 * messages they send, or send them slowly. Each seed also picks how often handlers fail, how far
 * apart the machines' clocks are, and how slow messages are.
 *
 * A round is one event. Usually every running machine hears it, a little apart, and derives a task
 * under the next round's key from the results it knows; sometimes one machine, or a phone that does
 * no work, records a task for it instead. The handler checks at its turn whether a result already
 * records the event, as the notifier does (packages/cadre-task/README.md → "Choosing keys"). A
 * failing handler fails before it does the work.
 *
 * What every round must show:
 * - **Done at least once**, or given up after failures, when a machine ran the whole round and the
 *   event reached one: work started and finished, not stopped half-way. A recorded task that every
 *   running machine failed waits for the others until its deadline, so it counts as handed on.
 * - **Every recorded task that reached a machine settled** once the faults end and every machine
 *   runs, by its deadline at the latest.
 * - **Done at most once** (work started at most once) when, the whole round, the running machines
 *   reached each other, lost no messages, and none started again since rows were last held back
 *   (a machine that starts again forgets what it heard: docs/cadre/tasks.md → "Limits and accepted
 *   tradeoffs"), and no fault came during the round.
 * - **Never done by the phone**, which is not always on.
 *
 * A failure names its seed and prints the run's log; `SIM_SEED=<n>` runs that one alone,
 * `SIM_SEEDS=<n>` runs seeds 1 to n, and `SIM_TRACE=<file>` writes the log to a file as it
 * happens.
 */
import { appendFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createTaskRunner, type TaskRunner } from '../src/runner.js';
import { createMemoryTaskNetwork, createMemoryTaskStore, createVirtualClock, skewedClock, type MemoryTaskNetwork, type MemoryTaskStore, type VirtualClock } from '../src/testing/index.js';
import { TASK_DEFAULTS } from '../src/defaults.js';
import { nextRound } from '../src/rounds.js';
import type { Clock, TaskType } from '../src/types.js';

const SLOT = 1_000;
const ATTEMPT = 10 * SLOT;
const ROUNDS = 30;
const PREFIX = 'arrival:';
const PHONE = 'phone';

/** A small fast generator, so a seed replays the same run. */
function random(seed: number): () => number {
	let s = seed >>> 0;
	return () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

/** What a seed varies for the whole run. */
interface Conditions {
	readonly machines: number;
	readonly failRate: number;
	readonly skewMs: number;
	readonly messageMs: number;
	readonly recordedShare: number;
}

interface Run {
	readonly machine: string;
	readonly key: string;
	readonly event: number;
	finished: boolean;
}

interface Sim {
	readonly rand: () => number;
	readonly conditions: Conditions;
	readonly machines: readonly string[];
	readonly store: MemoryTaskStore;
	readonly network: MemoryTaskNetwork;
	readonly clock: VirtualClock;
	readonly clocks: Map<string, Clock>;
	readonly runners: Map<string, TaskRunner>;
	readonly runs: Run[];
	readonly log: string[];
	/** Rows held back, cuts and losses in force, by machine. */
	readonly held: Set<string>;
	readonly cut: Set<string>;
	readonly losing: Set<string>;
	/** Machines started again while some rows were held back, until every hold is released. */
	readonly forgetful: Set<string>;
	/** The keys given a task for the current round's event. */
	readonly keys: Set<string>;
	/** Recorded tasks whose rows reached a machine that does the work. */
	readonly recorded: Set<string>;
	readonly type: TaskType<{ event: number }>;
	/** Runners stopping: a stop waits for messages under way, which only the clock moving delivers. */
	readonly stopping: Promise<void>[];
	round: number;
}

const doneFor = (event: number): string => `event ${event}`;

let sims: Sim[] = [];
afterEach(async () => {
	for (const s of sims) {
		const stops = [...s.runners.values()].map((r) => r.stop());
		await s.clock.advance(ATTEMPT + 4 * s.conditions.messageMs);
		await Promise.all([...stops, ...s.stopping]);
	}
	sims = [];
});

/** Does the work for an event no result records yet, taking up to two slots, as a send to a real service can. */
function taskType(sim: () => Sim): TaskType<{ event: number }> {
	return {
		name: 'tell',
		attemptMs: ATTEMPT,
		handle: async (task, context) => {
			const s = sim();
			const known = await s.runners.get(context.machine)!.results(PREFIX);
			if (known.some((r) => r.Detail === doneFor(task.payload.event))) {
				return { outcome: 'done', detail: 'not needed' };
			}
			if (s.rand() < s.conditions.failRate) {
				return { outcome: 'failed', detail: 'the service refused' };
			}
			const run: Run = { machine: context.machine, key: task.key, event: task.payload.event, finished: false };
			s.runs.push(run);
			const ms = Math.floor(s.rand() * 2 * SLOT);
			const stopped = await new Promise<boolean>((resolve) => {
				const timer = context.clock.setTimer(ms, () => resolve(false));
				context.signal.addEventListener('abort', () => { context.clock.clearTimer(timer); resolve(true); }, { once: true });
			});
			if (stopped) return { outcome: 'failed', detail: 'stopped' };
			run.finished = true;
			return { outcome: 'done', detail: doneFor(task.payload.event) };
		},
	};
}

function say(sim: Sim, line: string): void {
	const entry = `${String(sim.clock.now() - 1_000_000).padStart(9)} ${line}`;
	sim.log.push(entry);
	// SIM_TRACE=<file> writes the log as it happens, for a run that hangs.
	if (process.env.SIM_TRACE) appendFileSync(process.env.SIM_TRACE, `${entry}\n`);
}

async function startMachine(sim: Sim, machine: string): Promise<void> {
	const alwaysOn = machine !== PHONE;
	const runner = createTaskRunner({
		store: sim.store.view(machine),
		machine,
		alwaysOn,
		types: [sim.type],
		clock: sim.clocks.get(machine)!,
		slotMs: SLOT,
		peers: sim.network.peers(machine),
		log: { log: (m, ...a) => say(sim, `${machine}: ${m} ${a.join(' ')}`), warn: (m, ...a) => say(sim, `${machine}: WARN ${m} ${a.join(' ')}`) },
	});
	await runner.start();
	sim.runners.set(machine, runner);
	if (!sim.cut.has(machine)) sim.network.cut(machine, false);
	if (sim.held.size > 0) sim.forgetful.add(machine);
}

function stopMachine(sim: Sim, machine: string): void {
	const runner = sim.runners.get(machine);
	sim.runners.delete(machine);
	sim.network.cut(machine, true);
	if (runner) sim.stopping.push(runner.stop());
}

/** One fault, or a fault ending, chosen at random. Returns whether it changed anything. */
async function fault(sim: Sim, during: boolean): Promise<boolean> {
	const { rand } = sim;
	const pick = rand();
	// Half the time a machine that stops is the one that did the latest work, as when a rig stops
	// the cadron that sent the last notice.
	const last = sim.runs.at(-1)?.machine;
	const machine = pick < 0.2 && last !== undefined && last !== PHONE && rand() < 0.5 ? last : sim.machines[Math.floor(rand() * sim.machines.length)]!;
	if (pick < 0.2) {
		if (sim.runners.has(machine)) {
			if (sim.runners.size <= 2 && rand() > 0.2) return false;
			say(sim, `-- ${machine} stops`);
			stopMachine(sim, machine);
		} else {
			say(sim, `-- ${machine} starts`);
			await startMachine(sim, machine);
		}
	} else if (pick < 0.45) {
		const hold = !sim.held.has(machine);
		sim.store.holdRows(machine, hold);
		if (hold) sim.held.add(machine); else sim.held.delete(machine);
		if (sim.held.size === 0) sim.forgetful.clear();
		say(sim, `-- ${machine} rows ${hold ? 'held' : 'released'}`);
	} else if (pick < 0.6) {
		const cut = !sim.cut.has(machine);
		sim.store.partition(machine, cut);
		sim.network.cut(machine, cut || !sim.runners.has(machine));
		if (cut) sim.cut.add(machine); else sim.cut.delete(machine);
		say(sim, `-- ${machine} ${cut ? 'cut off' : 'joined'}`);
	} else if (pick < 0.7) {
		const lose = !sim.losing.has(machine);
		sim.network.loseFrom(machine, lose);
		if (lose) sim.losing.add(machine); else sim.losing.delete(machine);
		say(sim, `-- ${machine} ${lose ? 'loses' : 'delivers'} its messages`);
	} else if (pick < 0.8 && !during) {
		// A long quiet time, past the time heard attempts are kept.
		await sim.clock.advance(Math.floor(rand() * 20) * TASK_DEFAULTS.backstopMs);
		say(sim, '-- time passes');
	} else {
		return false;
	}
	return true;
}

/** Every running machine hears the event, a little apart, and derives the round it counts. */
function deriveEverywhere(sim: Sim): void {
	const event = sim.round;
	for (const [machine, runner] of sim.runners) {
		if (machine === PHONE) continue;
		const clock = sim.clocks.get(machine)!;
		clock.setTimer(Math.floor(sim.rand() * SLOT / 2), () => {
			if (sim.runners.get(machine) !== runner) return;
			void runner.results(PREFIX).then((results) => {
				const key = `${PREFIX}${nextRound(results, PREFIX)}`;
				say(sim, `${machine}: derives ${key}`);
				sim.keys.add(key);
				runner.derive({ type: 'tell', key, payload: { event }, deadline: clock.now() + 100 * SLOT });
			});
		});
	}
}

/** One machine, or the phone when it is up, records a task for the event. Returns the recorder. */
function recordOnce(sim: Sim): string | undefined {
	const up = [...sim.runners.keys()];
	const recorder = up.includes(PHONE) && sim.rand() < 0.5 ? PHONE : up.filter((m) => m !== PHONE)[Math.floor(sim.rand() * (up.length - (up.includes(PHONE) ? 1 : 0)))];
	if (!recorder) return undefined;
	const key = `recorded:${sim.round}`;
	sim.keys.add(key);
	say(sim, `${recorder}: records ${key}`);
	void sim.runners.get(recorder)!.record({ type: 'tell', key, payload: { event: sim.round }, deadline: sim.clocks.get(recorder)!.now() + 100 * SLOT });
	return recorder;
}

/** Whether every running machine, the whole round, reached the others and lost no messages. */
function connected(sim: Sim): boolean {
	return [...sim.runners.keys()].every((m) => !sim.cut.has(m) && !sim.losing.has(m) && !sim.forgetful.has(m));
}

/** The time a round is given: every machine's turn, an attempt that runs out, failures handed on, and slow messages. */
function roundMs(sim: Sim): number {
	return (2 * sim.machines.length + 6) * SLOT + 2 * ATTEMPT + 4 * sim.conditions.messageMs + 2 * sim.conditions.skewMs;
}

async function playRound(sim: Sim, seed: number): Promise<void> {
	sim.keys.clear();
	const faults = Math.floor(sim.rand() * 3);
	for (let i = 0; i < faults; i++) await fault(sim, false);
	const steady = new Set([...sim.runners.keys()].filter((m) => m !== PHONE));
	let once = connected(sim);
	say(sim, `== round ${sim.round}: ${[...sim.runners.keys()].join(',') || 'none'} up${once ? ', connected' : ''}`);

	const recorded = sim.rand() < sim.conditions.recordedShare;
	const recorder = recorded ? recordOnce(sim) : undefined;
	// A recorded task reaches the recorder and the machines its rows reach as it is written.
	const reached = new Set(recorder === undefined ? [] : [recorder, ...(sim.cut.has(recorder) ? [] : sim.machines.filter((m) => !sim.cut.has(m)))]);
	if (!recorded) deriveEverywhere(sim);

	const length = roundMs(sim);
	const faultAt = sim.rand() < 0.3 ? Math.floor(sim.rand() * length / 2) : undefined;
	if (faultAt !== undefined) {
		await sim.clock.advance(faultAt);
		const before = new Set(sim.runners.keys());
		if (await fault(sim, true)) {
			once = false;
			for (const m of before) if (!sim.runners.has(m)) steady.delete(m);
		}
		await sim.clock.advance(length - faultAt);
	} else {
		await sim.clock.advance(length);
	}

	const reaches = !recorded || [...steady].some((m) => reached.has(m));
	const runs = sim.runs.filter((r) => r.event === sim.round);
	const why = `seed ${seed} ${JSON.stringify(sim.conditions)}, round ${sim.round}\n${sim.log.slice(-80).join('\n')}`;
	expect(runs.filter((r) => r.machine === PHONE), `the phone did the work: ${why}`).toEqual([]);
	const givenUp = sim.store.allResults.some((r) => r.Outcome === 'abandoned' && sim.keys.has(r.Key));
	const waiting = recorded && sim.store.allResults.some((r) => r.Outcome === 'failed' && sim.keys.has(r.Key));
	if (recorded && reaches) for (const k of sim.keys) sim.recorded.add(k);
	if (steady.size > 0 && reaches) {
		expect(runs.some((r) => r.finished) || givenUp || waiting, `not done: ${why}`).toBe(true);
	}
	if (once) {
		expect(runs.map((r) => `${r.machine} ${r.key}`), `done more than once: ${why}`).toHaveLength(Math.min(runs.length, 1));
	}
}

function conditions(rand: () => number): Conditions {
	const pick = <T>(options: readonly T[]): T => options[Math.floor(rand() * options.length)]!;
	return {
		machines: 2 + Math.floor(rand() * 3),
		failRate: pick([0, 0, 0.25]),
		skewMs: pick([0, SLOT / 4, SLOT]),
		messageMs: pick([0, 0, SLOT / 10, SLOT / 2]),
		recordedShare: pick([0, 0.3]),
	};
}

async function simulate(seed: number): Promise<void> {
	const rand = random(seed);
	const c = conditions(rand);
	const machines = Array.from({ length: c.machines }, (_, i) => `m${i + 1}`);
	const clock = createVirtualClock(1_000_000);
	const holder: { sim?: Sim } = {};
	const sim: Sim = {
		rand,
		conditions: c,
		machines,
		store: createMemoryTaskStore(),
		network: createMemoryTaskNetwork({ clock }),
		clock,
		clocks: new Map([...machines, PHONE].map((m) => [m, skewedClock(clock, Math.round((rand() * 2 - 1) * c.skewMs))])),
		runners: new Map(),
		runs: [],
		log: [],
		held: new Set(),
		cut: new Set(),
		losing: new Set(),
		forgetful: new Set(),
		keys: new Set(),
		recorded: new Set(),
		stopping: [],
		type: taskType(() => holder.sim!),
		round: 0,
	};
	holder.sim = sim;
	sims.push(sim);
	for (const m of [...machines, PHONE]) {
		sim.network.delayFrom(m, Math.floor(rand() * c.messageMs));
		await startMachine(sim, m);
	}
	for (sim.round = 0; sim.round < ROUNDS; sim.round++) {
		await playRound(sim, seed);
	}
	await settleRecorded(sim, seed);
}

/** Ends every fault, runs every machine, and waits past every deadline: each recorded task that reached a machine is settled. */
async function settleRecorded(sim: Sim, seed: number): Promise<void> {
	say(sim, '-- every fault ends');
	for (const m of [...sim.machines, PHONE]) {
		sim.store.holdRows(m, false);
		sim.store.partition(m, false);
		sim.network.loseFrom(m, false);
		sim.cut.delete(m);
		if (!sim.runners.has(m)) await startMachine(sim, m);
	}
	sim.held.clear();
	sim.losing.clear();
	await sim.clock.advance(150 * SLOT + 2 * TASK_DEFAULTS.backstopMs);
	const settled = new Set(sim.store.allResults.filter((r) => r.Outcome !== 'failed').map((r) => r.Key));
	const open = [...sim.recorded].filter((k) => !settled.has(k));
	expect(open, `recorded tasks never settled: seed ${seed}\n${sim.log.slice(-80).join('\n')}`).toEqual([]);
}

function seeds(): number[] {
	if (process.env.SIM_SEED) return [Number(process.env.SIM_SEED)];
	return Array.from({ length: Number(process.env.SIM_SEEDS ?? 40) }, (_, i) => i + 1);
}

describe('a party through many rounds, with faults between and during them', () => {
	for (const seed of seeds()) {
		it(`seed ${seed}`, async () => { await simulate(seed); }, 120_000);
	}
});
