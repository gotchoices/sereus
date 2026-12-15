/**
 * The order `resolveApiTarget` consults its five sources, and the liveness gate
 * that lets it skip a runtime record its process no longer stands behind.
 *
 * Five sources with a two-part liveness check is the logic this ticket added; the
 * option declarations it ships beside are wiring and have no test. Every case
 * drives the real function against a real temporary data directory — the sources
 * are two files and two environment variables, so nothing here needs a stub.
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveApiTarget, DEFAULT_API_PORT } from '../api-target.js';
import { writeRuntimeRecord } from '../../runtime-record.js';
import { configPath, runtimeRecordPath } from '../../installer/paths.js';

let dataDir: string;

/** A `host.config.json` this build accepts, naming `uiPort`. */
function writeConfig(uiPort: number): void {
  writeFileSync(configPath(dataDir), JSON.stringify({
    version: 3,
    installId: 'test',
    uiPort,
    dataDir,
    upnpEnabled: false,
    installedAt: new Date().toISOString(),
    installerVersion: '0.0.0-test',
    updates: { autoApply: false },
  }), 'utf8');
}

/** A record naming a process, `startedAt` now unless told otherwise. */
function writeRecord(port: number, pid = process.pid, startedAt = new Date().toISOString()): void {
  writeRuntimeRecord(dataDir, { port, host: '127.0.0.1', pid, version: '0.0.0-test', startedAt });
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'cadre-host-api-target-'));
  delete process.env.CADRE_HOST_PORT;
});

afterEach(() => {
  delete process.env.CADRE_HOST_PORT;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('resolveApiTarget precedence', () => {
  it('prefers --port over every other source', () => {
    process.env.CADRE_HOST_PORT = '9001';
    writeRecord(9002);
    writeConfig(9003);
    const target = resolveApiTarget({ port: 9000, dataDir });
    expect(target.port).toBe(9000);
    expect(target.source).toBe('flag');
    expect(target.base).toBe('http://127.0.0.1:9000');
  });

  it('prefers CADRE_HOST_PORT over the record and the config', () => {
    process.env.CADRE_HOST_PORT = '9001';
    writeRecord(9002);
    writeConfig(9003);
    const target = resolveApiTarget({ dataDir });
    expect(target.port).toBe(9001);
    expect(target.source).toBe('env');
  });

  it('prefers a record naming a live process over the config', () => {
    writeRecord(9002);
    writeConfig(9003);
    const target = resolveApiTarget({ dataDir });
    expect(target.port).toBe(9002);
    expect(target.source).toBe('runtime-record');
  });

  it('skips a record whose pid is not alive', () => {
    // 2^22 is above every platform's default pid_max, so nothing holds it.
    writeRecord(9002, 4_194_304);
    writeConfig(9003);
    expect(resolveApiTarget({ dataDir })).toMatchObject({ port: 9003, source: 'config' });
  });

  it('skips a record written before this machine last booted', () => {
    writeRecord(9002, process.pid, new Date(2000, 0, 1).toISOString());
    writeConfig(9003);
    expect(resolveApiTarget({ dataDir })).toMatchObject({ port: 9003, source: 'config' });
  });

  it('skips a record that is not valid JSON', () => {
    writeFileSync(runtimeRecordPath(dataDir), '{ not json', 'utf8');
    writeConfig(9003);
    expect(resolveApiTarget({ dataDir })).toMatchObject({ port: 9003, source: 'config' });
  });

  it('skips a record that cannot be read', () => {
    // A directory where the file belongs: the read fails with EISDIR on every
    // platform, standing in for the EACCES a LocalSystem-owned file gives.
    mkdirSync(runtimeRecordPath(dataDir));
    writeConfig(9003);
    expect(resolveApiTarget({ dataDir })).toMatchObject({ port: 9003, source: 'config' });
  });

  it('falls back to uiPort when no record says otherwise', () => {
    writeConfig(9003);
    expect(resolveApiTarget({ dataDir })).toMatchObject({ port: 9003, source: 'config' });
  });

  it('falls back to 8765 when nothing in the data directory says', () => {
    expect(resolveApiTarget({ dataDir })).toMatchObject({ port: DEFAULT_API_PORT, source: 'default' });
  });

  it('skips a config this build cannot parse', () => {
    writeFileSync(configPath(dataDir), '{ "version": 3, "uiPort":', 'utf8');
    expect(resolveApiTarget({ dataDir })).toMatchObject({ port: DEFAULT_API_PORT, source: 'default' });
  });

  it('takes --host without suppressing the record’s port', () => {
    writeRecord(9002);
    const target = resolveApiTarget({ host: 'localhost', dataDir });
    expect(target).toMatchObject({ host: 'localhost', port: 9002, source: 'runtime-record' });
    expect(target.base).toBe('http://localhost:9002');
  });
});
