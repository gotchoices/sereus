import { describe, expect, it } from 'vitest';
import { rankMachines, turnDelay } from '../src/rank.js';

const machines = ['m-alpha', 'm-bravo', 'm-charlie'];

describe('rankMachines', () => {
	it('gives every machine the same order for one affinity key, whatever order it lists them in', () => {
		const a = rankMachines('task-1', machines);
		const b = rankMachines('task-1', [...machines].reverse());
		expect(a).toEqual(b);
		expect([...a].sort()).toEqual([...machines].sort());
	});

	it('spreads tasks evenly over three machines', () => {
		const firsts = new Map<string, number>();
		for (let i = 0; i < 3000; i++) {
			const first = rankMachines(`task-${i}`, machines)[0]!;
			firsts.set(first, (firsts.get(first) ?? 0) + 1);
		}
		for (const m of machines) {
			expect(firsts.get(m)).toBeGreaterThan(850);
			expect(firsts.get(m)).toBeLessThan(1150);
		}
	});

	it('keeps the others in order when a machine is added or removed', () => {
		for (let i = 0; i < 200; i++) {
			const before = rankMachines(`task-${i}`, machines);
			const added = rankMachines(`task-${i}`, [...machines, 'm-delta']).filter((m) => m !== 'm-delta');
			const removed = rankMachines(`task-${i}`, machines.filter((m) => m !== 'm-bravo'));
			expect(added).toEqual(before);
			expect(removed).toEqual(before.filter((m) => m !== 'm-bravo'));
		}
	});
});

describe('turnDelay', () => {
	const order = ['a', 'b', 'c'];
	it('waits one slot per machine ranked above', () => {
		expect(turnDelay(order, 'a', 1000)).toBe(0);
		expect(turnDelay(order, 'c', 1000)).toBe(2000);
	});
	it('skips machines that are not up', () => {
		expect(turnDelay(order, 'c', 1000, (m) => m !== 'a')).toBe(1000);
	});
	it('names no delay for a machine not in the order', () => {
		expect(turnDelay(order, 'z', 1000)).toBeUndefined();
	});
});
