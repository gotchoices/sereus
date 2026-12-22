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
  resolvePublicReach,
  samePublicReach,
  vouchPublicAddrs,
  type PortReach,
  type PublicReach
} from '../src/public-address.js';
import { strandNodeAddrs } from '../src/strand-network-config.js';
import { freePort } from './relay-test-addrs.js';
import { OWN_PARTY_AUDIENCE, type StrandAddrAudience } from '../src/strand-addr-audience.js';
import type { CadreNodeConfig, NetworkConfig } from '../src/types.js';

/**
 * `public-address.ts`: what a node advertises as its OWN reachable address.
 *
 * The first case is the reported bug (gotchoices/sereus#71), against a real libp2p stack:
 * a strand node binds a port the operating system chose, and nothing the operator could
 * configure named that port — so the addresses it handed another party were all
 * machine-local and the joiner never connected. The rest pin the three rules the fix rests
 * on: which bound addresses a node may vouch for unaided, how a declared host becomes an
 * address, and which of this machine's ports a declared host is allowed to claim.
 *
 * A note for anyone adding a case here: `203.0.113.0/24` is NOT usable as a stand-in for a
 * public address. libp2p's `isPrivateIp` treats RFC 5737 documentation space as private, so
 * a test built on it would prove the opposite of what it set out to. `93.184.216.34` is
 * genuinely routable and is what these use.
 */

const DECLARED_HOST = '/dns4/server.example.com';
const ROUTABLE_IP = '93.184.216.34';
/** A TLS proxy in front of one of this machine's ports. */
const FRONT = '/dns4/node.example/tcp/443';
/** A real peer id, for the `/http-path/<peer id>` suffix a shared WebSocket port carries. */
const STRAND_PEER_ID = '12D3KooWFpjUfPWFSQXYCnKgMvAFKxrUuGAGH7mUwNpiMCMnxTRc';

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
    const node = await startNode(strandNodeAddrs(network).listenAddrs);
    const selfId = node.peerId.toString();

    // Before the vouch — the reported behaviour. Every address the strand node publishes
    // is one only this machine can reach, so a joiner from another party has nothing to
    // dial even with the port wide open.
    expect(answerFor(node)).not.toContainEqual(expect.stringContaining('server.example.com'));

    vouchPublicAddrs(node, resolvePublicReach(network), 'strand s1');

    // After it: the declared host, once per port-and-transport the node actually bound,
    // each bound to this strand node's own peer id so the receiver can attribute it. This
    // config names no port map, so every bound port is claimed at its own number.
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

  it('claims only the mapped ports, at the number they are reached at from outside', () => {
    // A strand node's two listeners, as `strandNodeAddrs` leaves them: the direct one on a
    // port the operating system chose, which no router entry or published container port
    // covers, and the shared WebSocket port a manager DID map — under a different outside
    // number, which is the case a port-less declared host cannot express.
    const bound = [
      '/ip4/192.168.1.9/tcp/54321',
      `/ip4/192.168.1.9/tcp/21000/ws/http-path/${STRAND_PEER_ID}`
    ];

    expect(expandPublicHostAddrs([DECLARED_HOST], bound, { 21000: 30000 })).toEqual([
      `${DECLARED_HOST}/tcp/30000/ws/http-path/${STRAND_PEER_ID}`
    ]);
    // Present but empty is NOT "unset": the hosts reach no port, so nothing is claimed.
    expect(expandPublicHostAddrs([DECLARED_HOST], bound, {})).toEqual([]);
  });

  it('puts a TLS front on the WebSocket port it is named for, keeping the strand path', () => {
    const bound = [
      '/ip4/192.168.1.9/tcp/54321',
      '/ip4/127.0.0.1/tcp/10004/ws',
      '/ip4/192.168.1.9/tcp/10004/ws',
      `/ip4/192.168.1.9/tcp/21000/ws/http-path/${STRAND_PEER_ID}`
    ];

    expect(expandPublicHostAddrs([DECLARED_HOST], bound, {
      // Plain TCP carries no WebSocket for a front to pass on, so its front adds nothing.
      54321: { port: 54321, tls: [FRONT] },
      10004: { port: 30004, tls: [FRONT] },
      // No `port`: the declared host does not reach this one, and the front still does.
      21000: { tls: [FRONT] }
    })).toEqual([
      `${DECLARED_HOST}/tcp/54321`,
      `${DECLARED_HOST}/tcp/30004/ws`,
      `${FRONT}/tls/ws`,
      `${FRONT}/tls/ws/http-path/${STRAND_PEER_ID}`
    ]);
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

/**
 * The half of the mechanism that cannot be read off the expansion: an address a node
 * published once has to come back OFF when the reach stops producing it.
 *
 * Against a real libp2p node and an `/ip4/` declared host, because that combination is what
 * makes withdrawal more than one call. libp2p turns a confirmed public-IPv4 observed address
 * into an "IP mapping", `removeObservedAddr` only marks such a mapping unverified, and
 * `IPMappings.confirm` matches on the external IP alone — so without
 * `removePublicAddressMapping` the old port is re-verified by the very next vouch, which the
 * reconcile pass issues at least every two minutes. The third vouch below is what would
 * catch that.
 *
 * The listener is on `0.0.0.0` on purpose: libp2p only upgrades to an IP mapping when the
 * transport reports a non-loopback address, so a loopback-only node would quietly take the
 * simpler `observed` path and prove nothing about the mapping.
 */
describe('a reach that moves a port stops advertising the old one', () => {
  it('withdraws the declared-host address the new reach no longer produces', async () => {
    const node = await startNode(['/ip4/0.0.0.0/tcp/0']);
    const selfId = node.peerId.toString();
    const bound = boundPorts(node).tcp;
    expect(bound).toBeGreaterThan(0);
    const reach = (outside: number): PublicReach => ({ hosts: [`/ip4/${ROUTABLE_IP}`], ports: { [bound]: outside } });
    const at = (outside: number): string => `/ip4/${ROUTABLE_IP}/tcp/${outside}/p2p/${selfId}`;

    vouchPublicAddrs(node, reach(30000), 'control');
    expect(advertised(node)).toContain(at(30000));

    // The router entry moves. The node must advertise the new outside port and nothing at
    // the old one.
    vouchPublicAddrs(node, reach(30001), 'control');
    expect(advertised(node)).toContain(at(30001));
    expect(advertised(node)).not.toContain(at(30000));

    // And it must still be gone after the next unchanged pass — a stale IP mapping that was
    // only unverified would be re-verified here and come back.
    vouchPublicAddrs(node, reach(30001), 'control');
    expect(advertised(node)).toContain(at(30001));
    expect(advertised(node)).not.toContain(at(30000));
  });

  it('withdraws everything when the reach says no port is reachable', async () => {
    const node = await startNode(['/ip4/0.0.0.0/tcp/0']);
    const bound = boundPorts(node).tcp;

    vouchPublicAddrs(node, { hosts: [DECLARED_HOST], ports: { [bound]: 30000 } }, 'control');
    expect(advertised(node)).toContainEqual(expect.stringContaining('server.example.com'));

    vouchPublicAddrs(node, { hosts: [DECLARED_HOST], ports: {} }, 'control');
    expect(advertised(node)).not.toContainEqual(expect.stringContaining('server.example.com'));
  });
});

describe('a machine with a TLS front and no declared host', () => {
  it('advertises the front, and nothing else from the declared set', async () => {
    const node = await startNode(['/ip4/127.0.0.1/tcp/0/ws']);
    const bound = boundPorts(node).ws;

    expect(vouchPublicAddrs(node, { hosts: [], ports: { [bound]: { port: bound, tls: [FRONT] } } }, 'control'))
      .toEqual({ transport: [], observed: [`${FRONT}/tls/ws`] });
    expect(advertised(node)).toContain(`${FRONT}/tls/ws/p2p/${node.peerId.toString()}`);
  });
});

/**
 * The same contract through the public surface a manager uses: the configured reach at
 * start, and a replacement applied to a running node. A `/dns4/` host here, which libp2p
 * never upgrades to an IP mapping — so between this and the case above both withdrawal paths
 * are covered.
 */
describe('CadreNode public reach', () => {
  it('advertises the control port at its outside number and TLS front, and replaces both while running', async () => {
    const port = await freePort();
    const node = new CadreNode({
      ...createConfig(),
      network: {
        listenAddrs: [`/ip4/127.0.0.1/tcp/${port}/ws`],
        publicHosts: [DECLARED_HOST],
        publicPorts: { [port]: { port: 30000, tls: [FRONT] } }
      }
    });

    try {
      await node.start();
      const control = node.getControlNode();
      const selfId = control!.peerId.toString();
      const at = (outside: number): string => `${DECLARED_HOST}/tcp/${outside}/ws/p2p/${selfId}`;
      const atFront = `${FRONT}/tls/ws/p2p/${selfId}`;

      // The outside number, not the one it bound: the whole point of the map.
      expect(advertised(control!)).toContain(at(30000));
      expect(advertised(control!)).not.toContain(at(port));
      expect(advertised(control!)).toContain(atFront);

      // The front goes away: its address is withdrawn and the plain one stays.
      node.setPublicReach({ hosts: [DECLARED_HOST], ports: { [port]: 30000 } });
      expect(advertised(control!)).not.toContain(atFront);
      expect(advertised(control!)).toContain(at(30000));

      expect(node.setPublicReach({ hosts: [DECLARED_HOST], ports: { [port]: 30001 } }))
        .toEqual({ hosts: [DECLARED_HOST], ports: { [port]: 30001 } });
      expect(advertised(control!)).toContain(at(30001));
      expect(advertised(control!)).not.toContain(at(30000));

      // A malformed replacement leaves the value in force untouched.
      expect(() => node.setPublicReach({ hosts: [`${DECLARED_HOST}/tcp/4001`] }))
        .toThrow(/network\.publicHosts/);
      expect(node.getPublicReach()).toEqual({ hosts: [DECLARED_HOST], ports: { [port]: 30001 } });
      expect(advertised(control!)).toContain(at(30001));
    } finally {
      await node.stop();
    }
  }, 30000);
});

describe('resolvePublicReach', () => {
  it('treats an empty host list as unset, and an absent port map as unlike an empty one', () => {
    expect(resolvePublicReach(undefined)).toEqual({ hosts: [] });
    expect(resolvePublicReach({ publicHosts: [] })).toEqual({ hosts: [] });
    expect(resolvePublicReach({ publicHosts: [DECLARED_HOST] })).toEqual({ hosts: [DECLARED_HOST] });
    expect(resolvePublicReach({ publicHosts: [DECLARED_HOST], publicPorts: {} }))
      .toEqual({ hosts: [DECLARED_HOST], ports: {} });
    expect(resolvePublicReach({ publicHosts: [DECLARED_HOST], publicPorts: { 4001: 30000 } }))
      .toEqual({ hosts: [DECLARED_HOST], ports: { 4001: 30000 } });
  });

  it('refuses a host entry that names a port, or that does not parse, naming the field', () => {
    // Fail-fast at node start, as a malformed `announceAddrs` or `relayAddrs` entry already
    // is: an entry carrying a port would be one node's, and every node on the machine reads
    // this setting.
    expect(() => resolvePublicReach({ publicHosts: [`${DECLARED_HOST}/tcp/4001`] }))
      .toThrow(/network\.publicHosts.*\/tcp/s);
    expect(() => resolvePublicReach({ publicHosts: ['server.example.com'] }))
      .toThrow(/network\.publicHosts entry is not a valid multiaddr/);
    expect(() => resolvePublicReach({ publicHosts: [''] }))
      .toThrow(/network\.publicHosts entry names no host/);
  });

  it('refuses a port that is not a whole number in 1..65535, naming the field', () => {
    // The last three are what a manager can send over a management API where the static type
    // is only a claim: anything that is not a map of ports must throw rather than enumerate as
    // no entries, which would read as "these hosts reach no port" and withdraw everything.
    const bad = [
      { 4001: 70000 }, { 4001: 0 }, { 4001: 3.5 }, { 0: 30000 }, { 3.5: 30000 }, { 4001: true },
      30000, [30000], null
    ] as unknown as Array<Record<number, number>>;
    for (const publicPorts of bad) {
      expect(() => resolvePublicReach({ publicHosts: [DECLARED_HOST], publicPorts }))
        .toThrow(/network\.publicPorts/);
    }
  });

  it('spells an entry with no TLS front as the bare number, however it was written', () => {
    expect(resolvePublicReach({
      publicHosts: [],
      publicPorts: { 4001: { port: 30000 }, 4002: { port: 4002, tls: [] }, 4003: { tls: [FRONT] } }
    })).toEqual({ hosts: [], ports: { 4001: 30000, 4002: 4002, 4003: { tls: [FRONT] } } });
  });

  it('refuses an object entry that is not a port and TLS fronts, naming what is wrong with it', () => {
    const refusals: Array<[entry: unknown, message: RegExp]> = [
      [{}, /network\.publicPorts .*"4001" names neither a port nor a TLS front/],
      [{ tls: [] }, /network\.publicPorts .*"4001" names neither a port nor a TLS front/],
      // A misspelling beside a valid key would otherwise be dropped without a word.
      [{ port: 4001, tsl: [FRONT] }, /network\.publicPorts .*"4001" has an unknown key "tsl"/],
      [{ port: 70000 }, /network\.publicPorts port 70000 .*"4001"/],
      [{ tls: FRONT }, /network\.publicPorts tls .*"4001" must be an array/]
    ];
    const badFronts = [
      '/dns4/node.example', '/dns4/node.example/tcp/0', '/dns4/node.example/udp/443', '/dns4/node.example/tcp/443/tls/ws',
      `/ip4/${ROUTABLE_IP}/tcp/443`, 'node.example:443', '', 443
    ];
    for (const front of badFronts) {
      refusals.push([{ tls: [front] }, /network\.publicPorts tls entry .*"4001" must be a DNS name and a TCP port/]);
    }
    for (const [entry, message] of refusals) {
      expect(() => resolvePublicReach({ publicPorts: { 4001: entry as PortReach } }), JSON.stringify(entry))
        .toThrow(message);
    }
  });
});

describe('samePublicReach', () => {
  it('ignores host order, and tells an absent port map from an empty one', () => {
    const host = (...hosts: string[]): PublicReach => ({ hosts });
    expect(samePublicReach(host(DECLARED_HOST, '/ip4/198.18.7.4'), host('/ip4/198.18.7.4', DECLARED_HOST))).toBe(true);
    expect(samePublicReach(host(DECLARED_HOST), host())).toBe(false);
    // Absent means "every bound port"; empty means "none" — a manager that confused the two
    // would advertise dead addresses or none at all.
    expect(samePublicReach(host(DECLARED_HOST), { hosts: [DECLARED_HOST], ports: {} })).toBe(false);
    expect(samePublicReach({ hosts: [], ports: { 1: 2 } }, { hosts: [], ports: { 1: 2 } })).toBe(true);
    expect(samePublicReach({ hosts: [], ports: { 1: 2 } }, { hosts: [], ports: { 1: 3 } })).toBe(false);
    expect(samePublicReach({ hosts: [], ports: { 1: 2 } }, { hosts: [], ports: { 1: 2, 4: 5 } })).toBe(false);
  });

  it('compares TLS fronts in any order, and an entry in either of its forms', () => {
    const on = (entry: number | PortReach): PublicReach => ({ hosts: [], ports: { 1: entry } });
    const other = '/dns4/other.example/tcp/443';
    expect(samePublicReach(on({ port: 2, tls: [FRONT, other] }), on({ port: 2, tls: [other, FRONT] }))).toBe(true);
    expect(samePublicReach(on(2), on({ port: 2, tls: [] }))).toBe(true);
    expect(samePublicReach(on(2), on({ port: 2, tls: [FRONT] }))).toBe(false);
    expect(samePublicReach(on({ tls: [FRONT] }), on({ port: 2, tls: [FRONT] }))).toBe(false);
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

/** Every address `node` currently publishes — what a peer identifying with it is told. */
function advertised(node: Libp2p): string[] {
  return node.getMultiaddrs().map((addr) => addr.toString());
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
    controlNetwork: { partyId: 'public-address-test-' + Math.random().toString(36).slice(2), bootstrapNodes: [] },
    nodeClass: 'device'
  };
}
