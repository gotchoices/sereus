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
 * READINESS is the invitation's action, which cadre-core keeps (docs/cadre/action-progress.md →
 * "Invitations"): it asks the machines the invitation names, whether or not anything is watching,
 * and stores what they answered. This module only puts the record in the invitation screen's terms.
 */
import { multiaddr } from '@multiformats/multiaddr';
import { invitationActionId, type ActionGap, type ActionProgress, type CadreNode, type FormationReadinessGap } from '@serfab/cadre-core';
import type { ActionsModel } from '../actions.js';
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

/** What a machine said it lacks. The other gaps say it has not answered, how far the invitation's own record has got, or belong to other kinds of action. */
function lackedByAMachine(gap: ActionGap): FormationReadinessGap[] {
	switch (gap.gap) {
		case 'blocks-unheld':
		case 'no-other-machine':
		case 'machine-unreachable':
		case 'never-connected':
		case 'catch-up-incomplete':
		case 'queued':
		case 'write-failed':
			return [];
		default:
			return [gap.gap];
	}
}

/** The invitation's action as one answer about it. No action: another device published it, or none has. */
function readinessOf(action: ActionProgress | undefined): InvitationReadiness {
	if (action?.reached === 'answerable') return { state: 'ready', missing: [] };
	if (action?.outcome === 'expired') return { state: 'spent', missing: [] };
	const awaiting = action?.awaiting ?? [];
	if (awaiting.some(({ gap }) => gap === 'no-other-machine')) return { state: 'no-cadron', missing: [] };
	return { state: 'waiting', missing: [...new Set(awaiting.flatMap(lackedByAMachine))] };
}

export interface InvitationsDeps {
	host: CadreHost;
	/** The person's cadron list, as the cadre screen has it; empty when it cannot be read. */
	machines(): Promise<CadreMachine[]>;
	actions: ActionsModel;
	controlReadMs: number;
	log: { info(...args: unknown[]): void; warn(...args: unknown[]): void };
}

export function createInvitations({ host, machines, actions, controlReadMs, log }: InvitationsDeps): {
	invitations: InvitationsModel;
	/** The person's cadron preferences changed. */
	onPreferencesChange(listener: () => void): () => void;
	/** The person's names for their machines, by peer id. */
	names(): Promise<Record<string, string>>;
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

	/** The id of the invitation's action; null for a token that does not decode. */
	function actionOf(node: CadreNode, token: string): string | null {
		try {
			return invitationActionId(node.decodeInvitation(token));
		} catch (err) {
			log.warn('[cadre-client] an invitation\'s readiness was read from something that is not one:', describeThrown(err)); // never log the token
			return null;
		}
	}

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
				const bootstrap = entries.map(e => e.addr);
				requireNode().setInvitationBootstrap({ token: invitation.token, bootstrap });
				return { ...invitation, bootstrap };
			} catch (err) {
				log.warn('[cadre-client] kept cadre-core\'s bootstrap list:', err instanceof Error ? err.message : err);
				return invitation;
			}
		},

		readiness(token): InvitationReadiness {
			const node = host.node.node;
			const id = node && actionOf(node, token);
			return readinessOf(id ? actions.get(id) : undefined);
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
			const invitation = { ...node.decodeInvitation(token), bootstrap: [...new Set(addrs)] };
			node.setInvitationBootstrap(invitation);
			return node.encodeInvitation(invitation);
		}),
	};

	return {
		invitations,
		names: async () => (await loadPrefs()).names,
		onPreferencesChange(listener) {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
	};
}

