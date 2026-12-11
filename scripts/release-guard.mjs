#!/usr/bin/env node
/**
 * Release guard — the last refusal before anything leaves the machine.
 *
 * `release-preflight.mjs` runs before the version exists, so it can only warn about the things that
 * depend on it. This runs immediately after `yarn bump --no-push --yes`, when the version *is*
 * known and the release commit and its tag exist only locally, and before `yarn pub` reaches npm.
 * That makes it the one place where a refusal costs nothing: no tag on origin, no package on the
 * registry.
 *
 * It exists because of 2026-09-10, when a `1.0.0-beta.1` tag was pushed to origin and the publish
 * then correctly refused it for having no dist-tag. The check was right; it simply ran after the
 * push. Everything that can refuse a release now runs here instead.
 *
 * On refusal it prints the commands to undo the unpushed bump rather than running them — undoing a
 * commit is the operator's decision, not a script's. It prints them only when HEAD is the release
 * commit the bump made and that commit has not been pushed; see
 * docs/contributing/releasing.md → "The guard refused".
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stdout, argv, env, exit } from 'node:process';
import { pathToFileURL } from 'node:url';

import { publishableWorkspaces } from './lib/published-smoke-support.mjs';
import { registryHasVersion, repoRoot } from './lib/release-support.mjs';
import { assertDistTagForPrerelease, resolveDistTag } from './publish-package.mjs';

/**
 * How to undo an unpushed bump. `--keep`, not `--hard`: it refuses rather than discarding
 * uncommitted work that has nothing to do with the release.
 */
export function undoCommands(version) {
	return [`git tag -d v${version}`, 'git reset --keep HEAD~1'];
}

/**
 * The commit subject bumpp writes for a release: its default `commit.message` is the literal
 * `chore: release v` with the version appended. There is no `bump.config.*` in this repository, so
 * the default stands.
 */
export function releaseCommitSubject(version) {
	return `chore: release v${version}`;
}

/** HEAD's subject, quoted for a one-line report. Subjects in this repository run past 80 characters. */
function quotedSubject(subject) {
	const text = subject ?? '';
	return `"${text.length > 72 ? `${text.slice(0, 71)}…` : text}"`;
}

/**
 * Whether HEAD is what a bump leaves behind. Either fact on its own is enough: the tag for the
 * manifests' version sits at HEAD, or HEAD's subject is the one bumpp writes. Neither is reliable
 * alone — a tag can be deleted by hand, and `commit.message` can be configured — so both decisions
 * below ask this whole question rather than one of its halves.
 */
function headIsBumpOutput(state) {
	const tagAtHead = state.tagExists && state.tagCommit === state.headCommit;
	return tagAtHead || state.headSubject === releaseCommitSubject(state.version);
}

/**
 * The refusal for a bump that never happened: the manifests still hold the previous release, and
 * HEAD is not a release commit for it either. `yarn bump` exits 0 when one of bumpp's prompts gets
 * no answer, so the `&&` chain reaches the guard with nothing written at all.
 *
 * NOTE: accepted tradeoff — if bumpp writes the manifests and then dies before committing, this
 * fires and the word "still" reads as though nothing was written. The refusal is right and the
 * operator is pointed at the bump either way; a third branch for a crash window inside bumpp was
 * weighed and declined. Revisit if that state is ever actually reached.
 */
export function bumpDidNotRunFailure(state) {
	if (headIsBumpOutput(state)) {
		return undefined;
	}
	return (
		`the bump did not run: the manifests still say ${state.version}, and HEAD is not its release\n` +
		`   commit (HEAD is ${quotedSubject(state.headSubject)}).\n` +
		'   `yarn bump` exits 0 when one of its prompts gets no answer, which is what happens with no\n' +
		'   terminal on standard input, so the chain reached here with nothing bumped. Re-run the bump\n' +
		'   from a terminal, or name the version: `yarn bump --no-push --yes --release <version>`.'
	);
}

/**
 * Whether `undoCommands` are safe to offer, decided from the repository with no network call. They
 * undo *the commit the bump just made*, so HEAD has to be that commit and it has to be local: on a
 * pushed commit `git reset --keep HEAD~1` diverges from origin and `git tag -d` deletes a published
 * release's tag.
 */
export function undoAdvice(state) {
	return headIsBumpOutput(state) && !state.headPushed ? undoCommands(state.version) : [];
}

/**
 * Every refusal that can be decided from the repository alone, in severity order. Kept separate
 * from the registry check below so a broken bump is reported without one network round-trip per
 * package first — and so a registry outage cannot mask a failure the operator could have fixed offline.
 *
 * `state` is `{ version, tagName, packages: [{ name, version }], tag, tagExists, tagCommit,
 * headCommit, headSubject, headPushed }`.
 */
export function localGuardFailures(state) {
	// A bump that never ran is reported alone: every other finding in that state describes the
	// *previous* release, because the version, the tag and HEAD all still say what shipped last time.
	const bumpDidNotRun = bumpDidNotRunFailure(state);
	if (bumpDidNotRun !== undefined) {
		return [bumpDidNotRun];
	}

	const failures = [];

	const mismatched = state.packages.filter((pkg) => pkg.version !== state.version);
	if (mismatched.length > 0) {
		const detail = mismatched.map((pkg) => `${pkg.name}@${pkg.version}`).join(', ');
		failures.push(
			`the root package.json says ${state.version}, but ${detail} ${mismatched.length === 1 ? 'does' : 'do'} not match.\n` +
			'   All packages in this monorepo share one version; the bump did not reach every workspace.',
		);
	}

	// Reuse the publish's own refusal so the guard and the publish cannot disagree about what
	// counts as a prerelease that needs a tag. Reported against the first package in publish
	// order — the one `yarn pub` would have failed on, five minutes and one push too late.
	try {
		assertDistTagForPrerelease(state.packages[0]?.name ?? 'this release', state.version, state.tag);
	} catch (error) {
		failures.push(error.message.replace(/\n/g, '\n  '));
	}

	if (!state.tagExists) {
		failures.push(
			`tag ${state.tagName} does not exist. \`yarn bump\` creates it, so if it is missing the bump\n` +
			'   did not finish and there is nothing to release.',
		);
	} else if (state.tagCommit !== state.headCommit) {
		failures.push(
			`tag ${state.tagName} points at ${state.tagCommit?.slice(0, 8)}, but HEAD is ${state.headCommit?.slice(0, 8)}.\n` +
			'   Publishing now would ship code the tag does not name.',
		);
	}

	return failures;
}

/**
 * The one refusal that needs the registry: a release with nothing left to publish. Without it,
 * re-running `yarn release` on an already-released version would sail through to the finish step
 * and open a GitHub release page for a version that shipped days ago.
 */
export function alreadyFullyPublishedFailure(version, packages) {
	if (packages.length === 0 || !packages.every((pkg) => pkg.published)) {
		return undefined;
	}
	return (
		`every publishable package already has ${version} on npm, so this release has nothing to publish.\n` +
		'   To finish a half-done release instead of starting one, see docs/contributing/releasing.md →\n' +
		'   "Recovering".'
	);
}

/** Cheap git facts about the tag the bump just made. A missing tag is a fact, not an exception. */
function gitState(tagName) {
	// `cwd: repoRoot`, matching where the version was read from: the script resolves the repository
	// from its own location, so asking git about whatever directory the operator happened to be in
	// could compare this repo's version against another repo's HEAD.
	// `stdio` pipes stderr instead of inheriting it, so the lookups below that are *expected* to
	// fail — a missing tag, a branch with no upstream — do not print git's `fatal:` into the report.
	const git = (...args) => execFileSync('git', args, {
		encoding: 'utf8',
		cwd: repoRoot,
		stdio: ['ignore', 'pipe', 'pipe'],
	}).trim();
	const headCommit = git('rev-parse', 'HEAD');
	const headSubject = git('log', '-1', '--format=%s');
	let tagCommit;
	try {
		// `rev-list -n 1` peels an annotated tag down to the commit it names.
		tagCommit = git('rev-list', '-n', '1', tagName);
	} catch {
		tagCommit = undefined;
	}
	let headPushed;
	try {
		git('merge-base', '--is-ancestor', 'HEAD', '@{upstream}');
		headPushed = true;
	} catch {
		// Non-zero here is either "HEAD is not on the upstream branch" or "there is no upstream".
		// Both mean the commit has not left this machine, which is the only thing the advice needs.
		headPushed = false;
	}
	return { headCommit, headSubject, tagExists: tagCommit !== undefined, tagCommit, headPushed };
}

function reportRefusal(version, failures, undo) {
	stdout.write('\nRelease guard\n');
	stdout.write('─────────────\n\n');
	stdout.write(`Refusing to publish v${version}:\n\n`);
	for (const failure of failures) {
		stdout.write(`!  ${failure}\n\n`);
	}
	if (undo.length === 0) {
		stdout.write('Nothing has been pushed and nothing has been published by this run, so there is nothing\n');
		stdout.write('to undo here.\n\n');
		return;
	}
	stdout.write('Nothing has been pushed and nothing has been published. HEAD is an unpushed release\n');
	stdout.write(`commit for v${version}; assuming it is the one the bump just made, undo it and its tag:\n\n`);
	for (const command of undo) {
		stdout.write(`  ${command}\n`);
	}
	stdout.write('\n`--keep`, not `--hard`: it refuses rather than discarding uncommitted work.\n\n');
}

async function main() {
	const version = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version;
	const tagName = `v${version}`;
	const workspaces = publishableWorkspaces(repoRoot);
	const tag = resolveDistTag(argv.slice(2), env);

	const packages = workspaces.map(({ manifest }) => ({ name: manifest.name, version: manifest.version }));
	const state = { version, tagName, packages, tag, ...gitState(tagName) };
	const local = localGuardFailures(state);
	if (local.length > 0) {
		reportRefusal(version, local, undoAdvice(state));
		return 1;
	}

	stdout.write(`\nRelease guard: v${version} tagged at HEAD, dist-tag ${tag ?? 'latest (npm default)'}.\n`);
	stdout.write(`Checking whether ${packages.length} package(s) are already on npm...\n`);
	const probed = [];
	for (const pkg of packages) {
		probed.push({ ...pkg, published: await registryHasVersion(pkg.name, version) });
	}

	const alreadyPublished = alreadyFullyPublishedFailure(version, probed);
	if (alreadyPublished !== undefined) {
		// No undo advice, whatever the repository looks like: these packages are on npm, so undoing
		// the commit and tag that name them is the wrong move. That refusal points at "Recovering".
		reportRefusal(version, [alreadyPublished], []);
		return 1;
	}

	const remaining = probed.filter((pkg) => !pkg.published).map((pkg) => pkg.name);
	stdout.write(`Still to publish: ${remaining.join(', ')}\n\n`);
	return 0;
}

// Guard so `scripts/release-guard.test.mjs` can import the pure decisions above without running
// git or reaching the registry as a side effect of loading the module.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	exit(await main().catch((error) => {
		stdout.write(`\nRelease guard failed: ${error.message}\n\n`);
		return 1;
	}));
}
