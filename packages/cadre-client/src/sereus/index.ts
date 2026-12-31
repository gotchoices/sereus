/**
 * `@serfab/cadre-client/sereus`: the cadre client over a running cadre-core node, and
 * reading node codes (both load cadre-core).
 */
export * from './host.js';
export * from './node-code.js';
export * from './client.js';
export * from './edge-host.js';
export { createExtensionNotifierBackend, type ExtensionNotifierBackend, type ExtensionNotifierBackendOptions } from './notifier-backend.js';
export { createClientSharedFolder, selfFactsOf, type ClientSharedFolderOptions, type FolderAppIdentity } from './shared-folder.js';
