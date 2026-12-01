import { describe, it, expect, afterEach } from 'vitest';
import { createLibp2p, type Libp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { CadreNode } from '../src/cadre-node.js';
import {
  expandPublicHostAddrs,
  publicTransportAddrs,
  resolvePublicHosts,
  vouchPublicAddrs
} from '../src/public-address.js';
import { strandNodeAddrs } from '../src/strand-network-config.js';
import { OWN_PARTY_AUDIENCE, type StrandAddrAudience } from '../src/strand-addr-audience.js';
import type { CadreNodeConfig, NetworkConfig } from '../src/types.js';

/**
 * `public-address.ts`: what a node advertises as its OWN reachable address.
 *
 * The first case is the reported bug (gotchoices/sereus#71), against a real libp2p stack:
 * a strand node binds a port the operating system chose, and nothing the operator could
 * configure named that port — so the addresses it handed another party were all
 * machine-local and the joiner never connected. The rest pin the two rules the fix rests
 * on: which bound addresses a node may vouch for unaided, and how a declared host becomes
 * an address.
 *
 * A note for anyone adding a case here: `203.0.113.0/24` is NOT usable as a stand-in for a
 * public address. libp2p's `isPrivateIp` treats RFC 5737 documentation space as private, so
 * a test built on it would prove the opposite of what it set out to. `93.184.216.34` is
 * genuinely routable and is what these use.
 */

const DECLARED_HOST = '/dns4/server.example.com';
const ROUTABLE_IP = '93.184.216.34';

const nodes: Libp2p[] = [];

afterEach(async () => {
  await Promise.all(nodes.splice(0).map((node) => node.stop()));
});

describe('a strand node answers with an address another party can dial', () => {
  it('publishes the declared host at the port the OS gave it', async () => {
    // One operator `NetworkConfig`, the way a cadre-host or cadre-cli machine on a VPS
    // writes it: a listener per transport, and the host the machine answers at.
    const network: NetworkConfig = {
      listenAddrs: ['/ip4/127.0.0.1/tcp/0', '/ip4/127.0.0.1/tcp/0/ws'],
      publicHosts: [DECLARED_HOST]
    };
    const { listenAddrs, publicHosts } = strandNodeAddrs(network);
    const node = await startNode(listenAddrs);
    const selfId = node.peerId.toString();

    // Before the vouch — the reported behaviour. Every address the strand node publishes
    // is one only this machine can reach, so a joiner from another party has nothing to
    // dial even with the port wide open.
    expect(answerFor(node)).not.toContainEqual(expect.stringContaining('server.example.com'));

    vouchPublicAddrs(node, publicHosts ?? [], 'strand s1');

    // After it: the declared host, once per port-and-transport the node actually bound,
    // each bound to this strand node's own peer id so the receiver can attribute it.
    const ports = boundPorts(node);
    expect(ports.tcp).toBeGreaterThan(0);
    expect(ports.ws).toBeGreaterThan(0);
    expect(answerFor(node)).toEqual(expect.arrayContaining([
      `${DECLARED_HOST}/tcp/${ports.tcp}/p2p/${selfId}`,
      `${DECLARED_HOST}/tcp/${ports.ws}/ws/p2p/${selfId}`
    ]));
  });
});

describe('expandPublicHostAddrs', () => {
  it('carries a declared host onto each port and transport bound, once', () => {
    const bound = [
      // One `/ip4/0.0.0.0/tcp/<port>` listener reports itself per interface, all on the
      // same port — so several interfaces must collapse into one entry, not one each.
      '/ip4/127.0.0.1/tcp/4100',
      '/ip4/192.168.1.9/tcp/4100',
      `/ip4/${ROUTABLE_IP}/tcp/4100`,
      // A second transport on its own port: the `/ws` suffix travels with it.
      '/ip4/192.168.1.9/tcp/4101/ws',
      // A relay's circuit address contributes nothing: the port in it is the RELAY's, and
      // this machine's declared host says nothing about being reached there.
      '/ip4/9.9.9.9/tcp/4001/p2p/12D3KooWFpjUfPWFSQXYCnKgMvAFKxrUuGAGH7mUwNpiMCMnxTRc/p2p-circuit'
    ];

    expect(expandPublicHostAddrs([DECLARED_HOST], bound)).toEqual([
      `${DECLARED_HOST}/tcp/4100`,
      `${DECLARED_HOST}/tcp/4101/ws`
    ]);
  });

  it('expands every declared host, and nothing at all with no bound port', () => {
    expect(expandPublicHostAddrs([DECLARED_HOST, '/ip4/198.18.7.4'], ['/ip4/127.0.0.1/tcp/4100/ws'])).toEqual([
      `${DECLARED_HOST}/tcp/4100/ws`,
      '/ip4/198.18.7.4/tcp/4100/ws'
    ]);
    // A node listening on nothing but a relay search slot has no port of its own to offer.
    expect(expandPublicHostAddrs([DECLARED_HOST], ['/p2p-circuit'])).toEqual([]);
  });
});

describe('publicTransportAddrs', () => {
  it('keeps a bound address whose host is routable and nothing else', () => {
    // `includeTcp` matters here and is the easy thing to get wrong: a strand node's direct
    // listener is plain TCP, so without it the arm that needs no configuration at all —
    // the one that fixes a VPS by itself — would select nothing.
    expect(publicTransportAddrs([
      `/ip4/${ROUTABLE_IP}/tcp/4100`,
      `/ip4/${ROUTABLE_IP}/tcp/4101/ws`,
      '/ip4/192.168.1.9/tcp/4100',
      '/ip4/127.0.0.1/tcp/4100',
      '/ip4/0.0.0.0/tcp/4100',
      '/ip4/9.9.9.9/tcp/4001/p2p/12D3KooWFpjUfPWFSQXYCnKgMvAFKxrUuGAGH7mUwNpiMCMnxTRc/p2p-circuit'
    ])).toEqual([`/ip4/${ROUTABLE_IP}/tcp/4100`, `/ip4/${ROUTABLE_IP}/tcp/4101/ws`]);
  });
});

describe('resolvePublicHosts', () => {
  it('treats absent and empty alike as unset', () => {
    expect(resolvePublicHosts(undefined)).toBeUndefined();
    expect(resolvePublicHosts({ publicHosts: [] })).toBeUndefined();
    expect(resolvePublicHosts({ publicHosts: [DECLARED_HOST] })).toEqual([DECLARED_HOST]);
  });

  it('refuses an entry that names a port, or that does not parse, naming the field', () => {
    // Fail-fast at node start, as a malformed `announceAddrs` or `relayAddrs` entry already
    // is: an entry carrying a port would be one node's, and every node on the machine reads
    // this setting.
    expect(() => resolvePublicHosts({ publicHosts: [`${DECLARED_HOST}/tcp/4001`] }))
      .toThrow(/network\.publicHosts.*\/tcp/s);
    expect(() => resolvePublicHosts({ publicHosts: ['server.example.com'] }))
      .toThrow(/network\.publicHosts entry is not a valid multiaddr/);
    expect(() => resolvePublicHosts({ publicHosts: [''] }))
      .toThrow(/network\.publicHosts entry names no host/);
  });
});

/**
 * What the strand-addr RPC would hand a sibling for a strand running on `node` —
 * `CadreNode.getStrandMultiaddrs`, driven with its strand registry stubbed down to the one
 * node under test (the surrounding manager needs a control database and a cohort, neither of
 * which this question involves).
 *
 * The own-party audience, so the question stays "what did the node advertise": a cross-party
 * audience narrows the same list by what the recipient could dial (`strand-addr-audience.ts`).
 */
function answerFor(node: Libp2p): string[] {
  const cadre = new CadreNode(createConfig());
  (cadre as unknown as { strandManager: unknown }).strandManager = {
    getInstance: (id: string) => (id === 's1' ? { strandId: 's1', status: 'active', libp2pNode: node } : undefined)
  };
  return (cadre as unknown as { getStrandMultiaddrs(id: string, audience: StrandAddrAudience): string[] })
    .getStrandMultiaddrs('s1', OWN_PARTY_AUDIENCE);
}

/** The ports `node` actually bound, per transport, read off its own reported addresses. */
function boundPorts(node: Libp2p): { tcp: number; ws: number } {
  const ports = { tcp: 0, ws: 0 };
  for (const addr of node.getMultiaddrs()) {
    const parts = addr.toString().split('/');
    const port = Number(parts[parts.indexOf('tcp') + 1]);
    if (addr.toString().includes('/ws')) {
      ports.ws = port;
    } else if (parts.includes('tcp')) {
      ports.tcp = port;
    }
  }
  return ports;
}

/** A plain libp2p node on `listenAddrs`, stopped by the hook above. */
async function startNode(listenAddrs: string[] | undefined): Promise<Libp2p> {
  const node = await createLibp2p({
    addresses: { listen: listenAddrs ?? [] },
    transports: [tcp(), webSockets()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()]
  });
  nodes.push(node);
  return node;
}

function createConfig(): CadreNodeConfig {
  return {
    controlNetwork: { partyId: 'public-address-test', bootstrapNodes: [] },
    nodeClass: 'device'
  };
}
