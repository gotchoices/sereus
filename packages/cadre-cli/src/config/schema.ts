/**
 * Strict validation of the node configuration tree.
 *
 * `validateConfig` runs once, on the file's tree with the environment already written over
 * it, and either returns a complete `CliConfig` or throws one `Error` listing every problem
 * — an operator fixing a hand-edited file should not have to restart once per typo. Each
 * line names the offending key and its source: the config file, or the `CADRE_*` variable
 * whose write covers that key.
 *
 * The validator owns *shape*: which keys exist, their types, closed value sets, integer-ness,
 * non-emptiness of identifiers and paths. Range checks that already fail loudly downstream
 * stay there and are not repeated here (multiaddr syntax and transport support, the
 * `*Ms` network values being above zero, push credential completeness).
 *
 * The checker mechanism — `objectOf`'s field tables, the message wording, the typo suggestion,
 * `null` meaning an absent block — is `@serfab/config-check`'s, so that every Sereus program
 * reading a config file checks it the same way. What is here is cadre-cli's own: one field table per block
 * of `CliConfig`, and which `CADRE_*` variables can supply a missing key.
 */

import type { ApnsCredentials, BlobHoldPolicy, FcmCredentials, LatencyHint, NodeClass, OverlayTier, PortReach, PushCredentials, ReactivityRole } from '@serfab/cadre-core';
import {
  type Checker,
  arrayOf,
  booleanValue,
  describeValue,
  finiteNumber,
  isPlainObject,
  nonEmptyString,
  nonNegativeInteger,
  nonNegativeNumber,
  numberWhere,
  objectOf,
  oneOf,
  positiveInteger,
  positiveNumber,
  refine,
  secretString,
  stringValue,
  type ValidationContext,
  validateTree,
} from '@serfab/config-check';
import { describeThrown } from '@serfab/cadre-core';
import type { CliConfig, ExtensionConfig, StrandFilterConfig } from './types.js';
import { ENV_MAPPINGS } from './env.js';
import { parseStrandFilter } from './strand-filter.js';

// ---------------------------------------------------------------------------
// Field tables — one per block of CliConfig, plus cadre-core's push credential types
// ---------------------------------------------------------------------------

type Block<K extends keyof CliConfig> = NonNullable<CliConfig[K]>;

/**
 * A named-but-valueless `keyFile` is the trap: `identity:\n  keyFile:` parses to `{ keyFile: null }`
 * and would otherwise resolve to *no identity*, so the node generates a fresh keypair and comes
 * up as a stranger to its own cadre. Same for `''`, whitespace, or a non-string. The operator
 * plainly meant to configure an identity; say so instead of re-keying the node.
 */
const identityKeyFile: Checker<string> = (value, keyPath, ctx) =>
  typeof value === 'string' && value.trim() !== ''
    ? value
    : ctx.fail(
      keyPath,
      `${keyPath} must be a path to a libp2p protobuf private key file, got ${describeValue(value)}. ` +
      `Remove the identity block entirely to run without a stable peer id; leaving it empty would ` +
      `silently start the node under a NEW one.`,
    );

// NOTE: transitional — this map exists only to give old configs a pointed error instead of a
// generic "unknown key". Safe to delete once no config in circulation names either key; the
// field table is the permanent guard and must stay.
const RETIRED_IDENTITY_KEYS = new Map<string, string>([
  ['protobufKeyFile', "renamed to 'keyFile' — same libp2p protobuf format, no file change needed"],
  ['privateKeyHex', "removed — write the key to a file ('cadre enroll create') and set 'keyFile'"],
]);

const identity = objectOf<Block<'identity'>>(
  { keyFile: identityKeyFile },
  { retired: RETIRED_IDENTITY_KEYS },
);

const controlNetwork = objectOf<Block<'controlNetwork'>>(
  {
    partyId: nonEmptyString,
    // May be empty: a cadre's founding node (`start --owner` on a fresh party) has no one to dial.
    bootstrapNodes: arrayOf(nonEmptyString),
  },
  { required: ['partyId', 'bootstrapNodes'] },
);

/** Whatever {@link parseStrandFilter} accepts; its message already names the key. */
const strandFilter: Checker<StrandFilterConfig> = (value, keyPath, ctx) => {
  try {
    parseStrandFilter(value);
    return value as StrandFilterConfig;
  } catch (err) {
    return ctx.fail(keyPath, describeThrown(err));
  }
};

/**
 * Per-role overrides of the node class. Every role is optional — one left out takes the class's
 * preset — so nothing here is required and `roles: {}` means the same as no block at all. The
 * value sets are cadre-core's own, written as `oneOf` tables so a role that gains a value there
 * stops compiling here.
 *
 * cadre-core's `resolveNodeRoles` refuses a misnamed role and an out-of-set value too, but it
 * runs when the node is constructed — after this pass, and one problem at a time. Checking the
 * block here puts a bad role in the same report as every other problem in the file.
 */
const roles = objectOf<Block<'roles'>>({
  alwaysOn: booleanValue,
  overlayTier: oneOf<OverlayTier>({ edge: true, core: true }),
  reactivity: oneOf<ReactivityRole>({ forwarder: true, subscriber: true }),
  strandCohortMember: booleanValue,
  blobHold: oneOf<BlobHoldPolicy>({ eager: true, 'on-demand': true }),
});

const strandReactivity = objectOf<Block<'strandReactivity'>>(
  {
    enabled: booleanValue,
    strandIds: arrayOf(nonEmptyString),
  },
  { required: ['enabled'] },
);

// NOTE: transitional, as RETIRED_IDENTITY_KEYS is — a pointed error for a config still naming
// the key the allotment replaced, instead of a bare "unknown key". Deletable once no config in
// circulation names it.
const RETIRED_STORAGE_KEYS = new Map<string, string>([
  ['quotaBytes', "renamed to 'allotmentBytes', and now read: it bounds each network this node serves"],
]);

const storage = refine(
  objectOf<Block<'storage'>>(
    {
      type: oneOf<Block<'storage'>['type']>({ memory: true, file: true }),
      path: nonEmptyString,
      // Above zero, not merely non-negative: Optimystic throws when a node is constructed with an
      // allotment of zero, so `config-check` refuses it here, where the message names the file.
      allotmentBytes: positiveInteger,
    },
    { required: ['type'], retired: RETIRED_STORAGE_KEYS },
  ),
  storageCrossFields,
);

/**
 * The storage block's cross-field rules.
 *
 * A file store needs somewhere to put the files; `openNodeStorage` checks that too, without naming
 * the file, and this check runs first.
 *
 * A memory store may not name an allotment. `openNodeStorage` passes none for memory — nothing
 * measures a memory store's free space, so a memory node measures nothing, which is what a
 * throwaway node should do — and a key that is quietly dropped is the thing this validator exists
 * to prevent.
 */
function storageCrossFields(
  value: Block<'storage'>,
  keyPath: string,
  ctx: ValidationContext,
): Block<'storage'> | undefined {
  if (value.type === 'file' && value.path === undefined) {
    return ctx.missing(`${keyPath}.path`, `when ${keyPath}.type is 'file'`);
  }
  if (value.type === 'memory' && value.allotmentBytes !== undefined) {
    return ctx.fail(
      `${keyPath}.allotmentBytes`,
      `${keyPath}.allotmentBytes cannot be set when ${keyPath}.type is 'memory': nothing measures a memory store, so the node would ignore it.`,
    );
  }
  return value;
}

/** The highest port number any port-valued key here may name. */
const MAX_PORT = 65535;

/**
 * A whole number in 1..65535 — what `network.strandWsPort` must be, and each outside port in
 * `network.publicPorts`.
 *
 * `strandWsPort`'s cross-field rules — the WebSocket entry it needs, the ports it must not
 * collide with — are cadre-core's own (`resolveStrandWsPort`) and are not restated here: they
 * also read `network.transports`, which no config file can write, so the refusal would differ
 * from the one node start gives.
 */
const portNumber = numberWhere(
  (n) => Number.isSafeInteger(n) && n >= 1 && n <= MAX_PORT,
  `a whole port number in 1..${MAX_PORT}`,
);

/**
 * `text` as the whole port number it spells, else undefined. A mapping key arrives as text, and
 * only its plain decimal spelling is a port: `04001`, `4001.0`, ` 4001` and `4e3` are refused,
 * because each would be a different key from the one the operator meant and the entry would
 * silently name a port the machine never bound.
 */
function portKey(text: string): number | undefined {
  const port = Number(text);
  if (String(port) !== text) return undefined;
  return Number.isSafeInteger(port) && port >= 1 && port <= MAX_PORT ? port : undefined;
}

/**
 * The object form of a `network.publicPorts` value. Shape only: that it names at least one of
 * the two, and that each `tls` entry is a DNS name and a TCP port, is cadre-core's rule
 * (`validatePublicReach`), as the syntax of a `publicHosts` entry is.
 */
const portReach = objectOf<PortReach>({
  port: portNumber,
  tls: arrayOf(stringValue),
});

/** One `network.publicPorts` value, in either of its two forms. */
const portEntry: Checker<number | PortReach> = (value, keyPath, ctx) =>
  isPlainObject(value) ? portReach(value, keyPath, ctx) : portNumber(value, keyPath, ctx);

/**
 * A mapping of bound port to how it is reached from outside — what `network.publicPorts`
 * must be.
 *
 * Its KEY carries meaning, which no other field table here has: it names a port this machine
 * bound. So both halves of every entry are checked and each is reported at its own path. A
 * `publicPorts:` with no value is rejected rather than read as absent, because absent (no
 * restriction) and empty (the declared hosts reach no port) say opposite things, and nothing
 * tells which an operator meant by writing neither.
 */
const portMap: Checker<Record<number, number | PortReach>> = (value, keyPath, ctx) => {
  if (!isPlainObject(value)) {
    return ctx.fail(
      keyPath,
      `${keyPath} must be a mapping of bound port to outside port, got ${ctx.describe(keyPath, value)}`,
    );
  }
  const before = ctx.problems.length;
  const out: Record<number, number | PortReach> = {};
  for (const [key, outside] of Object.entries(value)) {
    const entryPath = `${keyPath}.${key}`;
    const bound = portKey(key);
    if (bound === undefined) {
      ctx.fail(entryPath, `${entryPath} must be keyed by the port this machine bound, a whole number in 1..${MAX_PORT}`);
      continue;
    }
    const checked = portEntry(outside, entryPath, ctx);
    if (checked !== undefined) out[bound] = checked;
  }
  return ctx.problems.length === before ? out : undefined;
};

/**
 * The three admission counts, each optional and each independent of the others — a file that
 * raises `maxConnections` alone leaves the other two at Optimystic's defaults.
 *
 * `positiveInteger` matches the rule db-p2p's `assertConnectionCount` enforces where the libp2p
 * node is built, so a bad value is reported here, naming the key and the file, instead of by a
 * node that throws partway through starting. The table is typed against cadre-core's
 * `ConnectionCounts`, so a count db-p2p adds or drops stops compiling here.
 */
const connectionCounts = objectOf<NonNullable<Block<'network'>['connectionCounts']>>({
  maxConnections: positiveInteger,
  inboundConnectionThreshold: positiveInteger,
  maxIncomingPendingConnections: positiveInteger,
});

const network = refine(
  objectOf<Block<'network'>>({
    listenAddrs: arrayOf(stringValue),
    announceAddrs: arrayOf(stringValue),
    appendAnnounceAddrs: arrayOf(stringValue),
    publicHosts: arrayOf(stringValue),
    publicPorts: portMap,
    strandWsPort: portNumber,
    relayAddrs: arrayOf(stringValue),
    webrtc: booleanValue,
    stunUrls: stringValue,
    enableRelay: booleanValue,
    // 0 is meaningful: refuse every unauthorized reservation.
    unauthorizedRelayReservationCap: nonNegativeInteger,
    cohortQueryTimeoutMs: finiteNumber,
    linkRoundTripMs: finiteNumber,
    connectionCounts,
  }),
  networkCrossFields,
);

/**
 * The network block's cross-field rules, reported in one pass so an operator who got two things
 * wrong hears about both.
 */
function networkCrossFields(
  value: Block<'network'>,
  keyPath: string,
  ctx: ValidationContext,
): Block<'network'> | undefined {
  const before = ctx.problems.length;
  refuseHandWrittenWebrtc(value, keyPath, ctx);
  return ctx.problems.length === before ? value : undefined;
}

/**
 * `network.webrtc` is the one way to ask for WebRTC, because asking for it means a transport and
 * a set of ICE servers as well as a listen entry, and only the flag brings all three. A
 * hand-written entry would otherwise be accepted by cadre-core (the node passes
 * `defaultTransports`) and then bind nothing, which is the silent-listener failure
 * `resolveTransportOptions` exists to prevent.
 */
function refuseHandWrittenWebrtc(value: Block<'network'>, keyPath: string, ctx: ValidationContext): void {
  // Segment-wise, not substring: `/webrtc-direct` is a different libp2p transport that no
  // setting here supplies, so it stays with cadre-core's refusal, which names its package.
  const handWritten = (value.listenAddrs ?? []).filter((addr) => addr.split('/').includes('webrtc'));
  if (handWritten.length === 0) return;
  ctx.fail(
    `${keyPath}.listenAddrs`,
    `${keyPath}.listenAddrs names a WebRTC address (${handWritten.join(', ')}), which cannot be `
    + `configured as a listen address. Set ${keyPath}.webrtc: true instead — it adds the listener, `
    + `the transport and the ICE servers together, and needs ${keyPath}.relayAddrs for signalling.`,
  );
}

const hibernation = objectOf<Block<'hibernation'>>(
  {
    enabled: booleanValue,
    defaultLatencyHint: oneOf<LatencyHint>({ realtime: true, interactive: true, background: true, archive: true }),
  },
  { required: ['enabled'] },
);

const nodeState = objectOf<Block<'nodeState'>>({ dir: nonEmptyString });

const claim = objectOf<Block<'claim'>>({ secretFile: nonEmptyString });

const owner = objectOf<Block<'owner'>>({ keyFile: nonEmptyString });

// Push sub-fields are type-checked only. Which of them must be present when a platform block
// is present stays with cadre-core's `validatePushCredentials`, which host and provider also
// use; `resolveConfig` calls it after this pass.
const fcm = objectOf<FcmCredentials>({
  projectId: stringValue,
  clientEmail: stringValue,
  privateKey: secretString,
});

const apns = objectOf<ApnsCredentials>({
  keyId: stringValue,
  teamId: stringValue,
  bundleId: stringValue,
  privateKey: secretString,
  production: booleanValue,
});

/**
 * An extension package's own settings. That it is a mapping is all this pass can check: what the
 * keys inside it mean belongs to the package, whose `checkOptions` runs over them once the module
 * has been imported — which is after this pass, and is the whole reason there are two
 * (`extensions/load-extensions.ts`). A package without a checker takes them unchecked.
 *
 * `nullIsAbsent`, as a block checker is: `options:` with its children commented out parses to
 * `null`, which means no settings — the same thing leaving the key out means.
 */
const extensionOptions: Checker<Record<string, unknown>> = Object.assign(
  (value: unknown, keyPath: string, ctx: ValidationContext): Record<string, unknown> | undefined =>
    isPlainObject(value)
      ? value
      : ctx.fail(keyPath, `${keyPath} must be a mapping of settings for the package, got ${ctx.describe(keyPath, value)}`),
  { nullIsAbsent: true as const },
);

/**
 * An extension's grant: `true` for every one of `what`, or a non-empty list of ids. `false` is
 * refused rather than read as no grant, so a grant is only ever written to give one.
 */
const grant = (every: string, ids: string): Checker<true | string[]> => (value: unknown, keyPath: string, ctx: ValidationContext): true | string[] | undefined => {
  if (value === true) return true;
  if (Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === 'string' && id.trim() !== '')) return value as string[];
  return ctx.fail(keyPath, `${keyPath} must be true (${every}) or a non-empty list of ${ids}, got ${ctx.describe(keyPath, value)}`);
};
const strandAccess = grant("every app's strands", 'app ids');
const extensionAccess = grant('every extension', 'extension ids');

const extensions = arrayOf(objectOf<ExtensionConfig>(
  { module: nonEmptyString, options: extensionOptions, strandAccess, extensionAccess },
  { required: ['module'] },
));

const push = objectOf<PushCredentials>({
  fcm,
  apns,
  cooldownMs: nonNegativeNumber,
  debounceMs: nonNegativeNumber,
});

const root = objectOf<CliConfig>(
  {
    identity,
    controlNetwork,
    nodeClass: oneOf<NodeClass>({ device: true, server: true }),
    roles,
    strandFilter,
    strandReactivity,
    storage,
    network,
    hibernation,
    strandWatchInterval: positiveNumber,
    nodeState,
    push,
    claim,
    owner,
    extensions,
  },
  { required: ['controlNetwork', 'nodeClass'] },
);

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Validate the merged config tree against the field tables above.
 *
 * `provenance` maps each dotted path the environment wrote to the variable that wrote it
 * (`applyEnvironmentOverrides` builds it); a problem at a key is attributed to the variable
 * whose written path is the longest prefix of that key, and to `configPath` when none is.
 * Throws one `Error` whose message lists every problem, one per line.
 */
export function validateConfig(
  tree: unknown,
  provenance: ReadonlyMap<string, string>,
  configPath: string,
): CliConfig {
  return validateTree(tree, root, { configPath, provenance, suppliersOf: envVarsFor });
}

/** Reverse lookup in {@link ENV_MAPPINGS}: the variables that write `keyPath` or a key beneath it. */
function envVarsFor(keyPath: string): string[] {
  return Object.entries(ENV_MAPPINGS)
    .filter(([, { path }]) => path === keyPath || path.startsWith(`${keyPath}.`))
    .map(([envVar]) => envVar);
}
