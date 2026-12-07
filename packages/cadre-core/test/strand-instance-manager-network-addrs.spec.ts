import { describe, it, expect, vi, beforeEach } from 'vitest';
import { generatePrivateKey, getPublicKey } from '@optimystic/quereus-plugin-crypto';
import { StrandInstanceManager } from '../src/strand-instance-manager.js';
import { signSchema } from '../src/schema-verification.js';
import { DEFAULT_CONNECTION_MONITOR } from '../src/types.js';
import { MemoryStrandListenPortStore, STRAND_LISTEN_PORTS_VERSION } from '../src/strand-listen-port-store.js';
import type { StrandRow, SAppConfig } from '../src/types.js';
import type { StartStrandConfig } from '../src/strand-instance-manager.js';
import { NODE_ROLE_PRESETS } from '../src/node-roles.js';

// Same doubles as strand-instance-manager-cluster-size.spec.ts: the assertions here
// are purely about what reaches `createLibp2pNode`, so no real node or database is
// needed — which also keeps a bogus announce addr from ever reaching libp2p.
const mocks = vi.hoisted(() => {
  const stop = vi.fn(async () => {});
  // What the fake node's address manager reports it bound. Empty by default, so every
  // assertion in this file that is only about the options sees a node that reports no
  // address and nothing reads a port back off it; a test that is about the ports fills it.
  const boundAddrs: string[] = [];
  // Unlike the sibling specs' double, this one declares its parameter: the assertions
  // below ask whether a key is ABSENT, which needs the recorded call indexable rather
  // than only matchable with `expect.objectContaining`.
  const createLibp2pNode = vi.fn(async (_options: Record<string, unknown>) => ({
    coordinatedRepo: {},
    stop,
    peerId: { toString: () => 'strand-peer' },
    getConnections: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    // The seam `public-address.ts` reaches past the `Libp2p` interface for: the addresses
    // the transports reported, which is both what a public address is vouched for from and
    // what the listen ports are read back off.
    components: {
      addressManager: {
        // Only `.toString()` is read (`public-address.ts` → `transportAddrs`), so the entries
        // need no parsed multiaddr — which also keeps this hoisted factory import-free.
        getAddressesWithMetadata: () => boundAddrs.map((addr) => ({ type: 'transport', multiaddr: { toString: () => addr } })),
        confirmObservedAddr: () => {}
      }
    }
  }));
  // The first-sync gate probes `Strand.Header` on every non-founder launch; this double
  // reports the row held, so every launch here is a machine that has synced before.
  const headerHeldDb = { eval: async function* () { yield { Count: 1 }; }, schemaManager: { getSchema: () => undefined } };
  const StrandDatabase = vi.fn(function StrandDatabaseMock() {
    return { initialize: vi.fn(async () => {}), close: vi.fn(async () => {}), getDatabase: () => headerHeldDb, reportPublished: () => {}, queuedTransactionIds: () => undefined };
  });
  // The per-relay reservation supervisor is wiring the manager does over the node it
  // built; `strand-instance-manager-relay.spec.ts` pins that wiring. Here it only has
  // to be inert against the fake node above (no `getMultiaddrs`, no `dial`).
  const superviseRelayReservation = vi.fn((_node: unknown, _addrs: readonly string[], _opts?: unknown) => ({
    firstAttempt: Promise.resolve(),
    driving: false,
    retryAtMs: null,
    lastError: null,
    stop: vi.fn()
  }));
  return { stop, boundAddrs, createLibp2pNode, StrandDatabase, superviseRelayReservation };
});

// Partial mock: only `createLibp2pNode` is stubbed (see the backfill spec for why
// the rest of db-p2p stays real).
vi.mock(import('@optimystic/db-p2p'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, createLibp2pNode: mocks.createLibp2pNode as unknown as typeof actual.createLibp2pNode };
});
vi.mock('../src/strand-database.js', () => ({ StrandDatabase: mocks.StrandDatabase }));
// The real transport wrappers: a relay-configured strand node's transports pass through both
// (`node-transports.ts`), and the fake node never calls the factories.
vi.mock(import('../src/relay-reservation.js'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    superviseRelayReservation: mocks.superviseRelayReservation as unknown as typeof actual.superviseRelayReservation,
    withoutRelayDiscovery: actual.withoutRelayDiscovery,
    withReservationCompletionBudget: actual.withReservationCompletionBudget
  };
});

/**
 * A strand node inherits the machine's one `NetworkConfig`, but NOT the two fields in
 * it that describe a single endpoint on the host: it binds an ephemeral port rather
 * than the operator's fixed one, and it advertises no announce address at all.
 * `strand-network-config.spec.ts` pins the derivation itself; what this file pins is
 * that `buildStrandRuntime` hands `createLibp2pNode` the derived view and nothing
 * else — the mistake it guards against is one of the two fields quietly coming back.
 *
 * `network.relayAddrs` is inherited the same way and resolves to the same SEARCH shape
 * the control node binds — one bare `/p2p-circuit` per relay here, one for all there —
 * and the relay dial addrs it resolves beside them are runtime plumbing for the
 * per-relay reservation supervisor, NOT a `createLibp2pNode` option: this file pins
 * that they never reach the node builder.
 *
 * `network.noiseCrypto` is the opposite case — inherited literally, because every node
 * pays the Noise handshake — and is pinned here beside the fields that are not. So is
 * `network.connectionMonitor`, which is inherited AND defaulted.
 */
describe('StrandInstanceManager network-addrs wiring', () => {
  let authorPrivateKey: string;
  let authorPublicKey: string;

  const testSchema = 'table Test (id text primary key);';
  const testVersion = '1.0.0';
  const testSchemaVersion = 1;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.boundAddrs.length = 0;
    authorPrivateKey = generatePrivateKey('ed25519', 'base64url') as string;
    authorPublicKey = getPublicKey(authorPrivateKey, 'ed25519', 'base64url', 'base64url') as string;
  });

  function createStartConfig(strandId: string, overrides?: Partial<StartStrandConfig>): StartStrandConfig {
    const strandRow: StrandRow = { Id: strandId, MemberPrivateKey: null, Type: 'o', FounderOwnerKey: null, FounderPeerId: null };
    const sAppConfig: SAppConfig = {
      id: authorPublicKey,
      version: testVersion,
      schemaVersion: testSchemaVersion,
      schema: testSchema,
      signature: signSchema({ schema: testSchema, version: testVersion, schemaVersion: testSchemaVersion }, authorPrivateKey)
    };
    return {
      strandRow,
      sAppConfig,
      roles: NODE_ROLE_PRESETS.device,
      defaultLatencyHint: 'interactive',
      ...overrides
    };
  }

  /** The options the manager handed `createLibp2pNode` for the one strand it started. */
  async function strandOptions(network?: StartStrandConfig['network']): Promise<Record<string, unknown>> {
    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('announce-' + Math.random().toString(36).slice(2), { network }));

    expect(mocks.createLibp2pNode).toHaveBeenCalledTimes(1);
    return mocks.createLibp2pNode.mock.calls[0]![0];
  }

  it('drops a configured announceAddrs — it names the address of the control node', async () => {
    const options = await strandOptions({ announceAddrs: ['/dns4/mynode.example.com/tcp/4001'] });

    expect('announceAddrs' in options).toBe(false);
  });

  it('drops a configured appendAnnounceAddrs on the same terms', async () => {
    const options = await strandOptions({ appendAnnounceAddrs: ['/dns4/mynode.example.com/tcp/4001'] });

    expect('appendAnnounceAddrs' in options).toBe(false);
  });

  it('omits both keys entirely when network is absent', async () => {
    const options = await strandOptions();

    expect('announceAddrs' in options).toBe(false);
    expect('appendAnnounceAddrs' in options).toBe(false);
    expect('listenAddrs' in options).toBe(false);
  });

  /**
   * The regression this file exists for. `cadre-cli`'s example config ships
   * `/ip4/0.0.0.0/tcp/4001`; the control node binds it, so a strand node handed the
   * same entry cannot bind anything and the machine can start no strand at all.
   */
  it('hands the strand node an ephemeral port in place of the configured fixed one', async () => {
    const options = await strandOptions({ listenAddrs: ['/ip4/0.0.0.0/tcp/4001'] });

    expect(options.listenAddrs).toEqual(['/ip4/0.0.0.0/tcp/0']);
  });

  it('keeps an explicitly empty listenAddrs empty — a host that cannot listen still does not', async () => {
    const options = await strandOptions({ listenAddrs: [] });

    expect(options.listenAddrs).toEqual([]);
  });

  /**
   * An announce entry the strand node ignores must still be REJECTED somewhere, or a
   * templated `cadre.yaml` with an unsubstituted address variable would reach libp2p
   * on the control node and throw out of every later `getMultiaddrs()` call. The
   * control node validates it at its own build (`cadre-node.ts`), which runs first;
   * this pins that the strand path no longer re-validates a field it discards.
   */
  it('does not fail the strand start on a malformed announce entry it discards', async () => {
    const options = await strandOptions({ announceAddrs: ['not-a-multiaddr'] });

    expect('announceAddrs' in options).toBe(false);
  });

  it('hands the strand node the configured noiseCrypto, and omits the key when unset', async () => {
    const noiseCrypto = { fake: 'noise-crypto' } as unknown as NonNullable<StartStrandConfig['network']>['noiseCrypto'];
    const options = await strandOptions({ noiseCrypto });

    expect(options.noiseCrypto).toBe(noiseCrypto);

    vi.clearAllMocks();
    expect('noiseCrypto' in await strandOptions({ listenAddrs: [] })).toBe(false);
  });

  /**
   * Inherited like `noiseCrypto` above, but DEFAULTED rather than merely passed
   * through, and that is the whole point of the default: libp2p's monitor runs on both
   * ends of a connection and either end's abort closes it, so the strand nodes talking
   * to a slow phone have to widen the ping deadline too, not just the phone (see
   * `DEFAULT_CONNECTION_MONITOR`).
   */
  it('defaults the strand node\'s connectionMonitor, and lets a configured value replace it', async () => {
    expect((await strandOptions()).connectionMonitor).toBe(DEFAULT_CONNECTION_MONITOR);

    vi.clearAllMocks();
    const connectionMonitor = { abortConnectionOnPingFailure: false };

    expect((await strandOptions({ connectionMonitor })).connectionMonitor).toBe(connectionMonitor);
  });

  it('still fails the strand start on a malformed relayAddrs entry, which it does use', async () => {
    const manager = new StrandInstanceManager();

    await expect(
      manager.startStrand(createStartConfig('relay-bad', { network: { relayAddrs: ['not-a-multiaddr'] } }))
    ).rejects.toThrow(/network\.relayAddrs entry is not a valid multiaddr/);
  });

  /**
   * Same inherited `NetworkConfig`, the other address list. A strand node binds the
   * bare `/p2p-circuit` SEARCH entry — one per relay — and the manager fills each one
   * with a reservation supervisor over that relay (`superviseRelayReservation`); it
   * must never bind the configured `<relay>/p2p-circuit` shape, which libp2p reserves
   * from inside `listen()` and never re-reserves after a loss. The resolution rules
   * themselves are `strand-network-config.spec.ts`'s; pinned here is what reaches
   * `createLibp2pNode`, and that the relay dial addrs resolved beside the listen
   * entries do NOT.
   */
  /**
   * The remembered listen port reaches the node the manager BUILDS, not just the derivation.
   * `strand-listen-ports.spec.ts` pins the substitution rule itself; what is pinned here is
   * that the substituted list is the one handed to `createLibp2pNode` — without this wiring
   * the entry would still arrive zeroed and the operating system would move the node again.
   */
  it('asks for the listen port this strand last bound, in place of the zeroed entry', async () => {
    const listenPorts = new MemoryStrandListenPortStore('party-1');
    await listenPorts.save('ports-1', { version: STRAND_LISTEN_PORTS_VERSION, ports: { '/ip4/0.0.0.0/tcp/0': 51386 } });

    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('ports-1', {
      network: { listenAddrs: ['/ip4/0.0.0.0/tcp/4001'] },
      listenPorts
    }));

    expect(mocks.createLibp2pNode.mock.calls[0]![0].listenAddrs).toEqual(['/ip4/0.0.0.0/tcp/51386']);
  });

  /**
   * The other two halves of the wiring, in the one scenario that tells them apart: a
   * remembered port another socket has taken fails the build on its listen address, the node
   * is rebuilt ONCE on the zeroed entries, and the fresh port it reports is saved under the
   * ZEROED entry. Saving under the entries the node was BUILT with would file this port as
   * `/ip4/0.0.0.0/tcp/51386` — a key no later build can look up — and every rule in
   * `strand-listen-ports.ts` would still pass.
   */
  it('rebuilds on the zeroed entries when a remembered port cannot be bound, and remembers the fresh one', async () => {
    const listenPorts = new MemoryStrandListenPortStore('party-1');
    await listenPorts.save('ports-2', { version: STRAND_LISTEN_PORTS_VERSION, ports: { '/ip4/0.0.0.0/tcp/0': 51386 } });
    mocks.createLibp2pNode.mockImplementationOnce(async () => {
      const error = new Error('Some configured addresses failed to be listened on');
      error.name = 'UnsupportedListenAddressesError';
      throw error;
    });
    mocks.boundAddrs.push('/ip4/127.0.0.1/tcp/60000', '/ip4/192.168.1.9/tcp/60000');

    const manager = new StrandInstanceManager();
    await manager.startStrand(createStartConfig('ports-2', {
      network: { listenAddrs: ['/ip4/0.0.0.0/tcp/4001'] },
      listenPorts
    }));

    expect(mocks.createLibp2pNode).toHaveBeenCalledTimes(2);
    expect(mocks.createLibp2pNode.mock.calls[0]![0].listenAddrs).toEqual(['/ip4/0.0.0.0/tcp/51386']);
    expect(mocks.createLibp2pNode.mock.calls[1]![0].listenAddrs).toEqual(['/ip4/0.0.0.0/tcp/0']);
    expect(listenPorts.load('ports-2')?.ports).toEqual({ '/ip4/0.0.0.0/tcp/0': 60000 });
  });

  it('hands the strand node one bare /p2p-circuit per relay, and keeps the relay dial addrs out of the node options', async () => {
    const relay = '/ip4/1.2.3.4/tcp/4001/p2p/12D3KooWDpJ7As7BWAwRMfu1VU2WCqNjvq387JEYKDBj4kx6nXTN';
    const options = await strandOptions({ listenAddrs: ['/ip4/0.0.0.0/tcp/0'], relayAddrs: [relay] });

    expect(options.listenAddrs).toEqual(['/ip4/0.0.0.0/tcp/0', '/p2p-circuit']);
    expect('relayAddrs' in options).toBe(false);
    // The dial addr went to the supervisor instead.
    expect(mocks.superviseRelayReservation).toHaveBeenCalledTimes(1);
    expect(mocks.superviseRelayReservation.mock.calls[0]![1]).toEqual([relay]);
  });
});
