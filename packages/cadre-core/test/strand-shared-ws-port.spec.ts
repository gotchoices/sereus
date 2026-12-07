import { describe, it, expect } from 'vitest';
import { resolveStrandWsPort, sharedStrandWsListenAddr, type StrandWsListener } from '../src/strand-shared-ws-port.js';
import type { NetworkConfig } from '../src/types.js';

/**
 * The refusals an operator configuring `network.strandWsPort` actually meets, and the one address
 * the setting derives. This is the branching in the module: everything else about the shared port
 * is exercised end to end against a real HTTP server in `strand-shared-ws.spec.ts`.
 *
 * Every refusal must name the field, because the message is the only thing an operator reading a
 * failed start has to go on.
 */

/** A stand-in for the Node-only listener: the field's presence is all this module reads. */
const listener: StrandWsListener = {
  start: async () => {},
  boundPort: () => undefined,
  wrap: (transports) => transports,
  stop: async () => {}
};

/** A config the setting is valid on, so each case below changes exactly one thing. */
const usable: NetworkConfig = {
  listenAddrs: ['/ip4/0.0.0.0/tcp/0/ws'],
  strandWsListener: listener,
  defaultTransports: () => []
};

describe('resolveStrandWsPort', () => {
  it('is undefined when the operator configured no shared port', () => {
    expect(resolveStrandWsPort(usable)).toBeUndefined();
    expect(resolveStrandWsPort(undefined)).toBeUndefined();
  });

  it('returns the configured port on a usable config', () => {
    expect(resolveStrandWsPort({ ...usable, strandWsPort: 21000 })).toBe(21000);
  });

  it.each([
    {
      refusal: 'a port outside 1..65535',
      network: { ...usable, strandWsPort: 70000 },
      expected: /must name a whole port in 1\.\.65535, got 70000/
    },
    {
      refusal: 'no WebSocket listen entry',
      network: { ...usable, listenAddrs: ['/ip4/0.0.0.0/tcp/4001'], strandWsPort: 21000 },
      expected: /needs exactly one plain WebSocket entry in network\.listenAddrs .* names none/s
    },
    {
      refusal: 'a secure WebSocket entry only',
      network: { ...usable, listenAddrs: ['/ip4/0.0.0.0/tcp/4002/wss'], strandWsPort: 21000 },
      expected: /The secure entry \/ip4\/0\.0\.0\.0\/tcp\/4002\/wss is not one/
    },
    {
      refusal: 'two WebSocket listen entries',
      network: {
        ...usable,
        listenAddrs: ['/ip4/0.0.0.0/tcp/0/ws', '/ip4/127.0.0.1/tcp/0/ws'],
        strandWsPort: 21000
      },
      expected: /is one listener on one interface, but network\.listenAddrs names 2 WebSocket entries/
    },
    {
      refusal: 'a port network.listenAddrs already names',
      network: { ...usable, listenAddrs: ['/ip4/0.0.0.0/tcp/21000/ws'], strandWsPort: 21000 },
      expected: /is a port network\.listenAddrs names in \/ip4\/0\.0\.0\.0\/tcp\/21000\/ws/
    },
    {
      refusal: 'a port inside network.strandPortRange',
      network: { ...usable, strandPortRange: { start: 20900, end: 21100 }, strandWsPort: 21000 },
      expected: /lies in network\.strandPortRange \(20900-21100\)/
    },
    {
      refusal: 'no injected listener',
      network: { ...usable, strandWsListener: undefined, strandWsPort: 21000 },
      expected: /needs network\.strandWsListener/
    },
    {
      refusal: 'no transport list to serve it',
      network: { ...usable, defaultTransports: undefined, strandWsPort: 21000 },
      expected: /needs a transport list to serve it/
    }
  ])('refuses $refusal, naming the field', ({ network, expected }) => {
    expect(() => resolveStrandWsPort(network)).toThrow(expected);
    expect(() => resolveStrandWsPort(network)).toThrow(/network\.strandWsPort/);
  });
});

describe('sharedStrandWsListenAddr', () => {
  /**
   * The interface comes from the entry the operator wrote, which is why the shared port needs no
   * second setting naming one.
   */
  it('carries the operator\'s own interface at the shared port', () => {
    const network = { ...usable, listenAddrs: ['/ip4/192.168.1.9/tcp/0/ws'], strandWsPort: 21000 };

    expect(sharedStrandWsListenAddr(network)).toBe('/ip4/192.168.1.9/tcp/21000/ws');
  });

  it('refuses to derive an address when no shared port is configured', () => {
    expect(() => sharedStrandWsListenAddr(usable)).toThrow(/network\.strandWsPort is not set/);
  });
});
