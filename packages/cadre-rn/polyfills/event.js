/**
 * EventTarget / Event / CustomEvent globals for Hermes.
 *
 * libp2p (and its dependencies) rely on these Web APIs at import time.
 *
 * Uses the `event-target-polyfill` npm package for EventTarget + Event — it
 * is more spec-complete than a hand-rolled minimal class (handles `once`,
 * capture options, and AbortSignal-based listener removal correctly).  The
 * package does not include CustomEvent, which libp2p's `safeDispatchEvent`
 * uses internally, so we add a minimal shim for it on top.
 */

const { markPolyfilled } = require('./registry');

// The package installs EventTarget only where the runtime has none, and records nothing
// itself, so the check has to happen before it loads — hence `require`, which runs in
// place, rather than a hoisted `import`. Neither Hermes nor React Native 0.79 / Expo 53
// provides EventTarget, so on the phone the audit should read `polyfilled`.
const hadEventTarget = typeof globalThis.EventTarget !== 'undefined';
require('event-target-polyfill');
if (!hadEventTarget) markPolyfilled('EventTarget');

// React Native 0.89 provides its own Event, whose `type` is a getter with no setter. Code written
// for browsers sets it anyway: `progress-events` (libp2p's dial progress) declares a `type` field
// and assigns it in its constructor, which Babel compiles to an assignment that throws "Cannot
// assign to property 'type' which has only a getter", failing every dial. Give the getter a
// setter that keeps the value on the event itself, as a browser's own field would. Only that
// case is touched: the package's Event (earlier React Native) has no accessor to patch.
{
	const desc = Object.getOwnPropertyDescriptor(globalThis.Event.prototype, 'type');
	if (desc && desc.get && !desc.set && desc.configurable) {
		Object.defineProperty(globalThis.Event.prototype, 'type', {
			...desc,
			set(value) {
				Object.defineProperty(this, 'type', { value, writable: true, enumerable: true, configurable: true });
			},
		});
		markPolyfilled('Event.type');
	}
}

if (typeof globalThis.CustomEvent === 'undefined') {
	globalThis.CustomEvent = class CustomEvent extends Event {
		constructor(type, params) {
			super(type, params);
			this.detail = params?.detail ?? null;
		}
	};
	markPolyfilled('CustomEvent');
}
