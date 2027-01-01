/**
 * Example: an app's extension package for a cadron, with the task tables in its schema and one
 * task type, derived from strand arrivals. An operator loads it in a machine's `extensions`
 * (sereus docs/cadre/extensions.md → "Packages an operator loads on a machine").
 *
 * The handler here only logs; a real one sends, writes or signs, and must be harmless when it runs
 * twice (docs/cadre/tasks.md → "What \"once\" means").
 */
import { NODE_EXTENSION_API_VERSION, type ExtensionDefinition, type NodeExtensionContext } from '@serfab/cadre-core';
import { nextRound, TASK_TABLES, type TaskRunner, type TaskType } from '@serfab/cadre-task';
import { startExtensionTaskRunner } from '@serfab/cadre-task/node';

export const hostApiVersion = NODE_EXTENSION_API_VERSION;

/** The app's extension: its own tables, the version tag on one of them, and the task tables. */
export const definition: ExtensionDefinition = {
	id: 'example',
	schemaVersion: 1,
	schema: `
declare schema example {
	table Setting (
		Name text,
		Value text not null,
		primary key (Name)
	) with tags ("sereus.extensionSchemaVersion" = 1);
	${TASK_TABLES}
}
`,
};

interface ArrivalPayload {
	readonly strandId: string;
}

const tellSomeone: TaskType<ArrivalPayload> = {
	name: 'arrival',
	// Long enough for the handler's slowest normal run; another machine waits this long before trying.
	attemptMs: 30_000,
	handle: async (task, context) => {
		context.log('something arrived on %s', task.payload.strandId);
		return { outcome: 'done' };
	},
};

export async function start(context: NodeExtensionContext): Promise<void> {
	const runner = await startExtensionTaskRunner(context, { types: [tellSomeone] });
	context.onStrandActivity((activity) => {
		void deriveFor(runner, activity.strandId).catch((err: unknown) => context.warn('arrival not handled: %s', String(err)));
	});
}

/**
 * Every machine storing the strand sees the arrival, but each at its own time, by its own clock:
 * neither is fit for the key. What every machine holds alike is the results the machines wrote,
 * so the key is the strand and a round, one past the latest round settled, as the runner knows
 * them (its rows and the results other machines sent it). Arrivals while a
 * task is under way derive the same key and fold into it; the first arrival after it settles
 * starts the next round (README → "Choosing keys").
 */
async function deriveFor(runner: TaskRunner, strandId: string): Promise<void> {
	const prefix = `arrival:${strandId}:`;
	const round = nextRound(await runner.results(prefix), prefix);
	runner.derive({
		type: tellSomeone.name,
		key: `${prefix}${round}`,
		payload: { strandId },
		deadline: Date.now() + 60 * 60_000,
	});
}
