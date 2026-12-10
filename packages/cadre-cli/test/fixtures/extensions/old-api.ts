/**
 * A fixture extension package built against a host interface this release does not serve. Derived
 * from the current version rather than written as a literal, so it stays a mismatch when the host
 * interface is versioned up.
 */

import {
  NODE_EXTENSION_API_VERSION,
  type ExtensionDefinition,
  type NodeExtensionContext,
} from '@serfab/cadre-core';

export const hostApiVersion = NODE_EXTENSION_API_VERSION + 1;

export const definition: ExtensionDefinition = {
  id: 'testfromthefuture',
  schemaVersion: 1,
  schema: 'declare schema testfromthefuture { }',
};

export function start(_context: NodeExtensionContext): void {
  // Nothing: the version check refuses this package before it could be started.
}
