/**
 * Host-port tracking shared by the orchestrators that hand out ports from a
 * bounded range (this package's `DockerOrchestrator`, cadre-host's
 * `HostProcessOrchestrator`).
 *
 * Two grains. Single ports ({@link PortAllocator.allocate} and friends) serve a node's own
 * fixed listeners — health, metrics, libp2p TCP and WebSocket, and the one shared strand
 * WebSocket port cadre-host gives each child. Contiguous runs ({@link
 * PortAllocator.allocateBlock} and friends) serve a caller that has to name a whole range
 * before it knows which numbers inside it will be used, because a range is what a router rule
 * or a container's published-port list can be written as.
 *
 * NOTE: nothing in this repository allocates a block any more — cadre-host gives each node one
 * strand port rather than a block of them (`trim-the-strand-port-block`). The methods are kept
 * as this package's own surface; `backlog/dead-code-cleanup-and-knip-gate` is where they get
 * swept if nothing claims them.
 */

/** An inclusive run of ports, `end >= start` — a range a caller hands out of or reserves. */
export interface PortBlock {
  start: number;
  end: number;
}

/**
 * Range-based port tracker. Allocations are in-memory; on orchestrator
 * restart the caller rehydrates the used-set via `markUsed(port)` before
 * serving new allocations — cadre-host from its persisted node handles, the
 * provider from its live containers' Docker port bindings.
 */
export class PortAllocator {
  private readonly usedPorts = new Set<number>();

  constructor(
    private readonly start: number,
    private readonly end: number,
  ) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start <= 0 || end < start) {
      throw new Error(`Invalid port range: ${start}..${end}`);
    }
  }

  allocate(): number {
    for (let port = this.start; port <= this.end; port++) {
      if (!this.usedPorts.has(port)) {
        this.usedPorts.add(port);
        return port;
      }
    }
    throw new Error(`No available ports in range ${this.start}..${this.end}`);
  }

  release(port: number): void {
    this.usedPorts.delete(port);
  }

  /**
   * Used during restart rehydration to reserve ports already in use. A no-op for a
   * port outside the range, and for a non-integer: a handle persisted by an older
   * build lacks the ports added since, and `undefined` must not enter the used-set.
   */
  markUsed(port: number): void {
    if (!Number.isInteger(port) || port < this.start || port > this.end) {
      return;
    }
    this.usedPorts.add(port);
  }

  has(port: number): boolean {
    return this.usedPorts.has(port);
  }

  /**
   * The lowest contiguous run of `size` free ports in the range, marked used.
   *
   * Contiguous and not merely `size` free ports anywhere, because the block is handed
   * to a node as two numbers (a start and an end) and reaches a router as one forwarded
   * range: a set of scattered ports could be expressed as neither. Lowest-first keeps
   * the blocks packed against the bottom of the range, so the ports a router has to
   * cover stay as few as the number of nodes demands.
   *
   * @throws when the range holds no such run — which the caller is expected to handle rather
   * than letting a full range fail whatever it was provisioning.
   */
  allocateBlock(size: number): PortBlock {
    if (!Number.isInteger(size) || size <= 0) {
      throw new Error(`Invalid port block size: ${size}`);
    }
    // The lowest port of the run currently being measured. A used port cannot be part of
    // any run, so meeting one restarts the measurement after it.
    let runStart = this.start;
    for (let port = this.start; port <= this.end; port++) {
      if (this.usedPorts.has(port)) {
        runStart = port + 1;
        continue;
      }
      if (port - runStart + 1 < size) continue;
      for (let held = runStart; held <= port; held++) this.usedPorts.add(held);
      return { start: runStart, end: port };
    }
    throw new Error(`No run of ${size} contiguous ports in range ${this.start}..${this.end}`);
  }

  /** Give a block back, port by port. Releasing a port the used-set never held is a no-op. */
  releaseBlock(block: PortBlock): void {
    const held = this.heldPartOf(block);
    if (!held) return;
    for (let port = held.start; port <= held.end; port++) this.release(port);
  }

  /**
   * Hold a block during restart rehydration — the inverse of {@link releaseBlock}. Ports
   * outside the range are skipped, as {@link markUsed} does, so a block persisted while a
   * different range was configured reserves only the part that is still this allocator's
   * to hand out. A block whose ends are not whole numbers reserves nothing.
   */
  reserveBlock(block: PortBlock): void {
    const held = this.heldPartOf(block);
    if (!held) return;
    for (let port = held.start; port <= held.end; port++) this.markUsed(port);
  }

  /**
   * The part of `block` this allocator's used-set could hold — the block clipped to the
   * range — or `null` when that is nothing, which includes either end not being a whole
   * number.
   *
   * Both block methods walk this rather than the block's own bounds. The bounds reach them
   * from a record written by an earlier run (cadre-host's `state.json`), so a file that was
   * corrupted or hand-edited to a vast `end` would otherwise drive a loop of that length
   * through calls that are no-ops outside the range anyway.
   */
  private heldPartOf(block: PortBlock): PortBlock | null {
    if (!Number.isInteger(block.start) || !Number.isInteger(block.end)) return null;
    const start = Math.max(block.start, this.start);
    const end = Math.min(block.end, this.end);
    return end < start ? null : { start, end };
  }
}

/**
 * Allocate one port per key atomically, in `keys` order — a mid-way failure (an
 * exhausted range) releases everything already taken rather than stranding the
 * ports it got before the throw. `overrides` supply a port instead of allocating
 * one (in cadre-host: a re-spawn's previous ports).
 *
 * Overrides are reserved FIRST, before any allocation, so an override that
 * happens to sit inside the managed range cannot also be handed out to another
 * key. Reserving is `markUsed`, a documented no-op outside the range.
 *
 * NOTE: an override is trusted, not checked — `markUsed` does not refuse a port
 * another holder already has, nor two keys naming the same port. Safe for
 * today's caller: a cadre-host re-spawn's overrides were released by its own
 * handle drop with no `await` in between. If a caller ever passes ports it did
 * not just release, refuse an override that `allocator.has()` or that repeats
 * another key's port.
 */
export function allocatePortSet<K extends string>(
  allocator: PortAllocator,
  keys: readonly K[],
  overrides?: Partial<Record<K, number>>,
): Record<K, number> {
  const reserved: number[] = [];
  const ports: Partial<Record<K, number>> = {};
  try {
    for (const key of keys) {
      const override = overrides?.[key];
      if (override === undefined) continue;
      allocator.markUsed(override);
      reserved.push(override);
      ports[key] = override;
    }
    for (const key of keys) {
      if (ports[key] !== undefined) continue;
      const port = allocator.allocate();
      reserved.push(port);
      ports[key] = port;
    }
  } catch (err) {
    for (const port of reserved) allocator.release(port);
    throw err;
  }
  return ports as Record<K, number>;
}

/**
 * Hold a whole port set against `allocator` — the inverse of
 * {@link releasePortSet}. A key the set lacks is skipped (see `markUsed`).
 */
export function reservePortSet<K extends string>(
  allocator: PortAllocator,
  keys: readonly K[],
  ports: Partial<Record<K, number>>,
): void {
  for (const key of keys) {
    const port = ports[key];
    if (port !== undefined) allocator.markUsed(port);
  }
}

/**
 * Give a whole port set back to `allocator`. A key the set lacks releases
 * nothing: deleting a value the used-set never held is a no-op.
 */
export function releasePortSet<K extends string>(
  allocator: PortAllocator,
  keys: readonly K[],
  ports: Partial<Record<K, number>>,
): void {
  for (const key of keys) {
    const port = ports[key];
    if (port !== undefined) allocator.release(port);
  }
}
