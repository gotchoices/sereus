/**
 * `@serfab/cadre-task/node`: a runner for a package an operator loads on an always-on machine
 * (docs/cadre/extensions.md → "Packages an operator loads on a machine"). The app's package
 * declares the task tables in its extension's schema, and calls this from its `start`.
 */
import type { NodeExtensionContext } from '@serfab/cadre-core';
import { createQuereusTaskStore } from '../store.js';
import { createTaskRunner, type TaskRunner } from '../runner.js';
import { realClock } from '../clock.js';
import { SHORT_SLOT_MS } from '../defaults.js';
import { TASK_PROTOCOL, type TaskPeers } from '../peers.js';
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
 * counted as always on, since only always-on machines load packages. It messages the party's
 * reachable machines on the extension's `task/1.0.0` protocol (`TASK_PROTOCOL`), which the app's
 * package therefore cannot use for its own. It stops when the context's signal aborts, which the
 * node does before it calls the package's `stop`.
 */
export async function startExtensionTaskRunner(context: NodeExtensionContext, options: ExtensionTaskRunnerOptions): Promise<TaskRunner> {
	warnOfShortSlots(context, options);
	const runner = createTaskRunner({
		store: createQuereusTaskStore(context.database, context.extensionId),
		machine: context.peerId,
		alwaysOn: true,
		types: options.types,
		clock: options.clock ?? realClock,
		...(options.slotMs !== undefined ? { slotMs: options.slotMs } : {}),
		peers: contextPeers(context),
		log: context,
	});
	context.signal.addEventListener('abort', () => { void runner.stop(); }, { once: true });
	await runner.start();
	return runner;
}

/** Says so in the machine's log when a slot is short enough that machines will do tasks twice. */
function warnOfShortSlots(context: NodeExtensionContext, options: ExtensionTaskRunnerOptions): void {
	const slots = [
		...(options.slotMs !== undefined ? [{ what: 'the runner', slotMs: options.slotMs }] : []),
		...options.types.flatMap((t) => (t.slotMs !== undefined ? [{ what: `task type ${t.name}`, slotMs: t.slotMs }] : [])),
	];
	for (const { what, slotMs } of slots.filter((s) => s.slotMs < SHORT_SLOT_MS)) {
		context.warn('cadre-task: %s has a %d ms slot; under %d ms, a machine\'s attempt may not reach the next one in time, and both do the task', what, slotMs, SHORT_SLOT_MS);
	}
}

/** The party's other machines as the package context reaches them. */
function contextPeers(context: NodeExtensionContext): TaskPeers {
	return {
		reachable: () => context.siblings(),
		send: (machine, message) => context.call(machine, TASK_PROTOCOL, message),
		serve: (handler) => context.registerProtocol(TASK_PROTOCOL, (request, from) => handler(from.peerId, request)),
	};
}
