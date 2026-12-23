import { describe, it } from 'vitest';

describe('rankMachines', () => {
	it.todo('gives every machine the same order for one affinity key');
	it.todo('spreads tasks evenly over three machines');
	it.todo('keeps the others in order when a machine is added or removed');
});

describe('turnDelay', () => {
	it.todo('waits one slot per machine ranked above that is up');
});
