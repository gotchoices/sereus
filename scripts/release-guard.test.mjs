/**
 * Unit tests for the refusals `scripts/release-guard.mjs` makes between `yarn bump --no-push --yes`
 * and `yarn pub` — the point where a refusal still costs nothing, because the release commit and
 * its tag exist only locally and npm has nothing.
 *
 * The git shell-outs and the registry probe are not exercised here; the module guards its `main()`
 * invocation, so importing it for these tests never runs them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	alreadyFullyPublishedFailure,
	localGuardFailures,
	releaseCommitSubject,
	undoAdvice,
	undoCommands,
} from './release-guard.mjs';

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

/**
 * A release that should sail through: every package bumped, tag at HEAD, stable version, and HEAD
 * the release commit the bump just made, still local. The subject is derived so that an override
 * naming a different version still describes a matching release commit.
 */
function healthy(overrides = {}) {
	const version = overrides.version ?? '0.14.0';
	return {
		version,
		tagName: `v${version}`,
		packages: [
			{ name: '@serfab/quereus-plugin-sereus', version: '0.14.0' },
			{ name: '@serfab/cadre-core', version: '0.14.0' },
		],
		tag: undefined,
		tagExists: true,
		tagCommit: HEAD,
		headCommit: HEAD,
		headSubject: releaseCommitSubject(version),
		headPushed: false,
		...overrides,
	};
}

test('the happy path refuses nothing', () => {
	assert.deepEqual(localGuardFailures(healthy()), []);
});

test('a package left behind by the bump is refused, and named', () => {
	const failures = localGuardFailures(healthy({
		packages: [
			{ name: '@serfab/quereus-plugin-sereus', version: '0.14.0' },
			{ name: '@serfab/cadre-core', version: '0.13.0' },
		],
	}));
	assert.equal(failures.length, 1);
	assert.match(failures[0], /root package\.json says 0\.14\.0/);
	assert.match(failures[0], /@serfab\/cadre-core@0\.13\.0/);
	// The package that did bump is not named as a problem.
	assert.doesNotMatch(failures[0], /quereus-plugin-sereus/);
});

test('the 2026-09-10 case: a prerelease with no dist-tag is refused before anything is pushed', () => {
	const failures = localGuardFailures(healthy({
		version: '1.0.0-beta.1',
		packages: [
			{ name: '@serfab/quereus-plugin-sereus', version: '1.0.0-beta.1' },
			{ name: '@serfab/cadre-core', version: '1.0.0-beta.1' },
		],
	}));
	assert.equal(failures.length, 1);
	assert.match(failures[0], /is a prerelease, but no dist-tag was given/);
	// Reported against the first package in publish order — the one `yarn pub` would hit first.
	assert.match(failures[0], /@serfab\/quereus-plugin-sereus@1\.0\.0-beta\.1/);
});

test('a prerelease under an explicit dist-tag is fine, including the deliberate latest', () => {
	const prerelease = { version: '1.0.0-beta.1', packages: [{ name: '@serfab/cadre-core', version: '1.0.0-beta.1' }] };
	assert.deepEqual(localGuardFailures(healthy({ ...prerelease, tag: 'beta' })), []);
	assert.deepEqual(localGuardFailures(healthy({ ...prerelease, tag: 'latest' })), []);
});

test('a stable version under a non-latest dist-tag is legitimate', () => {
	assert.deepEqual(localGuardFailures(healthy({ tag: 'next' })), []);
});

test('a missing tag is refused — the bump did not finish', () => {
	const failures = localGuardFailures(healthy({ tagExists: false, tagCommit: undefined }));
	assert.equal(failures.length, 1);
	assert.match(failures[0], /tag v0\.14\.0 does not exist/);
});

test('a tag that is not at HEAD is refused, naming both commits', () => {
	const other = '9876543210fedcba9876543210fedcba98765432';
	// It keeps this message, rather than the "bump did not run" one below, because the fixture's
	// HEAD *is* a release commit for the version in the manifests: the bump plainly ran.
	const failures = localGuardFailures(healthy({ tagCommit: other }));
	assert.equal(failures.length, 1);
	assert.match(failures[0], /tag v0\.14\.0 points at 98765432/);
	assert.match(failures[0], /HEAD is a1b2c3d4/);
});

test('an unbumped tree is refused as a bump that did not run, with nothing to undo', () => {
	// The 2026-12-10 case: bumpp's prompt got no answer, bumpp exited 0 having written nothing, and
	// the chain reached the guard with the previous release in the manifests and its tag behind HEAD.
	const previousRelease = '9876543210fedcba9876543210fedcba98765432';
	const state = healthy({
		tagCommit: previousRelease,
		headSubject: 'release notes for 2.3.0: extensions, activity detector; garden report',
	});
	const failures = localGuardFailures(state);
	// Alone: the version, the tag and HEAD all still describe the release that already shipped.
	assert.equal(failures.length, 1);
	assert.match(failures[0], /the bump did not run: the manifests still say 0\.14\.0/);
	assert.match(failures[0], /release notes for 2\.3\.0/);
	// Here `git tag -d` would delete a published tag and `git reset` would drop an unrelated commit.
	assert.deepEqual(undoAdvice(state), []);
});

test('a release commit whose tag is missing still gets the undo commands', () => {
	const state = healthy({ tagExists: false, tagCommit: undefined });
	assert.match(localGuardFailures(state)[0], /tag v0\.14\.0 does not exist/);
	assert.deepEqual(undoAdvice(state), undoCommands('0.14.0'));
});

test('an unpushed release commit with a tag at HEAD gets the undo commands whatever its subject', () => {
	// The other arm: `commit.message` is configurable, so the subject alone is not what makes the
	// commit and its tag local and undoable — its own tag sitting at HEAD does.
	const state = healthy({ headSubject: 'release 0.14.0' });
	assert.deepEqual(undoAdvice(state), undoCommands('0.14.0'));
});

test('a release commit already on the upstream gets no undo commands', () => {
	// `git reset --keep HEAD~1` on a pushed commit diverges from origin, and the tag may name a
	// release that has already been published.
	assert.deepEqual(undoAdvice(healthy({ headPushed: true })), []);
});

test('several problems at once are all reported, not just the first', () => {
	const failures = localGuardFailures(healthy({
		version: '1.0.0-beta.1',
		packages: [{ name: '@serfab/cadre-core', version: '0.14.0' }],
		tagExists: false,
		tagCommit: undefined,
	}));
	assert.equal(failures.length, 3);
});

test('a release with nothing left to publish is refused', () => {
	const failure = alreadyFullyPublishedFailure('0.13.0', [
		{ name: '@serfab/quereus-plugin-sereus', published: true },
		{ name: '@serfab/cadre-core', published: true },
	]);
	assert.match(failure, /already has 0\.13\.0 on npm/);
	// It points at recovery rather than at starting over.
	assert.match(failure, /docs\/contributing\/releasing\.md →\n\s+"Recovering"\./);
});

test('a partly-published release is not refused — that is exactly what a resumed publish is for', () => {
	assert.equal(
		alreadyFullyPublishedFailure('0.14.0', [
			{ name: '@serfab/quereus-plugin-sereus', published: true },
			{ name: '@serfab/cadre-core', published: false },
		]),
		undefined,
	);
	assert.equal(
		alreadyFullyPublishedFailure('0.14.0', [{ name: '@serfab/cadre-core', published: false }]),
		undefined,
	);
	// An empty publishable set is someone else's error to report, not a "fully published" release.
	assert.equal(alreadyFullyPublishedFailure('0.14.0', []), undefined);
});

test('the undo instructions name this release, and keep uncommitted work', () => {
	assert.deepEqual(undoCommands('1.0.0-beta.1'), [
		'git tag -d v1.0.0-beta.1',
		'git reset --keep HEAD~1',
	]);
	// `--hard` would discard work the release has nothing to do with.
	assert.ok(!undoCommands('0.14.0').some((command) => command.includes('--hard')));
});
