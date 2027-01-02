/**
 * The package stays self-contained: its sources import cadre-core, cadre-notifier's shared entry
 * point (itself stack-free; never its cadron side), the multiaddr parser, `uint8arrays`, the pure-JS
 * `@noble` ciphers, hashes and curves (the password seal, and signing a restore's one-use owner grant, as cadre-core uses them)
 * and their own files, nothing else (no UI framework, no platform module, no app).
 * The stack-free entry point (the files directly in `src/`; the subpaths `sereus/`, `app-link/` and
 * `lifecycle/` use cadre-core) loads no cadre-core, so a screen or a mock can load it without the
 * stack. A type-only import is erased when the package is built and so loads nothing: the entry
 * point names cadre-core's types rather than copying them.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const ALLOWED = [/^\.\.?\//, /^@serfab\/cadre-core(\/edge-node)?$/, /^@serfab\/cadre-notifier$/, /^@multiformats\/multiaddr$/, /^uint8arrays(\/[a-z-]+)?$/, /^@noble\/(ciphers|hashes|curves)\/[a-z0-9]+\.js$/];

function files(dir: string): string[] {
	return readdirSync(dir).flatMap(name => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
	});
}

function imports(file: string): string[] {
	return [...readFileSync(file, 'utf8').matchAll(/(?:from|import)\s+'([^']+)'/g)].map(m => m[1]);
}

describe('standalone', () => {
	it('imports nothing but cadre-core, cadre-notifier\'s shared entry, the multiaddr parser, uint8arrays, @noble and its own files', () => {
		const offenders = files(SRC).flatMap(file =>
			imports(file).filter(spec => !ALLOWED.some(rule => rule.test(spec))).map(spec => `${relative(SRC, file)}: ${spec}`));
		expect(offenders).toEqual([]);
	});

	it('loads no cadre-core in the stack-free entry point', () => {
		// Anything but `import type` / `export type` is in the built JavaScript, so it pulls the
		// stack in. `[^;]*` spans newlines on purpose: a multi-line import counts too.
		const loads = /(?:^|\n)\s*(?:import|export)\s+(?!type\s)[^;]*'(@serfab\/cadre-core[^']*)'/g;
		const offenders = files(SRC)
			.filter(file => dirname(file) === SRC)
			.flatMap(file => [...readFileSync(file, 'utf8').matchAll(loads)].map(m => `${relative(SRC, file)}: ${m[1]}`));
		expect(offenders).toEqual([]);
	});
});
