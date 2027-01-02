#!/usr/bin/env node

/**
 * CLI entrypoint for cadre-host — the self-hosted cadre node manager.
 *
 * Most subcommands (`join`, `node`, `nat`, `status`) are thin HTTP clients
 * against the running cadre-host management API on loopback — they don't spin up
 * an inline service, so cadre-host must be running. Where that API is listening
 * is `api-target.ts`'s job, not a constant here.
 *
 * The exceptions operate on disk directly and need no running service:
 * `install`, `uninstall`, `start`, and the `push` group. (`ui` only prints and
 * opens an address, so it needs no running service either.)
 *
 * Every command here needs a matching `### ` heading in the package README's
 * `## CLI reference`; `__tests__/cli-reference.test.ts` enforces that.
 *
 * NOTE: this file is ~1200 lines; `nat-output.ts` shows the split to make —
 * when a command group's code grows, move it to its own module under `bin/`.
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

import { Command, InvalidArgumentError } from 'commander';

import { Installer } from '../installer/index.js';
import { packageVersion } from '../package-version.js';
import { clearRuntimeRecord, writeRuntimeRecord } from '../runtime-record.js';
import { defaultExtensions, hostNetworkSettings, readHostConfig, updateHostConfig } from '../installer/config.js';
import {
  configPath as resolveConfigPath,
  defaultHostJs,
  defaultServiceDir,
  ensurePrivateDataDir,
} from '../installer/paths.js';
import { detectPlatform } from '../installer/platform.js';
import { createServiceHost } from '../installer/service-host/index.js';
import { UpdateService, type UpdateInstallInfo, type UpdateStatus } from '../update/index.js';
import { HostProcessOrchestrator } from '../orchestrator/index.js';
import {
  HostedNodeService,
  HostedNodeStore,
  HostedNodeSupervisor,
  HOSTED_NODE_REAP_SWEEP_MS,
  HOSTED_NODE_SPAWNING_TTL_MS,
} from '../hosted/index.js';
import { effectiveNetworkMode, NatService, NatStore, noPublicReach, publicInterfaceAddress } from '../nat/index.js';
import type { ManualForwardPatch } from '../nat/types.js';
import { createSecretsStore } from '../nat/secrets/index.js';
import {
  resolvePushCredentials,
  setFcmSecret,
  setApnsSecret,
  clearPushSecret,
  pushStatus,
} from '../push/index.js';
import { createLocalUiServer, HostSettingsStore, SERVICE_MARKER_HEADER } from '../server/index.js';
import { openBrowser } from '../installer/browser.js';
import {
  describeSource,
  foreignReplyMessage,
  liveHostTarget,
  liveRecord,
  parsePortOption,
  resolveApiTarget,
  resolveDataDir,
  withApiTargetOptions,
  type ApiTarget,
  type ApiTargetOptions,
} from './api-target.js';
import { printForwardResult, printNatStatus, type NatStatusLike } from './nat-output.js';
import { hostStatusLines, probeHost, serviceStatusLines } from './status-output.js';
import { isHeadless, uiAccessLines } from './ui-access.js';
import {
  printClaimPayload,
  printClaimed,
  printInvitationOutcome,
  printNodeList,
  type ClaimDetailsLike,
  type HostedNodeLike,
} from './join-output.js';

const program = new Command();

program
  .name('cadre-host')
  .description('Sereus cadre node manager for self-hosted basement-PC deployments')
  .version(packageVersion);

// ============================================================================
// install — run the first-run wizard + register the system service
// ============================================================================

program
  .command('install')
  .description('Install cadre-host as a system service and run first-run setup')
  .option('--non-interactive', 'Use defaults / CLI flags only; never prompt')
  .option('--data-dir <path>', 'Override the data directory')
  .option('--ui-port <port>', 'Override the management UI port', parseIntArg)
  .option('--no-upnp', 'Disable UPnP/NAT-PMP probing on first run')
  .option('--auto-update', 'Install new cadre-host releases automatically as they come out (default off: update with `cadre-host update` or the UI)')
  .option('--no-browser', 'Do not open a browser after install')
  .option('--system', 'System-wide install (not yet supported in v1)')
  .option('--node-path <path>', 'Override the node binary embedded in the service unit')
  .option('--no-service', 'Write the data dir only; register no OS service (run the host with `cadre-host start`)')
  .action(async (opts: {
    nonInteractive?: boolean;
    dataDir?: string;
    uiPort?: number;
    upnp?: boolean;
    autoUpdate?: boolean;
    browser?: boolean;
    system?: boolean;
    nodePath?: string;
    service?: boolean;
  }) => {
    const installer = new Installer();
    try {
      const result = await installer.install({
        nonInteractive: Boolean(opts.nonInteractive),
        ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
        ...(typeof opts.uiPort === 'number' ? { uiPort: opts.uiPort } : {}),
        noUpnp: opts.upnp === false,
        ...(opts.autoUpdate ? { autoUpdate: true } : {}),
        // Headless, a browser would open nowhere the admin can see; the `ssh -L` lines below say how instead.
        openBrowser: opts.browser !== false && !isHeadless(),
        system: Boolean(opts.system),
        ...(opts.nodePath ? { nodePath: opts.nodePath } : {}),
        noService: opts.service === false,
      });
      console.log(`cadre-host installed.`);
      console.log(`  Data dir:     ${result.dataDir}`);
      console.log(`  UI:           ${result.uiUrl}`);
      if (result.serviceName) {
        console.log(`  Service:      ${result.serviceName}`);
      } else {
        console.log('  Service:      not registered (--no-service)');
        console.log(`  Run the host: cadre-host start --data-dir "${result.dataDir}"`);
      }
      // A re-install keeps the `network` setting an earlier one recorded in nat.json.
      const publicIp = publicInterfaceAddress();
      const mode = effectiveNetworkMode(new NatStore(result.dataDir).load().network, publicIp);
      console.log(mode === 'public'
        ? `  Network:      public IP${publicIp ? ` ${publicIp}` : ''}: nodes are reached directly. Allow their ports through your firewall (the UI lists them).`
        : '  Network:      behind a router: nodes need UPnP or a port forward (the UI shows which).');
      console.log('');
      for (const line of uiAccessLines(Number(new URL(result.uiUrl).port), isHeadless())) console.log(line);
      console.log('Everything else (a public name, joining a cadre, ports) is in the UI.');
      process.exit(0);
    } catch (err) {
      console.error(`install failed: ${(err as Error).message}`);
      process.exit(1);
    }
  });

// ============================================================================
// uninstall — stop + deregister the system service
// ============================================================================

program
  .command('uninstall')
  .description('Stop and uninstall the cadre-host service')
  .option('--yes', 'Skip the confirmation prompt (for scripts)')
  .option('--remove-data', 'Also remove the data directory (default: preserve)')
  .option('--data-dir <path>', 'Override the data directory to clean up')
  .action(async (opts: { yes?: boolean; removeData?: boolean; dataDir?: string }) => {
    const installer = new Installer();
    try {
      // --remove-data is destructive and irreversible (node identities, hosted-node
      // records and NAT state are wiped). Require explicit --yes when stdin isn't a TTY, and prompt
      // confirmation when it is.
      if (opts.removeData && !opts.yes) {
        if (!process.stdin.isTTY) {
          console.error('uninstall: --remove-data requires --yes when stdin is not a TTY.');
          process.exit(1);
          return;
        }
        const dataDir = opts.dataDir ?? '(default data directory)';
        const confirmed = await confirmDestructive(
          `This will permanently delete ${dataDir} (node identities, hosted-node records, NAT state). Continue? [y/N] `,
        );
        if (!confirmed) {
          console.error('uninstall aborted.');
          process.exit(1);
          return;
        }
      }
      await installer.uninstall({
        yes: Boolean(opts.yes),
        removeData: Boolean(opts.removeData),
        ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
      });
      console.log('cadre-host uninstalled.');
      process.exit(0);
    } catch (err) {
      console.error(`uninstall failed: ${(err as Error).message}`);
      process.exit(1);
    }
  });

// ============================================================================
// status — the OS service, the running host, and the nodes it runs
// ============================================================================
//
// The service lines answer only "did install register a unit": all three
// `ServiceHost.status` implementations ask the service manager and read nothing
// from the data directory, so after `install --no-service` they say "no" while
// the host is up. The host line is what answers "is cadre-host running", and it
// never exits — see `status-output.ts`.

withApiTargetOptions(
  program
    .command('status')
    .description('Show running status of cadre-host and the cadre nodes it manages'),
)
  .action(async (opts: ApiTargetOptions) => {
    const installer = new Installer();
    try {
      const service = await installer.status();
      const target = resolveApiTarget(opts);
      const probe = await probeHost(target);
      for (const line of serviceStatusLines(service)) console.log(line);
      for (const line of hostStatusLines(target, probe, liveRecord(target.dataDir))) console.log(line);
      // NOTE: returns rather than `process.exit(0)` like its neighbours, and must
      // keep doing so. On Node 24.2.0 for Windows, a `process.exit()` that follows
      // more than a couple of `fetch` calls to one origin races the HTTP client's
      // socket teardown and aborts with
      // `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` in libuv's Windows
      // async handling, exit 0xC0000409 — after the output is printed, so the
      // command looks right and fails anyway. `status` is the one command here that
      // makes two requests.
      // Reproduction, no cadre-host involved: three sequential fetches to one
      // loopback server followed by `process.exit(0)` (letting the loop drain
      // instead exits promptly — the idle sockets do not hold it open).
    } catch (err) {
      console.error(`status failed: ${(err as Error).message}`);
      process.exit(1);
    }
  });

// ============================================================================
// start — load config, bind management API listener, wait
// ============================================================================

program
  .command('start')
  .description('Start cadre-host in the foreground')
  .option('--data-dir <path>', 'Override the data directory (env: CADRE_HOST_DATA_DIR)')
  .option('--no-tui', 'Reserved — currently a no-op (no TUI implemented yet)')
  .action(async (opts: { dataDir?: string; tui?: boolean }) => {
    try {
      void opts.tui;
      const platform = detectPlatform();
      const cfgPath = resolveConfigPath(resolveDataDir(opts.dataDir));
      if (!existsSync(cfgPath)) {
        console.error(
          `cadre-host start: ${cfgPath} not found. ` +
          `Run \`cadre-host install\` first (or pass --data-dir to an existing install).`,
        );
        process.exit(1);
        return;
      }
      const cfg = readHostConfig(cfgPath);
      // Before any store is built, so nothing is written into a folder other accounts can read.
      ensurePrivateDataDir(cfg.dataDir);
      console.log(`cadre-host starting (dataDir=${cfg.dataDir}, uiPort=${cfg.uiPort})`);

      // Update flow: notify-by-default; auto-apply opt-in via host.config.json.
      // The local-UI ticket (6.5) wires the handlers into HTTP routes; here we
      // just construct the service so the in-process timer + state file are
      // populated.
      const serviceHost = createServiceHost(platform);
      const updateService = new UpdateService({
        dataDir: cfg.dataDir,
        currentVersion: packageVersion,
        hostJs: defaultHostJs(),
        settings: cfg.updates,
        ...(cfg.updates.manifestUrl ? { manifestUrl: cfg.updates.manifestUrl } : {}),
        restart: async () => {
          try {
            await serviceHost.restart({
              nodePath: process.execPath,
              hostJs: defaultHostJs(),
              dataDir: cfg.dataDir,
              serviceDir: defaultServiceDir(),
            });
            return undefined;
          } catch (err) {
            return (err as Error).message;
          }
        },
      });
      // Persist settings changes back to host.config.json on PUT /update/settings.
      updateService.onSettingsChanged((next) => {
        try {
          updateHostConfig(cfgPath, { updates: next });
        } catch (err) {
          console.error(`failed to persist updated settings to ${cfgPath}: ${(err as Error).message}`);
        }
      });
      // Don't block startup on the network round-trip — call and forget.
      void updateService.check();
      updateService.start();

      // Wire the long-lived HTTP management server. cadre-host spawns cadre
      // nodes for cadres that live on people's phones (the hosted-node service
      // below); it holds no owner key and never founds a cadre. The manager
      // never joins the control network (docs/hosting/cadre-host.md § Control-plane
      // separation).
      // Push (FCM/APNs) credentials are resolved fresh on every node spawn so a
      // restart re-reads the secret store (rotated keys) and nothing raw is
      // persisted in state.json. The non-secret bits (bundle id / sandbox toggle,
      // cooldown/debounce) are re-read from host.config.json each call too.
      const pushSecrets = await createSecretsStore(cfg.dataDir);
      // Each node is spawned knowing where it is reachable from outside. Read through a
      // late-bound reference: NatService takes the orchestrator as its node source, so it is
      // built after.
      const addresses: { source?: NatService } = {};
      const orchestrator = new HostProcessOrchestrator({
        rootDir: join(cfg.dataDir, 'orchestrator'),
        pushResolver: () => resolvePushCredentials(pushSecrets, readHostConfig(cfgPath).push),
        publicReach: (id, ports, strandWsPort) =>
          addresses.source?.publicReachFor(id, ports, strandWsPort) ?? noPublicReach(),
        // The host-wide extension packages, re-read per spawn like the push settings above, so
        // an edit of host.config.json (by hand or through PUT /api/settings) applies at each
        // node's next spawn with no cadre-host restart. A node whose record names its own list
        // uses that instead; the orchestrator is only asked when it does not. No list at all
        // means the defaults (the notifier).
        extensionsResolver: () => readHostConfig(cfgPath).extensions ?? defaultExtensions(),
        // The machine's own network settings — its connection counts — re-read per spawn for the
        // same reason, and written into the child's config rather than its environment.
        // NOTE: each resolver here parses host.config.json on its own, so one spawn reads the
        // file up to three times. Independent reads are what keeps one resolver's failure from
        // costing the others; if a fourth joins them, or spawns ever become frequent, read the
        // file once per spawn and hand the same parse to each.
        hostNetworkResolver: () => hostNetworkSettings(readHostConfig(cfgPath)),
      });
      await orchestrator.init();

      // NAT layer: every node the host runs gets its two libp2p ports and the one shared
      // strand port it publishes its strands on mapped on the router (or the user's
      // manual forward recorded for them). Started
      // before anything is spawned so the first spawns see a discovered gateway. `start()` awaits
      // only gateway discovery and IP detection (both bounded); the mappings
      // for re-attached nodes land in the background. Best-effort: a failure
      // here leaves the management API up.
      //
      // Each node's report of itself comes from the hosted-node service, which takes this
      // service as its address source — so each reaches the other late-bound, and the
      // hosted-node service is built before `start()` subscribes to its changes.
      // The one restart left — a child too old to be told its reach — goes through the
      // supervisor, which is built after this service for the same late-bound reason.
      const reports: { source?: HostedNodeService } = {};
      const supervisor: { source?: HostedNodeSupervisor } = {};
      const natService = new NatService({
        rootDir: cfg.dataDir,
        nodeSource: orchestrator,
        nodeReports: {
          get: (nodeId) => reports.source?.nodeReportOf(nodeId),
          subscribe: (listener) => reports.source?.onChange(() => listener()) ?? (() => {}),
          reread: (nodeId) => { reports.source?.rereadStatus(nodeId); },
        },
        restartNode: (nodeId) => supervisor.source?.restart(nodeId) ?? Promise.resolve(false),
      });
      addresses.source = natService;

      // Hosted nodes — "Join a cadre": a child started waiting to be claimed, the
      // QR code the owner's phone scans, and the record of whose cadre it joined.
      // Drives `/api/hosted-nodes` (mounted by createLocalUiServer below).
      const hostedNodeStore = new HostedNodeStore(cfg.dataDir);
      const hostedNodes = new HostedNodeService({
        orchestrator,
        store: hostedNodeStore,
        addresses: natService,
        // Re-read per claim code so a Settings edit (or a hand edit) applies to the next code shown.
        claimAddressSettings: () => readHostConfig(cfgPath).claimAddresses,
      });
      reports.source = hostedNodes;

      try {
        await natService.start();
      } catch (err) {
        console.error(`NAT start failed: ${(err as Error).message}`);
      }

      // Respawn supervision — nothing else brings a hosted node back. A crash,
      // an OOM kill, or a reboot otherwise leaves the record reading `joined`
      // with no process behind it, costing its cadre a node. Sweeps at startup,
      // on every child exit, and on its own timer.
      const hostedNodeSupervisor = new HostedNodeSupervisor({
        service: hostedNodes,
        store: hostedNodeStore,
        orchestrator,
      });
      supervisor.source = hostedNodeSupervisor;
      hostedNodeSupervisor.start();
      // Follows each node's /status: the claim, and whether it holds a connection.
      hostedNodes.startWatching();

      // Reap records stuck in `spawning`: a host that died between writing the
      // row and finishing the spawn leaves it stuck forever (nothing else ever
      // revisits it). Sweep once at startup (for records recovered from disk by
      // orchestrator.init()), then periodically.
      const reapStale = (): void => {
        void hostedNodes
          .reapStuckSpawning(HOSTED_NODE_SPAWNING_TTL_MS)
          .catch((err) => console.error(`hosted node reap failed: ${(err as Error).message}`));
      };
      reapStale();
      const reapTimer = setInterval(reapStale, HOSTED_NODE_REAP_SWEEP_MS);
      reapTimer.unref();

      const settingsStore = new HostSettingsStore({ dataDir: cfg.dataDir });
      const server = createLocalUiServer({
        uiPort: cfg.uiPort,
        dataDir: cfg.dataDir,
        orchestrator,
        nat: natService,
        update: updateService,
        hostedNodes,
        settingsStore,
      });
      const { url, port } = await server.start();
      if (port !== cfg.uiPort) {
        console.log(`(configured port ${cfg.uiPort} was in use — bound on ${port} instead)`);
      }
      // Written only now: before the bind there is no port to publish, and the one
      // that was bound may not be `cfg.uiPort`. This is what lets `join`, `node`,
      // `nat`, `status` and `ui` find the host (`bin/api-target.ts`).
      //
      // A failure here is reported and survived, never fatal: the listener is
      // already up, and the record is only a hint the commands fall back from. The
      // case that made this a `try` is a user running `start` beside the Windows
      // service, where the record belongs to LocalSystem and cannot be replaced —
      // refusing to serve over an unwritable hint file would be the worse answer.
      try {
        writeRuntimeRecord(cfg.dataDir, {
          port,
          host: new URL(url).hostname,
          pid: process.pid,
          version: packageVersion,
          startedAt: new Date().toISOString(),
        });
      } catch (err) {
        console.error(
          `failed to record the bound port in ${cfg.dataDir}: ${(err as Error).message}\n` +
          `cadre-host is running; commands that do not pass --port will look for it on ${cfg.uiPort}.`,
        );
      }
      console.log(`cadre-host local UI: ${url}`);

      await waitForTermination();
      clearInterval(reapTimer);
      hostedNodes.stopWatching();
      hostedNodeSupervisor.stop();
      try { await server.stop(); } catch { /* ignore */ }
      // After the listener is closed, so nothing reads a record naming a port that
      // no longer answers. A host killed without this leaves the file behind; the
      // readers' liveness check is what catches that.
      try { clearRuntimeRecord(cfg.dataDir, process.pid); } catch (err) {
        console.error(`failed to remove the runtime record: ${(err as Error).message}`);
      }
      try { await natService.stop(); } catch { /* ignore */ }
      updateService.stop();
      console.log('cadre-host stopped.');
      process.exit(0);
    } catch (err) {
      console.error(`start failed: ${(err as Error).message}`);
      process.exit(1);
    }
  });

// ============================================================================
// ui — print the local-UI URL and open it in a browser
// ============================================================================

withApiTargetOptions(
  program
    .command('ui')
    .description('Print the local-UI URL and open it in the default browser')
    .option('--no-browser', 'Print the URL but do not open a browser'),
)
  .action((opts: ApiTargetOptions & { browser?: boolean }) => {
    try {
      const target = resolveApiTarget(opts);
      // `default` is precisely "nothing on this machine said where the UI is" — no
      // live record and no readable config. Opening a browser at 8765 on a machine
      // that was never installed would be a guess dressed up as an answer.
      if (target.source === 'default') {
        console.error(`cadre-host ui: ${resolveConfigPath(target.dataDir)} not found. Run \`cadre-host install\` first.`);
        process.exit(1);
        return;
      }
      const url = target.base;
      if (isHeadless()) {
        // A browser here would open nowhere the admin can see: say how to reach it instead.
        for (const line of uiAccessLines(target.port, true)) console.log(line);
        process.exit(0);
        return;
      }
      console.log(url);
      if (opts.browser !== false) {
        const res = openBrowser(url);
        if (res.spawned) {
          console.log('(Opening in your default browser...)');
        } else if (res.error) {
          console.error(`(unable to launch browser: ${res.error})`);
        }
      }
      process.exit(0);
    } catch (err) {
      console.error(`ui failed: ${(err as Error).message}`);
      process.exit(1);
    }
  });

function parseIntArg(raw: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new Error(`Invalid integer: ${raw}`);
  }
  return n;
}

function waitForTermination(): Promise<void> {
  return new Promise<void>((resolveTerm) => {
    const done = () => resolveTerm();
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
}

async function confirmDestructive(message: string): Promise<boolean> {
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((res) => rl.question(message, res));
    return /^(y|yes)$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

// ============================================================================
// join — start a node waiting to be claimed and show the QR code, or one that
// redeems a cadre invitation
// ============================================================================
//
// The host's one action. The owner's phone scans the code (or takes the pasted
// text), claims the node, and the node joins that phone's cadre. To put up a
// node for a friend, run it again and let the friend scan. With `--invitation`
// the node instead redeems an invitation the owner's app copied, at whichever
// member of the cadre it can reach. These commands are thin HTTP clients of the
// loopback `/api/hosted-nodes` surface — no bearer (same-machine admin), same
// posture as `nat`.

/** How long `join` waits for the new child's `/status` before giving up on the claim details. */
const CLAIM_DETAILS_WAIT_MS = 60_000;
const CLAIM_DETAILS_POLL_MS = 500;
/** How often `join` re-reads the node while waiting for the claim or the redemption. */
const CLAIM_WAIT_POLL_MS = 2_000;

interface JoinOptions extends ApiTargetOptions {
  qr?: boolean;
  wait?: boolean;
  invitation?: string;
}

withApiTargetOptions(
  program
    .command('join')
    .description('Start a node waiting to be claimed and show the code the owner\'s phone scans to add it to their cadre, or with --invitation one that redeems a cadre invitation')
    .option('--invitation <encoded>', 'Join with a cadre invitation the owner\'s app copied instead of showing a code; a member of the cadre must be reachable from this machine')
    .option('--no-qr', 'Print only the join text, no QR code')
    .option('--no-wait', 'Exit once the code is shown (or the node started) instead of waiting for it to join'),
)
  .action(async (opts: JoinOptions) => {
    const target = resolveApiTarget(opts);
    if (opts.invitation !== undefined) {
      const { node } = await callApi<{ node: HostedNodeLike }>(
        target, '/api/hosted-nodes', 'POST', { invitation: opts.invitation },
        (error) => `cadre-host refused the invitation: ${error.message} (${error.code})`,
      );
      process.exit(await followInvitationJoin(target, node, opts));
    }
    const { node } = await callApi<{ node: HostedNodeLike }>(target, '/api/hosted-nodes', 'POST', {});
    await showClaimAndWait(target, node, opts);
    process.exit(0);
  });

/**
 * Print the node's claim code once its child answers, then — unless `--no-wait`
 * — follow the node until a phone claims it. Ctrl-C leaves the node waiting.
 */
async function showClaimAndWait(target: ApiTarget, node: HostedNodeLike, opts: JoinOptions): Promise<void> {
  const id = node.id ?? '';
  console.error(`Started hosted node ${id}; waiting for it to report its addresses…`);
  const details = await waitForClaimDetails(target, id);
  printClaimPayload(details, { qr: opts.qr !== false });
  if (opts.wait === false) return;
  console.error('Waiting for a phone to claim this node (Ctrl-C leaves it waiting)…');
  const settled = await waitUntilSettled(target, id);
  if (settled.status === 'error') {
    console.error(`✗ Hosted node ${id} failed: ${settled.error ?? 'unknown error'}`);
    process.exit(1);
  }
  printClaimed(settled);
}

/**
 * Follow a node redeeming its invitation until a member admits it or the redemption fails,
 * unless `--no-wait`. Returns the exit code: 1 when it failed. Ctrl-C leaves the node joining.
 */
async function followInvitationJoin(target: ApiTarget, node: HostedNodeLike, opts: { wait?: boolean }): Promise<number> {
  console.error(`Joining cadre ${node.partyId ?? '?'} through the invitation…`);
  if (opts.wait === false) return 0;
  const settled = await waitUntilSettled(target, node.id ?? '');
  printInvitationOutcome(settled);
  return settled.status === 'joined' ? 0 : 1;
}

/** Poll `GET …/:id/claim` until the child answers (503 meanwhile), up to `CLAIM_DETAILS_WAIT_MS`. */
async function waitForClaimDetails(target: ApiTarget, id: string): Promise<ClaimDetailsLike> {
  const path = `/api/hosted-nodes/${encodeURIComponent(id)}/claim`;
  const deadline = Date.now() + CLAIM_DETAILS_WAIT_MS;
  while (true) {
    const response = await fetchOrExit(target, path, { method: 'GET' });
    if (response.ok) return (await response.json() as ApiEnvelope<ClaimDetailsLike>).data;
    if (response.status !== 503 || Date.now() >= deadline) {
      const text = await response.text().catch(() => '');
      console.error(`cadre-host returned ${response.status}: ${text || response.statusText}`);
      process.exit(1);
    }
    await sleep(CLAIM_DETAILS_POLL_MS);
  }
}

/** Poll `GET …/:id` until the node is `joined` or `error`. */
async function waitUntilSettled(target: ApiTarget, id: string): Promise<HostedNodeLike> {
  const path = `/api/hosted-nodes/${encodeURIComponent(id)}`;
  while (true) {
    const { node } = await callApi<{ node: HostedNodeLike }>(target, path, 'GET');
    if (node.status === 'joined' || node.status === 'error') return node;
    await sleep(CLAIM_WAIT_POLL_MS);
  }
}

// ============================================================================
// node subcommands — the nodes this host runs
// ============================================================================

const node = program
  .command('node')
  .description('List, remove, reset or retry the nodes this host runs');

withApiTargetOptions(
  node
    .command('list')
    .description('List hosted nodes: id, status, cadre, owner fingerprint, connected'),
)
  .action(async (opts: ApiTargetOptions) => {
    const target = resolveApiTarget(opts);
    const { nodes } = await callApi<{ nodes: HostedNodeLike[] }>(target, '/api/hosted-nodes', 'GET');
    printNodeList(nodes);
    process.exit(0);
  });

withApiTargetOptions(
  node
    .command('remove')
    .description('Stop a hosted node and delete its data on this machine (its cadre keeps its row until the owner removes it there)')
    .argument('<id>', 'Hosted node id (hn_…), as `cadre-host node list` shows it'),
)
  .action(async (id: string, opts: ApiTargetOptions) => {
    const target = resolveApiTarget(opts);
    await callApi(target, `/api/hosted-nodes/${encodeURIComponent(id)}`, 'DELETE', undefined, (error) => (error.code === 'not_found'
      ? `No hosted node with id "${id}". Run \`cadre-host node list\` to list them.`
      : `cadre-host refused the removal: ${error.message} (${error.code})`));
    console.log(`removed hosted node ${id}`);
    process.exit(0);
  });

withApiTargetOptions(
  node
    .command('reset')
    .description('Remove a hosted node and start a fresh one with a new code (for a node someone else claimed, or one that failed)')
    .argument('<id>', 'Hosted node id (hn_…) to replace')
    .option('--no-qr', 'Print only the join text, no QR code')
    .option('--no-wait', 'Exit once the code is shown instead of waiting for the claim'),
)
  .action(async (id: string, opts: JoinOptions) => {
    const target = resolveApiTarget(opts);
    const { node: fresh } = await callApi<{ node: HostedNodeLike }>(
      target, `/api/hosted-nodes/${encodeURIComponent(id)}/reset`, 'POST', {},
      (error) => (error.code === 'not_found'
        ? `No hosted node with id "${id}". Run \`cadre-host node list\` to list them.`
        : `cadre-host refused the reset: ${error.message} (${error.code})`),
    );
    console.error(`Removed hosted node ${id}.`);
    await showClaimAndWait(target, fresh, opts);
    process.exit(0);
  });

withApiTargetOptions(
  node
    .command('retry')
    .description('Start an invitation node again after no member of its cadre could be reached, and wait until it joins or fails')
    .argument('<id>', 'Hosted node id (hn_…) whose invitation failed')
    .option('--no-wait', 'Exit once the node is started again instead of waiting for it to join'),
)
  .action(async (id: string, opts: ApiTargetOptions & { wait?: boolean }) => {
    const target = resolveApiTarget(opts);
    const { node: retried } = await callApi<{ node: HostedNodeLike }>(
      target, `/api/hosted-nodes/${encodeURIComponent(id)}/retry`, 'POST', {},
      (error) => (error.code === 'not_found'
        ? `No hosted node with id "${id}". Run \`cadre-host node list\` to list them.`
        : `cadre-host refused the retry: ${error.message} (${error.code})`),
    );
    process.exit(await followInvitationJoin(target, retried, opts));
  });

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

// ============================================================================
// update — look for a newer cadre-host on npm and install it
// ============================================================================

/** How long `update` waits for the restarted host to report the new version. */
const UPDATE_RESTART_WAIT_MS = 10 * 60 * 1000;
const UPDATE_POLL_MS = 2000;

function describeInstall(install: UpdateInstallInfo): string {
  switch (install.kind) {
    case 'global': return `installed globally (${install.path})`;
    case 'folder': return `installed in the folder ${install.prefix ?? install.path}`;
    default: return `not updatable by itself: ${install.reason ?? install.path}`;
  }
}

function parseOnOff(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (['on', 'true', 'yes', '1'].includes(v)) return true;
  if (['off', 'false', 'no', '0'].includes(v)) return false;
  throw new InvalidArgumentError('expected on or off');
}

/** The running host's version, or undefined while it is down or restarting. */
async function runningVersion(opts: ApiTargetOptions): Promise<string | undefined> {
  try {
    const target = resolveApiTarget(opts);
    const res = await fetch(`${target.base}/api/status`);
    if (!res.ok) return undefined;
    const body = await res.json() as { service?: { version?: string } };
    return body.service?.version;
  } catch {
    return undefined;
  }
}

withApiTargetOptions(
  program
    .command('update')
    .description('Look for a newer cadre-host on npm, install it the way this one was installed, and restart')
    .option('--check', 'Only say whether a newer release exists')
    .option('--auto <on|off>', 'Turn automatic updates on or off, and exit (off by default: updates wait for this command or the UI)', parseOnOff),
)
  .action(async (opts: ApiTargetOptions & { check?: boolean; auto?: boolean }) => {
    const target = resolveApiTarget(opts);
    if (opts.auto !== undefined) {
      await callJson(target, '/update/settings', 'PUT', { autoApply: opts.auto });
      console.log(`Automatic updates are ${opts.auto ? 'on: each new release is installed when the daily check sees it' : 'off: run `cadre-host update` or use the UI to update'}.`);
      process.exit(0);
    }
    const status = await callJson<UpdateStatus>(target, '/update/check', 'POST', {},
      (error) => `Could not look up the latest release: ${error.message} (${error.code})`);
    console.log(`cadre-host ${status.currentVersion}, ${describeInstall(status.install)}.`);
    const next = status.available?.version;
    if (!next) {
      console.log('Up to date.');
      process.exit(0);
    }
    console.log(`Release ${next} is available.`);
    if (opts.check) process.exit(0);
    if (status.install.kind === 'unsupported') process.exit(1);

    console.log(`Installing ${next}; cadre-host restarts when it is done…`);
    // The host restarts itself once npm finishes, which can drop this request's
    // connection before the answer arrives; the version it reports afterwards decides.
    try {
      const res = await fetch(`${target.base}/update/apply`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const text = await res.text().catch(() => '');
      if (!res.ok) {
        const error = apiErrorOf(res, text);
        console.error(`cadre-host refused the update: ${error ? `${error.message} (${error.code})` : text || res.statusText}`);
        process.exit(1);
      }
      const result = JSON.parse(text) as { restarted?: boolean; restartError?: string };
      if (result.restartError) {
        console.error(`${next} is installed, but the restart failed: ${result.restartError}. Restart the cadre-host service by hand.`);
        process.exit(1);
      }
    } catch {
      // Connection closed by the restart; fall through to waiting for it.
    }
    const deadline = Date.now() + UPDATE_RESTART_WAIT_MS;
    let seen: string | undefined;
    while (Date.now() < deadline) {
      seen = await runningVersion(opts);
      if (seen === next) {
        console.log(`cadre-host ${next} is running.`);
        process.exit(0);
      }
      await sleep(UPDATE_POLL_MS);
    }
    console.error(seen
      ? `cadre-host still reports ${seen}. Run \`cadre-host update --check\`, and look at the service log.`
      : 'cadre-host did not come back. Look at the service log.');
    process.exit(1);
  });

// ============================================================================
// nat subcommands
// ============================================================================

const nat = program
  .command('nat')
  .description('Manage NAT traversal, port forwarding, and dynamic DNS');

withApiTargetOptions(
  nat
    .command('status')
    .description('Show NAT, external-IP, and DDNS status')
    .option('--json', 'Output raw JSON instead of a human-readable summary'),
)
  .action(async (opts: ApiTargetOptions & { json?: boolean }) => {
    const body = await getJson(resolveApiTarget(opts), '/nat/status');
    if (opts.json) {
      console.log(JSON.stringify(body, null, 2));
    } else {
      printNatStatus(body);
    }
    process.exit(0);
  });

withApiTargetOptions(
  nat
    .command('test')
    .description('Re-run reachability probes and print the result')
    .option('--json', 'Output raw JSON instead of a human-readable summary'),
)
  .action(async (opts: ApiTargetOptions & { json?: boolean }) => {
    const body = await postJson(resolveApiTarget(opts), '/nat/test', {});
    if (opts.json) {
      console.log(JSON.stringify(body, null, 2));
    } else {
      printNatStatus(body);
    }
    process.exit(0);
  });

withApiTargetOptions(
  nat
    .command('settings')
    .description('Update NAT settings (network mode, UPnP toggle, strand range forwarded)')
    .option('--network <mode>', 'auto (default: public when this machine holds a public IPv4), lan (behind a router) or public (reached directly, e.g. a VPS)')
    .option('--upnp', 'Ask the router for port mappings over UPnP')
    .option('--no-upnp', 'Stop asking the router for port mappings (manual forwards stay)')
    .option('--strand-range-forwarded', 'You forwarded the whole strand port range on your router (`cadre-host nat status` prints it)')
    .option('--no-strand-range-forwarded', 'The strand port range is not forwarded by hand'),
)
  .action(async (opts: ApiTargetOptions & {
    network?: string;
    upnp?: boolean;
    strandRangeForwarded?: boolean;
  }) => {
    const patch: Record<string, unknown> = {};
    if (opts.network !== undefined) patch.network = opts.network;
    // Commander assigns `upnp: false` when `--no-upnp` is passed.
    if (opts.upnp === false) patch.upnpEnabled = false;
    if (opts.upnp === true) patch.upnpEnabled = true;
    if (opts.strandRangeForwarded !== undefined) patch.strandRangeForwarded = opts.strandRangeForwarded;

    const body = await putJson(resolveApiTarget(opts), '/nat/settings', patch);
    printNatStatus(body);
    process.exit(0);
  });

interface ForwardOptions extends ApiTargetOptions {
  tcp?: number;
  ws?: number;
  wsTls?: string;
  strandTls?: string;
  clearTcp?: boolean;
  clearWs?: boolean;
  clearWsTls?: boolean;
  clearStrandTls?: boolean;
  clear?: boolean;
}

withApiTargetOptions(
  nat
    .command('forward')
    .description('Tell cadre-host what you set up to reach one node: ports forwarded on your router, TLS proxies in front of it')
    .argument('<nodeId>', 'Node id as `cadre-host nat status` lists it')
    .option('--tcp <port>', "External port your router forwards to the node's TCP port", parsePortOption)
    .option('--ws <port>', "External port your router forwards to the node's WebSocket port", parsePortOption)
    .option('--ws-tls <name:port>', "DNS name and port your TLS proxy answers on for the node's WebSocket port")
    .option('--strand-tls <name:port>', "DNS name and port your TLS proxy answers on for the node's strand port")
    .option('--clear-tcp', 'Forget the TCP forward')
    .option('--clear-ws', 'Forget the WebSocket forward')
    .option('--clear-ws-tls', 'Forget the TLS proxy for the WebSocket port')
    .option('--clear-strand-tls', 'Forget the TLS proxy for the strand port')
    .option('--clear', 'Forget both forwards and both TLS proxies'),
)
  .action(async (nodeId: string, opts: ForwardOptions) => {
    const patch = forwardPatchFrom(opts);
    const path = `/nat/nodes/${encodeURIComponent(nodeId)}/forward`;
    const body = await callJson<NatStatusLike>(resolveApiTarget(opts), path, 'PUT', patch, (error) => (error.code === 'unknown_node'
      ? `No node with id "${nodeId}" runs on this host. Run \`cadre-host nat status\` to list node ids.`
      : `cadre-host refused the change: ${error.message} (${error.code})`));
    printForwardResult(nodeId, body);
    process.exit(0);
  });

/** The route's patch: a value sets that key, a clear flag sends `null`. Exits on conflicting or missing flags. */
function forwardPatchFrom(opts: ForwardOptions): ManualForwardPatch {
  const all = opts.clear === true;
  const patch: ManualForwardPatch = {
    tcp: setOrCleared('tcp', opts.tcp, opts.clearTcp, all),
    ws: setOrCleared('ws', opts.ws, opts.clearWs, all),
    wsTls: setOrCleared('ws-tls', opts.wsTls, opts.clearWsTls, all),
    strandTls: setOrCleared('strand-tls', opts.strandTls, opts.clearStrandTls, all),
  };
  if (Object.values(patch).every((value) => value === undefined)) {
    console.error(
      'Nothing to change: pass --tcp, --ws, --ws-tls, --strand-tls, --clear-tcp, --clear-ws, --clear-ws-tls, --clear-strand-tls or --clear.',
    );
    process.exit(1);
  }
  return patch;
}

/** What one flag pair asks for: the value, `null` to clear, or `undefined` (left out of the JSON body) for no change. */
function setOrCleared<T>(flag: string, value: T | undefined, clear: boolean | undefined, clearAll: boolean): T | null | undefined {
  const cleared = clearAll || clear === true;
  if (value !== undefined && cleared) {
    console.error(`--${flag} conflicts with ${clearAll ? '--clear' : `--clear-${flag}`}`);
    process.exit(1);
  }
  return cleared ? null : value;
}

const ddns = nat
  .command('ddns')
  .description('Configure dynamic DNS');

withApiTargetOptions(
  ddns
    .command('set')
    .description('Configure a DDNS provider (and store credentials in the keychain)')
    .argument('<provider>', 'Provider ID (e.g. "duckdns")')
    .option('--hostname <hostname>', 'Hostname to publish (e.g. foo.duckdns.org)')
    .option('--token <token>', 'Provider token (a secret value; prompts if omitted)'),
)
  .action(async (provider: string, opts: ApiTargetOptions & {
    hostname?: string;
    token?: string;
  }) => {
    if (!opts.hostname) {
      console.error('--hostname is required');
      process.exit(1);
      return;
    }
    const config: Record<string, string> = {};
    if (opts.token) config.token = opts.token;

    if (!config.token) {
      if (!process.stdin.isTTY) {
        console.error(
          'Missing --token for provider "' + provider + '" and stdin is not a TTY. ' +
          'Re-run with --token <secret>.',
        );
        process.exit(1);
        return;
      }
      try {
        config.token = await readSecretLine('DDNS token: ');
      } catch (err) {
        console.error('Failed to read token: ' + (err as Error).message);
        process.exit(1);
        return;
      }
    }

    const body = await putJson(resolveApiTarget(opts), '/nat/ddns', {
      providerId: provider,
      hostname: opts.hostname,
      config,
      externallyManaged: false,
    });
    printNatStatus(body);
    process.exit(0);
  });

withApiTargetOptions(
  ddns
    .command('external')
    .description('Declare an externally-managed DDNS hostname (cadre-host does not update it)')
    .requiredOption('--hostname <hostname>', 'Hostname (no provider; cadre-host will not push updates)'),
)
  .action(async (opts: ApiTargetOptions & { hostname: string }) => {
    const body = await putJson(resolveApiTarget(opts), '/nat/settings', {
      ddns: {
        providerId: 'external',
        hostname: opts.hostname,
        externallyManaged: true,
      },
    });
    printNatStatus(body);
    process.exit(0);
  });

// ============================================================================
// push subcommands — provision FCM/APNs credentials for strand-wake delivery
// ============================================================================
//
// These operate directly on the data dir's secret store + host.config.json (they
// do NOT go through the running management API). Private keys land in the OS
// keychain (keytar) or the 0600 file-store fallback; the non-secret bits (APNs
// bundle id / sandbox toggle, cooldown/debounce) land in host.config.json. New
// credentials reach a node the next time it is spawned.

const push = program
  .command('push')
  .description('Configure FCM/APNs push credentials for mobile strand-wake delivery');

push
  .command('fcm')
  .description('Store Firebase Cloud Messaging (Android) service-account credentials')
  .requiredOption('--project-id <id>', 'GCP / Firebase project id')
  .requiredOption('--client-email <email>', 'Service-account email')
  .option('--private-key-file <path>', 'Path to the service-account private key (PEM)')
  .option('--private-key <pem>', 'Inline PEM private key (prefer --private-key-file)')
  .option('--data-dir <path>', 'Override the data directory (env: CADRE_HOST_DATA_DIR)')
  .action(async (opts: {
    projectId: string;
    clientEmail: string;
    privateKeyFile?: string;
    privateKey?: string;
    dataDir?: string;
  }) => {
    const { dataDir } = resolveHostPaths(opts.dataDir);
    const privateKey = readPrivateKeyArg(opts.privateKeyFile, opts.privateKey, 'FCM');
    const secrets = await createSecretsStore(dataDir);
    await setFcmSecret(secrets, {
      projectId: opts.projectId,
      clientEmail: opts.clientEmail,
      privateKey,
    });
    console.log('✓ FCM credentials stored. A node picks them up the next time it is spawned.');
    process.exit(0);
  });

push
  .command('apns')
  .description('Store Apple Push Notification service (iOS) auth-key credentials')
  .requiredOption('--key-id <id>', 'APNs key id (the .p8 key identifier)')
  .requiredOption('--team-id <id>', 'Apple developer team id')
  .requiredOption('--bundle-id <id>', 'App bundle id (becomes the apns-topic)')
  .option('--private-key-file <path>', 'Path to the .p8 auth key (PEM)')
  .option('--private-key <pem>', 'Inline .p8 PEM key (prefer --private-key-file)')
  .option('--production', 'Target the production APNs host (default: sandbox)')
  .option('--data-dir <path>', 'Override the data directory (env: CADRE_HOST_DATA_DIR)')
  .action(async (opts: {
    keyId: string;
    teamId: string;
    bundleId: string;
    privateKeyFile?: string;
    privateKey?: string;
    production?: boolean;
    dataDir?: string;
  }) => {
    const { dataDir, cfgPath } = resolveHostPaths(opts.dataDir);
    const privateKey = readPrivateKeyArg(opts.privateKeyFile, opts.privateKey, 'APNs');
    const secrets = await createSecretsStore(dataDir);
    // Secret bits → secret store; non-secret app-config → host.config.json.
    await setApnsSecret(secrets, { keyId: opts.keyId, teamId: opts.teamId, privateKey });
    const current = readHostConfig(cfgPath);
    updateHostConfig(cfgPath, {
      push: {
        ...current.push,
        apns: { bundleId: opts.bundleId, production: opts.production === true },
      },
    });
    console.log(
      `✓ APNs credentials stored (${opts.production ? 'production' : 'sandbox'}). ` +
      `A node picks them up the next time it is spawned.`,
    );
    process.exit(0);
  });

push
  .command('options')
  .description('Set non-secret push tuning (anti-spam cooldown / burst-coalesce window)')
  .option('--cooldown-ms <ms>', 'Per-(peer,strand) minimum gap between wakes', parseIntArg)
  .option('--debounce-ms <ms>', 'Per-strand burst-coalescing window', parseIntArg)
  .option('--data-dir <path>', 'Override the data directory (env: CADRE_HOST_DATA_DIR)')
  .action((opts: { cooldownMs?: number; debounceMs?: number; dataDir?: string }) => {
    const { cfgPath } = resolveHostPaths(opts.dataDir);
    const current = readHostConfig(cfgPath);
    const nextPush = { ...current.push };
    if (typeof opts.cooldownMs === 'number') nextPush.cooldownMs = opts.cooldownMs;
    if (typeof opts.debounceMs === 'number') nextPush.debounceMs = opts.debounceMs;
    updateHostConfig(cfgPath, { push: nextPush });
    console.log('✓ Push options updated.');
    process.exit(0);
  });

push
  .command('clear')
  .description('Remove stored push credentials')
  .argument('<target>', 'Which to clear: "fcm", "apns", or "all"')
  .option('--data-dir <path>', 'Override the data directory (env: CADRE_HOST_DATA_DIR)')
  .action(async (target: string, opts: { dataDir?: string }) => {
    if (!['fcm', 'apns', 'all'].includes(target)) {
      console.error(`push clear: target must be one of fcm | apns | all (got "${target}")`);
      process.exit(1);
      return;
    }
    const { dataDir, cfgPath } = resolveHostPaths(opts.dataDir);
    const secrets = await createSecretsStore(dataDir);
    if (target === 'fcm' || target === 'all') await clearPushSecret(secrets, 'fcm');
    if (target === 'apns' || target === 'all') {
      await clearPushSecret(secrets, 'apns');
      const current = readHostConfig(cfgPath);
      if (current.push?.apns) {
        const { apns: _drop, ...rest } = current.push;
        updateHostConfig(cfgPath, { push: rest });
      }
    }
    console.log(`✓ Cleared push credentials: ${target}. A node stops carrying them the next time it is spawned.`);
    process.exit(0);
  });

push
  .command('status')
  .description('Show which push platforms are configured (no secret material)')
  .option('--data-dir <path>', 'Override the data directory (env: CADRE_HOST_DATA_DIR)')
  .action(async (opts: { dataDir?: string }) => {
    const { dataDir, cfgPath } = resolveHostPaths(opts.dataDir);
    const secrets = await createSecretsStore(dataDir);
    const status = await pushStatus(secrets);
    const cfg = readHostConfig(cfgPath);
    console.log('Push credentials:');
    console.log(`  FCM:  ${status.fcm ? 'configured' : 'not configured'}`);
    const prod = cfg.push?.apns?.production ? 'production' : 'sandbox';
    const bundle = cfg.push?.apns?.bundleId ? ` bundle=${cfg.push.apns.bundleId} (${prod})` : '';
    console.log(`  APNs: ${status.apns ? `configured${bundle}` : 'not configured'}`);
    if (cfg.push?.cooldownMs !== undefined) console.log(`  cooldownMs: ${cfg.push.cooldownMs}`);
    if (cfg.push?.debounceMs !== undefined) console.log(`  debounceMs: ${cfg.push.debounceMs}`);
    process.exit(0);
  });

/** Resolve the data dir + config path for a direct-on-disk push subcommand. */
function resolveHostPaths(dataDirOpt?: string): { dataDir: string; cfgPath: string } {
  const cfgPath = resolveConfigPath(resolveDataDir(dataDirOpt));
  if (!existsSync(cfgPath)) {
    console.error(`${cfgPath} not found. Run \`cadre-host install\` first (or pass --data-dir).`);
    process.exit(1);
  }
  // Resolve the real data dir from the persisted config (handles default-dir installs).
  const cfg = readHostConfig(cfgPath);
  return { dataDir: cfg.dataDir, cfgPath };
}

/** Read a private key from a file or inline flag; exit with a clear error if neither. */
function readPrivateKeyArg(file: string | undefined, inline: string | undefined, label: string): string {
  if (file) {
    try {
      return readFileSync(file, 'utf8');
    } catch (err) {
      console.error(`Failed to read ${label} private key file ${file}: ${(err as Error).message}`);
      process.exit(1);
    }
  }
  if (inline) return inline;
  console.error(`${label}: supply --private-key-file <path> (or --private-key <pem>).`);
  process.exit(1);
  throw new Error('unreachable');
}

async function getJson(target: ApiTarget, path: string): Promise<NatStatusLike> {
  return await callJson<NatStatusLike>(target, path, 'GET');
}

async function postJson(target: ApiTarget, path: string, body: unknown): Promise<NatStatusLike> {
  return await callJson<NatStatusLike>(target, path, 'POST', body);
}

async function putJson(target: ApiTarget, path: string, body: unknown): Promise<NatStatusLike> {
  return await callJson<NatStatusLike>(target, path, 'PUT', body);
}

/** The `{ code, message }` of a management-API error response. */
interface ApiErrorBody {
  code: string;
  message: string;
}

/** The `/api/*` routes' success envelope. */
interface ApiEnvelope<T> {
  ok: true;
  data: T;
}

/**
 * One request to an `/api/*` route, unwrapping its `{ ok, data }` envelope.
 * Exits on failure as `callJson` does; a 204 answers `undefined`.
 */
async function callApi<T = undefined>(
  target: ApiTarget,
  path: string,
  method: string,
  body?: unknown,
  describeError?: (error: ApiErrorBody) => string,
): Promise<T> {
  const envelope = await callJson<ApiEnvelope<T> | undefined>(target, path, method, body, describeError);
  return envelope?.data as T;
}

/**
 * One request to the management API, exiting on failure: 2 when cadre-host is
 * unreachable, 1 on a non-OK response, printed by `describeError` when the
 * response carries a typed error and the caller has words for it.
 */
async function callJson<T>(
  target: ApiTarget,
  path: string,
  method: string,
  body?: unknown,
  describeError?: (error: ApiErrorBody) => string,
): Promise<T> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const response = await fetchOrExit(target, path, init);
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    const error = describeError ? apiErrorOf(response, text) : null;
    console.error(error && describeError
      ? describeError(error)
      : `cadre-host returned ${response.status}: ${text || response.statusText}`);
    process.exit(1);
    throw new Error('non-ok');
  }
  if (response.status === 204) return undefined as T;
  return await response.json() as T;
}

/**
 * `fetch` against the management API, exiting 2 when the reply is not cadre-host's
 * — the address could not be reached at all, or something else is answering there.
 *
 * The marker check is presence-only, so an older or newer host still matches; the
 * version in the header's value is only for the message. Checked here rather than
 * per caller, so a stale record, a `--port` typed wrong and another program on the
 * configured port all read the same.
 */
async function fetchOrExit(target: ApiTarget, path: string, init: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`${target.base}${path}`, init);
  } catch (err) {
    console.error(
      `Failed to reach cadre-host at ${target.base}${path}: ${(err as Error).message}\n` +
      `Tried ${describeSource(target)}.\n` +
      `Hint: is cadre-host running? Try \`cadre-host start\`.`,
    );
    process.exit(2);
    throw err;
  }
  if (response.headers.get(SERVICE_MARKER_HEADER) === null) {
    console.error(foreignReplyMessage(target, liveHostTarget(target.dataDir)));
    process.exit(2);
  }
  return response;
}

/** The typed error in a `{ ok: false, error: { code, message } }` body (`server/error-handler.ts`), or null. */
function apiErrorOf(response: Response, text: string): ApiErrorBody | null {
  if (!response.headers.get('content-type')?.includes('application/json')) return null;
  let parsed: { error?: { code?: unknown; message?: unknown } };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    // Malformed JSON: the caller prints the raw text instead.
    return null;
  }
  const { code, message } = parsed.error ?? {};
  if (typeof code !== 'string') return null;
  return { code, message: typeof message === 'string' ? message : '' };
}

/** Read a single line from stdin with echo suppressed (TTY only). */
function readSecretLine(prompt: string): Promise<string> {
  return new Promise<string>((resolveLine, rejectLine) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    const wasRaw = stdin.isRaw;
    try {
      stdout.write(prompt);
      stdin.setRawMode(true);
    } catch (err) {
      rejectLine(err);
      return;
    }
    stdin.resume();
    stdin.setEncoding('utf8');

    let buf = '';
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\n' || ch === '\r' || ch === '') {
          stdin.removeListener('data', onData);
          try { stdin.setRawMode(wasRaw); } catch { /* ignore */ }
          stdin.pause();
          stdout.write('\n');
          resolveLine(buf);
          return;
        }
        if (ch === '') {
          // Ctrl-C
          stdin.removeListener('data', onData);
          try { stdin.setRawMode(wasRaw); } catch { /* ignore */ }
          stdin.pause();
          stdout.write('\n');
          rejectLine(new Error('cancelled'));
          return;
        }
        if (ch === '' || ch === '\b') {
          buf = buf.slice(0, -1);
          continue;
        }
        buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

/**
 * True when this module is the process entry point rather than an import.
 * `import.meta.url` is already realpath-resolved by Node's ESM loader, so
 * `process.argv[1]` gets the same treatment before comparing — a package-manager
 * bin symlink otherwise fails to match.
 *
 * NOTE: accepted tradeoff — a false negative here is a CLI that exits 0 having
 * printed nothing, which is a quiet failure. Gating on `process.env.VITEST`
 * instead was rejected (a test-runner variable has no business in shipped CLI
 * source); the counter-guard is `src/__tests__/cli.smoke.test.ts`, which spawns
 * `dist/bin/host.js --help` and asserts on non-empty stdout. Revisit if that
 * smoke test is ever weakened or removed.
 */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

export { program };

if (isEntryPoint()) void program.parseAsync();
