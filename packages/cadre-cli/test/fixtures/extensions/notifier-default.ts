/**
 * A fixture extension package exported as `default`, with no `checkOptions` — the other half of
 * the two ways a package may be written, and the package whose options reach it unchecked.
 *
 * Shares extension id `testnotifier` with `notifier.ts`, which is what makes the pair the
 * two-modules-claiming-one-id case.
 */

import { NODE_EXTENSION_API_VERSION, type NodeExtensionModule } from '@serfab/cadre-core';

export default {
  hostApiVersion: NODE_EXTENSION_API_VERSION,
  definition: {
    id: 'testnotifier',
    schemaVersion: 1,
    schema: 'declare schema testnotifier { }',
  },
  start() {
    // Nothing: no spec here starts a package.
  },
} satisfies NodeExtensionModule;
