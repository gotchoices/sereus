/**
 * Guards `polyfills/event.js` — EventTarget / Event / CustomEvent for the phone's runtime.
 *
 * React Native 0.89 provides its own `Event`, whose `type` is a getter with no setter.
 * `progress-events` (libp2p's dial progress) assigns `this.type` in its constructor once Babel
 * has compiled its class fields, so on 0.89 every dial threw "Cannot assign to property 'type'
 * which has only a getter". The polyfill gives that getter a setter; on earlier React Native,
 * where `event-target-polyfill` supplies `Event`, it changes nothing.
 *
 * The file is evaluated in a fresh `vm` context, which (like Hermes) has no `Event` or
 * `EventTarget` of its own; `require` hands it the real `event-target-polyfill`, run in the same
 * context, and a registry that records what was marked.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const EVENT_JS = readFileSync(join(here, '../../polyfills/event.js'), 'utf8');
const POLYFILL_JS = readFileSync(createRequire(import.meta.url).resolve('event-target-polyfill'), 'utf8');

/** React Native 0.89's Event and EventTarget, reduced to what matters here: `type` is a getter. */
const RN_089_EVENT = `
	class Event {
		#type;
		constructor(type) { this.#type = String(type); }
		get type() { return this.#type; }
	}
	class EventTarget {
		#listeners = new Map();
		addEventListener(type, fn) { (this.#listeners.get(type) ?? this.#listeners.set(type, []).get(type)).push(fn); }
		dispatchEvent(event) { for (const fn of this.#listeners.get(event.type) ?? []) fn(event); return true; }
	}
	globalThis.Event = Event;
	globalThis.EventTarget = EventTarget;
`;

/** `progress-events`' CustomProgressEvent as Babel compiles its class fields: plain assignments. */
const PROGRESS_EVENT = `
	class CustomProgressEvent extends Event {
		constructor(type, detail) {
			super(type);
			this.type = void 0;
			this.detail = void 0;
			this.type = type;
			this.detail = detail;
		}
	}
	globalThis.CustomProgressEvent = CustomProgressEvent;
`;

function load(runtime: string): { ctx: vm.Context; marked: Set<string> } {
	const marked = new Set<string>();
	const ctx = vm.createContext({});
	vm.runInContext(runtime, ctx);
	ctx.require = (id: string) => {
		if (id === './registry') return { markPolyfilled: (name: string) => marked.add(name) };
		if (id === 'event-target-polyfill') return vm.runInContext(POLYFILL_JS, ctx);
		throw new Error(`unexpected require ${id}`);
	};
	vm.runInContext(EVENT_JS, ctx);
	return { ctx, marked };
}

describe('event polyfill', () => {
	it('on React Native 0.89, lets an Event subclass assign `type`, and events still dispatch', () => {
		const { ctx, marked } = load(RN_089_EVENT);
		expect(marked.has('Event.type')).toBe(true);
		vm.runInContext(PROGRESS_EVENT, ctx);
		const out = vm.runInContext(`
			const target = new EventTarget();
			const seen = [];
			target.addEventListener('dial:progress', (e) => seen.push(e.detail));
			const progress = new CustomProgressEvent('dial:progress', 42);
			target.dispatchEvent(progress);
			({ type: progress.type, seen, plain: new Event('plain').type, custom: new CustomEvent('c', { detail: 1 }).detail })
		`, ctx);
		expect(out.type).toBe('dial:progress');
		expect([...out.seen]).toEqual([42]);
		expect(out.plain).toBe('plain');
		expect(out.custom).toBe(1);
	});

	it('without the fix, React Native 0.89 refuses the assignment (the failure it prevents)', () => {
		const ctx = vm.createContext({});
		vm.runInContext(RN_089_EVENT, ctx);
		vm.runInContext(PROGRESS_EVENT, ctx);
		expect(() => vm.runInContext(`new CustomProgressEvent('dial:progress', 1)`, ctx)).toThrow(/getter/);
	});

	it('on earlier React Native (no Event), installs the package and leaves `type` alone', () => {
		const { ctx, marked } = load('');
		expect(marked.has('EventTarget')).toBe(true);
		expect(marked.has('Event.type')).toBe(false);
		vm.runInContext(PROGRESS_EVENT, ctx);
		expect(vm.runInContext(`new CustomProgressEvent('dial:progress', 1).type`, ctx)).toBe('dial:progress');
	});

	it('leaves an Event whose `type` already accepts assignment alone', () => {
		const { marked } = load(`
			class Event { constructor(type) { this._t = type; } get type() { return this._t; } set type(v) { this._t = v; } }
			class EventTarget {}
			globalThis.Event = Event;
			globalThis.EventTarget = EventTarget;
		`);
		expect(marked.has('Event.type')).toBe(false);
	});
});
