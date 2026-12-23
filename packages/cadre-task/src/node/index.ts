/**
 * `@serfab/cadre-task/node`: a runner for a package an operator loads on an always-on machine
 * (docs/cadre/extensions.md → "Packages an operator loads on a machine"). The app's package
 * declares the task tables in its extension's schema, and calls this from its `start`.
 *
 * The package's context names no machine, so the runner mints an id once and keeps it in the
 * context's node-local store, as the notifier does.
 */
import type { NodeExtensionContext } from '@serfab/cadre-core';
import type { TaskRunner } from '../runner.js';
import type { TaskType } from '../types.js';

export interface ExtensionTaskRunnerOptions {
	/** The task types this machine runs. */
	readonly types: readonly TaskType<never>[];
	/** The wait per rank for a type that sets none. */
	readonly slotMs?: number;
}

/** A started runner over the context's extension database, stopped when the context's signal aborts. */
export function startExtensionTaskRunner(_context: NodeExtensionContext, _options: ExtensionTaskRunnerOptions): Promise<TaskRunner> {
	throw new Error('cadre-task: startExtensionTaskRunner is not implemented yet');
}
