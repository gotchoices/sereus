/**
 * Hand each strand node a direct listen port out of a block the operator named, so something
 * outside the process can make those ports reachable.
 *
 * A machine runs one libp2p node per strand beside its control node, and `strand-network-config.ts`
 * rewrites every configured direct listen port to `0` so the operating system picks each strand
 * node's. Since the remembered-port record (`strand-listen-ports.ts`) that port is stable across a
 * restart — but it is still an arbitrary number nobody knew in advance, so a manager that wants it
 * reachable from the internet (a UPnP mapping, a router forward, a Docker publish) cannot open it:
 * it would have to know the number before the node starts.
 *
 * So the choice moves. The operator names a contiguous range (`network.strandPortRange`), and this
 * module decides which port out of it each strand listen entry asks for. The existing
 * remembered-port store is the record of which range port belongs to which strand, so nothing new
 * is persisted: {@link assignStrandPorts} returns the map that is handed to
 * `applyRememberedListenPorts`, and the whole substitution-and-retry path stays where it is
 * (`strand-instance-manager.ts` → `buildStrandRuntime`).
 *
 * Pure and testable without a node, like `strand-listen-ports.ts` beside it. Three pieces:
 *
 * - {@link resolveStrandPortRange} reads and validates the config field, naming it on refusal.
 * - {@link assignStrandPorts} is the per-entry rule table, argued on the function itself.
 * - {@link StrandPortLedger} is the in-process claim the strand manager owns, so two strands
 *   starting at the same moment cannot be handed one port.
 *
 * ### What a claim means, and what the range therefore bounds
 *
 * A port counts as claimed while it is persisted for a strand OR held in the ledger, and a
 * strand's persisted entry is dropped only by `unpublishStrand`, `forgetJoinedStrand` and the
 * node's own revocation from the strand. So a port is claimed for as long as this node serves the
 * strand — running or hibernating. **The range bounds how many strands this machine can be
 * reachable for, not how many it can run at once.** That is the property a manager needs: a
 * hibernating strand keeps its port, so the address it published still works when it wakes
 * (`docs/network/strand-addressing.md` → "A strand node rebinds the port it last bound").
 *
 * **Nothing here is trust-bearing.** A port is a hint about this machine's own listener, as the
 * store's module doc says; a peer that dials still authenticates by peer id.
 */

import debug from 'debug';
import { isListenPort, localListenPort } from './strand-listen-ports.js';
import type { NetworkConfig } from './types.js';

const log = debug('sereus:cadre:strand-port-block');

/**
 * The config field a refusal names, so an operator reads the key they wrote. The overlap
 * refusal spells it from its caller's key path instead ({@link listenAddrsOverlap}), because
 * cadre-cli reports that one against the block it walked.
 */
const FIELD = 'network.strandPortRange';

/** An inclusive port range, both ends a port in 1..65535 with `end >= start`. */
export interface StrandPortRange {
  readonly start: number;
  readonly end: number;
}

/** What a manager needs to make this node's strands reachable (`CadreNode.strandPortReport`). */
export interface StrandPortReport {
  /**
   * Direct listen ports the running strand nodes have bound, ascending.
   *
   * With `network.strandWsPort` set, the machine's one shared WebSocket port is in here too, once:
   * each strand node's published address carries it (`…/tcp/<shared>/ws/http-path/<peer id>`), and
   * `boundDirectPorts` reads a port out of that. A manager does have to keep that port reachable,
   * so it belongs in this list — but nothing here yet says it is the shared one rather than one
   * strand's own (`strand-port-report-names-the-shared-websocket-port`).
   */
  readonly bound: number[];
  /**
   * Ports this node holds for one of its strands — running, hibernating, or recorded and not yet
   * launched — that lie in the configured range, ascending. These are the ports a manager has to
   * keep reachable; `bound` is the subset something is listening on right now. Empty with no
   * range configured.
   */
  readonly claimed: number[];
  /**
   * How many strand listen entries sit outside the configured range: the range had no room for
   * them, so each kept a port from outside it or took an operating-system one. `0` with no range
   * configured. A non-zero value is the operator's signal to enlarge the range.
   */
  readonly outOfRange: number;
}

/**
 * Read and validate `network.strandPortRange`; `undefined` when the operator configured none,
 * which is the pre-existing behaviour (every strand listen entry zeroed, the operating system
 * picks).
 *
 * Fail-fast, naming the field, on all three ways the setting can be wrong. The overlap check is
 * the one that is not self-evident: the control node binds the fixed ports `network.listenAddrs`
 * names before any strand starts, so a strand node handed one of them would fail to bind.
 * Refusing at start beats letting one strand fail at a time, so the message names both the range
 * and the offending listen entry.
 *
 * @throws when `strandPortRange` is present and unusable.
 */
export function resolveStrandPortRange(network: NetworkConfig | undefined): StrandPortRange | undefined {
  const configured = network?.strandPortRange;
  if (configured === undefined) {
    return undefined;
  }
  const { start, end } = configured;
  if (!isListenPort(start) || !isListenPort(end)) {
    throw new Error(
      `${FIELD} must name two whole ports in 1..65535, got start=${String(start)} end=${String(end)}`
    );
  }
  if (end < start) {
    throw new Error(`${FIELD} is inverted: start=${start} is above end=${end}`);
  }
  const range = { start, end };
  const overlap = listenAddrsOverlap(range, network?.listenAddrs);
  if (overlap) {
    throw new Error(overlap);
  }
  return range;
}

/**
 * The refusal for a `strandPortRange` that contains a port `listenAddrs` names, or `undefined`
 * when none does — the whole message, naming the range, the port and the offending entry.
 *
 * One home for the wording and for what counts as a port of ours, because cadre-cli's config
 * validator reports this same problem against the config key before a node is built
 * (`packages/cadre-cli/src/config/schema.ts`) and must not drift from what node start refuses.
 *
 * @param networkKey the config key of the network block the two field names are read out of —
 *   only ever `network`, but passed so a caller validating a tree names the key it walked.
 */
export function listenAddrsOverlap(
  range: StrandPortRange,
  listenAddrs: readonly string[] | undefined,
  networkKey = 'network'
): string | undefined {
  for (const entry of listenAddrs ?? []) {
    const port = localListenPort(entry);
    if (port !== undefined && inRange(port, range)) {
      return `${networkKey}.strandPortRange (${range.start}-${range.end}) contains port ${port}, `
        + `which ${networkKey}.listenAddrs names in ${entry}. The control node binds that port `
        + 'first, so a strand node handed it could not bind — move the range off that port, or '
        + 'move the listener out of the range.';
    }
  }
  return undefined;
}

/**
 * The port to ask for, per zeroed direct listen entry, for one strand. An entry the range has no
 * answer for is absent from the result and stays zeroed, so the operating system picks for it.
 *
 * Per entry, in this order:
 *
 * 1. **A persisted port inside the range that nothing else claims** — ask for it again. The steady
 *    state: the strand keeps its port.
 * 2. **Otherwise the lowest unclaimed port in the range** — a strand started for the first time.
 * 3. **Otherwise a persisted port outside the range** — the range is full, so the strand keeps the
 *    port it had rather than churning its address. A port lands outside the range when the range
 *    was changed, or when a bind failed and the node fell back to an operating-system port.
 * 4. **Otherwise nothing** — the entry stays zeroed. The strand runs; it is simply not at a port
 *    the manager can open.
 *
 * Rule 2 before rule 3 is deliberate: a strand whose persisted port is outside the range moves
 * back into it as soon as the range has room, so a range the operator enlarges heals the strands
 * that missed out. Rule 3 only fires while the range is full, which bounds the churn.
 *
 * Rule 1 is applied to every entry before rule 2 is applied to any, so one entry's fresh
 * assignment cannot take the port a later entry of the same strand has persisted.
 *
 * @param args.zeroedListenAddrs the listen entries `strandNodeAddrs` emitted; a circuit entry is
 *   ignored, since the port in one belongs to the relay (see {@link directListenEntries})
 * @param args.remembered this strand's persisted entry -> port map, from the listen-port store
 * @param args.claimed every port claimed by ANOTHER strand — persisted, or held in the ledger for
 *   a build in flight
 */
export function assignStrandPorts(args: {
  strandId: string;
  zeroedListenAddrs: readonly string[];
  remembered: Readonly<Record<string, number>> | undefined;
  claimed: ReadonlySet<number>;
  range: StrandPortRange;
}): Readonly<Record<string, number>> {
  const { strandId, zeroedListenAddrs, remembered, claimed, range } = args;
  const assigned = new Map<string, number>();
  const taken = new Set<number>(claimed);
  const keep = (entry: string, port: number) => {
    assigned.set(entry, port);
    taken.add(port);
  };

  const fresh: string[] = [];
  for (const entry of directListenEntries(zeroedListenAddrs)) {
    const held = remembered?.[entry];
    if (isListenPort(held) && inRange(held, range) && !taken.has(held)) {
      keep(entry, held);
    } else {
      fresh.push(entry);
    }
  }

  for (const entry of fresh) {
    const free = lowestFreePort(range, taken);
    if (free !== undefined) {
      keep(entry, free);
      continue;
    }
    const held = remembered?.[entry];
    if (isListenPort(held)) {
      // The range is full and this entry has a port from outside it. Keeping that port leaves the
      // strand where every other party already looks for it, which beats moving it to nowhere in
      // particular.
      keep(entry, held);
      continue;
    }
    log('strand %s: the port range %d-%d has no room for listen entry %s, so the operating system '
      + 'picks its port and nothing outside this machine can open it', strandId, range.start, range.end, entry);
  }
  return Object.fromEntries(assigned);
}

/**
 * The entries of `listenAddrs` this range may assign to — every direct entry whose port is still
 * `0`, with circuit entries and anything unparsable dropped. What {@link assignStrandPorts} assigns
 * to, and what the caller counts to know how many entries the range had no room for.
 *
 * The `0` filter is what keeps the range off an entry that already carries a port: `strandNodeAddrs`
 * zeroes every direct port it rewrites, so a port still standing there was chosen deliberately —
 * today that is the shared WebSocket entry, whose port is `network.strandWsPort` and which no
 * strand node binds at all (`strand-shared-ws-port.ts`). Assigning a range port over it would
 * replace the one address the machine's router entry reaches.
 */
export function directListenEntries(listenAddrs: readonly string[]): string[] {
  return listenAddrs.filter((entry) => localListenPort(entry) === 0);
}

/** Those of `ports` that lie in `range`, ascending — what a report says this machine has taken. */
export function portsInRange(ports: Iterable<number>, range: StrandPortRange): number[] {
  return [...new Set(ports)].filter((port) => inRange(port, range)).sort((a, b) => a - b);
}

/**
 * Which ports are reserved for which strand right now, for every strand whose node is being built
 * or is already running. Owned by the strand manager, one per node.
 *
 * It exists because the persisted store cannot answer on its own: a port assigned a moment ago,
 * whose node has not bound or saved anything yet, is in no store. Claims are taken SYNCHRONOUSLY
 * at assignment time, inside a window that contains no `await`, so two concurrent `startStrand`
 * calls cannot be handed the same port.
 */
export class StrandPortLedger {
  private readonly byStrand = new Map<string, ReadonlySet<number>>();

  /**
   * Reserve `ports` for `strandId`, REPLACING whatever it held — a rebuild re-assigns from
   * scratch, so the ports it just took are the whole claim. An empty list drops the claim.
   */
  claim(strandId: string, ports: readonly number[]): void {
    if (ports.length === 0) {
      this.byStrand.delete(strandId);
      return;
    }
    this.byStrand.set(strandId, new Set(ports));
  }

  /**
   * Drop the strand's claim: a build that failed after assigning, and a teardown that forgets the
   * strand's persisted ports too. Deliberately NOT called on hibernation — a hibernating strand
   * keeps its port, so the address it published still works when it wakes.
   */
  release(strandId: string): void {
    this.byStrand.delete(strandId);
  }

  /** Every port claimed for a strand other than `strandId` — what that strand must not be handed. */
  claimedByOthers(strandId: string): ReadonlySet<number> {
    return this.union((id) => id !== strandId);
  }

  /** Every claimed port, whichever strand holds it — the report's view of what this machine took. */
  claims(): ReadonlySet<number> {
    return this.union(() => true);
  }

  private union(include: (strandId: string) => boolean): ReadonlySet<number> {
    const ports = new Set<number>();
    for (const [id, claimed] of this.byStrand) {
      if (include(id)) {
        for (const port of claimed) {
          ports.add(port);
        }
      }
    }
    return ports;
  }
}

/** Whether `port` lies in the inclusive `range`. */
function inRange(port: number, range: StrandPortRange): boolean {
  return port >= range.start && port <= range.end;
}

/**
 * The lowest port in `range` that `taken` does not hold, or `undefined` when the range is full.
 *
 * Lowest-first rather than next-free-after-the-last, so the ports a machine uses stay packed at
 * the bottom of the range: an operator reading the block on a router sees a contiguous run, and a
 * port a forgotten strand freed is taken back by the next one.
 */
function lowestFreePort(range: StrandPortRange, taken: ReadonlySet<number>): number | undefined {
  for (let port = range.start; port <= range.end; port++) {
    if (!taken.has(port)) {
      return port;
    }
  }
  return undefined;
}
