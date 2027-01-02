/**
 * Where the running cadre-host is installed, and so how an update must install.
 *
 * The answer comes from the running package's own location, not from a record
 * written at install time: the installer points the service at this same package
 * (`defaultHostJs()`), so the location is always current, while a record would go
 * stale when someone reinstalls globally, moves the folder or switches Node versions.
 *
 *   - global: the package sits in npm's global `node_modules`  → `npm install -g`
 *   - folder: it sits in `<prefix>/node_modules/@serfab/cadre-host` → `npm install --prefix <prefix>`
 *   - unsupported: anywhere else (a linked source checkout, say) → refuse, say where
 *
 * npm is the one next to the running Node binary, so an nvm install, or a service
 * manager whose PATH lacks Node, updates with the npm that belongs to this Node.
 */

import { accessSync, constants, existsSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

export type InstallLocation =
  | { kind: 'global'; packageRoot: string; globalRoot: string }
  | { kind: 'folder'; packageRoot: string; prefix: string }
  | { kind: 'unsupported'; packageRoot: string; reason: string };

/** The package root of a running `dist/bin/host.js`. */
export function packageRootOf(hostJs: string): string {
  return resolve(dirname(hostJs), '..', '..');
}

/** The npm that belongs to `nodePath`, falling back to `npm` on PATH when none sits beside it. */
export function npmBesideNode(nodePath: string, platform: NodeJS.Platform = process.platform): string {
  const candidate = join(dirname(nodePath), platform === 'win32' ? 'npm.cmd' : 'npm');
  return existsSync(candidate) ? candidate : 'npm';
}

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  const norm = (p: string) => resolve(p).replace(/[\\/]+$/, '');
  return platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/**
 * Classify a package root. `globalRoot` is `npm root -g` for the npm that will
 * install; `packageName` is the scoped name (`@serfab/cadre-host`).
 */
export function classifyInstall(
  packageRoot: string,
  globalRoot: string | undefined,
  packageName: string,
  platform: NodeJS.Platform = process.platform,
): InstallLocation {
  const nameParts = packageName.split('/');
  if (globalRoot && samePath(packageRoot, join(globalRoot, ...nameParts), platform)) {
    return { kind: 'global', packageRoot, globalRoot };
  }
  // <prefix>/node_modules/@scope/name — walk up one directory per name part.
  let dir: string | undefined = resolve(packageRoot);
  for (const part of [...nameParts].reverse()) {
    if (basename(dir) !== part) {
      dir = undefined;
      break;
    }
    dir = dirname(dir);
  }
  if (dir && basename(dir) === 'node_modules') {
    return { kind: 'folder', packageRoot, prefix: dirname(dir) };
  }
  return {
    kind: 'unsupported',
    packageRoot,
    reason: `cadre-host is running from ${packageRoot}, which is neither npm's global node_modules${globalRoot ? ` (${globalRoot})` : ''} nor a folder's node_modules${sep}${nameParts.join(sep)}; update it by hand`,
  };
}

/** The npm arguments that install `spec` the way `location` was installed. */
export function installArgs(location: Exclude<InstallLocation, { kind: 'unsupported' }>, spec: string): string[] {
  return location.kind === 'global'
    ? ['install', '-g', spec]
    : ['install', '--prefix', location.prefix, spec];
}

/**
 * `undefined` when npm can write where it must, else why not. Checked before an
 * install starts, so an unwritable global folder is refused up front rather than
 * failing mid-install and then failing the rollback the same way.
 */
export function unwritableReason(location: Exclude<InstallLocation, { kind: 'unsupported' }>): string | undefined {
  const dirs = location.kind === 'global'
    ? [location.globalRoot, location.packageRoot]
    : [location.prefix, location.packageRoot];
  for (const dir of dirs) {
    try {
      accessSync(dir, constants.W_OK);
    } catch {
      return location.kind === 'global'
        ? `npm's global folder ${dir} is not writable by this user; update as its owner (npm install -g), or reinstall cadre-host in a folder this user owns`
        : `${dir} is not writable by this user`;
    }
  }
  return undefined;
}
