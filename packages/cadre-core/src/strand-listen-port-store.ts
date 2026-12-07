/**
 * Node-local, NON-replicated **strand listen ports**: for each strand this node runs, the
 * direct listen ports its libp2p node last bound, keyed by the zeroed listen entry that
 * asked for them. The strand node asks for the remembered port when it is next built, so
 * every address another party holds for it keeps naming the place it is actually at
 * (`strand-listen-ports.ts` carries the keying rules and the fallback;
 * `docs/network/strand-addressing.md` → "A strand node rebinds the port it last bound").
 *
 * Built exactly like the strand network state (`strand-network-state.ts`), with the same
 * three implementations and no new machinery:
 *  - {@link MemoryStrandListenPortStore} (cross-platform) — ephemeral, and the default when
 *    nothing is injected, so a node without durable storage behaves as it did before this
 *    existed: a restarted process takes a fresh port.
 *  - {@link PersistentStrandListenPortStore} (cross-platform) — durable over any
 *    `DurableSlot` the embedding app supplies.
 *  - `FileStrandListenPortStore` — the above over a Node file in the node's state
 *    directory; Node-only, behind the subpath
 *    `@serfab/cadre-core/strand-listen-port-store-file` so `node:fs` never lands in the
 *    RN/browser graph.
 *
 * One store per NODE holding every strand, keyed by strand id, like the other node-local
 * stores, so the embedder wires one slot.
 *
 * Unlike the network state there is no `forgetGeneration` dance: nothing outside the build
 * path saves these, so a save cannot arrive after a forget.
 *
 * **Nothing here is trust-bearing.** A port is a hint about this machine's own listener; a
 * wrong one costs a failed bind and a fresh port, and every peer that dials still
 * authenticates by peer id at the handshake.
 */
import debug from 'debug';
import { NodeLocalSnapshot, type DurableSlot, type NodeLocalSnapshotSpec } from './node-local-snapshot.js';
import { isListenPort } from './strand-listen-ports.js';

const log = debug('sereus:cadre:strand-listen-ports');

/** Entry-shape fence, as the strand network state's own `version` is. */
export const STRAND_LISTEN_PORTS_VERSION = 1;

/** Per strand: the direct listen ports this node last bound, keyed by the zeroed listen entry. */
export interface StrandListenPorts {
	/** {@link STRAND_LISTEN_PORTS_VERSION}. An entry of any other version is dropped at load. */
	readonly version: typeof STRAND_LISTEN_PORTS_VERSION;
	/** Zeroed listen entry (`/ip4/0.0.0.0/tcp/0/ws`) -> the port that entry bound. */
	readonly ports: Readonly<Record<string, number>>;
}

export interface StrandListenPortStore {
	/** Party this store is scoped to. */
	readonly partyId: string;

	/**
	 * The ports last saved for `strandId`, or undefined. Synchronous: served from the
	 * in-memory half of the store, as `StrandNetworkStateStore.load` is. The returned
	 * object is the stored one — callers must not mutate it.
	 */
	load(strandId: string): StrandListenPorts | undefined;

	/**
	 * Every strand's persisted ports: strand id -> that strand's zeroed-entry -> port map. A
	 * FRESH copy of the outer map, so a caller may hold it while the store changes; the entries
	 * inside are the stored ones and must not be mutated.
	 *
	 * NOTE: no caller left. Its one reader was the per-strand assignment out of
	 * `network.strandPortRange`, which needed every port already persisted for ANOTHER strand
	 * before handing one out; `trim-the-strand-port-block` removed that range, and nothing else
	 * reads the store whole. Kept on the interface — three implementations supply it, and
	 * `backlog/dead-code-cleanup-and-knip-gate` is where it gets swept if nothing claims it.
	 * Synchronous, like {@link load}.
	 */
	entries(): ReadonlyMap<string, StrandListenPorts>;

	/**
	 * Replace the strand's ports. Implementations MUST reflect it in {@link load}
	 * SYNCHRONOUSLY; the returned promise tracks durability only. The store keeps `ports`
	 * itself, so the caller must not mutate it afterwards.
	 */
	save(strandId: string, ports: StrandListenPorts): Promise<void>;

	/**
	 * Drop the strand's ports — a strand this node unpublished or left, or one this party
	 * was revoked from, so a re-published strand id inherits no port claim. Same contract
	 * as {@link save}: reflected synchronously, the promise tracks durability.
	 */
	forget(strandId: string): Promise<void>;
}

/**
 * Ephemeral in-memory store for nodes without durable storage (tests, and the default when
 * nothing is injected). Same contract, no disk: a strand relaunched in the same process
 * (a hibernation resume, a stop()→start()) asks for the port it bound, and a restarted
 * process takes a fresh one.
 */
export class MemoryStrandListenPortStore implements StrandListenPortStore {
	private readonly strands = new Map<string, StrandListenPorts>();

	constructor(readonly partyId: string) {}

	load(strandId: string): StrandListenPorts | undefined {
		return this.strands.get(strandId);
	}

	entries(): ReadonlyMap<string, StrandListenPorts> {
		return new Map(this.strands);
	}

	async save(strandId: string, ports: StrandListenPorts): Promise<void> {
		this.strands.set(strandId, ports);
	}

	async forget(strandId: string): Promise<void> {
		if (this.strands.delete(strandId)) {
			log('strand %s: listen ports forgotten (party=%s)', strandId, this.partyId);
		}
	}
}

/**
 * What the store persists: `strands` maps strandId -> the ports that strand's node bound.
 * One damaged entry is dropped and its siblings kept (`drop-entry`): nothing here is
 * trust-bearing, and one unreadable strand must not cost every other strand on the machine
 * its port.
 *
 * The entry check is the whole validation — there is no downstream owner to defer to, as
 * db-p2p and FRET are for the network state. A `ports` value that is not an integer port
 * is refused rather than clamped: it did not come from a bound listener, so nothing about
 * it is worth rebinding.
 */
const STRAND_LISTEN_PORTS_SNAPSHOT_SPEC: NodeLocalSnapshotSpec<StrandListenPorts> = {
	label: 'strand listen ports',
	payloadKey: 'strands',
	unusableEntry: 'drop-entry',
	acceptEntry: (_strandId, raw) => {
		if (!isRecord(raw) || raw.version !== STRAND_LISTEN_PORTS_VERSION || !isRecord(raw.ports)) {
			return undefined;
		}
		const ports = Object.entries(raw.ports);
		if (!ports.every(([, port]) => isListenPort(port))) {
			return undefined;
		}
		return { version: STRAND_LISTEN_PORTS_VERSION, ports: Object.fromEntries(ports) as Record<string, number> };
	}
};

/** A plain JSON object, excluding arrays — the shape both the entry and its `ports` must have. */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Durable {@link StrandListenPortStore} over an app-supplied {@link DurableSlot} — the
 * cross-platform half of every persistent backend (the Node `FileStrandListenPortStore` is
 * this class over a file slot).
 *
 * Construct via {@link open}. Load and persist policy — what an absent, corrupt,
 * foreign-party or unreadable slot does (the last one THROWS), and what a failed persist
 * does — is documented once on `NodeLocalSnapshot`. Writes are serialised in-process by the
 * snapshot's write chain, so several strand nodes saving at once cannot interleave partial
 * snapshots.
 */
export class PersistentStrandListenPortStore implements StrandListenPortStore {
	private constructor(private readonly snapshot: NodeLocalSnapshot<StrandListenPorts>) {}

	/** Load (or cold-start) the party's strand listen ports from `slot`. */
	static async open(slot: DurableSlot, partyId: string): Promise<PersistentStrandListenPortStore> {
		return new PersistentStrandListenPortStore(
			await NodeLocalSnapshot.open(slot, partyId, STRAND_LISTEN_PORTS_SNAPSHOT_SPEC)
		);
	}

	get partyId(): string {
		return this.snapshot.partyId;
	}

	load(strandId: string): StrandListenPorts | undefined {
		return this.snapshot.get(strandId);
	}

	entries(): ReadonlyMap<string, StrandListenPorts> {
		return this.snapshot.entrySnapshot();
	}

	/**
	 * Replace, visible via {@link load} synchronously, then the full snapshot is persisted.
	 *
	 * NOTE: every save rewrites the party's whole snapshot — every strand's ports — which is
	 * why the caller saves only when the ports it bound differ from the ones held, making
	 * this once per strand per build in the steady state rather than once per connection as
	 * the network state's save is. If a machine ever hosts enough strands for these writes to
	 * show up in profiles, move to one slot per strand, as that store's own note says.
	 */
	save(strandId: string, ports: StrandListenPorts): Promise<void> {
		return this.snapshot.put(strandId, ports);
	}

	/** Forget, gone from {@link load} synchronously, then persisted — unless nothing was there. */
	forget(strandId: string): Promise<void> {
		if (this.snapshot.has(strandId)) {
			log('strand %s: listen ports forgotten (party=%s); persisting', strandId, this.partyId);
		}
		return this.snapshot.remove(strandId);
	}
}
