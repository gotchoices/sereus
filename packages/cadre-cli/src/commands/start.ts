import { writeFileSync } from 'node:fs';
import { Command } from 'commander';
import debug from 'debug';
import {
  pinnedKeyTrustPolicy,
  requireEd25519PublicKeyB64,
  resolveNodeRoles,
  resolvePublicReach,
  samePublicReach,
  type CadreNode,
  type CadreRemoval,
  type ControlNetworkSeed,
  type NodeClaimRecord,
  type SeedDialTarget,
  type SeedTrustPolicy,
  type CadreInvitation,
  type OwnerGrantBundle,
  type PortReach,
  type PublicReach,
  describeThrown,
} from '@serfab/cadre-core';
import { fromString } from 'uint8arrays';
import { specifiedEnv } from '@serfab/config-check';
import { resolveConfig, type ResolvedConfig } from '../config/index.js';
import { commandEnv } from '../config/env.js';
import { claimRecordPath, partyOnRecord, type ClaimRecord } from './claim-record.js';
import { resolveClaimSecret } from './claim-secret.js';
import { afterClaimSeedSettles, buildClaimedNode, buildConfiguredNode, claimConfigFor, stopWhenRemoved, warnRemoved, type NodeProcessResources } from './start-node.js';
import { openNodeStorage } from './node-session.js';
import {
  loadServerOwnerKey,
  ownerKeyLabel,
  redeemStartupOwnerGrant,
  refuseFoundingBesideGrant,
  registerOwnerNode,
  wireServerOwnerKey,
  type ServerOwnerKey,
} from './start-owner.js';
import { readRemovalMarker } from './removal-marker.js';
import { loadExtensions } from '../extensions/load-extensions.js';
import {
  decodeInvitationFor,
  decodeOwnerGrantFor,
  redeemStartupInvitation,
  refuseInvitationConflicts,
  refuseOwnerGrantConflicts,
  startupInvitation,
  startupOwnerGrant,
  type StartupInvitation,
  type StartupOwnerGrant,
} from './start-invitation.js';
import { HealthServer, type HealthServerOptions, type InvitationStatus, type OwnerGrantRedemptionStatus } from '../server/health.js';
import { AdminServer } from '../server/admin-server.js';

const log = debug('cadre:cli:start');

/**
 * Decode `--seed` and check that it belongs to this node's party, throwing when either fails.
 *
 * `applySeed` never compares the two (see the NOTE in cadre-core's `SeedBootstrapService.applySeed`),
 * so a seed copied onto a machine whose config names another party would otherwise be applied
 * while the node went on serving the configured party. Both are configuration errors caught
 * before anything starts, so they stop start-up rather than leave the node running unseeded.
 */
export function decodeSeedFor(encoded: string, partyId: string): ControlNetworkSeed {
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder().decode(fromString(encoded, 'base64url')));
  } catch (err) {
    throw new Error(
      `--seed does not decode as a control network seed: ${describeThrown(err)}`,
      { cause: err }
    );
  }
  const seedPartyId = (decoded as Partial<ControlNetworkSeed> | null)?.partyId;
  if (typeof seedPartyId !== 'string') {
    throw new Error('--seed does not decode as a control network seed: it names no party');
  }
  if (seedPartyId !== partyId) {
    throw new Error(
      `--seed was minted for party ${seedPartyId}, but this node's config names party ${partyId} `
      + '(controlNetwork.partyId). Use a seed minted by this party\'s owner, or correct the config.'
    );
  }
  return decoded as ControlNetworkSeed;
}

/** Commander collector for the repeatable `--pin-owner-key` option. */
function collectPinKey(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/**
 * Union the operator's pinned owner keys from the repeatable
 * `--pin-owner-key` flag and the comma-separated `CADRE_OWNER_KEYS`
 * env var. Trims each entry, drops empties, and dedupes — so the same key via
 * both sources appears once and a whitespace-only env (`",, "`) yields `[]`.
 *
 * Does not validate key shape — see {@link validatePinnedOwnerKeys}, applied
 * separately so this function's trim/dedupe contract stays easy to unit-test
 * against plain placeholder strings.
 */
export function collectPinnedOwnerKeys(
  flagKeys: string[] | undefined,
  env: string | undefined,
): string[] {
  const fromEnv = (env ?? '').split(',');
  return [...new Set([...(flagKeys ?? []), ...fromEnv].map(k => k.trim()).filter(k => k.length > 0))];
}

/**
 * Reject a malformed pinned owner key at startup, naming the bad value, instead
 * of letting it sit in the trust anchor un-diagnosed: previously a typo'd
 * `--pin-owner-key` / `CADRE_OWNER_KEYS` entry never matched a real signer key,
 * so the node started fine and only failed much later — as an opaque "seed
 * signer not anchored" rejection — with nothing pointing at the typo.
 */
export function validatePinnedOwnerKeys(keys: string[]): string[] {
  return keys.map(key => requireEd25519PublicKeyB64(key, 'pinned owner key (--pin-owner-key / CADRE_OWNER_KEYS)'));
}

/**
 * Refuse every start-up option that cannot be combined with a claim, all named in one error.
 * A node waiting to be claimed takes its owner from the claim, and a claimed node took it from
 * the claim on record; each of these is another way in: `--owner` founds a cadre on this node,
 * `--seed`, an invitation (`--invitation`, `CADRE_INVITATION`) and an owner grant (`--owner-grant`,
 * `CADRE_OWNER_GRANT`) join one, and a pinned owner key (`--pin-owner-key`, `CADRE_OWNER_KEYS`)
 * trusts a signer the claim never named. The node refuses a pin beside a claim itself
 * (`CadreNodeConfig.claim`), but its message names the config field; this check runs first — for
 * an environment secret, before the config is loaded; for `claim.secretFile`, right after — and
 * names the options the operator actually passed. `subject` is what the message blames: the secret, or the record.
 */
export function refuseClaimConflicts(
  options: { owner?: boolean; seed?: string; invitation?: StartupInvitation; ownerGrant?: StartupOwnerGrant; pinOwnerKey?: string[] },
  ownerKeysEnv: string | undefined,
  subject: string = 'CADRE_CLAIM_SECRET',
): void {
  const conflicts = [
    options.owner ? '--owner' : undefined,
    options.seed ? '--seed' : undefined,
    options.invitation?.source,
    options.ownerGrant?.source,
    collectPinnedOwnerKeys(options.pinOwnerKey, undefined).length > 0 ? '--pin-owner-key' : undefined,
    collectPinnedOwnerKeys(undefined, ownerKeysEnv).length > 0 ? 'CADRE_OWNER_KEYS' : undefined,
  ].filter((name): name is string => name !== undefined);
  if (conflicts.length > 0) {
    throw new Error(`${subject} cannot be combined with ${conflicts.join(', ')}: a node that is claimed, or waiting to be, `
      + 'takes its owner from the claim. Remove the claim, or start without the conflicting options.');
  }
}

/**
 * The founding label for `--owner` (`ownerKeyLabel`), refusing the owner options that would
 * otherwise be ignored without a word: `--owner-label` without `--owner` (a grant never founds a
 * party; the key it seats carries the label its issuer chose), and `--owner-key-file` without
 * `--owner` or an owner grant.
 */
function ownerKeyLabelFor(options: { owner?: boolean; ownerLabel?: string; ownerKeyFile?: string }, ownerGrant: StartupOwnerGrant | undefined): string {
  if (!options.owner && options.ownerLabel !== undefined) {
    throw new Error('--owner-label applies only with --owner: it labels the key that founds a party, and an owner grant never founds one');
  }
  if (!options.owner && !ownerGrant && options.ownerKeyFile !== undefined) {
    throw new Error('--owner-key-file applies only with --owner or an owner grant (--owner-grant, CADRE_OWNER_GRANT)');
  }
  return ownerKeyLabel(options.ownerLabel);
}

/** Refuse a start-up credential on a node without an identity: the redemption, and an owner's own `CadrePeer` row, are signed with it. */
function requireNodeIdentity(config: ResolvedConfig, source: string): void {
  if (!config.privateKey) {
    throw new Error(`${source} requires a node identity (set identity.keyFile in the config, or pass --identity-file): the redemption is signed with it`);
  }
}

/**
 * Make this server an owner, after the node is up: with the owner grant when there is one (and
 * `--owner` beside it only on a party that has owners), else as `--owner` does; then publish the
 * node's own row when its key is wired. Returns the grant's outcome for `/status`.
 */
async function settleServerOwner(
  node: CadreNode,
  owner: ServerOwnerKey,
  grant: { startup: StartupOwnerGrant; bundle: OwnerGrantBundle } | undefined,
  options: { owner?: boolean; label: string },
): Promise<OwnerGrantRedemptionStatus | undefined> {
  if (!grant) {
    await wireServerOwnerKey(node, owner, options.label);
    await registerOwnerNode(node);
    return undefined;
  }
  if (options.owner) await refuseFoundingBesideGrant(node, grant.startup.source);
  const status = await redeemStartupOwnerGrant(node, owner, grant.bundle);
  if (status.ownerWired) await registerOwnerNode(node);
  return status;
}

/**
 * Write `$CADRE_STARTUP_TOKEN` to `path` (the `--startup-token-file`), if both are given.
 *
 * The file is an identity proof, not a readiness signal: an orchestrator
 * (cadre-host's `HostProcessOrchestrator`) reads it to confirm that a live PID is
 * the child it spawned rather than a recycled one. So it is written first, before
 * the health server binds its port and before `node.start()` — a child that bound
 * its ports but had not yet written the file would read as "not running" for its
 * whole start-up, and the orchestrator would launch a second copy that dies on
 * those same ports.
 */
function writeStartupToken(path: string | undefined): void {
  const token = commandEnv('CADRE_STARTUP_TOKEN') ?? '';
  if (!path || token.length === 0) return;
  writeFileSync(path, token, { encoding: 'utf8' });
  log('Wrote startup token to %s', path);
}

/** `--ws-port` convenience: append a WebSocket listen address to the config's listen addresses. */
function applyWsPortOption(config: ResolvedConfig, wsPort: string | undefined): void {
  if (!wsPort) return;
  const port = parseInt(wsPort, 10);
  if (isNaN(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid WebSocket port: ${wsPort}`);
  }
  const wsAddr = `/ip4/0.0.0.0/tcp/${port}/ws`;
  if (!config.network) config.network = {};
  if (!config.network.listenAddrs) config.network.listenAddrs = [];
  if (!config.network.listenAddrs.includes(wsAddr)) {
    config.network.listenAddrs.push(wsAddr);
    log('Added WebSocket listen address: %s', wsAddr);
  }
}

/** Say which party a node started from its claim record serves, and that the config's is ignored when it differs. */
function reportClaimOnRecord(claim: ClaimRecord, configuredPartyId: string): void {
  const placeholder = configuredPartyId === claim.partyId
    ? ''
    : ` (controlNetwork.partyId '${configuredPartyId}' is a placeholder and is ignored)`;
  console.log(`• Claimed by owner ${claim.ownerKey.slice(0, 8)} into party ${claim.partyId}${placeholder}`);
}

/** `reach` in one log line: where the machine says it is reachable, and on which ports. */
function describePublicReach({ hosts, ports }: PublicReach): string {
  const where = hosts.length > 0 ? hosts.join(', ') : 'no declared host';
  if (ports === undefined) return `${where}, every bound port at its own number`;
  const entries = Object.entries(ports).map(([bound, reach]) => describePort(bound, reach));
  return `${where}, ${entries.length > 0 ? entries.join(', ') : 'no port reachable'}`;
}

/**
 * One entry of the map: `10004`, or `10004 as 30004` when the outside number differs, then its
 * TLS fronts — `10004 (TLS at /dns4/node.example/tcp/443)`, `only TLS` when no host reaches it.
 */
function describePort(bound: string, reach: number | PortReach): string {
  const { port, tls = [] }: PortReach = typeof reach === 'number' ? { port: reach } : reach;
  const plain = port === undefined || port === Number(bound) ? bound : `${bound} as ${port}`;
  if (tls.length === 0) return plain;
  return `${plain} (${port === undefined ? 'only ' : ''}TLS at ${tls.join(' and ')})`;
}

/** The `cadre start` options the health server is built from. */
interface HealthServerFlags {
  healthServer?: boolean;
  healthPort: string;
  metricsPort: string;
}

/**
 * Start the health and metrics servers, unless `--no-health-server`, attached to `node` when there
 * is one, with `facts` behind `/status`. Prints the ports actually bound, so port 0 can be asked for.
 *
 * `/status` reports the node's class and the roles it RESOLVED to, so an operator reading it sees
 * what the node is doing and not only what the config overrode. Resolved here, from the same two
 * keys `CadreNode` resolves from, because the node keeps the result to itself; the config has
 * already been validated, so the resolution cannot reject anything.
 */
async function startHealthServer(
  flags: HealthServerFlags,
  nodeConfig: Pick<ResolvedConfig, 'nodeClass' | 'roles'>,
  node: CadreNode | undefined,
  facts: Pick<HealthServerOptions, 'claim' | 'invitation' | 'ownerGrant' | 'removal' | 'publicReach' | 'applyPublicReach' | 'extensions'>,
): Promise<HealthServer | null> {
  if (flags.healthServer === false) return null;
  const healthPort = parseInt(commandEnv('CADRE_HEALTH_PORT') ?? flags.healthPort, 10);
  const metricsPort = parseInt(commandEnv('CADRE_METRICS_PORT') ?? flags.metricsPort, 10);

  // POST /seed is registered only when CADRE_SEED_TOKEN is set; otherwise
  // the health port serves read-only liveness/readiness probes. Keep this
  // distinct from CADRE_STARTUP_TOKEN (PID-verify / admin-channel bearer).
  const seedToken = commandEnv('CADRE_SEED_TOKEN') ?? '';
  // PUT /public-reach is registered only when CADRE_STARTUP_TOKEN is set, and only answers a
  // request from this machine. cadre-host already generates the token per spawn, so a manager
  // needs nothing provisioned to tell its node which ports it opened.
  const startupToken = commandEnv('CADRE_STARTUP_TOKEN') ?? '';

  const healthServer = new HealthServer({
    healthPort,
    metricsPort,
    nodeClass: nodeConfig.nodeClass,
    roles: resolveNodeRoles(nodeConfig.nodeClass, nodeConfig.roles),
    seedToken,
    startupToken,
    ...facts,
  });
  if (node) healthServer.attach(node);
  await healthServer.start();
  console.log(`✓ Health server on port ${healthServer.healthBoundPort}, metrics on port ${healthServer.metricsBoundPort}`);
  if (seedToken.length > 0) {
    console.log('✓ Seed endpoint authenticated (POST /seed requires bearer token)');
  } else {
    log('Seed endpoint disabled (set CADRE_SEED_TOKEN to enable authenticated POST /seed)');
  }
  return healthServer;
}

/**
 * The start of a node an owner removed from its cadre (`removal-marker.ts`): no node is built,
 * the health server reports the removal, and the process waits for a signal. An exit would read
 * as a crash to a supervisor, which would only start the process again into this same state.
 */
async function serveRemoved(removal: CadreRemoval, nodeStateDir: string, healthServer: HealthServer | null): Promise<never> {
  warnRemoved(removal, nodeStateDir);
  const shutdown = async () => {
    await healthServer?.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return await new Promise<never>(() => {});
}

export const startCommand = new Command('start')
  .description('Start the cadre node with the specified configuration')
  .option('-c, --config <path>', 'Path to config file (YAML or JSON)', 'cadre.yaml')
  .option('-d, --debug', 'Enable debug logging')
  .option('--health-port <port>', 'Health check server port', '8080')
  .option('--metrics-port <port>', 'Prometheus metrics server port', '9090')
  .option('--no-health-server', 'Disable health check and metrics servers')
  // NOTE: the seed rides the command line, and Windows caps a command line near 32K characters.
  // Each seed peer is a few hundred bytes of JSON before base64. If cadres grow to dozens of
  // machines, add a --seed-file.
  .option('--seed <encoded>', 'Apply a base64url-encoded seed on startup — what `cadre enroll add` prints on the owner machine. Start-up fails if it does not decode or names a party other than the config\'s controlNetwork.partyId')
  .option('--invitation <encoded>', 'Redeem a cadre invitation on startup — what `cadre enroll invite` prints on the owner machine — at any member of the cadre it names, so this node can join while the owner is offline. CADRE_INVITATION is the same, kept out of the process list; pass one of the two. Needs a node identity (the redemption is signed with it); cannot be combined with --seed or --owner. Start-up fails if it does not decode or names another party')
  .option('--listen-for-seeds', 'Enable the seed protocol listener for receiving seeds')
  .option('--ws-port <port>', 'WebSocket listen port (convenience: appends /ip4/0.0.0.0/tcp/<port>/ws to listen addresses)')
  .option('--startup-token-file <path>', 'Write $CADRE_STARTUP_TOKEN to this file as the first step of start-up, before any port is bound. Used by external orchestrators to verify a live PID is the child they spawned (vs a recycled PID) — an identity check, not a readiness signal.')
  .option('--identity-file <path>', 'Load the node identity from a libp2p protobuf private key file — the one identity format, written by \'cadre enroll create\' and by cadre-host for each node it runs (identity.key). Takes precedence over the config file\'s identity.keyFile.')
  .option('--owner', 'This server holds an owner key for its cadre, in the owner key file (owner.keyFile, default <node state dir>/owner.key; created when missing), never its node identity. On a party with no owner the key founds it; on one that lists the key the node signs with it; on one whose owners do not include it start-up fails, naming the key to add. Not for a node donated to a requester: that one pins the requester\'s owner key with --pin-owner-key instead.')
  .option('--owner-grant <encoded>', 'Make this server an owner with an owner grant — what `cadre enroll owner-grant` prints, or an app\'s Add an owner key — for the key in the owner key file (created when missing, as --owner creates it). On a node that is not in the cadre yet it joins the cadre too, at any member the grant names. The node then runs as --owner does; a later start with the key already an owner spends nothing. CADRE_OWNER_GRANT is the same, kept out of the process list; pass one of the two. Needs a node identity; cannot be combined with --seed or --invitation, nor with --owner on a party with no owner here. Start-up fails if it does not decode or names another party')
  .option('--owner-key-file <path>', 'With --owner or --owner-grant: the owner key file. Takes precedence over the config file\'s owner.keyFile and CADRE_OWNER_KEY_FILE.')
  .option('--owner-label <text>', 'With --owner, founding a party: the founding owner key\'s label (default "server <hostname>"; at most 64 characters).')
  .option('--admin-port <port>', 'Bind the loopback admin channel (127.0.0.1) on this port. Requires CADRE_STARTUP_TOKEN in env.')
  .option('--pin-owner-key <b64url>', 'Pin a base64url owner key as a cold-start seed-trust anchor (repeatable; unions with CADRE_OWNER_KEYS). Required for a cold node to accept --seed / POST /seed.', collectPinKey, [])
  .action(async (options) => {
    if (options.debug) {
      debug.enable('cadre:*,sereus:*');
    }

    console.log('Starting cadre node...');
    log('Loading configuration from: %s', options.config);

    try {
      writeStartupToken(options.startupTokenFile);

      // Env or a file the config names, never a flag: a flag value shows in the process list.
      // Set-but-empty is unset, as for every other variable.
      const envClaimSecret = specifiedEnv(commandEnv('CADRE_CLAIM_SECRET'));
      const startup = startupInvitation(options.invitation, commandEnv('CADRE_INVITATION'));
      const startupGrant = startupOwnerGrant(options.ownerGrant, commandEnv('CADRE_OWNER_GRANT'));
      const conflictOptions = { owner: options.owner, seed: options.seed, invitation: startup, ownerGrant: startupGrant, pinOwnerKey: options.pinOwnerKey };
      if (envClaimSecret !== undefined) refuseClaimConflicts(conflictOptions, commandEnv('CADRE_OWNER_KEYS'));

      // A --identity-file flag overrides the config file's identity. Route it through the env
      // mapping (CADRE_KEY_FILE -> identity.keyFile) so the loader resolves it exactly as the
      // config-file path, and so applyEnvironmentOverrides' env-beats-file precedence carries it.
      // Overwriting a CADRE_KEY_FILE the ambient environment already set (the docker entrypoint
      // exports one) is intended: an explicit flag outranks the environment.
      if (options.identityFile) {
        process.env.CADRE_KEY_FILE = options.identityFile;
      }
      // The same route for --owner-key-file (CADRE_OWNER_KEY_FILE -> owner.keyFile).
      if (options.ownerKeyFile) {
        process.env.CADRE_OWNER_KEY_FILE = options.ownerKeyFile;
      }
      const ownerLabel = ownerKeyLabelFor(options, startupGrant);

      const config = await resolveConfig(options.config);
      applyWsPortOption(config, options.wsPort);

      // The claim secret: the environment's, or the one in the file the config names (`cadre init`
      // writes `claim.secretFile`). A file-held secret refuses the same options, checked now that
      // the config is loaded.
      const { secret: claimSecret, source: claimSource, warnings: claimWarnings } = resolveClaimSecret(envClaimSecret, config.claimSecretFile);
      for (const warning of claimWarnings) console.warn(`⚠ ${warning}`);
      if (claimSource !== undefined && envClaimSecret === undefined) refuseClaimConflicts(conflictOptions, commandEnv('CADRE_OWNER_KEYS'), claimSource);

      // The claim on record names the party this node serves and the owner it belongs to; the
      // config's party is then a placeholder. A malformed record throws here and stops the
      // start (`claim-record.ts` says why). The record refuses the same options the secret
      // does, whether or not the secret is still set.
      const { partyId, claim: claimOnRecord } = await partyOnRecord(config);
      if (claimOnRecord) {
        refuseClaimConflicts(conflictOptions, commandEnv('CADRE_OWNER_KEYS'), `The claim on record (${claimRecordPath(config.nodeStateDir)})`);
        reportClaimOnRecord(claimOnRecord, config.controlNetwork.partyId);
      }

      // The conflict checks come before any decode, so an operator who passed two credentials
      // is told that, not that one of the values failed to decode.
      if (startupGrant) refuseOwnerGrantConflicts(startupGrant, { seed: options.seed, invitation: startup });
      if (startup) refuseInvitationConflicts(startup, options);
      const seed = options.seed ? decodeSeedFor(options.seed, partyId) : undefined;
      let invitation: CadreInvitation | undefined;
      if (startup) {
        requireNodeIdentity(config, startup.source);
        invitation = decodeInvitationFor(startup, partyId);
      }
      let ownerGrant: { startup: StartupOwnerGrant; bundle: OwnerGrantBundle } | undefined;
      if (startupGrant) {
        requireNodeIdentity(config, startupGrant.source);
        ownerGrant = { startup: startupGrant, bundle: decodeOwnerGrantFor(startupGrant, partyId) };
      }
      // How the redemptions below stand, as `/status` reports them to a launcher following the join.
      let invitationStatus: InvitationStatus | undefined = invitation ? { state: 'pending' } : undefined;
      let ownerGrantStatus: OwnerGrantRedemptionStatus | undefined = ownerGrant ? { state: 'pending' } : undefined;

      // Operator-pinned owner keys anchor cold-start seed trust. Build the
      // policy BEFORE constructing CadreNode so every later service-construction
      // site (seed listener, temp-service for applySeed / POST /seed) captures
      // it as the node-wide default — it is read at construction time.
      const pinnedKeys = validatePinnedOwnerKeys(collectPinnedOwnerKeys(options.pinOwnerKey, commandEnv('CADRE_OWNER_KEYS')));
      const seedTrustPolicy: SeedTrustPolicy | undefined =
        pinnedKeys.length > 0 ? pinnedKeyTrustPolicy(pinnedKeys) : undefined;
      if (pinnedKeys.length > 0) {
        console.log(`✓ Pinned ${pinnedKeys.length} owner key(s) for cold-start seed trust`);
      }

      // The claim on record as `/status` reports it: read above, or written by the node's claim
      // policy when a claim is accepted in this process.
      // NOTE: the record is written before the anchor, so if the anchor persist then fails the
      // policy refuses `claim-not-persisted` and no restart follows, while `/status` already
      // reads `claimed` by that owner under the placeholder party; the claimant's retry, or the
      // next process start from the record, repairs it. If that window is ever seen, exit
      // non-zero on a refusal after a record so the supervisor restarts from the record.
      let claimRecord = claimOnRecord;
      const claimConfig = claimConfigFor(claimSecret, config.nodeStateDir, (record) => { claimRecord = record; });

      // The removal on record for this node's party, or the one the node reports in this process.
      // A node an owner removed is not started again (`removal-marker.ts` says why).
      let removal = readRemovalMarker(config.nodeStateDir, partyId);

      // Where this machine is reachable from outside, as this command holds it: what the config
      // resolves to now, then whatever the last accepted `PUT /public-reach` replaced it with.
      // Held here and not read off the node because `restartIntoClaimedParty` replaces the node
      // object, and a value living only there would be lost at exactly the moment a hosted node
      // joins its cadre — and `/status` would flicker back to the config's in the meantime.
      let reachInForce = resolvePublicReach(config.network);
      const statusFacts = {
        claim: () => ({ secretConfigured: claimSecret !== undefined, claimedBy: claimRecord?.ownerKey }),
        invitation: () => invitationStatus,
        ownerGrant: () => ownerGrantStatus,
        removal: () => removal,
        publicReach: () => reachInForce,
      };
      if (removal) {
        const healthServer = await startHealthServer(options, config, undefined, statusFacts);
        return await serveRemoved(removal, config.nodeStateDir, healthServer);
      }
      const noteRemoval = (reported: CadreRemoval): void => { removal = reported; };

      // Loaded (or created) before the node is built, so a key file that cannot be read stops
      // the start before any port is bound. An owner grant's node identity was required above.
      let serverOwnerKey: ServerOwnerKey | undefined;
      if (options.owner && !config.privateKey) {
        // The node's own CadrePeer row, which names it in every seed it mints, is signed with
        // the node identity; a node on an ephemeral one publishes none.
        throw new Error('--owner requires a node identity (set identity.keyFile in the config, or pass --identity-file)');
      }
      if (options.owner || ownerGrant) {
        serverOwnerKey = await loadServerOwnerKey(config.ownerKeyFile, partyId);
      }

      // The configured extension packages, imported here for the same reason as the owner key
      // above: a package the operator asked for that this node cannot run is a configuration
      // error, and must stop the start before a store is opened or a port is bound. The modules
      // are imported ONCE and reused by the restart into a claimed party below.
      const extensions = await loadExtensions(config);
      for (const { module, exports } of extensions) {
        console.log(`✓ Loaded extension package ${module} for extension ${exports.definition.id}`);
      }

      // The raw stores of every node this process runs; closed after each node stops.
      const storage = openNodeStorage(config.storage);
      const resources: NodeProcessResources = { storage, extensions };
      // The current node. Reassigned once, by the restart into the claimed party below; the
      // servers and the shutdown handler go through this variable so they follow it.
      let node = claimOnRecord
        ? await buildClaimedNode(config, resources, claimOnRecord, claimConfig)
        : await buildConfiguredNode(config, resources, pinnedKeys, seedTrustPolicy, claimConfig);
      // NOTE: a removal noticed before the steps after `node.start()` below finish stops the node
      // under them, and one that throws exits 1; the marker is already written, so the respawn
      // starts removed. If that exit is ever seen, skip those steps once `removal` is set.
      stopWhenRemoved(node, config.nodeStateDir, noteRemoval);

      /**
       * Put a reach a manager sent in force: validated and applied by the node that holds the
       * machine's addresses, then kept here, which is what carries it across the claim restart
       * (`restartIntoClaimedParty` re-applies `reachInForce` to the node it builds). A request
       * that lands while the old node is stopping applies to that node and is lost with it,
       * but the kept value is not, so the node built a moment later still advertises it.
       *
       * One line per accepted CHANGE, not per request: a manager re-sending a reach the node
       * already holds must not fill the log.
       */
      const applyPublicReach = (reach: PublicReach): PublicReach => {
        const applied = node.setPublicReach(reach);
        const changed = !samePublicReach(applied, reachInForce);
        reachInForce = applied;
        if (changed) console.log(`• Public reach set: ${describePublicReach(applied)}`);
        return applied;
      };

      // `extensions` reads the node through the variable above, so it follows the claim restart;
      // the removed start has no node and passes no supplier, which answers an empty list.
      const healthServer = await startHealthServer(options, config, node, {
        ...statusFacts,
        applyPublicReach,
        extensions: () => node.extensionStatus(),
      });

      // The admin channel is created after owner init below; declared here
      // so graceful shutdown can close it.
      let adminServer: AdminServer | null = null;

      // Handle graceful shutdown
      const shutdown = async () => {
        console.log('\nShutting down...');
        if (adminServer) {
          await adminServer.stop();
        }
        if (healthServer) {
          await healthServer.stop();
        }
        await node.stop();
        await storage.close();
        console.log('Cadre node stopped.');
        process.exit(0);
      };

      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);

      /**
       * Replace the node with one built for the claimed party — the path the next start takes
       * from the record, taken now so the owner's cadre gets its node without a process restart.
       * The servers stay up and are re-pointed; the listen addresses are rebound. A restart that
       * fails (a store that will not open, a port that will not rebind) exits non-zero rather
       * than leaving a process with no node in it: the embedder's supervisor respawns it, and
       * that start takes the claimed path from the record. `dialTargets` (the claim seed's
       * preferred peers) go into the claimed party's store, so the new node can dial its owner.
       */
      const restartIntoClaimedParty = async (accepted: NodeClaimRecord, dialTargets: SeedDialTarget[]): Promise<void> => {
        console.log(`• Restarting into party ${accepted.partyId}`);
        await node.stop();
        await storage.close();
        node = await buildClaimedNode(config, resources, accepted, claimConfig, dialTargets);
        // The public reach belongs to the MACHINE, not to the node object: carry whatever is in
        // force onto the node built here, which otherwise starts from what the config file said
        // and would withdraw a mapping a manager has already told this process about.
        node.setPublicReach(reachInForce);
        stopWhenRemoved(node, config.nodeStateDir, noteRemoval);
        healthServer?.attach(node);
        adminServer?.attach(node);
        await node.start();
        console.log(`✓ Restarted into party ${accepted.partyId} as a node claimed by owner ${accepted.ownerKey.slice(0, 8)}`);
      };
      if (claimSecret !== undefined && !claimOnRecord) {
        const unclaimedNode = node;
        unclaimedNode.on('claim:accepted', (accepted) => {
          afterClaimSeedSettles(unclaimedNode, accepted.partyId, (dialTargets) => {
            restartIntoClaimedParty(accepted, dialTargets).catch((err: unknown) => {
              console.error('✗ Failed to restart into the claimed party; exiting so the supervisor restarts from the claim record:',
                err instanceof Error ? err.message : err);
              log('Restart error details: %o', err);
              process.exit(1);
            });
          });
        });
      }

      // Start the node
      await node.start();

      if (claimSecret !== undefined) {
        console.log(node.isAwaitingClaim() ? '✓ Awaiting claim (run `cadre code` for the code the owner\'s phone scans)' : `• Already claimed; ${claimSource} is ignored`);
      }

      // Join by invitation, right after the node is up: the redemption dials the members the
      // bundle names and the node then syncs the control database over the connection it holds.
      if (invitation) invitationStatus = await redeemStartupInvitation(node, invitation);

      // Owner init: make the server's owner key an owner with the grant, or wire it as it stands,
      // founding the party when it has no owner, so this node can mint invites and authorize peers.
      if (serverOwnerKey) {
        ownerGrantStatus = await settleServerOwner(node, serverOwnerKey, ownerGrant, { owner: options.owner, label: ownerLabel });
      }

      // Bind the loopback admin channel if requested. The startup token doubles
      // as the bearer secret, so refuse to expose the surface without it.
      const adminPortRaw = commandEnv('CADRE_ADMIN_PORT') ?? options.adminPort;
      if (adminPortRaw) {
        const adminPort = parseInt(adminPortRaw, 10);
        if (isNaN(adminPort) || adminPort < 0 || adminPort > 65535) {
          throw new Error(`Invalid admin port: ${adminPortRaw}`);
        }
        const token = commandEnv('CADRE_STARTUP_TOKEN') ?? '';
        if (token.length === 0) {
          throw new Error('--admin-port requires CADRE_STARTUP_TOKEN in env (used as the admin bearer token)');
        }
        adminServer = new AdminServer({ port: adminPort, token });
        adminServer.attach(node);
        await adminServer.start();
        console.log(`✓ Admin channel on 127.0.0.1:${adminServer.port}`);
      }

      // Enable seed listener if requested
      if (options.listenForSeeds) {
        await node.enableSeedListener();
        console.log('✓ Seed protocol listener enabled');
      }

      // Apply seed if provided
      if (seed) {
        try {
          log('Applying seed for party: %s', seed.partyId);
          // Pass the pinned policy as the per-call override too: self-documenting,
          // and covers the cold path where neither --owner nor
          // --listen-for-seeds initialized a service (temp-service reads the
          // configured default, but the explicit override is unambiguous).
          const result = await node.applySeed(seed, seedTrustPolicy ? { trustPolicy: seedTrustPolicy } : undefined);
          if (result.success) {
            console.log(`✓ Seed applied: ${result.peersAdded} peers added`);
          } else {
            console.error(`✗ Failed to apply seed: ${result.error}`);
          }
        } catch (err) {
          console.error('✗ Failed to apply seed:', err instanceof Error ? err.message : err);
        }
      }

      console.log('Cadre node running. Press Ctrl+C to stop.');

      // Keep the process alive
      await new Promise(() => {});

    } catch (error) {
      console.error('Failed to start cadre node:', error instanceof Error ? error.message : error);
      log('Error details: %o', error);
      process.exit(1);
    }
  });
