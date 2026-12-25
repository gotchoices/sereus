/**
 * Seeded runs of a party through many rounds of one derived task, with faults between rounds:
 * machines stop and start again, are cut off, have their rows held back longer than a slot, or
 * lose the messages they send. Each round is an event every running machine hears, a little
 * apart, and derives a task for under a key counted from the results it knows; the handler checks
 * at its turn whether a result already records the event, as the notifier does
 * (packages/cadre-task/README.md → "Choosing keys").
 *
 * What every round must show:
 * - **Done at least once.** With a machine running, some machine does the work.
 * - **Done at most once** while the running machines reach each other, lose no messages, and none
 *   started again since rows were last held back (a machine that starts again forgets what it heard:
 *   docs/cadre/tasks.md → "Limits and accepted tradeoffs").
 *
 * A failure names its seed; `SIM_SEED=<n>` runs that one alone, and `SIM_SEEDS=<n>` runs more.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createTaskRunner, type TaskRunner } from '../src/runner.js';
import { createMemoryTaskNetwork, createMemoryTaskStore, createVirtualClock, type MemoryTaskNetwork, type MemoryTaskStore, type VirtualClock } from '../src/testing/index.js';
import { TASK_DEFAULTS } from '../src/defaults.js';
import { nextRound } from '../src/rounds.js';
import type { TaskType } from '../src/types.js';

const SLOT = 1_000;
const ATTEMPT = 10 * SLOT;
const ROUNDS = 30;
const PREFIX = 'arrival:';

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

interface Run {
	readonly machine: string;
	readonly key: string;
	readonly event: number;
}

interface Sim {
	readonly machines: readonly string[];
	readonly store: MemoryTaskStore;
	readonly network: MemoryTaskNetwork;
	readonly clock: VirtualClock;
	readonly runners: Map<string, TaskRunner>;
	readonly runs: Run[];
	readonly log: string[];
	/** Rows held back, cuts and losses in force, by machine. */
	readonly held: Set<string>;
	readonly cut: Set<string>;
	readonly losing: Set<string>;
	/** Machines started again while some rows were held back, until every hold is released. */
	readonly forgetful: Set<string>;
	round: number;
}

const doneFor = (event: number): string => `event ${event}`;

let sims: Sim[] = [];
afterEach(async () => {
	for (const s of sims) await Promise.all([...s.runners.values()].map((r) => r.stop()));
	sims = [];
});

/** Does the work for an event no result records yet, taking up to two slots, as a send to a real service can. */
function taskType(sim: Sim, rand: () => number): TaskType<{ event: number }> {
	return {
		name: 'tell',
		attemptMs: ATTEMPT,
		handle: async (task, context) => {
			const known = await sim.runners.get(context.machine)!.results(PREFIX);
			if (known.some((r) => r.Detail === doneFor(task.payload.event))) {
				return { outcome: 'done', detail: 'not needed' };
			}
			sim.runs.push({ machine: context.machine, key: task.key, event: task.payload.event });
			const ms = Math.floor(rand() * 2 * SLOT);
			await new Promise<void>((resolve) => { context.clock.setTimer(ms, resolve); });
			return { outcome: 'done', detail: doneFor(task.payload.event) };
		},
	};
}

async function startMachine(sim: Sim, machine: string, type: TaskType<{ event: number }>): Promise<void> {
	const runner = createTaskRunner({
		store: sim.store.view(machine),
		machine,
		alwaysOn: true,
		types: [type],
		clock: sim.clock,
		slotMs: SLOT,
		peers: sim.network.peers(machine),
		log: { log: (m, ...a) => sim.log.push(`${machine}: ${m} ${a.join(' ')}`), warn: (m, ...a) => sim.log.push(`${machine}: WARN ${m} ${a.join(' ')}`) },
	});
	await runner.start();
	sim.runners.set(machine, runner);
	if (!sim.cut.has(machine)) sim.network.cut(machine, false);
	if (sim.held.size > 0) sim.forgetful.add(machine);
}

async function stopMachine(sim: Sim, machine: string): Promise<void> {
	await sim.runners.get(machine)?.stop();
	sim.runners.delete(machine);
	sim.network.cut(machine, true);
}

/** One fault, or a fault ending, chosen at random. */
async function fault(sim: Sim, rand: () => number, type: TaskType<{ event: number }>): Promise<void> {
	const machine = sim.machines[Math.floor(rand() * sim.machines.length)]!;
	const pick = rand();
	if (pick < 0.2) {
		if (sim.runners.has(machine)) {
			if (sim.runners.size > 1 || rand() < 0.2) await stopMachine(sim, machine);
		} else {
			await startMachine(sim, machine, type);
		}
		sim.log.push(`-- ${machine} ${sim.runners.has(machine) ? 'started' : 'stopped'}`);
	} else if (pick < 0.45) {
		const hold = !sim.held.has(machine);
		sim.store.holdRows(machine, hold);
		if (hold) sim.held.add(machine); else sim.held.delete(machine);
		if (sim.held.size === 0) sim.forgetful.clear();
		sim.log.push(`-- ${machine} rows ${hold ? 'held' : 'released'}`);
	} else if (pick < 0.6) {
		const cut = !sim.cut.has(machine);
		sim.store.partition(machine, cut);
		sim.network.cut(machine, cut || !sim.runners.has(machine));
		if (cut) sim.cut.add(machine); else sim.cut.delete(machine);
		sim.log.push(`-- ${machine} ${cut ? 'cut off' : 'joined'}`);
	} else if (pick < 0.7) {
		const lose = !sim.losing.has(machine);
		sim.network.loseFrom(machine, lose);
		if (lose) sim.losing.add(machine); else sim.losing.delete(machine);
		sim.log.push(`-- ${machine} ${lose ? 'loses' : 'delivers'} its messages`);
	} else if (pick < 0.8) {
		// A long quiet time, past the time heard attempts are kept.
		await sim.clock.advance(Math.floor(rand() * 20) * TASK_DEFAULTS.backstopMs);
		sim.log.push('-- time passes');
	}
}

/** Every running machine hears the arrival, a little apart, and derives the round it counts. */
async function arrive(sim: Sim, rand: () => number): Promise<void> {
	for (const [machine, runner] of sim.runners) {
		sim.clock.setTimer(Math.floor(rand() * SLOT / 2), () => {
			void runner.results(PREFIX).then((results) => {
				const round = nextRound(results, PREFIX);
				sim.log.push(`${machine}: derives ${PREFIX}${round}`);
				runner.derive({ type: 'tell', key: `${PREFIX}${round}`, payload: { event: sim.round }, deadline: sim.clock.now() + 100 * SLOT });
			});
		});
	}
	// Every machine's turn, the longest handler, and the asking.
	await sim.clock.advance((sim.machines.length + 4) * SLOT + ATTEMPT);
}

function connected(sim: Sim): boolean {
	const running = [...sim.runners.keys()];
	return running.every((m) => !sim.cut.has(m) && !sim.losing.has(m) && !sim.forgetful.has(m));
}

async function simulate(seed: number): Promise<void> {
	const rand = random(seed);
	const count = 2 + Math.floor(rand() * 3);
	const machines = Array.from({ length: count }, (_, i) => `m${i + 1}`);
	const sim: Sim = {
		machines,
		store: createMemoryTaskStore(),
		network: createMemoryTaskNetwork(),
		clock: createVirtualClock(1_000_000),
		runners: new Map(),
		runs: [],
		log: [],
		held: new Set(),
		cut: new Set(),
		losing: new Set(),
		forgetful: new Set(),
		round: 0,
	};
	sims.push(sim);
	const type = taskType(sim, rand);
	for (const m of machines) await startMachine(sim, m, type);
	for (sim.round = 0; sim.round < ROUNDS; sim.round++) {
		const faults = Math.floor(rand() * 3);
		for (let i = 0; i < faults; i++) await fault(sim, rand, type);
		const once = connected(sim);
		const anyUp = sim.runners.size > 0;
		sim.log.push(`== round ${sim.round}: ${[...sim.runners.keys()].join(',') || 'none'} up${once ? ', connected' : ''}`);
		await arrive(sim, rand);
		const runs = sim.runs.filter((r) => r.event === sim.round);
		const why = `seed ${seed}, round ${sim.round}\n${sim.log.slice(-60).join('\n')}`;
		if (anyUp) expect(runs.length, `not done: ${why}`).toBeGreaterThan(0);
		if (once) expect(runs.map((r) => `${r.machine} ${r.key}`), `done more than once: ${why}`).toHaveLength(Math.min(runs.length, 1));
	}
}

function seeds(): number[] {
	if (process.env.SIM_SEED) return [Number(process.env.SIM_SEED)];
	return Array.from({ length: Number(process.env.SIM_SEEDS ?? 40) }, (_, i) => i + 1);
}

describe('a party through many rounds, with faults between them', () => {
	for (const seed of seeds()) {
		it(`seed ${seed}`, async () => { await simulate(seed); }, 60_000);
	}
});
