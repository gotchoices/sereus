/**
 * `clearRuntimeRecord` removes only the record its own process wrote.
 *
 * A second `cadre-host start` on one data directory is discouraged but documented
 * (packages/cadre-host/README.md), and it overwrites the record with its own. The
 * host that stops first must leave that behind, or the commands lose the host that
 * is still listening. The gate is one read, and nothing but this spec would notice
 * if a later edit dropped it — the rest of `runtime-record.ts` is covered through
 * `bin/__tests__/api-target.test.ts`.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { clearRuntimeRecord, writeRuntimeRecord } from '../runtime-record.js';
import { runtimeRecordPath } from '../installer/paths.js';

let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'cadre-host-runtime-record-'));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('clearRuntimeRecord', () => {
  it('removes its own record and leaves another host’s in place', () => {
    writeRuntimeRecord(dataDir, {
      port: 9100, host: '127.0.0.1', pid: 4242, version: '0.0.0-test', startedAt: new Date().toISOString(),
    });

    // A host that did not write this record stops: the record stays.
    clearRuntimeRecord(dataDir, 4243);
    expect(existsSync(runtimeRecordPath(dataDir))).toBe(true);

    clearRuntimeRecord(dataDir, 4242);
    expect(existsSync(runtimeRecordPath(dataDir))).toBe(false);

    // A record that is already gone is not an error.
    expect(() => clearRuntimeRecord(dataDir, 4242)).not.toThrow();
  });
});
