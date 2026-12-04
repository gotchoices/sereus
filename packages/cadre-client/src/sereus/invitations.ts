/**
 * Invitations over a running node: which addresses one names (`bootstrap.ts` plans, this
 * gathers the evidence), whether it is ready to hand out, and what it says in words.
 *
 * The evidence for each cadron (each other machine of the party), best first:
 * - `connection`: a connection this device opened to it with no relay hop is open now;
 * - `record`: its signed, recently published record (`resolvePeerAddrs`), every address;
 * - `claim`: what this device was handed when it claimed it (cadre-core's bootstrap peer store),
 *   which is all there is in the minute before the cadron's first record arrives. cadre-core's
 *   own invitation leaves such a cadron out altogether.
 *
 * READINESS comes from cadre-core's probe of the machines an invitation names
 * (`CadreNode.readInvitationReadiness`), which asks each of them whether it could answer a
 * redemption of that invitation right now. Nothing here infers it from replication: this module
 * keeps the probe's answer per token, asks again on cadre-core's ladder while the answer is
 * still `waiting`, and reports which of the five things the machines said they are missing.
 */
import { multiaddr } from '@multiformats/multiaddr';
import { nextFormationReadyPoll, type CadreNode, type FormationReadinessGap, type FormationReadinessReport, type MachineFormationReadiness } from '@serfab/cadre-core';
import { CADRON_PREFERENCES_FORMAT, normalizePreferences, planBootstrap, type CadronCandidate, type CadronPreferences } from '../bootstrap.js';
import { describeInvitation, destinationPeerId } from '../invitation-text.js';
import type { CadreMachine, InvitationReadiness, InvitationsModel } from '../model.js';
import { cadreAttempt, CadreFailure, describeThrown, withTimeout } from '../result.js';
import type { CadreHost } from './host.js';

/** `addr` ending in `/p2p/<peerId>` (a claim's or a connection's address may not); unchanged when it does not parse. */
function withPeer(addr: string, peerId: string): string {
	try {
		const ma = multiaddr(addr);
		return ma.getComponents().at(-1)?.value === peerId ? ma.toString() : ma.encapsulate(`/p2p/${peerId}`).toString();
	} catch {
		return addr;
	}
}

/** The answer before a probe has landed, and when there is no node to probe with. */
const NOT_YET: InvitationReadiness = { state: 'waiting', missing: [] };

/** Each gap the OTHER machines reported, once, in the order they reported it. */
function missingAcross(machines: readonly MachineFormationReadiness[]): FormationReadinessGap[] {
	const gaps = new Set<FormationReadinessGap>();
	for (const machine of machines) {
		if (!machine.self) for (const gap of machine.gaps) gaps.add(gap);
	}
	return [...gaps];
}

/**
 * cadre-core's per-machine report as one answer about the invitation.
 *
 * `spent` is read first: a machine holding the invitation's record and reading it dead settles
 * the question, and a gap another machine reports cannot change that. `no-cadron` is the
 * invitation naming no machine but this one, which is settled too — the machines probed are the
 * ones its bootstrap list names, and that list cannot grow after minting.
 */
function readinessOf(report: FormationReadinessReport): InvitationReadiness {
	if (report.machines.some(m => m.outcome === 'spent')) return { state: 'spent', missing: [] };
	if (report.answerable) return { state: 'ready', missing: [] };
	if (!report.machines.some(m => !m.self)) return { state: 'no-cadron', missing: [] };
	return { state: 'waiting', missing: missingAcross(report.machines) };
}

/** Two answers a screen would render identically, so the change signal can stay quiet. */
function sameReadiness(a: InvitationReadiness | null, b: InvitationReadiness): boolean {
	return a !== null && a.state === b.state && a.missing.length === b.missing.length
		&& a.missing.every((gap, i) => gap === b.missing[i]);
}

/** One token's readiness: the last answer, and where its re-ask ladder stands. */
interface ReadinessProbe {
	/** What the last probe answered; null until the first one lands. */
	answer: InvitationReadiness | null;
	/** Probes taken, which sets the ladder's next gap (`nextFormationReadyPoll`). */
	asks: number;
	/** A probe is in flight. */
	asking: boolean;
	/** The ladder's next ask, scheduled; null when none is. */
	timer: ReturnType<typeof setTimeout> | null;
	/** When the last probe landed (epoch ms); 0 before the first. */
	at: number;
}

export interface InvitationsDeps {
	host: CadreHost;
	/** The person's cadron list, as the cadre screen has it; empty when it cannot be read. */
	machines(): Promise<CadreMachine[]>;
	controlReadMs: number;
	log: { info(...args: unknown[]): void; warn(...args: unknown[]): void };
}

export function createInvitations({ host, machines, controlReadMs, log }: InvitationsDeps): {
	invitations: InvitationsModel;
	onChange(listener: () => void): () => void;
} {
	const listeners = new Set<() => void>();
	const changed = () => { for (const l of [...listeners]) l(); };

	// Preferences: per device, in the host's slot. Without one, kept in memory for the session.
	let prefs: CadronPreferences | null = null;
	// One first read, however many callers ask at once.
	let loading: Promise<CadronPreferences> | null = null;
	function loadPrefs(): Promise<CadronPreferences> {
		if (prefs) return Promise.resolve(prefs);
		loading ??= (async () => {
			let raw: Partial<CadronPreferences> | null = null;
			try {
				const text = await host.preferences?.load();
				raw = text ? JSON.parse(text) as Partial<CadronPreferences> : null;
			} catch (err) {
				log.warn('[cadre-client] cadron preferences unreadable; using defaults:', describeThrown(err));
			}
			prefs ??= normalizePreferences(raw);
			return prefs;
		})();
		return loading;
	}
	// Writes one after another: each merges into the result of the one before, so two changes made
	// in quick succession (two stars) both stay.
	let writing: Promise<unknown> = Promise.resolve();

	// Readiness per encoded invitation: what cadre-core's probe last answered, read in the
	// background and cached. Per token, because half of what it answers is whether that
	// invitation's own record has reached the machine that would answer a join through it.
	// NOTE: one ladder per token, and nothing coalesces two tokens of the same party — each costs
	// one small control request per machine the invitation names, at most four a minute once the
	// ladder tops out. Fine for an invitation screen, which shows one. If an app ever shows a list
	// of pending invitations, share one ladder across them.
	// NOTE: an entry is never evicted, so a session holds one small object per token it has read.
	// A token is only ever re-minted by `rebootstrap`, so that is one per address the person
	// toggled. If an app ever reads readiness for tokens it mints in a loop, evict by last read.
	const probes = new Map<string, ReadinessProbe>();
	/** `waiting` is the only answer a further probe can change. */
	const settled = (probe: ReadinessProbe) => probe.answer !== null && probe.answer.state !== 'waiting';

	/**
	 * cadre-core's probe for an encoded invitation, as a promise even for a token that will not decode.
	 *
	 * NOTE: no `withTimeout` here, unlike the control reads below. cadre-core bounds each dial it
	 * makes, and a probe that outran a bound of ours would still be in flight behind it; the one
	 * unbounded leg is its read of this machine's own control database. A probe that never settles
	 * leaves the token reading `waiting` with its ladder stopped. Bound it here if that is ever seen.
	 */
	async function askReadiness(node: CadreNode, token: string): Promise<FormationReadinessReport> {
		return await node.readInvitationReadiness(node.decodeInvitation(token));
	}

	/** The cached probe for `token`, carrying its ladder on before the answer is read. */
	function probeFor(node: CadreNode, token: string): ReadinessProbe {
		const probe = probes.get(token) ?? { answer: null, asks: 0, asking: false, timer: null, at: 0 };
		probes.set(token, probe);
		ladder(node, token, probe);
		return probe;
	}

	/**
	 * Ask again while the answer is still `waiting`, each ask no sooner than cadre-core's own
	 * ladder allows (`nextFormationReadyPoll`: two seconds doubling to fifteen) — the one cadence
	 * there is, so the client adds none of its own. An ask the ladder allows now is made at once,
	 * which is what answers the first read for a token. A later one is scheduled only while
	 * something is watching, because an answer nothing listens for has nowhere to go; the next
	 * read, or the next listener, picks the ladder up where it stopped.
	 */
	function ladder(node: CadreNode, token: string, probe: ReadinessProbe): void {
		if (probe.asking || probe.timer !== null || settled(probe)) return;
		const waitMs = Math.max(0, probe.at + nextFormationReadyPoll(probe.asks) - Date.now());
		if (waitMs === 0) {
			ask(node, token, probe);
			return;
		}
		if (listeners.size === 0) return;
		probe.timer = setTimeout(() => {
			probe.timer = null;
			if (probes.get(token) === probe && listeners.size > 0) ladder(node, token, probe);
		}, waitMs);
	}

	/** Cancel a scheduled re-ask, so no timer outlives what wanted its answer. */
	function unschedule(probe: ReadinessProbe): void {
		if (probe.timer === null) return;
		clearTimeout(probe.timer);
		probe.timer = null;
	}

	function ask(node: CadreNode, token: string, probe: ReadinessProbe): void {
		probe.asking = true;
		void askReadiness(node, token).then(
			report => keep(node, token, probe, readinessOf(report)),
			err => {
				// A failed read forgets its entry: the next read asks again, and a failure is never
				// reported as an answer. Never log the token itself.
				// NOTE: forgetting also drops the ladder's backoff, so a probe that keeps throwing is
				// re-asked — and warns — once per read rather than on a climbing gap. Reads are driven
				// by the change signal, so that is bounded in practice. If a persistent failure ever
				// shows up as a run of warnings, keep the entry and carry `asks` on instead of deleting.
				if (probes.get(token) === probe) probes.delete(token);
				log.warn('[cadre-client] an invitation\'s readiness could not be read:', describeThrown(err));
			},
		);
	}

	/**
	 * Keep what a probe answered, and tell the app only when it differs from the answer before:
	 * the ladder asks every couple of seconds while a machine is still catching up, and a screen
	 * has nothing to re-render for an unchanged answer.
	 */
	function keep(node: CadreNode, token: string, probe: ReadinessProbe, answer: InvitationReadiness): void {
		if (probes.get(token) !== probe) return; // forgotten while the probe was in flight
		const differs = !sameReadiness(probe.answer, answer);
		probe.asking = false;
		probe.asks += 1;
		probe.at = Date.now();
		if (differs) {
			probe.answer = answer;
			changed();
		}
		ladder(node, token, probe);
	}

	/** Something is watching again: carry on every ladder that stopped for want of a listener. */
	function resumeLadders(): void {
		const node = host.node.node;
		if (!node) return;
		for (const [token, probe] of probes) ladder(node, token, probe);
	}

	/** Put every token still waiting back at the foot of the ladder, so the next read asks at once. */
	function restartLadders(): void {
		for (const probe of probes.values()) {
			if (settled(probe)) continue;
			unschedule(probe);
			probe.asks = 0;
			probe.at = 0;
		}
	}

	// A cadron coming or going may make a machine an invitation names reachable for the probe: ask
	// again at once for the tokens still waiting. A settled answer is KEPT, where the serving counts
	// this replaced were cleared wholesale: `ready` would otherwise read `waiting` again until the
	// re-probe landed, so a screen already telling the person they may close the app would take it
	// back for a second or two. Nor can a connection change the other two — `spent` is permanent,
	// and `no-cadron` is the invitation's own bootstrap list, which does not grow after minting.
	host.node.on('control:connected', () => { restartLadders(); changed(); });

	async function candidates(node: CadreNode): Promise<CadronCandidate[]> {
		const machines = await withTimeout(node.listMachines(), controlReadMs, 'listMachines').catch(() => []);
		const claimed = node.getBootstrapPeerStore()?.all() ?? new Map<string, { addrs: string[] }>();
		const connections = node.getControlNode()?.getConnections() ?? [];
		const others = machines.filter(m => !m.isSelf && m.trusted);
		return Promise.all(others.map(async (m): Promise<CadronCandidate> => {
			const addrs: CadronCandidate['addrs'][number][] = [];
			const record = await withTimeout(node.resolvePeerAddrs(m.peerId), controlReadMs, 'resolvePeerAddrs').catch(() => []);
			for (const a of record) addrs.push({ addr: withPeer(a.toString(), m.peerId), source: 'record' });
			// WORKAROUND(sereus: name a just-claimed machine): until its first record arrives, what its
			// node code carried. cadre-core's own invitation leaves such a machine out.
			for (const a of claimed.get(m.peerId)?.addrs ?? []) addrs.push({ addr: withPeer(a, m.peerId), source: 'claim' });
			for (const c of connections) {
				const remote = c.remoteAddr.toString();
				if (c.remotePeer.toString() !== m.peerId || c.direction !== 'outbound' || c.limits !== undefined || remote.includes('/p2p-circuit')) continue;
				addrs.push({ addr: withPeer(remote, m.peerId), source: 'connection' });
			}
			return { peerId: m.peerId, alwaysOn: m.alwaysOn === true, lastPublishedAt: m.lastPublishedAt, addrs };
		}));
	}

	const requireNode = (): CadreNode => {
		const node = host.node.node;
		if (!node) throw new CadreFailure('unavailable', 'The cadre node is not running yet.');
		return node;
	};

	async function plan() {
		const node = requireNode();
		return planBootstrap({
			cadrons: await candidates(node),
			thisDevice: { peerId: node.peerId?.toString() ?? '', addrs: node.getMultiaddrs().map(a => a.toString()) },
			prefs: await loadPrefs(),
		});
	}

	const invitations: InvitationsModel = {
		preferences: loadPrefs,

		setPreferences: changes => {
			const write = writing.then(() => cadreAttempt(async () => {
				const next = normalizePreferences({ ...(await loadPrefs()), ...changes });
				if (host.preferences) await host.preferences.save(JSON.stringify({ format: CADRON_PREFERENCES_FORMAT, ...next }));
				prefs = next;
				changed();
				return next;
			}));
			writing = write;
			return write;
		},

		bootstrapPlan: () => cadreAttempt(plan),

		// WORKAROUND(sereus: an option on `createOpenInvitation`): the list is replaced after minting,
		// before the app encodes it. It is not signed; the responder checks only the token.
		async withBootstrap(invitation) {
			try {
				const { entries, warnings } = await plan();
				if (entries.length === 0) return invitation;
				if (warnings.length) log.info('[cadre-client] invitation bootstrap:', warnings.join(', '));
				return { ...invitation, bootstrap: entries.map(e => e.addr) };
			} catch (err) {
				log.warn('[cadre-client] kept cadre-core\'s bootstrap list:', err instanceof Error ? err.message : err);
				return invitation;
			}
		},

		readiness(token): InvitationReadiness {
			const node = host.node.node;
			// NOTE: with no node the question is dropped rather than remembered, so a store built
			// while the node is stopped reads `waiting` until something else fires the change signal.
			// Harmless as apps use it — a token exists only because a running node minted it. If an
			// app ever reads readiness for a token it kept across a restart, queue the token here.
			if (!node) return NOT_YET;
			return probeFor(node, token).answer ?? NOT_YET;
		},

		describe: (token, link) => cadreAttempt(async () => {
			const node = requireNode();
			const decoded = node.decodeInvitation(token);
			const [{ names, maxAddrs }, list, now] = await Promise.all([
				loadPrefs(),
				machines(),
				plan().catch(() => ({ entries: [], others: [] })),
			]);
			return describeInvitation(decoded, {
				link: link ?? token, names, thisDevicePeerId: node.peerId?.toString() ?? null,
				machines: list, others: [...now.entries, ...now.others].map(e => e.addr), maxAddrs,
			});
		}),

		// WORKAROUND(sereus: an option on `createOpenInvitation`), as `withBootstrap`.
		rebootstrap: (token, addrs) => cadreAttempt(async () => {
			const node = requireNode();
			if (addrs.length === 0) throw new CadreFailure('invalid-address', 'An invitation must name at least one address.');
			if (addrs.some(a => !destinationPeerId(a))) throw new CadreFailure('invalid-address', 'An address does not end in the peer it reaches.');
			return node.encodeInvitation({ ...node.decodeInvitation(token), bootstrap: [...new Set(addrs)] });
		}),
	};

	return {
		invitations,
		onChange(listener) {
			listeners.add(listener);
			if (listeners.size === 1) resumeLadders();
			return () => {
				listeners.delete(listener);
				// Nothing is watching: stop the ladders here rather than leave timers to fire into an
				// empty listener set — under Node one would hold the process open for up to fifteen
				// seconds. The next read, or the next listener, picks each one up where it stopped.
				if (listeners.size === 0) for (const probe of probes.values()) unschedule(probe);
			};
		},
	};
}

