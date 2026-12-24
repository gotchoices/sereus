/**
 * Vitest global setup — runs once before the cadre-task suite.
 *
 * The specs run cadre-core's compiled `dist` (`describeThrown`, the package context's types) and,
 * through the examples, this package's own. An edit to either's `src` with no following build would
 * be invisible here, so the run fails up front instead. The guard lives at the repo root
 * (`test-harness/build-freshness.ts`).
 */

import { assertBuildFresh, type BuildTarget } from '../../../test-harness/build-freshness.js';
import { assertUppercaseDriveLetter } from '../../../test-harness/working-directory.js';

/** Every package this suite runs compiled code from. */
export const TARGETS: BuildTarget[] = [
	{ packageName: '@serfab/cadre-core', distEntry: 'dist/index.js', location: 'workspace' },
	{ packageName: '@serfab/cadre-task', distEntry: 'dist/index.js', location: 'workspace' },
];

export default function setup(): void {
	assertUppercaseDriveLetter();
	assertBuildFresh(TARGETS, import.meta.url);
}
