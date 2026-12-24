/**
 * Example: an app's extension package for a cadron, with the task tables in its schema and one
 * task type, derived from strand arrivals. An operator loads it in a machine's `extensions`
 * (sereus docs/cadre/extensions.md → "Packages an operator loads on a machine").
 *
 * The handler here only logs; a real one sends, writes or signs, and must be harmless when it runs
 * twice (docs/cadre/tasks.md → "What \"once\" means").
 */
import { NODE_EXTENSION_API_VERSION, type ExtensionDefinition, type NodeExtensionContext } from '@serfab/cadre-core';
import { TASK_TABLES, type TaskType } from '@serfab/cadre-task';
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
		// Every machine storing the strand sees the arrival and derives the same key from it, so one
		// machine does the task. The arrival's own time lines the machines' turns up.
		const at = activity.at.getTime();
		runner.derive({
			type: tellSomeone.name,
			key: `arrival:${activity.strandId}:${Math.floor(at / 60_000)}`,
			payload: { strandId: activity.strandId },
			notBefore: at,
			deadline: at + 60 * 60_000,
		});
	});
}
