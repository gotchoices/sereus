import { describe, expect, it } from 'vitest';

import { PortAllocator } from '../port-allocator.js';

describe('PortAllocator', () => {
  it('allocates sequentially, releases, and reuses', () => {
    const a = new PortAllocator(100, 102);
    expect(a.allocate()).toBe(100);
    expect(a.allocate()).toBe(101);
    expect(a.allocate()).toBe(102);
    expect(() => a.allocate()).toThrow(/No available ports/);
    a.release(101);
    expect(a.allocate()).toBe(101);
  });

  it('markUsed reserves ports without allocating', () => {
    const a = new PortAllocator(100, 102);
    a.markUsed(101);
    expect(a.allocate()).toBe(100);
    expect(a.allocate()).toBe(102);
    expect(() => a.allocate()).toThrow();
  });

  // Without the integer check, `undefined` and NaN pass both range comparisons (each
  // is false) and land in the used-set, as would an in-range fraction.
  it('markUsed ignores a non-integer', () => {
    const a = new PortAllocator(100, 101);
    for (const junk of [undefined as unknown as number, Number.NaN, 100.5]) {
      a.markUsed(junk);
      expect(a.has(junk)).toBe(false);
    }
  });
});

/**
 * The block methods serve the strand ports of both orchestrators: a node is given a
 * contiguous run so that one router rule, or one Docker publish, covers every strand it
 * will ever open.
 */
describe('PortAllocator blocks', () => {
  it('takes the lowest contiguous run and packs the next block against it', () => {
    const a = new PortAllocator(100, 109);
    expect(a.allocateBlock(4)).toEqual({ start: 100, end: 103 });
    expect(a.allocateBlock(4)).toEqual({ start: 104, end: 107 });
    expect(a.has(103)).toBe(true);
  });

  // The whole point of a block: a run broken anywhere is no use, so a half-run before a
  // used port must be skipped rather than counted towards the size.
  it('skips a run broken by a used port and takes the next whole one', () => {
    const a = new PortAllocator(100, 109);
    a.markUsed(102);
    expect(a.allocateBlock(4)).toEqual({ start: 103, end: 106 });
  });

  it('throws when no run of the size is left, and leaves the range as it was', () => {
    const a = new PortAllocator(100, 107);
    a.markUsed(104);
    expect(() => a.allocateBlock(5)).toThrow(/No run of 5 contiguous ports/);
    // Nothing partially held: the four free ports below the used one are still a run.
    expect(a.allocateBlock(4)).toEqual({ start: 100, end: 103 });
  });

  it('refuses a block size that is not a whole number above zero', () => {
    const a = new PortAllocator(100, 109);
    for (const junk of [0, -1, 2.5, Number.NaN, undefined as unknown as number]) {
      expect(() => a.allocateBlock(junk)).toThrow(/Invalid port block size/);
    }
  });

  it('allocates a released block again', () => {
    const a = new PortAllocator(100, 107);
    const first = a.allocateBlock(4);
    a.allocateBlock(4);
    a.releaseBlock(first);
    expect(a.allocateBlock(4)).toEqual(first);
  });

  // Rehydration from a record written while a different range was configured: the ports
  // outside this allocator's range are not its to hand out, and must not enter its used-set.
  it('reserveBlock skips ports outside the range', () => {
    const a = new PortAllocator(100, 109);
    a.reserveBlock({ start: 98, end: 101 });
    expect(a.has(98)).toBe(false);
    expect(a.has(100)).toBe(true);
    expect(a.allocateBlock(4)).toEqual({ start: 102, end: 105 });
  });

  // The bounds come off a record an earlier run wrote (cadre-host's state.json), so a
  // corrupt or hand-edited one can name a vast end. Both methods must do work bounded by
  // their own range, not by what the record says: walking it would hang the host's startup.
  it('does no work outside the range for a block that names a vast end', () => {
    const a = new PortAllocator(100, 109);
    a.reserveBlock({ start: 108, end: Number.MAX_SAFE_INTEGER });
    expect(a.has(108)).toBe(true);
    expect(a.allocateBlock(8)).toEqual({ start: 100, end: 107 });
    a.releaseBlock({ start: 100, end: Number.MAX_SAFE_INTEGER });
    expect(a.has(100)).toBe(false);
    expect(a.has(108)).toBe(false);
  });
});
