import { describe, expect, it } from 'vitest';
import { recordedOnDeviceDoneByCadron } from '../examples/recorded.js';
import { answerThenFinishOnTheSameMachine } from '../examples/pinned.js';
import * as examplePackage from '../examples/package.js';
import { NODE_EXTENSION_API_VERSION } from '@serfab/cadre-core';

describe('the examples', () => {
	it('a task a device records is done once, by an always-on machine', async () => {
		const doneBy = await recordedOnDeviceDoneByCadron();
		expect(doneBy).toHaveLength(1);
		expect(doneBy[0]).not.toBe('phone');
	});

	it('the step after an answer is finished by the machine that answered', async () => {
		const { answeredBy, finishedBy } = await answerThenFinishOnTheSameMachine();
		expect(answeredBy).toMatch(/^m[123]$/);
		expect(finishedBy).toBe(answeredBy);
	});

	it('the example package exports what a node loads', () => {
		expect(examplePackage.hostApiVersion).toBe(NODE_EXTENSION_API_VERSION);
		expect(examplePackage.definition.schema).toContain('table TaskDone');
		expect(typeof examplePackage.start).toBe('function');
	});
});
