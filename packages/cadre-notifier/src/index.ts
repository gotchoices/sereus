/**
 * `@serfab/cadre-notifier`: notices that something arrived, sent by a person's always-on machines
 * (cadrons) through a notification service the person chose (sereus `docs/design/notifier.md`).
 *
 * This entry point is what both sides share, and loads nothing of the stack: the services and
 * their settings, the notice and how it is sent, the extension's tables, and the protocol between
 * a device and its cadrons. The cadron's side is `@serfab/cadre-notifier/node`; the app's side is
 * cadre-client's notifier model, which re-exports all of this.
 */
export * from './result.js';
export * from './service.js';
export * from './extension.js';
export * from './protocol.js';
