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

import type { ApnsCredentials, BlobHoldPolicy, FcmCredentials, LatencyHint, NodeClass, OverlayTier, PushCredentials, ReactivityRole } from '@serfab/cadre-core';
import {
  type Checker,
  arrayOf,
  booleanValue,
  describeValue,
  finiteNumber,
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
import { describeThrown, listenAddrsOverlap } from '@serfab/cadre-core';
import type { CliConfig, StrandFilterConfig } from './types.js';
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

/**
 * A whole number in 1..65535 — what both ends of `network.strandPortRange`, and
 * `network.strandWsPort`, must be.
 *
 * The cross-field rules for `strandWsPort` — the WebSocket entry it needs, the ports it must not
 * collide with — are cadre-core's own (`resolveStrandWsPort`) and are not restated here: they
 * also read `network.transports`, which no config file can write, so the refusal would differ
 * from the one node start gives.
 */
const portNumber = numberWhere(
  (n) => Number.isSafeInteger(n) && n >= 1 && n <= 65535,
  'a whole port number in 1..65535',
);

const strandPortRange = objectOf<NonNullable<Block<'network'>['strandPortRange']>>(
  { start: portNumber, end: portNumber },
  // Both ends, because half a range names no block: a `start` with no `end` cannot say where the
  // operator meant it to stop, and silently guessing would hand out ports they never allowed.
  { required: ['start', 'end'] },
);

const network = refine(
  objectOf<Block<'network'>>({
    listenAddrs: arrayOf(stringValue),
    announceAddrs: arrayOf(stringValue),
    appendAnnounceAddrs: arrayOf(stringValue),
    publicHosts: arrayOf(stringValue),
    strandPortRange,
    strandWsPort: portNumber,
    relayAddrs: arrayOf(stringValue),
    webrtc: booleanValue,
    stunUrls: stringValue,
    enableRelay: booleanValue,
    // 0 is meaningful: refuse every unauthorized reservation.
    unauthorizedRelayReservationCap: nonNegativeInteger,
    cohortQueryTimeoutMs: finiteNumber,
    linkRoundTripMs: finiteNumber,
  }),
  networkCrossFields,
);

/**
 * The network block's cross-field rules, both reported in one pass so an operator who got two
 * things wrong hears about both.
 */
function networkCrossFields(
  value: Block<'network'>,
  keyPath: string,
  ctx: ValidationContext,
): Block<'network'> | undefined {
  const before = ctx.problems.length;
  refuseHandWrittenWebrtc(value, keyPath, ctx);
  checkStrandPortRange(value, keyPath, ctx);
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

/**
 * The strand port range must run upwards, and must not contain a port `listenAddrs` names: the
 * control node binds those first, so a strand node handed one could not bind. cadre-core refuses
 * both at node start (`resolveStrandPortRange`); checking here puts them in the same report as
 * the rest of the file's problems, naming the key and the variable that wrote it.
 *
 * The overlap refusal is cadre-core's own (`listenAddrsOverlap`), so its wording and its
 * definition of "a port this machine binds" — a relay's port inside a `/p2p-circuit` entry is
 * not one — cannot drift from what node start refuses. Only the inverted-range message is
 * worded here, because it names the two sub-keys the environment writes separately.
 */
function checkStrandPortRange(value: Block<'network'>, keyPath: string, ctx: ValidationContext): void {
  const range = value.strandPortRange;
  if (!range) return;
  const field = `${keyPath}.strandPortRange`;
  if (range.end < range.start) {
    ctx.fail(field, `${field}.end (${range.end}) must be at or above ${field}.start (${range.start})`);
    return;
  }
  const overlap = listenAddrsOverlap(range, value.listenAddrs, keyPath);
  if (overlap) ctx.fail(field, overlap);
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
