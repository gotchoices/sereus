/** A fixture module that is not an extension package: it exports no `start`. */

import { NODE_EXTENSION_API_VERSION, type ExtensionDefinition } from '@serfab/cadre-core';

export const hostApiVersion = NODE_EXTENSION_API_VERSION;

export const definition: ExtensionDefinition = {
  id: 'testhalfbuilt',
  schemaVersion: 1,
  schema: 'declare schema testhalfbuilt { }',
};
