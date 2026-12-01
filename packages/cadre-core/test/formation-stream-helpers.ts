/**
 * Stream + libp2p-node doubles shared by the three formation specs
 * (`strand-formation-protocol.spec.ts`, `strand-formation-consent.spec.ts`,
 * `strand-formation-manager.spec.ts`).
 *
 * Two flavours of stream, deliberately: {@link MockStream} replays a CANNED inbound frame
 * list (enough to drive a responder whose reply nobody reads back), while
 * {@link QueueStream} is a live in-memory duplex end whose `send()` pushes straight into
 * its peer's reader — needed when both roles run in-process and each must actually see the
 * other's frames.
 */
import type { Libp2p } from '@libp2p/interface';
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';
import type { ControlStream } from '../src/control-stream.js';

/** A `ControlStream` that yields a fixed inbound frame list and records what was written. */
export class MockStream implements ControlStream {
  readonly sent: Uint8Array[] = [];
  closed = false;
  constructor(private readonly inbound: Uint8Array[]) {}
  async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    for (const chunk of this.inbound) yield chunk;
  }
  send(data: Uint8Array): boolean { this.sent.push(data); return true; }
  async close(): Promise<void> { this.closed = true; }
  abort(): void {}
}

/**
 * One end of an in-memory duplex pipe. `send()` delivers straight into the PEER's inbox (a
 * live push, not a canned reply list), so a real caller on one end can write and a real
 * handler on the other end can read.
 */
export class QueueStream implements ControlStream {
  readonly sent: Uint8Array[] = [];
  closed = false;
  peer!: QueueStream;
  private readonly inbox: Uint8Array[] = [];
  private pendingResolve?: (result: IteratorResult<Uint8Array>) => void;
  private ended = false;

  private deliver(data: Uint8Array): void {
    if (this.pendingResolve) {
      const resolve = this.pendingResolve;
      this.pendingResolve = undefined;
      resolve({ value: data, done: false });
      return;
    }
    this.inbox.push(data);
  }

  private endInbox(): void {
    this.ended = true;
    if (this.pendingResolve) {
      const resolve = this.pendingResolve;
      this.pendingResolve = undefined;
      resolve({ value: undefined as unknown as Uint8Array, done: true });
    }
  }

  send(data: Uint8Array): boolean {
    this.sent.push(data);
    this.peer.deliver(data);
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.peer.endInbox();
  }

  abort(_err: Error): void {
    this.closed = true;
    this.peer.endInbox();
  }

  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    return {
      next: (): Promise<IteratorResult<Uint8Array>> => {
        if (this.inbox.length > 0) {
          return Promise.resolve({ value: this.inbox.shift()!, done: false });
        }
        if (this.ended) {
          return Promise.resolve({ value: undefined as unknown as Uint8Array, done: true });
        }
        return new Promise((resolve) => { this.pendingResolve = resolve; });
      }
    };
  }
}

/** Two cross-wired `QueueStream`s: `a.send()` reaches `b`'s reader and vice versa. */
export function makeStreamPair(): [QueueStream, QueueStream] {
  const a = new QueueStream();
  const b = new QueueStream();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

/**
 * A mock node that captures the registered protocol handler so it can be driven directly.
 *
 * `invoke`'s optional `remoteAddr` is where the caller reached the handler from — the one field
 * of a libp2p `Connection` the formation responder reads, to decide which of its own strand
 * addresses this joiner could plausibly dial. Omitted, the connection carries none at all, which
 * the responder reads as no evidence that the two machines share a network.
 */
export function captureHandler(): {
  node: Libp2p;
  invoke: (stream: ControlStream, remoteAddr?: string) => Promise<void>;
} {
  let handler: ((stream: unknown, conn: unknown) => Promise<void>) | undefined;
  const node = {
    handle: (_id: string, fn: (stream: unknown, conn: unknown) => Promise<void>) => { handler = fn; },
    unhandle: () => {}
  } as unknown as Libp2p;
  return {
    node,
    invoke: async (stream: ControlStream, remoteAddr?: string) => {
      if (!handler) throw new Error('handler not registered');
      await handler(stream, remoteAddr === undefined ? {} : { remoteAddr: multiaddr(remoteAddr) });
    }
  };
}

/**
 * An invitation bootstrap address for a {@link bridgingDialer} responder. The bridge ignores
 * it, but it must name a machine: the joiner drops a bootstrap entry that does not.
 */
export const BRIDGED_RESPONDER_ADDR = '/ip4/127.0.0.1/tcp/1/p2p/12D3KooWK99VoVxNE7XzyBwXEzW7xhK7Gpv85r9F3V3fyKSUKPH5';

/**
 * A connection double for the formation dialer: `newStream` resolves to the stream `open` hands
 * back, and `closed` records whether formation closed the connection.
 */
export class MockConnection {
  private static nextId = 0;
  readonly id = `mock-connection-${MockConnection.nextId++}`;
  readonly remotePeer = { toString: (): string => 'mock-responder' };
  closed = false;
  constructor(private readonly open: () => Promise<ControlStream>) {}
  newStream(): Promise<ControlStream> { return this.open(); }
  async close(): Promise<void> { this.closed = true; }
  abort(): void { this.closed = true; }
}

/**
 * A `Libp2p` double for the formation dialer. Each `dial` opens a fresh {@link MockConnection}
 * whose stream comes from `open`, so formation treats the connection as its own.
 */
export function streamDialer(open: (addrs: Multiaddr[]) => Promise<ControlStream>): Libp2p {
  return {
    getConnections: () => [],
    dial: async (addrs: Multiaddr[]) => new MockConnection(() => open(addrs))
  } as unknown as Libp2p;
}

/** The initiator's end of a stream pair whose other end runs a responder's own handler. */
export function bridgedStream(invoke: (stream: ControlStream) => Promise<void>): ControlStream {
  const [respEnd, initEnd] = makeStreamPair();
  // The responder handler owns its own error reporting; anything escaping it would
  // otherwise surface as an unhandled rejection with no attribution.
  void invoke(respEnd).catch((err: unknown) => console.error('responder handler threw', err));
  return initEnd;
}

/** A `Libp2p` double whose every dial bridges straight into a responder's own handler. */
export function bridgingDialer(invoke: (stream: ControlStream) => Promise<void>): Libp2p {
  return streamDialer(async () => bridgedStream(invoke));
}
