/**
 * Vitest global setup — runs once before the reference-app-ns unit suite.
 *
 * `ns-edge-platform.spec.ts` runs the REAL edge node (`@serfab/cadre-core/edge-node`)
 * over the real `@optimystic/db-p2p-storage-ns` stores, and the view-model suites
 * decode real invitations — all runtime values from `@serfab/cadre-core`, which reaches `node_modules` as
 * a symlink whose manifest points at `dist`. That entry point in turn imports
 * the `@optimystic/*` and `@quereus/quereus` packages linked in from their
 * sibling checkouts. So an edit to any of their `src` with no following build
 * is invisible here: the suite runs the previous build and reports green about
 * behaviour it never executed. Fail the run up front instead — the same guard
 * `cadre-core`, `reference-app-web` and `reference-app-rn` use
 * (`test-harness/build-freshness.ts`).
 *
 * This package sets `installConfig.hoistingLimits: "workspaces"`, so its copies
 * of `@optimystic/db-core`, `db-p2p`, `db-p2p-storage-ns` and `@quereus/quereus`
 * live in its own `node_modules` rather than the repo root's, while the two
 * `@optimystic/quereus-plugin-*` resolve one level up at the root. The guard
 * resolves `linked` targets by walking the `node_modules` chain up from this
 * file's directory, so both depths are reached.
 */

import { assertBuildFresh, type BuildTarget } from '../../../test-harness/build-freshness.js';
import { assertOneSpellingPerLinkedPackage } from '../../../test-harness/linked-package-spellings.js';
import { assertUppercaseDriveLetter } from '../../../test-harness/working-directory.js';

/**
 * Every package this suite runs compiled code from.
 *
 * Exported so `build-targets.spec.ts` can hold it against this package's actual
 * `dependencies` — a hand-written list rots silently otherwise.
 *
 * Wider than those `dependencies`, deliberately: importing `@serfab/cadre-core`'s
 * entry point evaluates modules that statically import
 * `@serfab/quereus-plugin-sereus` and the two `@optimystic/quereus-plugin-*`
 * packages. This suite therefore runs their compiled output too, without
 * declaring any of them.
 */
export const TARGETS: BuildTarget[] = [
	{ packageName: '@serfab/cadre-core', distEntry: 'dist/index.js', location: 'workspace' },
	{ packageName: '@serfab/cadre-client', distEntry: 'dist/index.js', location: 'workspace' },
	{ packageName: '@serfab/quereus-plugin-sereus', distEntry: 'dist/index.js', location: 'workspace' },
	{ packageName: '@optimystic/db-core', distEntry: 'dist/src/index.js', location: 'linked' },
	{ packageName: '@optimystic/db-p2p', distEntry: 'dist/src/index.js', location: 'linked' },
	{ packageName: '@optimystic/db-p2p-storage-ns', distEntry: 'dist/src/index.js', location: 'linked' },
	{ packageName: '@optimystic/quereus-plugin-crypto', distEntry: 'dist/index.js', location: 'linked' },
	{ packageName: '@optimystic/quereus-plugin-optimystic', distEntry: 'dist/index.js', location: 'linked' },
	{ packageName: '@quereus/quereus', distEntry: 'dist/src/index.js', location: 'linked' },
];

export default function setup(): void {
	assertUppercaseDriveLetter();
	assertOneSpellingPerLinkedPackage(TARGETS, import.meta.url);
	assertBuildFresh(TARGETS, import.meta.url);
}
