/**
 * The parts of `scripts/smoke-published-install.mjs` that are pure functions of the
 * repository on disk, or of an already-installed `node_modules` tree. Split out so
 * they can be exercised against fixtures by
 * `scripts/smoke-published-install.test.mjs` without packing, installing, or a
 * network — the entry script keeps only the process orchestration that nothing but a
 * real run can cover.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Accepted command-line flags, mapped to the option they set. */
const KNOWN_FLAGS = new Map([
	['--skip-build', 'skipBuild'],
	['--keep', 'keep']
]);

export function readJson(path) {
	return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * Parse the flags, rejecting anything unrecognised. A silently ignored typo
 * (`--skipbuild`) would start a full monorepo build the caller did not ask for.
 */
export function parseFlags(argv) {
	const flags = { skipBuild: false, keep: false };
	for (const arg of argv) {
		const option = KNOWN_FLAGS.get(arg);
		if (!option) {
			throw new Error(`unknown flag "${arg}" — expected any of: ${[...KNOWN_FLAGS.keys()].join(', ')}`);
		}
		flags[option] = true;
	}
	return flags;
}

/**
 * The publishable set is whatever the root `pub:*` scripts publish — one source of
 * truth, so a new publishable package is covered the moment it gets a `pub:` script.
 */
export function publishableWorkspaces(rootDir) {
	const scripts = readJson(join(rootDir, 'package.json')).scripts ?? {};
	const workspaces = [];
	for (const [name, body] of Object.entries(scripts)) {
		if (!name.startsWith('pub:')) {
			continue;
		}
		const match = /publish-package\.(?:js|mjs)\s+(\S+)/.exec(body);
		if (!match) {
			throw new Error(`root script "${name}" does not name a package directory: ${body}`);
		}
		const dir = join(rootDir, 'packages', match[1]);
		const manifest = readJson(join(dir, 'package.json'));
		workspaces.push({ dir, manifest, tarballName: `${manifest.name.replace('@', '').replace('/', '-')}.tgz` });
	}
	if (workspaces.length === 0) {
		throw new Error('no `pub:*` scripts found in the root package.json — nothing to pack');
	}
	return workspaces;
}

/**
 * The declared range for a package the scratch project must depend on directly.
 * Read off the in-repo manifests: `pack` only rewrites `workspace:` protocol ranges,
 * so for a registry dependency the packed manifest carries this exact string.
 *
 * Every publishable workspace is consulted, and a disagreement is an error rather
 * than a first-match win: the scratch project installs exactly one copy, so if two
 * of our packages want different ranges there is no single right answer to pick
 * silently. `devDependencies` count — `@libp2p/websockets` is a dev dependency of
 * `@serfab/cadre-core` and a real one of `@serfab/quereus-plugin-sereus`, and it is
 * the same transport either way.
 */
export function declaredRange(workspaces, depName) {
	const owners = new Map();
	for (const { manifest } of workspaces) {
		for (const field of ['dependencies', 'devDependencies']) {
			const range = manifest[field]?.[depName];
			if (range) {
				owners.set(range, [...(owners.get(range) ?? []), `${manifest.name} (${field})`]);
			}
		}
	}
	if (owners.size === 0) {
		throw new Error(`no publishable workspace declares "${depName}" — the scratch project cannot pin it`);
	}
	if (owners.size > 1) {
		const detail = [...owners].map(([range, from]) => `"${range}" from ${from.join(', ')}`).join('; ');
		throw new Error(`publishable workspaces disagree on the range for "${depName}": ${detail}`);
	}
	return [...owners.keys()][0];
}

/** Every `@serfab/*`, `@optimystic/*` and `@quereus/*` name the publishable set depends on, plus `extra`. */
export function reportedPackages(workspaces, extra = []) {
	const names = new Set(extra);
	for (const { manifest } of workspaces) {
		names.add(manifest.name);
		for (const depName of Object.keys(manifest.dependencies ?? {})) {
			if (depName.startsWith('@serfab/') || depName.startsWith('@optimystic/') || depName.startsWith('@quereus/')) {
				names.add(depName);
			}
		}
	}
	return [...names].sort();
}

/**
 * Locate `spec` as node would from `fromDir`: walk up checking `node_modules/<spec>`.
 * Resolving from the *consumer's* directory rather than the project root is the whole
 * point — a naive lookup at the root once reported `@quereus/quereus` 0.16.4 while
 * `@serfab/cadre-core` was loading a nested 4.6.0 one level down.
 *
 * A directory walk rather than `createRequire().resolve` because several of these
 * packages are ESM-only with no `require` export condition, and `@quereus/quereus`
 * does not export `./package.json` at all — both make `require.resolve` throw on
 * packages that are installed and working.
 */
export function findPackageDir(fromDir, spec) {
	let dir = fromDir;
	for (;;) {
		const candidate = join(dir, 'node_modules', ...spec.split('/'));
		if (existsSync(join(candidate, 'package.json'))) {
			return candidate;
		}
		const parent = dirname(dir);
		if (parent === dir) {
			return null;
		}
		dir = parent;
	}
}

/** What each reported package resolves to from the consuming project's own root. */
export function hoistedVersions(projectDir, names) {
	return names.map((name) => {
		const dir = findPackageDir(projectDir, name);
		return dir === null
			? { name, version: null, dir: null }
			: { name, version: readJson(join(dir, 'package.json')).version, dir };
	});
}

/**
 * Direct dependencies that a publishable package resolves to something other than
 * the copy hoisted at the project root — the duplicate-instance failure the version
 * report exists to make visible.
 *
 * One level deep by design: this is the printed delta, not a check. A duplicate that must
 * fail the run is found by `duplicateInstances`, which walks the whole installed tree.
 */
export function nestedCopies(projectDir, workspaces) {
	const hoisted = new Map();
	const hoistedDir = (name) => {
		if (!hoisted.has(name)) {
			hoisted.set(name, findPackageDir(projectDir, name));
		}
		return hoisted.get(name);
	};

	const copies = [];
	for (const { manifest } of workspaces) {
		const consumerDir = findPackageDir(projectDir, manifest.name);
		if (!consumerDir) {
			continue;
		}
		for (const depName of Object.keys(manifest.dependencies ?? {})) {
			const dir = findPackageDir(consumerDir, depName);
			if (!dir || dir === hoistedDir(depName)) {
				continue;
			}
			copies.push({ consumer: manifest.name, dep: depName, version: readJson(join(dir, 'package.json')).version, dir });
		}
	}
	return copies;
}

/**
 * Which of our own packages npm satisfied from somewhere other than the tarball just
 * packed. The versions would look identical in the version report — `@serfab/*`
 * 0.9.0 is published — so without this check the smoke could silently exercise the
 * *previous* release rather than this build.
 */
export function tarballProvenance(projectDir, workspaces) {
	const lockPath = join(projectDir, 'package-lock.json');
	if (!existsSync(lockPath)) {
		return { lockfilePresent: false, wrong: [] };
	}
	const entries = readJson(lockPath).packages ?? {};
	const wrong = [];
	for (const { manifest, tarballName } of workspaces) {
		const resolved = entries[`node_modules/${manifest.name}`]?.resolved ?? '(absent from lockfile)';
		if (!resolved.includes(tarballName)) {
			wrong.push({ name: manifest.name, resolved });
		}
	}
	return { lockfilePresent: true, wrong };
}

/**
 * Every `exports` target of an installed publishable workspace that is not on disk. A
 * package whose shipped directories are listed by hand in `files` can export a path its
 * tarball does not carry, and nothing else here would notice: the scenario imports only
 * the entry points it uses. Read off the *installed* manifest, since that is what a
 * consumer's resolver reads. A workspace that is not installed is skipped;
 * `tarballProvenance` already reports it.
 */
export function missingExportTargets(projectDir, workspaces) {
	const missing = [];
	for (const { manifest } of workspaces) {
		const dir = findPackageDir(projectDir, manifest.name);
		if (!dir) {
			continue;
		}
		for (const { key, target } of exportTargets(readJson(join(dir, 'package.json')).exports)) {
			if (!existsSync(join(dir, target))) {
				missing.push({ name: manifest.name, key, target });
			}
		}
	}
	return missing;
}

/**
 * Flatten an `exports` value — a string, a fallback array, or subpath and condition
 * objects nested to any depth — into its target paths, each labelled with the keys that
 * lead to it. `null` targets are exclusions and name no file.
 *
 * NOTE: a subpath pattern target (containing `*`) is skipped, not checked; no workspace
 * uses one today. If one ever does, expand it against the installed files instead.
 */
function exportTargets(value, keys = []) {
	if (typeof value === 'string') {
		return value.includes('*') ? [] : [{ key: keys.join(' → ') || '.', target: value }];
	}
	if (Array.isArray(value)) {
		return value.flatMap((entry) => exportTargets(entry, keys));
	}
	if (value && typeof value === 'object') {
		return Object.entries(value).flatMap(([key, entry]) => exportTargets(entry, [...keys, key]));
	}
	return [];
}

/**
 * Publishable workspaces whose `dist` is missing, or older than their `src`. `pack`
 * does not build, so under `--skip-build` either state means the tarballs carry code
 * that is not what `src` says — and the smoke would print a pass for the *previous*
 * build, the exact false green this gate exists to prevent.
 *
 * A deliberate small re-derivation of `test-harness/build-freshness.ts`'s
 * `checkBuildFreshness`, not a call to it: that module is TypeScript with no build
 * step (vitest transpiles it as a global-setup import), so a plain node script cannot
 * import it. Same rule — newest source mtime versus newest build-output mtime.
 */
export function staleWorkspaces(workspaces) {
	const problems = [];
	for (const { dir, manifest } of workspaces) {
		const newestBuild = newestMtime(join(dir, 'dist'));
		if (newestBuild === undefined) {
			problems.push({ name: manifest.name, reason: 'missing' });
			continue;
		}
		const newestSrc = newestMtime(join(dir, 'src'));
		// An absent `src` cannot show anything stale (same rule as the test-harness guard).
		if (newestSrc !== undefined && newestSrc > newestBuild) {
			problems.push({ name: manifest.name, reason: 'stale' });
		}
	}
	return problems;
}

/** Newest mtime anywhere under `dir`; `undefined` if it is absent, unreadable, or empty. */
function newestMtime(dir) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return undefined;
	}
	let newest;
	for (const entry of entries) {
		// `tsc --noEmit` writes one too, so it is no evidence of a build.
		if (entry.name.endsWith('.tsbuildinfo')) continue;
		const path = join(dir, entry.name);
		const candidate = entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs;
		if (candidate !== undefined && (newest === undefined || candidate > newest)) {
			newest = candidate;
		}
	}
	return newest;
}

/**
 * Packages whose *identity* a consumer install has to keep single, each with the reason a
 * second copy is a failed install rather than a cosmetic duplicate. `duplicateInstances`
 * fails the smoke run on these; every other duplicate is printed by `nestedCopies` and
 * tolerated. An entry's `spec` is a package name, or a scope ending in `/*`.
 *
 * The test is what crosses a package boundary as a live object or as module-level state.
 * Considered and deliberately left out: `libp2p`, `@libp2p/interface` and
 * `@libp2p/peer-collections`. `docs/contributing/gates.md` → "Declared dependency ranges"
 * explains that these are nominal types — `Transport` carries a `unique symbol` and
 * `PeerMap` a private field — so two copies break `yarn typecheck` *here*, where the linked
 * sibling checkouts keep separate trees that cannot hoist together. In an installed consumer
 * the runtime survives the split: every brand libp2p checks across a copy boundary is a
 * `Symbol.for` registry symbol (`transportSymbol`, `peerIdSymbol`, `serviceCapabilities`,
 * verified in `@libp2p/interface` 3.3.0), which is the same symbol in every copy, and the
 * objects that pass between our packages and Optimystic's are used duck-typed. Those three
 * are printed, not refused.
 *
 * A list of what to refuse rather than a list of what to allow, because duplicates are ordinary:
 * `npm install @serfab/cadre-host@2.2.0` on 2026-12-09 produced 643 package directories under
 * 559 names, and 40 of those names had more than one copy — `uint8arrays` seven times, `ws`
 * five, `multiformats` four (13.4.2 under three packages, 14.0.8 hoisted), and two copies of
 * `@libp2p/noise` so far apart in version (1.0.1 and 17.0.11) that they are not one package's
 * history. An allow list would name most of the tree and churn on every dependency bump.
 *
 * NOTE: none of those 40 is refused, because this repository declares none of their ranges — so
 * a release could not clear the failure — and no observed defect has been attributed to them. If
 * one ever is (a CID or a connection encrypter rejected as the wrong kind), add the package here
 * with that evidence, and expect the fix to be an `overrides` entry upstream, not a range here.
 */
export const REFUSED_DUPLICATES = [
	{
		spec: '@quereus/quereus',
		why: 'Quereus holds its type registry at module level, one registry per copy. @serfab/quereus-plugin-sereus registers the `blobref` type on the database it opens; a plugin loaded from another copy resolves the declared spelling of a stored column through a registry that has never seen it, and a strand that already has rows never opens again. Quereus values also fail `instanceof` across copies.'
	},
	{
		spec: '@optimystic/*',
		why: 'cadre-core builds the Optimystic transactor and collections and registers @optimystic/quereus-plugin-optimystic and @optimystic/quereus-plugin-crypto into the same Quereus database, so those objects cross the boundary live. Two copies also resolve their own @quereus/quereus ranges independently, which is how a split Quereus arises in the first place.'
	},
	{
		spec: '@serfab/*',
		why: 'Our own packages hand each other live objects — a ControlDatabase built by cadre-core is what @serfab/quereus-plugin-sereus operates on. A second copy here also means the scenario is exercising a registry release rather than the tarball just packed, which tarballProvenance sees only for the copy at the project root.'
	}
];

/** The refuse-set entry covering `name`, or `undefined`. */
function refusedEntry(refuseSet, name) {
	return refuseSet.find(({ spec }) => (spec.endsWith('/*') ? name.startsWith(spec.slice(0, -1)) : spec === name));
}

/**
 * Every package installed anywhere under `projectDir` — the whole tree, including the copies
 * inside another package's own `node_modules`, at any depth. `nestedCopies` looks one level
 * down from each publishable package and so cannot see a duplicate that npm nested somewhere
 * else; the install that broke a cadre-host 2.2.0 node had its second `@quereus/quereus`
 * under `@serfab/cadre-core`, which nothing in our manifests names as a consumer of it.
 *
 * A symlinked entry is skipped: in the scratch project npm unpacks tarballs, so a link could
 * only point outside the tree, and following one risks a cycle.
 */
export function installedPackages(projectDir) {
	const packages = [];
	collectInstalled(projectDir, packages);
	return packages;
}

function collectInstalled(dir, packages) {
	for (const packageDir of installedPackageDirs(join(dir, 'node_modules'))) {
		const manifestPath = join(packageDir, 'package.json');
		const manifest = existsSync(manifestPath) ? readJson(manifestPath) : undefined;
		// A directory under `node_modules` whose manifest names no package is not one — a
		// tool's cache, or a `package.json` carrying only `"type"`. Skipping it is what lets
		// every caller treat `name` as a string.
		if (manifest?.name) {
			packages.push({ name: manifest.name, version: manifest.version, dir: packageDir, manifest });
		}
		collectInstalled(packageDir, packages);
	}
}

/** The package directories directly inside one `node_modules`, descending one level into each scope. */
function installedPackageDirs(modulesDir) {
	const dirs = [];
	for (const entry of realDirectories(modulesDir)) {
		const path = join(modulesDir, entry);
		dirs.push(...(entry.startsWith('@') ? realDirectories(path).map((name) => join(path, name)) : [path]));
	}
	return dirs;
}

/** Names of the real (not symlinked) subdirectories of `dir`, skipping `.bin` and friends. */
function realDirectories(dir) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => entry.name);
}

/**
 * Refuse-set packages the install resolved to more than one copy, each copy with the installed
 * packages that reach *it* when they import the name. Counted per directory rather than per
 * version: a module's state is per copy on disk, so two copies of one version are still two
 * type registries.
 *
 * The dependents are derived by resolving the name from each installed package's own directory,
 * which is what node does, rather than from where a copy happens to sit — that is what makes the
 * output say which of our packages is on the wrong version.
 */
export function duplicateInstances(projectDir, refuseSet = REFUSED_DUPLICATES) {
	const installed = installedPackages(projectDir);
	const byName = new Map();
	for (const { name, version, dir } of installed) {
		const entry = refusedEntry(refuseSet, name);
		if (!entry) {
			continue;
		}
		const found = byName.get(name) ?? { why: entry.why, copies: [] };
		found.copies.push({ version, dir });
		byName.set(name, found);
	}

	const consumers = [{ name: '(the consuming project)', dir: projectDir, manifest: readJson(join(projectDir, 'package.json')) }, ...installed];
	return [...byName]
		.filter(([, { copies }]) => copies.length > 1)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, { why, copies }]) => ({
			name,
			why,
			copies: copies
				.map(({ version, dir }) => ({ version, dir, dependents: dependentsResolving(consumers, name, dir) }))
				.sort((a, b) => a.dir.localeCompare(b.dir))
		}));
}

/** Which consumers declare `name` and resolve it to the copy at `copyDir`. */
function dependentsResolving(consumers, name, copyDir) {
	const dependents = [];
	for (const consumer of consumers) {
		const range = declaredDependency(consumer.manifest, name);
		if (range !== undefined && findPackageDir(consumer.dir, name) === copyDir) {
			dependents.push({ name: consumer.name, range });
		}
	}
	return dependents;
}

/** The range a manifest declares for `name`, in whichever dependency field carries it. */
function declaredDependency(manifest, name) {
	for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
		const range = manifest?.[field]?.[name];
		if (range) {
			return range;
		}
	}
	return undefined;
}
