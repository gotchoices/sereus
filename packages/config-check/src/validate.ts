/**
 * The entry point: check a whole config tree and either return it typed or throw one `Error`
 * listing every problem — an operator fixing a hand-edited file should not have to restart once
 * per typo. Each line names the offending key and its source: the config file, or the
 * environment variable whose write covers that key.
 */

import { type Checker, ValidationContext, isPathPrefix, isPlainObject } from './checkers.js';

export interface ValidateOptions {
  /** Named in every problem the environment did not cause. */
  configPath: string;
  /**
   * Dotted path the environment wrote → the variable that wrote it (`applyEnvOverrides` builds
   * it). A problem at a key is attributed to the variable whose written path is the longest
   * prefix of that key, and to `configPath` when none is.
   */
  provenance?: ReadonlyMap<string, string>;
  /** Variables that could supply a missing key, for "is required" messages. */
  suppliersOf?: (keyPath: string) => readonly string[];
  /**
   * Key paths whose whole subtree holds hand-written secrets (cadre-provider's `push` and
   * `billing`): a rejected value at or under one is described by kind only, never echoed.
   */
  concealUnder?: readonly string[];
}

/**
 * Check `tree` with `root`. An empty file (`undefined`/`null`) is an empty mapping; any other
 * non-mapping top level is one problem. Throws one `Error` whose message lists every problem,
 * one per line, each prefixed `Environment variable X:` or `Config <path>:`.
 */
export function validateTree<T>(tree: unknown, root: Checker<T>, options: ValidateOptions): T {
  const ctx = new ValidationContext(options.suppliersOf, options.concealUnder);
  const checked = checkRoot(tree, root, ctx);
  if (checked === undefined || ctx.problems.length > 0) {
    throw new Error(problemLines(ctx, options).join('\n'));
  }
  return checked;
}

export interface CheckValueOptions extends ValidateOptions {
  /** The path the checked value sits at, so problems read `extensions[1].options.<key>`. */
  keyPath: string;
}

/**
 * Check ONE value with `checker` at `options.keyPath`, throwing one `Error` listing every problem
 * in {@link validateTree}'s format — so a value checked after the tree pass reads to an operator
 * exactly as one checked during it.
 *
 * {@link validateTree} cannot serve this: it insists its value is a mapping at the root and
 * reports paths from `''`, so a problem would read `server` rather than
 * `extensions[1].options.server`. The caller is `@serfab/cadre-cli`, which runs an extension
 * package's own `checkOptions` over that entry's options once the package has been imported —
 * which cannot happen during the tree pass, because only the module knows its own settings
 * (docs/cadre/extensions.md → "Packages an operator loads on a machine").
 */
export function checkValue<T>(value: unknown, checker: Checker<T>, options: CheckValueOptions): T {
  const ctx = new ValidationContext(options.suppliersOf, options.concealUnder);
  const checked = checker(value, options.keyPath, ctx);
  if (checked === undefined || ctx.problems.length > 0) {
    const lines = problemLines(ctx, options);
    // `checker` may be third-party code (a package's `checkOptions`), so it may refuse without
    // recording why. An empty message would be a start failure with nothing in it.
    if (lines.length === 0) {
      lines.push(`${configSource(options.configPath)}: ${options.keyPath} was refused, with no reason given`);
    }
    throw new Error(lines.join('\n'));
  }
  return checked;
}

/** Every problem on `ctx` as one operator-facing line, each naming where its value came from. */
function problemLines(ctx: ValidationContext, options: ValidateOptions): string[] {
  const provenance = options.provenance ?? new Map<string, string>();
  return ctx.problems.map((p) => `${sourceOf(p.keyPath, provenance, options.configPath)}: ${p.text}`);
}

function checkRoot<T>(tree: unknown, root: Checker<T>, ctx: ValidationContext): T | undefined {
  // An empty file parses to undefined/null: an empty mapping, for the environment to fill.
  const value = tree ?? {};
  if (!isPlainObject(value)) {
    return ctx.fail('', `the top level must be a mapping of keys, got ${ctx.describe('', value)}`);
  }
  return root(value, '', ctx);
}

/** The variable that wrote the longest prefix of `keyPath`, else the file. */
function sourceOf(keyPath: string, provenance: ReadonlyMap<string, string>, configPath: string): string {
  let longest = -1;
  let envVar: string | undefined;
  for (const [written, variable] of provenance) {
    if (isPathPrefix(written, keyPath) && written.length > longest) {
      longest = written.length;
      envVar = variable;
    }
  }
  return envVar !== undefined ? `Environment variable ${envVar}` : configSource(configPath);
}

/**
 * How a problem that came from the config file names its source — the prefix before the colon on
 * every such line. Exported so a program reporting a problem this package did not find (cadre-cli
 * refusing an extension package it could not load) writes the one format an operator reads, rather
 * than a second one that only happens to match.
 */
export function configSource(configPath: string): string {
  return `Config ${configPath}`;
}
