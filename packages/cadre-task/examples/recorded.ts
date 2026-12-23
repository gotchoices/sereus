/**
 * Example: a device records a task before it sleeps, and one of the party's always-on machines
 * does it. Runs on the in-memory store, as an app's own tests would.
 */
import { createTaskRunner, type TaskType } from '@serfab/cadre-task';
import { createMemoryTaskStore, createVirtualClock } from '@serfab/cadre-task/testing';

export async function recordedOnDeviceDoneByCadron(): Promise<string[]> {
	const party = createMemoryTaskStore();
	const clock = createVirtualClock(Date.UTC(2026, 0, 1));
	const doneBy: string[] = [];
	const reminder: TaskType<{ text: string }> = {
		name: 'reminder',
		attemptMs: 10_000,
		handle: async (_task, context) => {
			doneBy.push(context.machine);
			return { outcome: 'done' };
		},
	};
	// Each machine runs the same types; the phone is not always on, so it records but does not do.
	const machines = [
		{ machine: 'phone', alwaysOn: false },
		{ machine: 'home-server', alwaysOn: true },
		{ machine: 'rented-node', alwaysOn: true },
	].map((m) => createTaskRunner({ ...m, store: party.view(m.machine), types: [reminder], clock }));
	await Promise.all(machines.map((r) => r.start()));

	await machines[0]!.record({ type: 'reminder', key: 'reminder:42', payload: { text: 'water the plants' }, deadline: clock.now() + 3_600_000 });
	await clock.advance(30_000);

	await Promise.all(machines.map((r) => r.stop()));
	return doneBy;
}
