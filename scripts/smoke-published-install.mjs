#!/usr/bin/env node
/**
 * Release gate: install what a customer installs, then run a real node against it.
 *
 * Every suite in this repo resolves `@optimystic/*` and `@quereus/quereus` through the
 * root `package.json` `resolutions` block, which points at `link:../optimystic/...` and
 * `link:../quereus/...`. A green suite therefore proves the code works against the
 * sibling working copies on this machine; it says nothing about the tarballs on npm.
 * `scripts/check-dep-ranges.mjs` proves the declared range *admits* the version we
 * develop against, but it never installs anything, so it cannot prove the published
 * artifact at that version works. This script closes that half:
 *
 *   1. pack every publishable workspace (yarn rewrites `workspace:^` to `^<version>`,
 *      so the tarballs are exactly what `yarn npm publish` would upload),
 *   2. install them with **npm** into a scratch project under the OS temp dir, with
 *      everything else resolved from the public registry,
 *   3. run the solo control-DB scenario there
 *      (`scripts/lib/published-smoke-scenario.mjs`, a port of
 *      `packages/cadre-core/test/control-database-solo.spec.ts` plus two cases from
 *      `packages/cadre-core/test/control-database-solo-warm-start.spec.ts`),
 *   4. report the resolved version *and path* of every dependency that matters, and fail
 *      if the install split a package whose identity has to stay single, or if an installed
 *      package's `exports` names a file its tarball lacks.
 *
 * Deliberately NOT wired into `yarn test`: it needs the network and takes tens of
 * seconds. Run it as a release step — `yarn smoke:published`.
 *
 * npm, not yarn, inside the scratch project: yarn would walk upward looking for a
 * workspace root. The scratch project lives outside this repo for the same reason —
 * no `resolutions` or workspace inheritance can leak in.
 *
 * Flags: `--skip-build` (reuse existing `dist/`, refused if any of it is stale),
 * `--keep` (keep the scratch dir even on success).
 *
 * The decisions this makes about the repo and about an installed tree live in
 * `scripts/lib/published-smoke-support.mjs` and are unit-tested by
 * `scripts/smoke-published-install.test.mjs`; what stays here is the orchestration
 * and the reporting. Spawning a build tool is shared with
 * `scripts/check-published.mjs` through `scripts/lib/run-command.mjs`.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
	REFUSED_DUPLICATES,
	declaredRange,
	duplicateInstances,
	hoistedVersions,
	missingExportTargets,
	nestedCopies,
	parseFlags,
	publishableWorkspaces,
	reportedPackages,
	staleWorkspaces,
	tarballProvenance
} from './lib/published-smoke-support.mjs';
import { run } from './lib/run-command.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const rootDir = join(scriptDir, '..');

/**
 * Packages whose resolved version is worth printing on top of the `@serfab/*`,
 * `@optimystic/*` and `@quereus/*` set derived from the manifests (which covers only
 * those three scopes, and only `dependencies`). `libp2p` is the transport core; the
 * three `@libp2p/*` entries are what the scenario itself constructs — websockets for
 * the transport, and crypto + peer-id for the sibling identity the warm-start cases
 * mint. A nested copy of either of the latter two is worth seeing: a peerId minted
 * against one copy and recorded through a `@serfab/cadre-core` holding another is a
 * mismatch that would otherwise surface only as a confusing assertion failure.
 */
const EXTRA_REPORTED = ['libp2p', '@libp2p/websockets', '@libp2p/crypto', '@libp2p/peer-id'];

/**
 * The scratch project imports these directly, so it must declare them itself.
 *
 * `@optimystic/db-p2p-storage-fs` is here for the warm-start cases, which restart
 * across real files rather than a shared heap object. It used to be the one
 * `@optimystic/*` package with no root `resolutions` entry; it gained one on 2026-09-08
 * (see `docs/contributing/gates.md` → "Declared dependency ranges"), so it is now linked
 * like the rest *inside* this repo. That changes nothing here: the scratch project lives
 * outside the repo and installs with npm, so every dependency in this list comes from
 * the registry regardless.
 *
 * `@libp2p/crypto` + `@libp2p/peer-id` mint the throwaway sibling identity whose
 * signed `CadrePeer` row puts the device in a cadre it is the last member of.
 *
 * NOTE: nothing checks this list against the specifiers the scenario actually imports —
 * running the scenario from inside this repo cannot catch a gap, because the root
 * `node_modules` answers imports the scratch project would not. A missing entry surfaces
 * only at release time, as an `ERR_MODULE_NOT_FOUND` that reads exactly like the upstream
 * `chai` defect. If this list or the scenario's imports grow again, mechanise the check
 * (parse the `await import()` specifiers and diff them against this list plus the packed
 * workspaces) rather than re-reading both files by eye.
 */
const SCENARIO_DIRECT_DEPS = [
	'@optimystic/db-p2p',
	'@optimystic/db-p2p-storage-fs',
	'@libp2p/websockets',
	'@libp2p/crypto',
	'@libp2p/peer-id'
];

/**
 * The hoisted view first, then only the *differences* each installed package sees from
 * its own directory. Printing every package's full view is ~100 near-identical lines;
 * the delta pass is where the signal is, because a nested duplicate is exactly the
 * failure this report exists to make visible — a run once reported `@quereus/quereus`
 * 0.16.4 at the root while `@serfab/cadre-core` loaded a nested 4.6.0.
 */
function reportResolved(projectDir, workspaces) {
	console.log('\n=== resolved dependency versions ===');
	console.log('\n  hoisted into the consuming project:');
	for (const { name, version, dir } of hoistedVersions(projectDir, reportedPackages(workspaces, EXTRA_REPORTED))) {
		console.log(dir === null
			? `    ${name.padEnd(42)} (not installed)`
			: `    ${name.padEnd(42)} ${String(version).padEnd(12)} ${relative(projectDir, dir)}`);
	}

	console.log('\n  nested copies (a package resolving something other than the hoisted one):');
	const copies = nestedCopies(projectDir, workspaces);
	for (const { consumer, dep, version, dir } of copies) {
		console.log(`    ${consumer} → ${dep} ${version}  at ${relative(projectDir, dir)}`);
	}
	if (copies.length === 0) {
		console.log('    none — every package resolves the same copy the project root does.');
	}
}

/**
 * Refuse an install that holds more than one copy of a package Sereus relies on the identity
 * of. Each copy is printed with the packages that resolve it, because the fix is a declared
 * range and the dependents are what say which range is wrong.
 */
function reportDuplicateInstances(projectDir) {
	const duplicates = duplicateInstances(projectDir);
	const refused = REFUSED_DUPLICATES.map(({ spec }) => spec).join(', ');
	if (duplicates.length === 0) {
		console.log(`\nsingle copy of every package whose identity must stay single (${refused}).`);
		return true;
	}
	console.error('\nsmoke-published-install: the install holds more than one copy of a package whose identity must stay single:');
	for (const { name, why, copies } of duplicates) {
		console.error(`\n  ${name} — ${why}`);
		for (const { version, dir, dependents } of copies) {
			const pulledInBy = dependents.map((dependent) => `${dependent.name} (${dependent.range})`).join(', ');
			console.error(`    ${String(version).padEnd(12)} ${relative(projectDir, dir)}`);
			console.error(`      pulled in by: ${pulledInBy || '(nothing that declares it resolves this copy)'}`);
		}
	}
	console.error('\nRaise the declared ranges until one copy satisfies every dependent — see docs/contributing/gates.md → "Declared dependency ranges".');
	console.error('A consumer can only work around this with `overrides`, so it has to be fixed before the release.');
	return false;
}

/** Fail loudly if npm satisfied one of our own packages from anywhere but the packed tarball. */
function reportProvenance(projectDir, workspaces) {
	const { lockfilePresent, wrong } = tarballProvenance(projectDir, workspaces);
	if (!lockfilePresent) {
		console.log('\nnote: no package-lock.json written; cannot confirm the tarballs were used.');
		return true;
	}
	if (wrong.length === 0) {
		return true;
	}
	console.error('\nsmoke-published-install: these packages were NOT installed from the packed tarballs:');
	for (const { name, resolved } of wrong) {
		console.error(`  ${name} resolved to ${resolved}`);
	}
	console.error('The scenario below would be testing a previously published build, not this one.');
	return false;
}

/**
 * Fail loudly if an installed package exports a path its tarball does not carry. The
 * scenario imports only a few entry points, so a broken one elsewhere would pass it.
 */
function reportExportTargets(projectDir, workspaces) {
	const missing = missingExportTargets(projectDir, workspaces);
	if (missing.length === 0) {
		console.log('\nevery `exports` target of the installed packages is present.');
		return true;
	}
	console.error('\nsmoke-published-install: these `exports` targets are missing from the installed packages:');
	for (const { name, key, target } of missing) {
		console.error(`  ${name}: ${key} → ${target}`);
	}
	console.error('Add the directory to the package\'s `files`, or fix the path in `exports`.');
	return false;
}

/**
 * Refuse `--skip-build` when `dist` is missing or older than `src`. `pack` does not
 * build, so the tarballs would carry the previous build and a pass would mean nothing.
 */
function reportStaleBuilds(workspaces) {
	const stale = staleWorkspaces(workspaces);
	if (stale.length === 0) {
		console.log('--skip-build: reusing each package\'s existing dist/ (checked newer than its src/).');
		return true;
	}
	console.error('\nsmoke-published-install: --skip-build would pack output that does not match src:');
	for (const { name, reason } of stale) {
		console.error(`  ${name}: ${reason === 'missing' ? 'never built — no dist/' : 'dist/ is older than src/'}`);
	}
	console.error('Re-run without --skip-build so the tarballs carry the source in this working tree.');
	return false;
}

function writeScratchProject(scenarioPath, projectDir, workspaces, tarballDir) {
	const dependencies = {};
	for (const { manifest, tarballName } of workspaces) {
		// A relative `file:` spec, and declared at the top level so each tarball also
		// satisfies the others' registry ranges (`@serfab/cadre-host` depends on
		// `@serfab/cadre-cli@^0.9.0`, which the hoisted tarball answers).
		// NOTE: the backslash normalisation is win32-only, like the shell branch in
		// `run-command.mjs`; neither has ever run on macOS or Linux.
		dependencies[manifest.name] = `file:${relative(projectDir, join(tarballDir, tarballName)).split('\\').join('/')}`;
	}
	for (const depName of SCENARIO_DIRECT_DEPS) {
		dependencies[depName] = declaredRange(workspaces, depName);
	}
	writeFileSync(join(projectDir, 'package.json'), `${JSON.stringify({
		name: 'sereus-published-smoke',
		version: '0.0.0',
		private: true,
		type: 'module',
		dependencies
	}, null, 2)}\n`);
	copyFileSync(scenarioPath, join(projectDir, 'scenario.mjs'));
	return dependencies;
}

function cleanup(scratchDir, ok, keep) {
	if (!ok || keep) {
		console.log(`\nscratch project left in place: ${scratchDir}`);
		return;
	}
	try {
		rmSync(scratchDir, { recursive: true, force: true });
	} catch (err) {
		console.log(`\nnote: could not remove scratch dir ${scratchDir}: ${err.message}`);
	}
}

function main(flags) {
	const workspaces = publishableWorkspaces(rootDir);
	console.log(`smoke-published-install: ${workspaces.length} publishable workspace(s): ${workspaces.map((w) => w.manifest.name).join(', ')}`);

	if (flags.skipBuild) {
		if (!reportStaleBuilds(workspaces)) {
			return 1;
		}
	} else {
		// `pack` does not build. Without this the tarballs carry a stale (or absent) dist.
		run('yarn', ['build'], rootDir);
	}

	const scratchDir = mkdtempSync(join(tmpdir(), 'sereus-published-smoke-'));
	const tarballDir = join(scratchDir, 'tarballs');
	const projectDir = join(scratchDir, 'project');
	mkdirSync(tarballDir);
	mkdirSync(projectDir);
	console.log(`scratch root: ${scratchDir}`);

	let ok = false;
	try {
		for (const { manifest, tarballName } of workspaces) {
			run('yarn', ['workspace', manifest.name, 'pack', '--out', join(tarballDir, tarballName)], rootDir, { quiet: true });
		}
		console.log(`\npacked: ${readdirSync(tarballDir).join(', ')}`);

		const dependencies = writeScratchProject(join(scriptDir, 'lib', 'published-smoke-scenario.mjs'), projectDir, workspaces, tarballDir);
		console.log('\nscratch project dependencies:');
		for (const [name, range] of Object.entries(dependencies)) {
			console.log(`  ${name.padEnd(42)} ${range}`);
		}

		run('npm', ['install', '--no-audit', '--no-fund'], projectDir);

		// Printed before any case runs, so it survives a crash in the scenario.
		reportResolved(projectDir, workspaces);
		// Every check runs before the verdict: one release-gate run should report everything
		// wrong with the install, not stop at the first failure.
		const checks = [
			reportDuplicateInstances(projectDir),
			reportProvenance(projectDir, workspaces),
			reportExportTargets(projectDir, workspaces)
		];
		if (checks.includes(false)) {
			return 1;
		}

		console.log('\n=== solo control-DB scenario, against the installed packages ===');
		const scenario = spawnSync(process.execPath, ['scenario.mjs'], { cwd: projectDir, stdio: 'inherit' });
		if (scenario.error) {
			throw new Error(`could not run the scenario: ${scenario.error.message}`);
		}
		if (scenario.status !== 0) {
			console.error(`\nsmoke-published-install: FAILED — the scenario exited with code ${scenario.status}.`);
			return 1;
		}
		ok = true;
		console.log('\nsmoke-published-install: PASSED — the packed tarballs install and run from a clean project.');
		return 0;
	} finally {
		cleanup(scratchDir, ok, flags.keep);
	}
}

let exitCode;
try {
	exitCode = main(parseFlags(process.argv.slice(2)));
} catch (err) {
	console.error(`\nsmoke-published-install: FAILED — ${err.message}`);
	exitCode = 1;
}
process.exit(exitCode);
