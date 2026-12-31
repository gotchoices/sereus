import { describe, it, expect } from 'vitest';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NODE_EXTENSION_API_VERSION } from '@serfab/cadre-core';
import { validateConfig, type CliConfig, type ExtensionConfig } from '../src/config/index.js';
import { loadExtensions } from '../src/extensions/load-extensions.js';

/**
 * The `extensions` key gets two validation passes, because only one of them can run before a
 * module is imported: the config validator checks each ENTRY's shape with the rest of the file,
 * and the loader checks each PACKAGE once it is loaded. These pin the one entry checker written
 * by hand for this key, the ways a package fails the start, and the options pass whose problems
 * have to read as though they came from the first pass.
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
  /** Check `extensions` inside an otherwise valid tree, as the start checks the file it parsed. */
  function validate(extensions: unknown): CliConfig {
    return validateConfig({ ...VALID, extensions }, new Map(), CONFIG_FILE);
  }

  /*
   * `options` is the one checker written by hand for this key. The rest of the entry table is
   * config-check's own (`arrayOf`, `objectOf`'s `required`, `nonEmptyString`, the did-you-mean
   * suggestion), which `config-validation.spec.ts` deliberately does not re-test per field.
   */
  it('refuses options that are not a mapping, naming the key and the file', () => {
    expect(() => validate([{ module: '@example/sereus-notifier', options: 'topic=home' }])).toThrow(
      `Config ${CONFIG_FILE}: extensions[0].options must be a mapping of settings for the package, got "topic=home"`,
    );
  });

  it.each([
    { case: 'false', strandAccess: false },
    { case: 'an empty list', strandAccess: [] },
    { case: 'a blank app id', strandAccess: [' '] },
  ])('refuses a strand grant of $case, naming the key', ({ strandAccess }) => {
    expect(() => validate([{ module: '@example/tasks', strandAccess }])).toThrow(
      /extensions\[0\]\.strandAccess must be true \(every app's strands\) or a non-empty list of app ids/,
    );
  });

  it.each([
    { case: 'false', extensionAccess: false },
    { case: 'an empty list', extensionAccess: [] },
  ])('refuses an extension grant of $case, naming the key', ({ extensionAccess }) => {
    expect(() => validate([{ module: '@example/tasks', extensionAccess }])).toThrow(
      /extensions\[0\]\.extensionAccess must be true \(every extension\) or a non-empty list of extension ids/,
    );
  });

  // Absent and empty say the same thing for this key, unlike `network.publicPorts`, so neither is
  // refused and neither is a package.
  it('accepts an empty list, and loads nothing from it', async () => {
    const config = validate([]);

    expect(config.extensions).toEqual([]);
    await expect(loadExtensions({ configFile: CONFIG_FILE, extensions: config.extensions })).resolves.toEqual([]);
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

describe('a strand grant reaching the node', () => {
  it.each([
    { case: 'every app', strandAccess: true as const },
    { case: 'named apps', strandAccess: ['app.ledger'] },
  ])('hands the grant for $case to the loaded package', async ({ strandAccess }) => {
    const [entry] = await loadExtensions({ configFile: CONFIG_FILE, extensions: [{ module: './notifier.ts', options: NOTIFIER_OPTIONS, strandAccess }] });
    expect(entry?.strandAccess).toEqual(strandAccess);
  });

  it('hands none for an entry without one', async () => {
    const [entry] = await loadExtensions({ configFile: CONFIG_FILE, extensions: [{ module: './notifier.ts', options: NOTIFIER_OPTIONS }] });
    expect(entry).toBeDefined();
    expect(entry).not.toHaveProperty('strandAccess');
    expect(entry).not.toHaveProperty('extensionAccess');
  });

  it('hands an extension grant to the loaded package', async () => {
    const [entry] = await loadExtensions({ configFile: CONFIG_FILE, extensions: [{ module: './notifier.ts', options: NOTIFIER_OPTIONS, extensionAccess: ['ledger'] }] });
    expect(entry?.extensionAccess).toEqual(['ledger']);
  });
});
