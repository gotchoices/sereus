/**
 * `@serfab/cadre-task/node`: a runner for a package an operator loads on an always-on machine
 * (docs/cadre/extensions.md → "Packages an operator loads on a machine"). The app's package
 * declares the task tables in its extension's schema, and calls this from its `start`.
 */
import type { NodeExtensionContext } from '@serfab/cadre-core';
import { createQuereusTaskStore } from '../store.js';
import { createTaskRunner, type TaskRunner } from '../runner.js';
import { realClock } from '../clock.js';
import type { Clock, TaskType } from '../types.js';

export interface ExtensionTaskRunnerOptions {
	/** The task types this machine runs. */
	readonly types: readonly TaskType<never>[];
	/** The wait per rank for a type that sets none. */
	readonly slotMs?: number;
	/** Defaults to the real clock. */
	readonly clock?: Clock;
}

/**
 * A started runner over the context's extension database, named by the machine's peer id and
 * counted as always on, since only always-on machines load packages. It stops when the context's
 * signal aborts, which the node does before it calls the package's `stop`.
 */
export async function startExtensionTaskRunner(context: NodeExtensionContext, options: ExtensionTaskRunnerOptions): Promise<TaskRunner> {
	const runner = createTaskRunner({
		store: createQuereusTaskStore(context.database, context.extensionId),
		machine: context.peerId,
		alwaysOn: true,
		types: options.types,
		clock: options.clock ?? realClock,
		...(options.slotMs !== undefined ? { slotMs: options.slotMs } : {}),
		log: context,
	});
	context.signal.addEventListener('abort', () => { void runner.stop(); }, { once: true });
	await runner.start();
	return runner;
}
