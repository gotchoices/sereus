/**
 * `@serfab/cadre-task`: work a Sereus party's machines share. Each task is done by one eligible
 * machine, chosen without messages, and by the next one if that machine does not finish (sereus
 * `docs/cadre/tasks.md`).
 *
 * This entry point is platform-neutral, so an app's device and an always-on machine use the
 * same runner. `@serfab/cadre-task/node` binds it to the context of a package an operator
 * loads; `@serfab/cadre-task/testing` holds an in-memory store and a virtual clock.
 */
export * from './types.js';
export * from './schema.js';
export * from './store.js';
export * from './rank.js';
export * from './turn.js';
export * from './defaults.js';
export * from './clock.js';
export * from './runner.js';
export * from './peers.js';
export * from './rounds.js';
