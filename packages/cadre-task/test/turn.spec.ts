import { describe, expect, it } from 'vitest';
import { decideTurn, type TurnInput } from '../src/turn.js';
import type { AttemptRow, DoneRow } from '../src/schema.js';

const base: TurnInput = {
	me: 'b',
	order: ['a', 'b', 'c'],
	notBefore: 1000,
	deadline: 100_000,
	attempts: [],
	results: [],
	now: 1000,
	slotMs: 500,
	maxFailures: 3,
};
const attempt = (machine: string, at: number, until: number): AttemptRow => ({ Key: 'k', Machine: machine, At: at, Until: until });
const result = (machine: string, outcome: DoneRow['Outcome'], at: number): DoneRow => ({ Key: 'k', Machine: machine, At: at, Outcome: outcome, Detail: null });

describe('decideTurn', () => {
	it('waits for the machines ranked above', () => {
		expect(decideTurn(base)).toEqual({ kind: 'wait', at: 1500 });
		expect(decideTurn({ ...base, now: 1500 })).toEqual({ kind: 'act' });
	});

	it('drops a task another machine has done', () => {
		expect(decideTurn({ ...base, results: [result('a', 'done', 1200)] }).kind).toBe('drop');
	});

	it('waits out another machine\'s attempt, then takes its turn among the rest', () => {
		const attempts = [attempt('a', 1000, 5000)];
		expect(decideTurn({ ...base, now: 1600, attempts })).toEqual({ kind: 'wait', at: 5000 });
		// a has stepped aside, so b is first among the rest.
		expect(decideTurn({ ...base, now: 5000, attempts })).toEqual({ kind: 'act' });
		expect(decideTurn({ ...base, me: 'c', now: 5000, attempts })).toEqual({ kind: 'wait', at: 5500 });
	});

	it('moves on as soon as a machine records a failure, without waiting out its attempt', () => {
		const attempts = [attempt('a', 1000, 9000)];
		const results = [result('a', 'failed', 2000)];
		expect(decideTurn({ ...base, now: 2000, attempts, results })).toEqual({ kind: 'act' });
		expect(decideTurn({ ...base, me: 'c', now: 2000, attempts, results })).toEqual({ kind: 'wait', at: 2500 });
	});

	it('does not try again on a machine that failed', () => {
		expect(decideTurn({ ...base, results: [result('b', 'failed', 900)] }).kind).toBe('drop');
	});

	it('gives up after the allowed failures, one machine recording it', () => {
		const results = [result('a', 'failed', 2000), result('c', 'failed', 3000)];
		expect(decideTurn({ ...base, maxFailures: 2, results, now: 3000 })).toEqual({ kind: 'wait', at: 3500 });
		expect(decideTurn({ ...base, me: 'a', maxFailures: 2, results, now: 3000 }).kind).toBe('abandon');
	});

	it('gives up at the deadline', () => {
		expect(decideTurn({ ...base, me: 'a', now: 100_000 }).kind).toBe('abandon');
	});

	it('lets a machine try again after its own attempt ran out', () => {
		expect(decideTurn({ ...base, me: 'a', attempts: [attempt('a', 500, 900)] })).toEqual({ kind: 'act' });
	});
});
