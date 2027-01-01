import { afterEach, describe, expect, it } from 'vitest';
import { createTaskRunner, type TaskRunner } from '../src/runner.js';
import { createMemoryTaskNetwork, createMemoryTaskStore, createVirtualClock, type MemoryTaskNetwork, type MemoryTaskStore, type VirtualClock } from '../src/testing/index.js';
import { encodeTaskMessage } from '../src/peers.js';
import { rankMachines } from '../src/rank.js';
import { TASK_DEFAULTS } from '../src/defaults.js';
import type { TaskResult, TaskSpec, TaskType } from '../src/types.js';

const SLOT = 1000;
const ATTEMPT = 10_000;

interface Party {
	readonly store: MemoryTaskStore;
	readonly network: MemoryTaskNetwork;
	readonly clock: VirtualClock;
	readonly runners: Map<string, TaskRunner>;
	/** Which machines ran the handler, in order. */
	readonly ran: string[];
}

let parties: Party[] = [];

afterEach(async () => {
	for (const p of parties) {
		await Promise.all([...p.runners.values()].map((r) => r.stop()));
	}
	parties = [];
});

type Behaviour = (machine: string) => Promise<TaskResult>;
const succeed: Behaviour = async () => ({ outcome: 'done' });

function noticeType(behaviour: Behaviour, extra: Partial<TaskType<{ text: string }>> = {}): TaskType<{ text: string }> {
	return { name: 'notice', attemptMs: ATTEMPT, ...extra, handle: async (_task, context) => behaviour(context.machine) };
}

/** A party whose machines each run one runner; `up` lists those started, the rest only left a worker row. */
async function party(machines: string[], options: { up?: string[]; behaviour?: Behaviour; alwaysOn?: (m: string) => boolean; type?: Partial<TaskType<{ text: string }>>; messages?: boolean } = {}): Promise<Party> {
	const store = createMemoryTaskStore();
	const network = createMemoryTaskNetwork();
	const clock = createVirtualClock(1_000_000);
	const ran: string[] = [];
	const runners = new Map<string, TaskRunner>();
	const behaviour = options.behaviour ?? succeed;
	const type = noticeType(async (m) => { ran.push(m); return behaviour(m); }, options.type);
	for (const machine of machines) {
		const runner = createTaskRunner({
			store: store.view(machine),
			machine,
			alwaysOn: options.alwaysOn?.(machine) ?? true,
			types: [type],
			clock,
			slotMs: SLOT,
			...(options.messages ? { peers: network.peers(machine) } : {}),
		});
		await runner.start();
		runners.set(machine, runner);
	}
	// Machines that are down: they wrote a worker row once, and are not running now.
	for (const machine of machines.filter((m) => options.up && !options.up.includes(m))) {
		await runners.get(machine)!.stop();
		runners.delete(machine);
		network.cut(machine, true);
	}
	const p = { store, network, clock, runners, ran };
	parties.push(p);
	return p;
}

function spec(key = 'notice:1', extra: Partial<TaskSpec> = {}): TaskSpec {
	return { type: 'notice', key, payload: { text: 'hello' }, deadline: 1_000_000 + 600_000, ...extra };
}

function deriveEverywhere(p: Party, s: TaskSpec): void {
	for (const r of p.runners.values()) {
		r.derive(s);
	}
}

describe('a derived task', () => {
	it('is done once, by one of three machines', async () => {
		const p = await party(['m1', 'm2', 'm3']);
		deriveEverywhere(p, spec());
		await p.clock.advance(5 * SLOT);
		expect(p.ran).toHaveLength(1);
		expect(await p.runners.get('m1')!.status('notice:1')).toMatchObject({ state: 'done', machine: p.ran[0] });
	});

	it('is done by one of the two machines that are up, within one slot per machine down', async () => {
		const p = await party(['m1', 'm2', 'm3', 'm4'], { up: ['m2', 'm4'] });
		deriveEverywhere(p, spec());
		await p.clock.advance(3 * SLOT);
		expect(p.ran).toHaveLength(1);
		expect(['m2', 'm4']).toContain(p.ran[0]);
	});

	it('spreads different tasks over the machines', async () => {
		const p = await party(['m1', 'm2', 'm3']);
		for (let i = 0; i < 30; i++) {
			deriveEverywhere(p, spec(`notice:${i}`));
		}
		await p.clock.advance(5 * SLOT);
		expect(p.ran).toHaveLength(30);
		expect(new Set(p.ran).size).toBe(3);
	});

	it('is done again by two machines that cannot reach each other', async () => {
		const p = await party(['m1', 'm2']);
		p.store.partition('m1', true);
		deriveEverywhere(p, spec());
		await p.clock.advance(3 * SLOT);
		expect([...p.ran].sort()).toEqual(['m1', 'm2']);
	});
});

describe('a machine that does not finish', () => {
	it('is followed by the next machine once its attempt runs out', async () => {
		const hung = new Set<string>();
		const p = await party(['m1', 'm2', 'm3'], {
			behaviour: async (m) => {
				if (hung.size === 0) {
					hung.add(m);
					return new Promise<TaskResult>(() => undefined);
				}
				return { outcome: 'done' };
			},
		});
		deriveEverywhere(p, spec());
		await p.clock.advance(3 * SLOT);
		expect(p.ran).toHaveLength(1);
		await p.clock.advance(ATTEMPT + 3 * SLOT);
		expect(p.ran).toHaveLength(2);
		expect(p.ran[1]).not.toBe(p.ran[0]);
		const done = p.store.allResults.filter((r) => r.Outcome === 'done');
		expect(done).toHaveLength(1);
		// The hung machine is still inside its handler; stopping it would wait for ever.
		p.runners.delete(p.ran[0]!);
	});

	it('that fails is followed by the next machine at once', async () => {
		let first = true;
		const p = await party(['m1', 'm2', 'm3'], {
			behaviour: async () => {
				if (first) {
					first = false;
					return { outcome: 'failed', detail: 'the service refused it' };
				}
				return { outcome: 'done' };
			},
		});
		deriveEverywhere(p, spec());
		await p.clock.advance(2 * SLOT + 1);
		expect(p.ran).toHaveLength(2);
		expect(p.store.allResults.map((r) => r.Outcome)).toEqual(['failed', 'done']);
	});

	it('is given up once every machine has failed it, and recorded once', async () => {
		const p = await party(['m1', 'm2'], { behaviour: async () => ({ outcome: 'failed', detail: 'no' }) });
		deriveEverywhere(p, spec());
		await p.clock.advance(5 * SLOT);
		expect(p.store.allResults.map((r) => r.Outcome).sort()).toEqual(['abandoned', 'failed', 'failed']);
	});
});

describe('a derived task that fails while a machine is down', () => {
	it('is given up once that machine has let its turn pass', async () => {
		const p = await party(['m1', 'm2', 'm3'], { up: ['m1', 'm2'], behaviour: async () => ({ outcome: 'failed', detail: 'no' }) });
		deriveEverywhere(p, spec());
		await p.clock.advance(10 * SLOT);
		expect([...p.ran].sort()).toEqual(['m1', 'm2']);
		expect(p.store.allResults.map((r) => r.Outcome).sort()).toEqual(['abandoned', 'failed', 'failed']);
	});
});

describe('stopping', () => {
	it('starts no handler for a turn that was being decided', async () => {
		const p = await party(['m1']);
		const runner = p.runners.get('m1')!;
		runner.derive(spec());
		await runner.stop();
		expect(p.ran).toEqual([]);
	});
});

describe('a recorded task', () => {
	it('recorded by a device is done by an always-on machine', async () => {
		const p = await party(['phone', 'm1', 'm2'], { alwaysOn: (m) => m !== 'phone' });
		await p.runners.get('phone')!.record(spec('notice:from-phone'));
		await p.clock.advance(3 * SLOT);
		expect(p.ran).toHaveLength(1);
		expect(p.ran[0]).not.toBe('phone');
	});

	it('is picked up by a machine that starts after it was recorded', async () => {
		const p = await party(['m1', 'm2'], { up: ['m1'] });
		await p.runners.get('m1')!.stop();
		p.runners.delete('m1');
		// Recorded while no machine runs it: a device's runner writes the row.
		const device = createTaskRunner({ store: p.store.view('phone'), machine: 'phone', alwaysOn: false, types: [noticeType(succeed)], clock: p.clock });
		await device.record(spec('notice:later'));
		await device.stop();
		const late = createTaskRunner({ store: p.store.view('m2'), machine: 'm2', alwaysOn: true, types: [noticeType(async (m) => { p.ran.push(m); return { outcome: 'done' }; })], clock: p.clock, slotMs: SLOT });
		await late.start();
		p.runners.set('m2', late);
		await p.clock.advance(3 * SLOT);
		expect(p.ran).toEqual(['m2']);
	});
});

describe('a pinned task', () => {
	it('is done only by the machine it names', async () => {
		const p = await party(['m1', 'm2', 'm3']);
		deriveEverywhere(p, spec('signed:1', { eligible: ['m3'] }));
		await p.clock.advance(3 * SLOT);
		expect(p.ran).toEqual(['m3']);
	});

	it('waits for its machine, and is given up at the deadline if that machine never comes', async () => {
		const p = await party(['m1', 'm2'], { up: ['m1'] });
		const s = spec('signed:2', { eligible: ['m2'], deadline: 1_000_000 + 20_000 });
		await p.runners.get('m1')!.record(s);
		await p.clock.advance(30_000);
		expect(p.ran).toEqual([]);
		// Only the pinned machine follows the task, so nobody records it given up until it comes back.
		expect(p.store.allResults).toEqual([]);
	});
});

describe('a task naming its eligible machines', () => {
	it('is ranked among those it names, always on or not, and no others', async () => {
		const p = await party(['m1', 'm2', 'm3', 'phone'], { alwaysOn: (m) => m !== 'phone' });
		deriveEverywhere(p, spec('agents:1', { eligible: ['m2', 'phone'] }));
		await p.clock.advance(5 * SLOT);
		expect(p.ran).toHaveLength(1);
		const order = rankMachines('agents:1', ['m2', 'phone']);
		expect(p.ran).toEqual([order[0]]);
	});

	it('passes to the next named machine when the first fails', async () => {
		const order = rankMachines('agents:2', ['m1', 'm3']);
		const p = await party(['m1', 'm2', 'm3'], { behaviour: async (m) => (m === order[0] ? { outcome: 'failed', detail: 'no' } : { outcome: 'done' }) });
		await p.runners.get('m2')!.record(spec('agents:2', { eligible: ['m1', 'm3'] }));
		await p.clock.advance(5 * SLOT);
		expect(p.ran).toEqual(order);
	});

	it('keeps the list through the recorded row', async () => {
		const p = await party(['m1', 'm2']);
		await p.runners.get('m1')!.record(spec('agents:3', { eligible: ['m2'] }));
		await p.clock.advance(3 * SLOT);
		expect(p.ran).toEqual(['m2']);
	});
});

describe('changing the task types a machine runs', () => {
	it('picks up a waiting recorded task once the machine runs its type, and is ranked for it', async () => {
		const p = await party(['m1']);
		const late = createTaskRunner({ store: p.store.view('m2'), machine: 'm2', alwaysOn: true, types: [], clock: p.clock, slotMs: SLOT });
		await late.start();
		p.runners.set('m2', late);
		await p.runners.get('m1')!.stop();
		p.runners.delete('m1');
		await late.record(spec('notice:typed'));
		await p.clock.advance(3 * SLOT);
		expect(p.ran).toEqual([]);
		await late.setTypes([noticeType(async (m) => { p.ran.push(m); return { outcome: 'done' }; })]);
		await p.clock.advance(3 * SLOT);
		expect(p.ran).toEqual(['m2']);
	});

	it('leaves a task to the next machine once it no longer runs the type', async () => {
		const p = await party(['m1', 'm2']);
		const s = spec('notice:dropped');
		const [first, second] = rankMachines(s.key, ['m1', 'm2']) as [string, string];
		await p.runners.get(first)!.setTypes([]);
		deriveEverywhere(p, s);
		await p.clock.advance(5 * SLOT);
		expect(p.ran).toEqual([second]);
	});
});

describe('messages between machines', () => {
	const MACHINES = ['m1', 'm2', 'm3'];
	const holdAll = (p: Party) => { for (const m of MACHINES) p.store.holdRows(m, true); };

	it('without them, machines whose rows arrive later than a slot each do the task', async () => {
		const p = await party(MACHINES);
		holdAll(p);
		deriveEverywhere(p, spec());
		await p.clock.advance(5 * SLOT);
		expect(p.ran.length).toBeGreaterThan(1);
	});

	it('with them, those machines do it once, and the others drop it once they hear it is done', async () => {
		const p = await party(MACHINES, { messages: true });
		holdAll(p);
		deriveEverywhere(p, spec());
		await p.clock.advance(5 * SLOT);
		expect(p.ran).toHaveLength(1);
		for (const m of MACHINES.filter((m) => m !== p.ran[0])) {
			expect((await p.store.view(m).results('notice:1')), `${m} recorded nothing`).toEqual([]);
		}
	});

	it("a machine whose turn comes asks the machines above it, so a lost announcement does not make a duplicate", async () => {
		const p = await party(MACHINES, { messages: true });
		holdAll(p);
		// The first machine's announcements are lost; it still answers when asked.
		const first = rankMachines('notice:1', MACHINES)[0]!;
		p.network.loseFrom(first, true);
		deriveEverywhere(p, spec());
		await p.clock.advance(5 * SLOT);
		expect(p.ran).toEqual([first]);
	});

	it('with no messages getting through, the rows still settle it', async () => {
		const p = await party(MACHINES, { messages: true });
		for (const m of MACHINES) p.network.cut(m, true);
		deriveEverywhere(p, spec());
		await p.clock.advance(5 * SLOT);
		expect(p.ran).toHaveLength(1);
	});

	it('a result heard by message counts until its rows arrive, though the machine that sent it stops', async () => {
		const p = await party(MACHINES, { messages: true });
		holdAll(p);
		deriveEverywhere(p, spec('notice:0'));
		await p.clock.advance(5 * SLOT);
		const [doer] = p.ran;
		await p.runners.get(doer!)!.stop();
		p.runners.delete(doer!);
		p.network.cut(doer!, true);
		// Long past the time a heard attempt is kept.
		await p.clock.advance(20 * TASK_DEFAULTS.backstopMs);
		for (const r of p.runners.values()) {
			expect((await r.results('notice:')).map((row) => row.Key)).toEqual(['notice:0']);
		}
		p.store.holdRows(doer!, false);
		await p.clock.advance(20 * TASK_DEFAULTS.backstopMs);
		for (const r of p.runners.values()) {
			expect(await r.results('notice:')).toHaveLength(1);
		}
	});

	it("a machine is believed about its own rows only", async () => {
		const p = await party(MACHINES, { messages: true });
		const forged = encodeTaskMessage({ kind: 'rows', attempts: [], results: [{ Key: 'notice:1', Machine: 'm1', At: 1_000_000, Outcome: 'done', Detail: null }] });
		for (const m of ['m1', 'm2']) await p.network.peers('m3').send(m, forged);
		deriveEverywhere(p, spec());
		await p.clock.advance(5 * SLOT);
		expect(p.ran).toHaveLength(1);
	});
});
