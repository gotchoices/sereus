/**
 * A fixture extension package in the shape a real one has: named exports, and a `checkOptions`
 * over settings of its own. `extensions-config.spec.ts` loads it the way `cadre start` does.
 *
 * It shares extension id `testnotifier` with `notifier-default.ts` deliberately — that pair is
 * also the two-modules-claiming-one-id case.
 */

import {
  NODE_EXTENSION_API_VERSION,
  type ExtensionDefinition,
  type NodeExtensionContext,
} from '@serfab/cadre-core';
import { type Checker, nonEmptyString, objectOf } from '@serfab/config-check';

interface NotifierOptions {
  topic: string;
}

export const hostApiVersion = NODE_EXTENSION_API_VERSION;

export const definition: ExtensionDefinition = {
  id: 'testnotifier',
  schemaVersion: 1,
  schema: 'declare schema testnotifier { }',
};

/** `topic` is required, so leaving `options` out of the entry is a reported problem. */
export const checkOptions: Checker<NotifierOptions> = objectOf<NotifierOptions>(
  { topic: nonEmptyString },
  { required: ['topic'] },
);

export function start(_context: NodeExtensionContext): void {
  // Nothing: no spec here starts a package. Activation is cadre-core's to prove.
}
