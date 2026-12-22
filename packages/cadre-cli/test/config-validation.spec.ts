import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadValidatedConfig } from '../src/config/index.js';

/**
 * The config file is checked strictly at start: an unknown, retired or ill-typed key stops the
 * node naming the key and where it came from. These pin the ticket's reproduction (a typo that
 * used to be ignored), the case that used to yield a node with no storage, the attribution of a
 * bad value to the variable that wrote it, the one-run report of every problem, and that the CLI
 * accepts its own shipped example. Per-field type checks are not tested: the field tables are
 * compile-checked against the config type and the checkers are one-liners.
 */

const EXAMPLE_CONFIG = resolve(dirname(fileURLToPath(import.meta.url)), '../example.cadre.yaml');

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
  throw new Error('expected the config to be rejected');
}

describe('config file validation', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
    tmpDirs.length = 0;
  });

  /** Write `body` as a JSON config in a fresh temp dir and hand back its path. */
  function writeConfig(body: unknown): string {
    const dir = mkdtempSync(join(tmpdir(), 'cadre-cfg-validate-'));
    tmpDirs.push(dir);
    const configPath = join(dir, 'cadre.json');
    writeFileSync(configPath, JSON.stringify(body), 'utf8');
    return configPath;
  }

  // The ticket's reproduction: this key was never read, so the node silently listened on defaults.
  it('rejects a misspelled key, naming it, the file, and the key it probably meant', async () => {
    const configPath = writeConfig({ ...VALID, network: { listenAddr: ['/ip4/0.0.0.0/tcp/4001'] } });

    const message = await rejection(loadValidatedConfig(configPath, {}));

    expect(message).toContain(`Config ${configPath}:`);
    expect(message).toContain("unknown key network.listenAddr (did you mean 'listenAddrs'?)");
  });

  // Used to fall through `openNodeStorage` and start the node with no storage at all.
  it('rejects a value outside the accepted set, naming the key and the accepted values', async () => {
    const message = await rejection(loadValidatedConfig(writeConfig({ ...VALID, storage: { type: 'fs' } }), {}));

    expect(message).toContain(`storage.type must be one of 'memory', 'file', got "fs"`);
  });

  it('attributes a bad value to the environment variable that wrote it, not to the file', async () => {
    const configPath = writeConfig(VALID);

    const message = await rejection(loadValidatedConfig(configPath, { CADRE_STORAGE_TYPE: 'fs' }));

    expect(message).toContain("Environment variable CADRE_STORAGE_TYPE: storage.type must be one of 'memory', 'file'");
    expect(message).not.toContain(configPath);
  });

  /**
   * `network.webrtc` is the only way to ask for WebRTC, because asking for it means a
   * transport and a set of ICE servers as well as a listen entry, and only the flag brings
   * all three. A hand-written entry would be accepted by cadre-core — the CLI always passes
   * `defaultTransports` — and then bind nothing at all.
   */
  it('rejects a hand-written /webrtc listen address, naming the setting that replaces it', async () => {
    const configPath = writeConfig({ ...VALID, network: { listenAddrs: ['/ip4/0.0.0.0/tcp/4001', '/webrtc'] } });

    const message = await rejection(loadValidatedConfig(configPath, {}));

    expect(message).toContain('network.listenAddrs names a WebRTC address (/webrtc)');
    expect(message).toContain('network.webrtc: true');
  });

  it('reports every problem in one error rather than stopping at the first', async () => {
    const configPath = writeConfig({ ...VALID, hibernation: { enabled: 'yes' }, network: { listenAddr: [] } });

    const message = await rejection(loadValidatedConfig(configPath, {}));

    expect(message).toContain('hibernation.enabled must be a boolean (true or false), got "yes"');
    expect(message).toContain('unknown key network.listenAddr');
  });

  /**
   * The node class is only a preset, so a file may override any of the five roles on its own.
   * The block has to survive validation into the config the node is built from — a checker that
   * accepted it and returned nothing would leave the node on its class's presets in silence.
   */
  it('accepts a roles block and carries it through to the resolved config', async () => {
    const configPath = writeConfig({
      ...VALID,
      nodeClass: 'device',
      roles: { alwaysOn: true, overlayTier: 'core', reactivity: 'subscriber', strandCohortMember: true, blobHold: 'eager' },
    });

    await expect(loadValidatedConfig(configPath, {})).resolves.toMatchObject({
      roles: { alwaysOn: true, overlayTier: 'core', reactivity: 'subscriber', strandCohortMember: true, blobHold: 'eager' },
    });
  });

  /**
   * The one variable per role, and the dotted path and kind each one writes — plain strings in
   * `ENV_MAPPINGS` that no type checks, so a typo there ships a documented variable that only
   * refuses to start. `false` over a `server` is in here because it must beat the class preset
   * rather than read as "not set", which is the shape an operator sets on a machine that is
   * reachable only some of the time.
   */
  it('takes each role from its CADRE_ROLE_* variable, a false included', async () => {
    const configPath = writeConfig(VALID);

    await expect(loadValidatedConfig(configPath, {
      CADRE_ROLE_ALWAYS_ON: 'false',
      CADRE_ROLE_OVERLAY_TIER: 'edge',
      CADRE_ROLE_REACTIVITY: 'subscriber',
      CADRE_ROLE_STRAND_COHORT_MEMBER: 'true',
      CADRE_ROLE_BLOB_HOLD: 'on-demand',
    })).resolves.toMatchObject({
      roles: { alwaysOn: false, overlayTier: 'edge', reactivity: 'subscriber', strandCohortMember: true, blobHold: 'on-demand' },
    });
  });

  /**
   * The same unchecked dotted strings as the roles above, two levels deep — the only
   * `ENV_MAPPINGS` paths that are — so the block they write has to be created on the way. A
   * file with no `network` key is the shape a provider container runs: it configures its node
   * through the environment alone.
   */
  it('takes each connection count from its variable, creating the block the file never named', async () => {
    const configPath = writeConfig(VALID);

    await expect(loadValidatedConfig(configPath, {
      CADRE_MAX_CONNECTIONS: '64',
      CADRE_INBOUND_CONNECTION_THRESHOLD: '20',
      CADRE_MAX_INCOMING_PENDING_CONNECTIONS: '32',
    })).resolves.toMatchObject({
      network: {
        connectionCounts: { maxConnections: 64, inboundConnectionThreshold: 20, maxIncomingPendingConnections: 32 },
      },
    });
  });

  /**
   * `network.publicPorts` is the one field here whose KEY carries meaning — the port this
   * machine bound — so both halves of an entry are checked, and the empty map has to survive
   * as a value rather than being dropped as unset: absent means every bound port is reachable
   * at its own number, empty means none is.
   */
  it('accepts a network.publicPorts map and an empty one, and reports a bad key or value at its own path', async () => {
    await expect(loadValidatedConfig(
      writeConfig({ ...VALID, network: { publicPorts: { 4001: 40001 } } }), {},
    )).resolves.toMatchObject({ network: { publicPorts: { 4001: 40001 } } });

    await expect(loadValidatedConfig(
      writeConfig({ ...VALID, network: { publicPorts: {} } }), {},
    )).resolves.toMatchObject({ network: { publicPorts: {} } });

    const message = await rejection(loadValidatedConfig(
      writeConfig({ ...VALID, network: { publicPorts: { eth0: 4001, 4002: 70000 } } }), {},
    ));
    expect(message).toContain('network.publicPorts.eth0 must be keyed by the port this machine bound');
    expect(message).toContain('network.publicPorts.4002 must be a whole port number in 1..65535');
  });

  it('accepts a network.publicPorts entry naming a TLS front beside a bare number, and reports a bad one at its own path', async () => {
    const publicPorts = { 4001: 40001, 4002: { port: 40002, tls: ['/dns4/node.example/tcp/443'] } };
    await expect(loadValidatedConfig(writeConfig({ ...VALID, network: { publicPorts } }), {}))
      .resolves.toMatchObject({ network: { publicPorts } });

    const message = await rejection(loadValidatedConfig(
      writeConfig({ ...VALID, network: { publicPorts: { 4002: { tls: '/dns4/node.example/tcp/443' }, 4003: { tsl: [] } } } }), {},
    ));
    expect(message).toContain('network.publicPorts.4002.tls must be a list');
    expect(message).toContain('unknown key network.publicPorts.4003.tsl');
  });

  // The CLI must never reject its own shipped configs.
  it('accepts the shipped example.cadre.yaml with no environment', async () => {
    await expect(loadValidatedConfig(EXAMPLE_CONFIG, {})).resolves.toMatchObject({ nodeClass: 'server' });
  });
});
