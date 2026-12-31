/**
 * Import the extension packages a machine's configuration names, and check each one before the
 * node is built (docs/cadre/extensions.md → "Packages an operator loads on a machine").
 *
 * **This module holds the repository's one runtime `import()`** (AGENTS.md → "No inline `import()`
 * unless dynamically loading"). It is sanctioned here because the specifier is the operator's,
 * read out of their configuration file: there is nothing to import statically, and cadre-core
 * deliberately resolves no module itself, so that the host interface stays usable by a program
 * that bundles its packages at build time. Nowhere else in this package may dynamically import.
 *
 * A package the operator asked for that this node cannot run **fails `cadre start`**. That is the
 * other half of the line cadre-core draws: a package that MISBEHAVES is disabled on its own and
 * reported in `/status`, but one that cannot be loaded at all means this machine is not the machine
 * the operator configured, and carrying on would run it silently without what they asked for. Every
 * problem is collected and reported in one error, as the configuration validator does, so an
 * operator with two bad entries fixes both before restarting.
 *
 * There is no timeout around the import. A module that hangs while loading hangs the start, which
 * is a broken package the operator has to fix; a timeout would turn that into an intermittent
 * start failure on a slow machine.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  NODE_EXTENSION_API_VERSION,
  assertExtensionId,
  describeThrown,
  type NodeExtensionEntry,
  type NodeExtensionModule,
} from '@serfab/cadre-core';
import { checkValue, configSource } from '@serfab/config-check';
import type { ExtensionConfig, ResolvedConfig } from '../config/index.js';

/** What {@link loadExtensions} reads of the resolved configuration: the entries, and the file they came from. */
export type ExtensionLoadConfig = Pick<ResolvedConfig, 'extensions' | 'configFile'>;

/**
 * Import every package `config.extensions` names, in the order written, and hand back what
 * `CadreNodeConfig.extensions.modules` takes. An empty list for a configuration with no
 * `extensions` key, which imports nothing at all.
 *
 * Throws one `Error` listing every problem when any entry cannot be used: the module does not
 * resolve or throws while loading, it does not export the host interface's shape, it was built for
 * another release, the extension id it declares is not a usable one, its own `checkOptions` refuses
 * the operator's settings, or two entries claim one extension id.
 */
export async function loadExtensions(config: ExtensionLoadConfig): Promise<NodeExtensionEntry[]> {
  const entries = config.extensions ?? [];
  if (entries.length === 0) return [];
  const configFile = requireAbsoluteConfigFile(config.configFile);

  const problems: string[] = [];
  const loaded: LoadedEntry[] = [];
  for (const [index, entry] of entries.entries()) {
    const outcome = await loadEntry(entry, `extensions[${index}]`, configFile);
    if (outcome.problem !== undefined) problems.push(outcome.problem);
    if (outcome.loaded !== undefined) loaded.push(outcome.loaded);
  }
  problems.push(...duplicateIdProblems(loaded, configFile));

  if (problems.length > 0) {
    throw new Error(`Cannot load the extension packages this node is configured with:\n${problems.join('\n')}`);
  }
  return loaded.map(({ entry }) => entry);
}

/**
 * The config file as an absolute path, which is what a relative `module` is resolved against.
 * `resolveConfig` always produces one (it resolves the `-c` path, and `CADRE_CONFIG` names a file
 * too), so this cannot be reached from `cadre start`; it is asserted rather than reasoned about so
 * that a caller assembling a `ResolvedConfig` by hand is told, instead of silently resolving module
 * paths against whatever directory the process was started in.
 */
function requireAbsoluteConfigFile(configFile: string): string {
  if (!path.isAbsolute(configFile)) {
    throw new Error(
      `Cannot load the configured extension packages: the config file is '${configFile}', which is not an absolute `
      + 'path, so there is no directory to resolve a relative extensions[].module against.',
    );
  }
  return configFile;
}

/** One entry that loaded, with where it sits in the file for the duplicate-id message. */
interface LoadedEntry {
  /** `extensions[<i>]`. */
  readonly at: string;
  readonly entry: NodeExtensionEntry;
}

/** What became of one entry: the loaded package, or the one line saying why it could not be used. */
interface LoadOutcome {
  readonly loaded?: LoadedEntry;
  readonly problem?: string;
}

/** Import one entry's module and check it, or say in one line why it cannot be used. */
async function loadEntry(entry: ExtensionConfig, at: string, configFile: string): Promise<LoadOutcome> {
  try {
    const exports = await importExtensionModule(entry.module, at, configFile);
    const options = checkedOptions(exports, entry, at, configFile);
    return { loaded: { at, entry: { module: entry.module, exports, options, ...(entry.strandAccess !== undefined && { strandAccess: entry.strandAccess }), ...(entry.extensionAccess !== undefined && { extensionAccess: entry.extensionAccess }) } } };
  } catch (err) {
    return { problem: describeThrown(err) };
  }
}

/**
 * Import `spec` and check that what it exports is an extension package built for this release,
 * declaring an extension id this release can use.
 *
 * The module's export is read as `default` when it has one and as the namespace object itself
 * otherwise, so a package written either way works.
 */
async function importExtensionModule(spec: string, at: string, configFile: string): Promise<NodeExtensionModule> {
  const { href, named, resolution } = resolveModule(spec, configFile);
  let namespace: Record<string, unknown>;
  try {
    namespace = await import(href) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `${configSource(configFile)}: ${at}.module ${named} could not be imported, ${resolution}: ${describeThrown(err)}`,
      { cause: err },
    );
  }
  const exports = namespace['default'] ?? namespace;
  const problem = shapeProblem(exports);
  if (problem !== undefined) {
    throw new Error(
      `${configSource(configFile)}: ${at}.module ${named} is not an extension package: ${problem}. A package exports `
      + "hostApiVersion, definition and start (`NodeExtensionModule` in @serfab/cadre-core).",
    );
  }
  const module = exports as NodeExtensionModule;
  if (module.hostApiVersion !== NODE_EXTENSION_API_VERSION) {
    throw new Error(
      `${configSource(configFile)}: ${at}.module ${named} declares hostApiVersion ${module.hostApiVersion}, but this `
      + `release of cadre serves ${NODE_EXTENSION_API_VERSION}: the package was built for another release. Install the `
      + 'build of it made for this one.',
    );
  }
  // Refused here and not left to cadre-core's host, which checks the same id from inside
  // `new CadreNode()` — by then the entry it came from is no longer in hand, so an operator with
  // several packages would be told an id and not which of their entries declares it.
  try {
    assertExtensionId(module.definition.id);
  } catch (err) {
    throw new Error(
      `${configSource(configFile)}: ${at}.module ${named} cannot be used: ${describeThrown(err)}`,
      { cause: err },
    );
  }
  return module;
}

/** How one `module` specifier is reached, and what to call it in a problem. */
interface ResolvedModule {
  /** What `import()` is given. */
  readonly href: string;
  /** The specifier as the operator wrote it, quoted. */
  readonly named: string;
  /**
   * Which of the two kinds of specifier this was taken for, and where that led — the half of a
   * failed import an operator cannot work out from the message otherwise, since the same text can
   * be a package that is not installed or a path that is not there.
   */
  readonly resolution: string;
}

/**
 * A relative or absolute `module` resolves against the config file's own directory, so that a path
 * in the file means what the operator reading the file thinks it means rather than depending on
 * which directory the node happened to be started in. `import()` cannot be asked to resolve from
 * somewhere else, so the path is made absolute here and handed over as a `file:` URL — a bare
 * Windows path (`C:\…`) is not a valid import specifier.
 *
 * A package name is left to Node, which resolves it from this module's own location: the package
 * has to be installed where the node's cadre-cli can see it, which is what installing it beside
 * cadre-cli does.
 *
 * NOTE: a package NAME is deliberately not resolved from the config file's directory. Doing that
 * means `createRequire(<config dir>).resolve(name)`, which resolves under the `require` condition
 * and so refuses an ESM-only package's `exports` map — the shape an extension package usually has.
 * A deployment that wants a `node_modules` beside its config file names the module's entry file as
 * a path instead, which already works.
 */
function resolveModule(spec: string, configFile: string): ResolvedModule {
  const named = `'${spec}'`;
  if (!isPathSpecifier(spec)) {
    return { href: spec, named, resolution: "looked for as an installed package, beside this node's cadre-cli" };
  }
  const resolved = path.resolve(path.dirname(configFile), spec);
  return {
    href: pathToFileURL(resolved).href,
    named,
    resolution: `resolved against the config file's directory to ${resolved}`,
  };
}

/**
 * Whether `spec` names a file rather than a package, by Node's own rule: a specifier is a path only
 * when it is relative or absolute. A bare `notifier.js` is a package name to Node and so to this.
 */
function isPathSpecifier(spec: string): boolean {
  return /^\.\.?[/\\]/.test(spec) || path.isAbsolute(spec);
}

/**
 * What is wrong with the shape of what the loaded module exports, phrased for a problem line, or
 * undefined when it exports the host interface. One predicate over every member, because an
 * operator whose package is the wrong thing entirely needs to be told which part was wrong.
 */
function shapeProblem(exports: unknown): string | undefined {
  if (typeof exports !== 'object' || exports === null) return 'it exports no object at all';
  const module = exports as Partial<NodeExtensionModule>;
  if (typeof module.hostApiVersion !== 'number') return 'it exports no hostApiVersion number';
  if (typeof module.definition !== 'object' || module.definition === null || typeof module.definition.id !== 'string') {
    return 'it exports no definition naming an extension id';
  }
  if (typeof module.start !== 'function') return 'it exports no start function';
  // The two optional members, so a package that exports one of them as something else is refused
  // here rather than at the moment it would have been called — which for `stop` is a node already
  // shutting down, where there is nothing an operator can do about it.
  if (module.checkOptions !== undefined && typeof module.checkOptions !== 'function') {
    return 'its checkOptions is not a function';
  }
  if (module.stop !== undefined && typeof module.stop !== 'function') return 'its stop is not a function';
  return undefined;
}

/**
 * The entry's `options`, checked by the package's own `checkOptions` where it has one — the second
 * validation pass, which can only run now that the module is loaded. Its problems are reported at
 * `extensions[<i>].options.<key>` and name the config file, exactly as the first pass does.
 *
 * `options` left out is checked as an empty mapping, so a package whose settings are required
 * reports `extensions[0].options.<key> is required` rather than refusing the whole mapping for
 * being absent. A package with no checker takes whatever the operator wrote.
 *
 * NOTE: a `checkOptions` that THROWS rather than reporting (a bug in the package) reaches the
 * operator as its own message, which names the key path and the config file — enough to find the
 * entry — but not the module. If that is ever confusing in practice, catch here and re-label.
 */
function checkedOptions(
  module: NodeExtensionModule,
  entry: ExtensionConfig,
  at: string,
  configFile: string,
): unknown {
  if (module.checkOptions === undefined) return entry.options;
  return checkValue(entry.options ?? {}, module.checkOptions, { configPath: configFile, keyPath: `${at}.options` });
}

/**
 * Refuse two entries that claim one extension id: a node runs at most one package per extension,
 * and nothing here can tell which of the two the operator meant, so both are named rather than one
 * being picked. Two entries that resolved to the SAME module object — one package listed twice,
 * under one spelling or two — are named once, so the message does not read as two packages.
 */
function duplicateIdProblems(loaded: readonly LoadedEntry[], configFile: string): string[] {
  const firstById = new Map<string, LoadedEntry>();
  const problems: string[] = [];
  for (const current of loaded) {
    const id = current.entry.exports.definition.id;
    const first = firstById.get(id);
    if (first === undefined) {
      firstById.set(id, current);
      continue;
    }
    problems.push(first.entry.exports === current.entry.exports
      ? `${configSource(configFile)}: ${first.at}.module and ${current.at}.module are the same package `
        + `'${first.entry.module}', so extension '${id}' is named twice. Remove one entry.`
      : `${configSource(configFile)}: ${first.at}.module '${first.entry.module}' and ${current.at}.module `
        + `'${current.entry.module}' both claim extension '${id}', and a node runs one package per extension. `
        + 'Remove one entry.');
  }
  return problems;
}
