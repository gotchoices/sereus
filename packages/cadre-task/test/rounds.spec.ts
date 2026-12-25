import { describe, expect, it } from 'vitest';
import { nextRound } from '../src/rounds.js';
import type { DoneRow } from '../src/schema.js';

const row = (Key: string, Outcome: DoneRow['Outcome'] = 'done', Machine = 'a'): DoneRow => ({ Key, Machine, At: 1, Outcome, Detail: null });

describe('nextRound', () => {
	it('is 0 with nothing settled', () => {
		expect(nextRound([], 'p:')).toBe(0);
		expect(nextRound([row('p:0', 'failed')], 'p:')).toBe(0);
	});

	it('is one past the highest round done or given up', () => {
		expect(nextRound([row('p:0'), row('p:1', 'abandoned', 'b'), row('p:2', 'failed')], 'p:')).toBe(2);
	});

	it('counts on from the latest round known, past rounds this machine missed', () => {
		expect(nextRound([row('p:0'), row('p:7')], 'p:')).toBe(8);
	});

	it('ignores keys under the prefix that do not end in a round, and other prefixes', () => {
		expect(nextRound([row('p:x'), row('p:1x'), row('q:4'), row('p:1')], 'p:')).toBe(2);
	});
});
