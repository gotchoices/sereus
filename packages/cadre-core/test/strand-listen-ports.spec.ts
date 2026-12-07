import { describe, it, expect } from 'vitest';
import {
  applyRememberedListenPorts,
  boundListenPorts,
  isListenAddrBindFailure
} from '../src/strand-listen-ports.js';

/**
 * The module's own rules, asserted directly — the same split `announce-addrs.spec.ts` keeps
 * for its sibling module. What is pinned here is where the sharp edges are: the key is the
 * ZEROED entry so an entry's identity does not move with its port, a bound address is
 * attributed by protocol stack rather than by host, two entries sharing a stack remember
 * NOTHING rather than guessing, and the one-shot rebuild fires on a refused listen address
 * and on nothing else.
 */

const WS_ENTRY = '/ip4/0.0.0.0/tcp/0/ws';
const TCP_ENTRY = '/ip4/0.0.0.0/tcp/0';
const CIRCUIT_ENTRY = '/p2p-circuit';

describe('applyRememberedListenPorts', () => {
  it('substitutes a remembered port into the entry that asked for it', () => {
    expect(applyRememberedListenPorts([WS_ENTRY], { [WS_ENTRY]: 65052 })).toEqual({
      listenAddrs: ['/ip4/0.0.0.0/tcp/65052/ws'],
      applied: [WS_ENTRY]
    });
  });

  it('leaves an entry nothing is remembered for, and reports it as not applied', () => {
    expect(applyRememberedListenPorts([TCP_ENTRY, WS_ENTRY], { [WS_ENTRY]: 65052 })).toEqual({
      listenAddrs: [TCP_ENTRY, '/ip4/0.0.0.0/tcp/65052/ws'],
      applied: [WS_ENTRY]
    });
  });

  it('passes a circuit entry and an empty list through untouched', () => {
    // A relay-only node (a phone, a browser) configures no direct listener at all, so there
    // is nothing of its own to rebind — its reachability is the circuit address, whose port
    // belongs to the relay and already survives a restart.
    expect(applyRememberedListenPorts([CIRCUIT_ENTRY], { [CIRCUIT_ENTRY]: 65052 })).toEqual({
      listenAddrs: [CIRCUIT_ENTRY],
      applied: []
    });
    expect(applyRememberedListenPorts([], { [WS_ENTRY]: 65052 })).toEqual({ listenAddrs: [], applied: [] });
  });

  it('refuses a persisted value that is not a port, rather than asking libp2p to bind it', () => {
    for (const port of [0, 70000, 1.5]) {
      expect(applyRememberedListenPorts([WS_ENTRY], { [WS_ENTRY]: port })).toEqual({
        listenAddrs: [WS_ENTRY],
        applied: []
      });
    }
  });
});

describe('boundListenPorts', () => {
  it('reads one entry’s port back off the several interfaces it bound', () => {
    expect(boundListenPorts([WS_ENTRY], [
      '/ip4/127.0.0.1/tcp/65052/ws',
      '/ip4/192.168.1.9/tcp/65052/ws'
    ])).toEqual({ [WS_ENTRY]: 65052 });
  });

  it('keys the port under the zeroed entry, and tells two stacks apart', () => {
    expect(boundListenPorts([TCP_ENTRY, WS_ENTRY], [
      '/ip4/192.168.1.9/tcp/4100',
      '/ip4/192.168.1.9/tcp/4200/ws'
    ])).toEqual({ [TCP_ENTRY]: 4100, [WS_ENTRY]: 4200 });
  });

  it('remembers nothing for a strand whose two entries share a protocol stack', () => {
    // `/ip4/0.0.0.0/tcp/0` beside `/ip4/127.0.0.1/tcp/0` survives the exact-string dedupe in
    // `strandNodeAddrs`, and nothing can say which of the two bound which port. Guessing by
    // order would swap the two interfaces across a restart.
    expect(boundListenPorts([TCP_ENTRY, '/ip4/127.0.0.1/tcp/0'], [
      '/ip4/192.168.1.9/tcp/4100',
      '/ip4/127.0.0.1/tcp/4200'
    ])).toBeUndefined();
  });

  it('is not confused by the repeated circuit entries a relay-configured node binds', () => {
    // `strandNodeAddrs` emits one bare `/p2p-circuit` PER relay and deliberately does not
    // dedupe them, so the production shape for a two-relay machine carries the same string
    // twice. Neither names a local port, so the ambiguity guard above must not fire on them.
    expect(boundListenPorts([TCP_ENTRY, CIRCUIT_ENTRY, CIRCUIT_ENTRY], [
      '/ip4/192.168.1.9/tcp/4100'
    ])).toEqual({ [TCP_ENTRY]: 4100 });
  });

  it('remembers nothing when there is no direct entry, and nothing for a relayed address', () => {
    expect(boundListenPorts([CIRCUIT_ENTRY], ['/ip4/127.0.0.1/tcp/65052/ws'])).toBeUndefined();
    expect(boundListenPorts([WS_ENTRY], ['/ip4/1.2.3.4/tcp/4001/ws/p2p/12D3KooWRelay/p2p-circuit']))
      .toBeUndefined();
  });
});

describe('isListenAddrBindFailure', () => {
  it('accepts libp2p’s refused-listen-address error', () => {
    const error = new Error('Some configured addresses failed to be listened on');
    error.name = 'UnsupportedListenAddressesError';

    expect(isListenAddrBindFailure(error)).toBe(true);
  });

  it('accepts a taken port reported only in the message', () => {
    expect(isListenAddrBindFailure(new Error('listen EADDRINUSE: address already in use 0.0.0.0:65052')))
      .toBe(true);
  });

  it('refuses an unrelated build failure, so a broken build still fails once', () => {
    expect(isListenAddrBindFailure(new Error('no transport available for address'))).toBe(false);
    expect(isListenAddrBindFailure('EADDRINUSE')).toBe(false);
    expect(isListenAddrBindFailure(undefined)).toBe(false);
  });
});
