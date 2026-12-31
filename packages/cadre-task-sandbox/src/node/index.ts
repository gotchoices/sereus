/**
 * `@serfab/cadre-task-sandbox/node`: the package an operator loads on an always-on machine so it
 * runs the task code the party's apps supply, each app's signed by an owner, in a sandbox
 * (docs/design/cadre-task.md → "App code the operator did not install"). Its extension is
 * cadre-task's own, `cadretask` (`APP_CODE_EXTENSION`), which an app installs from the device.
 *
 * The operator grants it the strands (`strandAccess`) and extensions (`extensionAccess`) of the
 * apps whose code it may run on this machine.
 */
import { NODE_EXTENSION_API_VERSION, type ExtensionDefinition, type NodeExtensionContext } from '@serfab/cadre-core';
import { APP_CODE_EXTENSION } from '@serfab/cadre-task/app-code';
import { createSandbox } from '../sandbox.js';
import { AppHost } from './app-host.js';
import { checkOptions as checkAppHostOptions, readOptions } from './options.js';

export const hostApiVersion = NODE_EXTENSION_API_VERSION;
export const definition: ExtensionDefinition = APP_CODE_EXTENSION;
export const checkOptions = checkAppHostOptions;

/**
 * One run per context, ending when its signal aborts, so one module object can serve several
 * nodes and start → stop → start needs nothing of the module.
 */
export async function start(context: NodeExtensionContext): Promise<void> {
	const options = readOptions(context.options);
	const sandbox = createSandbox({ workers: options.workers });
	context.signal.addEventListener('abort', () => { void sandbox.close(); }, { once: true });
	await new AppHost(context, options, sandbox).start();
}

export { AppHost, APP_HOST_BACKSTOP_MS } from './app-host.js';
export { readCode, verifiedCode, type HeldCode, type RefusedCode } from './code-rows.js';
export { appTaskTypes, codeHost, type AppReach, type HandlerInput } from './app-types.js';
export { runTriggers, watchedTables, type TriggerOutcome } from './triggers.js';
export { appLimits, DEFAULT_LIMITS, readOptions, type AppHostOptions } from './options.js';
