/**
 * Example: work only the machine holding a key can finish. The first step is derived and done by
 * whichever machine's turn comes first, which uses its own key; the step after it is pinned to that
 * machine (docs/cadre/tasks.md → "Pinned tasks").
 */
import { createTaskRunner, type TaskRunner, type TaskType } from '@serfab/cadre-task';
import { createMemoryTaskStore, createVirtualClock } from '@serfab/cadre-task/testing';

export async function answerThenFinishOnTheSameMachine(): Promise<{ answeredBy: string; finishedBy: string }> {
	const party = createMemoryTaskStore();
	const clock = createVirtualClock(Date.UTC(2026, 0, 1));
	const runners = new Map<string, TaskRunner>();
	const log = { answeredBy: '', finishedBy: '' };
	const deadline = clock.now() + 600_000;

	const finish: TaskType<{ request: string }> = {
		name: 'finish',
		attemptMs: 10_000,
		handle: async (_task, context) => {
			log.finishedBy = context.machine;
			return { outcome: 'done' };
		},
	};
	const answer: TaskType<{ request: string }> = {
		name: 'answer',
		attemptMs: 10_000,
		handle: async (task, context) => {
			// A real handler signs its answer with this machine's own key here.
			log.answeredBy = context.machine;
			// Only this machine holds that key, so the next step is pinned to it.
			await runners.get(context.machine)!.record({
				type: 'finish', key: `finish:${task.payload.request}`, payload: task.payload, eligible: [context.machine], deadline,
			});
			return { outcome: 'done' };
		},
	};

	for (const machine of ['m1', 'm2', 'm3']) {
		runners.set(machine, createTaskRunner({ machine, alwaysOn: true, store: party.view(machine), types: [answer, finish], clock }));
	}
	await Promise.all([...runners.values()].map((r) => r.start()));
	// Every machine sees the same request arrive, and derives the same task.
	for (const r of runners.values()) {
		r.derive({ type: 'answer', key: 'answer:req-7', payload: { request: 'req-7' }, notBefore: clock.now(), deadline });
	}
	await clock.advance(60_000);
	await Promise.all([...runners.values()].map((r) => r.stop()));
	return log;
}
