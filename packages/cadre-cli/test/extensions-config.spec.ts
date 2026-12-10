import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODE_EXTENSION_API_VERSION } from '@serfab/cadre-core';
import { loadValidatedConfig, type ExtensionConfig } from '../src/config/index.js';
import { loadExtensions } from '../src/extensions/load-extensions.js';

/**
 * The `extensions` key gets two validation passes, because only one of them can run before a
 * module is imported: the config validator checks each ENTRY's shape with the rest of the file,
 * and the loader checks each PACKAGE once it is loaded. These pin both — the entry rejections,
 * the four ways a package fails the start, and the options pass whose problems have to read as
 * though they came from the first pass.
 *
 * Nothing here starts a package: whether a loaded package then runs for the party is cadre-core's
 * (`node-extension-host.spec.ts`).
 */

/** The fixture packages, and the config file the problems name. Only its directory is ever read. */
const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/extensions');
const CONFIG_FILE = join(FIXTURES, 'cadre.yaml');

/** The settings `notifier.ts` requires, for the cases that need the entry to load. */
const NOTIFIER_OPTIONS = { topic: 'home-5f2a' };

const VALID = {
  controlNetwork: { partyId: 'party-1', bootstrapNodes: [] },
  nodeClass: 'server',
  storage: { type: 'memory' },
};

/** The message a rejected config throws with; fails the test when the config is accepted. */
async function rejection(loading: Promise<unknown>): Promise<string> {
  try {
    await loading;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error('expected the configuration to be rejected');
}

describe('extensions entry shape, checked with the rest of the file', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  /** Write `extensions` into an otherwise valid JSON config in a fresh temp dir; hand back its path. */
  function writeConfig(extensions: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'cadre-extensions-'));
    tmpDirs.push(dir);
    const configPath = join(dir, 'cadre.json');
    writeFileSync(configPath, JSON.stringify({ ...VALID, extensions }), 'utf8');
    return configPath;
  }

  it.each([
    {
      case: 'a mapping where the list belongs',
      extensions: { module: '@example/sereus-notifier' },
      problem: 'extensions must be a list, got a mapping',
    },
    {
      case: 'an entry naming no module',
      extensions: [{ options: { topic: 'home' } }],
      problem: 'extensions[0].module is required',
    },
    {
      case: 'an entry whose module is blank',
      extensions: [{ module: '   ' }],
      problem: 'extensions[0].module must be a non-empty string, got "   "',
    },
    {
      case: 'options that are not a mapping',
      extensions: [{ module: '@example/sereus-notifier', options: 'topic=home' }],
      problem: 'extensions[0].options must be a mapping of settings for the package, got "topic=home"',
    },
    {
      case: 'a misspelled key in an entry',
      extensions: [{ module: '@example/sereus-notifier', option: { topic: 'home' } }],
      problem: "unknown key extensions[0].option (did you mean 'options'?)",
    },
  ])('rejects $case, naming the key and the file', async ({ extensions, problem }) => {
    const configPath = writeConfig(extensions);

    const message = await rejection(loadValidatedConfig(configPath, {}));

    expect(message).toContain(`Config ${configPath}: ${problem}`);
  });

  // Absent and empty say the same thing for this key, unlike `network.publicPorts`, so neither is
  // refused and neither is a package.
  it('accepts an empty list, and loads nothing from it', async () => {
    const configPath = writeConfig([]);

    const config = await loadValidatedConfig(configPath, {});

    expect(config.extensions).toEqual([]);
    await expect(loadExtensions({ configFile: configPath, extensions: config.extensions })).resolves.toEqual([]);
  });
});

describe('loading the configured extension packages', () => {
  /** The message `loadExtensions` throws for `extensions`; fails the test when they all load. */
  async function loadRejection(extensions: ExtensionConfig[]): Promise<string> {
    return await rejection(loadExtensions({ configFile: CONFIG_FILE, extensions }));
  }

  it('refuses a module that does not resolve, saying what the path resolved to', async () => {
    const message = await loadRejection([{ module: './not-installed.ts' }]);

    expect(message).toContain(`Config ${CONFIG_FILE}: extensions[0].module './not-installed.ts'`);
    expect(message).toContain(
      `could not be imported, resolved against the config file's directory to ${join(FIXTURES, 'not-installed.ts')}`,
    );
  });

  it('refuses a module that does not export the host interface, naming the member it lacks', async () => {
    const message = await loadRejection([{ module: './missing-start.ts' }]);

    expect(message).toContain(`Config ${CONFIG_FILE}: extensions[0].module './missing-start.ts'`);
    expect(message).toContain('is not an extension package: it exports no start function');
  });

  it('refuses a package built for another release, giving both version numbers', async () => {
    const message = await loadRejection([{ module: './old-api.ts' }]);

    expect(message).toContain(`declares hostApiVersion ${NODE_EXTENSION_API_VERSION + 1}`);
    expect(message).toContain(`this release of cadre serves ${NODE_EXTENSION_API_VERSION}`);
  });

  it.each([
    {
      case: 'two modules',
      entries: [{ module: './notifier.ts', options: NOTIFIER_OPTIONS }, { module: './notifier-default.ts' }],
      problem: "extensions[0].module './notifier.ts' and extensions[1].module './notifier-default.ts' "
        + "both claim extension 'testnotifier'",
    },
    {
      // Both entries resolve to one module object, so the message names the package once rather
      // than reading as two different packages.
      case: 'one module listed twice',
      entries: [{ module: './notifier.ts', options: NOTIFIER_OPTIONS }, { module: './notifier.ts', options: NOTIFIER_OPTIONS }],
      problem: "extensions[0].module and extensions[1].module are the same package './notifier.ts', "
        + "so extension 'testnotifier' is named twice",
    },
  ])('refuses $case claiming one extension id', async ({ entries, problem }) => {
    const message = await loadRejection(entries);

    expect(message).toContain(`Config ${CONFIG_FILE}: ${problem}`);
  });

  /**
   * The second pass, and the only reason `checkValue` exists: a package's own `checkOptions` runs
   * once the module is loaded, and its problems have to name the key path in the operator's terms
   * and the file they came from, exactly as the first pass does.
   */
  it("reports a package's own options problem at its key path, naming the config file", async () => {
    const message = await loadRejection([{ module: './notifier.ts' }]);

    expect(message).toContain(`Config ${CONFIG_FILE}: extensions[0].options.topic is required`);
  });

  it.each([
    { case: 'named exports, checked options', module: './notifier.ts', options: NOTIFIER_OPTIONS },
    { case: 'a default export, no checker', module: './notifier-default.ts', options: { anything: 1 } },
  ])('loads a package written with $case, with its options and the specifier it was named by', async ({ module, options }) => {
    const [entry, ...rest] = await loadExtensions({ configFile: CONFIG_FILE, extensions: [{ module, options }] });

    expect(rest).toEqual([]);
    expect(entry?.module).toBe(module);
    expect(entry?.exports.definition.id).toBe('testnotifier');
    expect(entry?.options).toEqual(options);
  });
});
