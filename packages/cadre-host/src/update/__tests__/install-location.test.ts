import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { classifyInstall, installArgs, packageRootOf, unwritableReason } from '../install-location.js';

const PKG = '@serfab/cadre-host';

describe('packageRootOf', () => {
  it('is two levels above dist/bin/host.js', () => {
    expect(packageRootOf('/home/u/cadre/node_modules/@serfab/cadre-host/dist/bin/host.js'))
      .toBe('/home/u/cadre/node_modules/@serfab/cadre-host');
  });
});

describe('classifyInstall', () => {
  it('global: the package sits in npm root -g', () => {
    const loc = classifyInstall('/usr/local/lib/node_modules/@serfab/cadre-host', '/usr/local/lib/node_modules', PKG, 'linux');
    expect(loc).toEqual({ kind: 'global', packageRoot: '/usr/local/lib/node_modules/@serfab/cadre-host', globalRoot: '/usr/local/lib/node_modules' });
  });

  it('folder: <prefix>/node_modules/@serfab/cadre-host', () => {
    const loc = classifyInstall('/home/u/cadre-host/node_modules/@serfab/cadre-host', '/usr/local/lib/node_modules', PKG, 'linux');
    expect(loc).toEqual({ kind: 'folder', packageRoot: '/home/u/cadre-host/node_modules/@serfab/cadre-host', prefix: '/home/u/cadre-host' });
  });

  it('folder even when npm root -g could not be read', () => {
    expect(classifyInstall('/home/u/c/node_modules/@serfab/cadre-host', undefined, PKG, 'linux').kind).toBe('folder');
  });

  it('unsupported: a source checkout, with the reason naming the path', () => {
    const loc = classifyInstall('/home/u/sereus/packages/cadre-host', '/usr/local/lib/node_modules', PKG, 'linux');
    expect(loc.kind).toBe('unsupported');
    expect(loc.kind === 'unsupported' && loc.reason).toMatch('/home/u/sereus/packages/cadre-host');
  });
});

describe('installArgs', () => {
  it('global uses -g, folder uses --prefix', () => {
    expect(installArgs({ kind: 'global', packageRoot: '/g/@serfab/cadre-host', globalRoot: '/g' }, `${PKG}@1.2.3`))
      .toEqual(['install', '-g', `${PKG}@1.2.3`]);
    expect(installArgs({ kind: 'folder', packageRoot: '/f/node_modules/@serfab/cadre-host', prefix: '/f' }, `${PKG}@1.2.3`))
      .toEqual(['install', '--prefix', '/f', `${PKG}@1.2.3`]);
  });
});

describe('unwritableReason', () => {
  let tmp: string;
  beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'cadre-install-loc-')); });
  afterEach(() => {
    chmodSync(tmp, 0o755);
    rmSync(tmp, { recursive: true, force: true });
  });

  it('undefined when the folder and package are writable', () => {
    const packageRoot = join(tmp, 'node_modules', '@serfab', 'cadre-host');
    mkdirSync(packageRoot, { recursive: true });
    expect(unwritableReason({ kind: 'folder', packageRoot, prefix: tmp })).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('names an unwritable global folder', () => {
    const globalRoot = join(tmp, 'global');
    const packageRoot = join(globalRoot, '@serfab', 'cadre-host');
    mkdirSync(packageRoot, { recursive: true });
    chmodSync(globalRoot, 0o555);
    try {
      expect(unwritableReason({ kind: 'global', packageRoot, globalRoot })).toMatch(/not writable/);
    } finally {
      chmodSync(globalRoot, 0o755);
    }
  });
});
