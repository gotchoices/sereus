/**
 * The cadre client over a running cadre-core node: `createCadreClient(host)`.
 *
 * Everything an app's cadre screens need, without UI: the machine list, claiming a node by
 * its code, removing a machine, backing up the owner key, relays, and reachability. Every
 * operation returns a `CadreResult`; nothing here throws for a failure a screen handles.
 *
 * REACHABILITY counts the party's own machines. A phone cannot accept a connection, so on
 * its own it is reachable only through a relay reservation. But an invitation names the
 * party's other machines too (cadre-core's `createOpenInvitation` puts their signed,
 * recently published addresses in its bootstrap list), and an always-on machine answers a
 * strand join for the party and hosts its strands. So a device is also reachable when
 * one of its always-on machines has a public address: cadre-core's `invitationReach()`
 * says `anywhere` (judged from the same records an invitation is built from), and
 * `listMachines()` shows a trusted machine that says it stays on. A relay is then not
 * needed to invite anybody.
 *
 * Caveat (sereus, docs/network/relay.md): a cadre-host node behind a home router forwards
 * its control ports only; its strand networks listen on ports the router does not map, so
 * an outsider may complete the join and still not sync. A machine with a public address
 * and open ports (a server, a rented node) is the case this is for.
 */
import { actionId, MachineRemovalRefusedError, type CadreNode, type ClaimNodeResult } from '@serfab/cadre-core';
import { NOTIFIER_EXTENSION_ID } from '@serfab/cadre-notifier';
import { toString as uint8ArrayToString } from 'uint8arrays';
import type {
	CadreMachine, CadreModel, CadreStatus, CadreView, MachineAdmission, MachineDetail, MachineIdentity, InvitationsModel, InvitationsView,
	Reachability, ReachabilityModel, ReachabilityView, ReachedVia, RelaysModel,
} from '../model.js';
import { ownerFingerprint } from '../model.js';
import type { ActionsModel, ActionsView } from '../actions.js';
import { ADDRESS_KIND_RANK, addressComponents, addressKind, nodeReach } from '../address.js';
import { destinationPeerId } from '../invitation-text.js';
import {
	cadreAttempt, CadreFailure, cadreFail, cadreOk, describeThrown, withTimeout, type CadreResult,
} from '../result.js';
import { classifyClaimFailure, readNodeCode } from './node-code.js';
import type { CadreHost } from './host.js';
import { createActions } from './actions.js';
import { createInvitations } from './invitations.js';
import { createNotifierModel } from '../notifier-model.js';
import { createExtensionNotifierBackend } from './notifier-backend.js';
import type { Notice, NotifierModel, NotifierView } from '../notifier.js';
import { actionProgressStore } from '../stores.js';
import type { CredentialPreview } from '../credential-text.js';
import type { OwnersModel } from '../owners.js';
import { createOwners } from './owners.js';
import { createJoin } from './join.js';
import { createCadreInvites, createJoinRequests } from './cadre-invites.js';
import { createMemberBackup } from './member-backup/index.js';
import type { MemberBackupModel } from '../member-backup.js';
import type { CadreInvitesModel, JoinRequestsModel } from '../cadre-invites.js';
import { createRentals, type RentalsModel } from './rentals.js';
import type { JoinModel } from '../join.js';
import { decodeCredential, previewOf } from './credentials.js';

/**
 * Where an address sorts in a detail view: the kinds `ADDRESS_KIND_RANK` orders (reachable from
 * anywhere, then relayed, then WebRTC), then one this package cannot judge, then the home network
 * and loopback last. A name goes ahead of a bare IP of the same rank: it is what the person set up,
 * and it outlives the IP.
 */
function addressRank(address: string): number {
	const kind = addressKind(address);
	if (kind === null) return 2.5;
	return ADDRESS_KIND_RANK[kind] - (kind === 'name' ? 0.5 : 0);
}

/** The protocol a node offering a circuit relay announces (`@libp2p/circuit-relay-v2`'s hop). */
const RELAY_HOP_PROTOCOL = '/libp2p/circuit/relay/0.2.0/hop';

export interface CadreClientOptions {
	/**
	 * Bound on a claim, covering both of its halves: `claimNode` dials each address in turn
	 * (~115 s worst case when none answers), then waits on a 60 s budget for the claimed node to
	 * take this device's control database. Default 210 s, so the bound does not fire during a wait
	 * that runs out its budget and report a claim that already succeeded as a failure the app would
	 * retry. A node that stops answering part-way through the push can still outlast it
	 * (`bug-claim-wait-runs-past-its-budget`); the claim is idempotent, so such a retry is safe.
	 */
	claimTimeoutMs?: number;
	/** Bound on the control reads behind the machine list and reachability; with no cohort they can hang. Default 6 s. */
	controlReadMs?: number;
	/** Bound on a one-off control write (removing a machine). Default 15 s. */
	controlOpMs?: number;
	/** How long a reading of the party's own machines' reach is reused. Default 15 s. */
	ownMachineTtlMs?: number;
	/** A burst of machines connecting or dropping is reported once, this long after the last. Default 750 ms. */
	peerChangeMs?: number;
	/** Bound on a removal, which also replaces the party's key in each closed strand. Default 60 s. */
	removeTimeoutMs?: number;
	/** Where the client reports (claims by peer id only; never a code). Default `console`. */
	log?: { info(...args: unknown[]): void; warn(...args: unknown[]): void };
	/**
	 * The app's notice (`notifier`): its name, a fixed content-free line, and an `https` link that
	 * opens it. Default: a generic Sereus notice.
	 */
	notice?: Notice;
	/**
	 * The app's sApp id. Given, this device's notifier registration goes into the party's `notifier`
	 * extension, where the party's always-on machines running `@serfab/cadre-notifier/node`
	 * send the notices; absent, it stays on this device and only a test is ever sent.
	 */
	notifierSAppId?: string;
}

export interface CadreClient extends CadreView, ReachabilityView, InvitationsView, NotifierView, ActionsView {
	cadre: CadreModel;
	reachability: ReachabilityModel;
	relays: RelaysModel;
	/** What an invitation names, whether it is ready to hand out, and what it says in words. */
	invitations: InvitationsModel;
	/** Being told when something arrives, through a notification service of the person's (per device). */
	notifier: NotifierModel;
	/** How far what this device was asked to do has got toward the person's other machines. */
	actions: ActionsModel;
	/** The cadre's owner keys and the grants that seat new ones. */
	owners: OwnersModel;
	/** Joining the person's cadre with an invitation or an owner grant, and where this device stands. */
	join: JoinModel;
	/** Adding a server or a provider container to the cadre with an invitation. */
	cadreInvites: CadreInvitesModel;
	/** A new app's request to join, shown on its device and answered with an owner grant on an owner device. */
	joinRequests: JoinRequestsModel;
	/** Renting a node from a hosting provider and joining it to the cadre. */
	rentals: RentalsModel;
	/** Member backups: make one, open one, how up to date this device's is. */
	backup: MemberBackupModel;
	/**
	 * What a pasted or scanned Sereus code is, before anything acts on it: its kind, and for an
	 * invitation or grant the cadre and machines it names. Works with no node running.
	 */
	inspectCredential(text: string): Promise<CadreResult<CredentialPreview>>;
	changes: {
		/** This device's notifier registration, how far it has got, a test, or an offer changed. */
		notifier(onChange: () => void): () => void;
		/** An action's record changed, appeared or went. */
		actions(onChange: () => void): () => void;
		/** Cadron preferences changed, or an invitation's readiness may have. */
		invitations(onChange: () => void): () => void;
		/**
		 * A machine left the cadre: removed through this client, or found gone when the machine list is
		 * read again (a removal on another device; seen only while something reads the list, such as a
		 * subscribed `cadreStore`). For per-machine state an app keeps, such as saved addresses.
		 */
		removed(onRemoved: (peerId: string) => void): () => void;
		/** This device's membership changed: started, joining, joined, removed, stopped. */
		membership(onChange: () => void): () => void;
		/** The control network connected or dropped: the machine list may have changed. */
		cadre(onChange: () => void): () => void;
		/** This device's addresses changed, its node restarted, or the control network connected or dropped. */
		reachability(onChange: () => void): () => void;
	};
	/**
	 * Before minting a strand invitation: who will answer it, or `unreachable` when nobody
	 * could. Fresh (not the cached reading) when the cached one says nobody.
	 */
	invitable(): Promise<CadreResult<ReachedVia>>;
}

export function createCadreClient(host: CadreHost, opts: CadreClientOptions = {}): CadreClient {
	const claimTimeoutMs = opts.claimTimeoutMs ?? 210_000;
	const controlReadMs = opts.controlReadMs ?? 6000;
	const controlOpMs = opts.controlOpMs ?? 15_000;
	const ownMachineTtlMs = opts.ownMachineTtlMs ?? 15_000;
	const peerChangeMs = opts.peerChangeMs ?? 750;
	const removeTimeoutMs = opts.removeTimeoutMs ?? 60_000;
	// Cadrons removed: by this client, or seen gone between two complete reads of the list.
	const removedListeners = new Set<(peerId: string) => void>();
	const announceRemoved = (peerId: string) => { for (const l of [...removedListeners]) l(peerId); };
	let knownMachines: Set<string> | null = null;
	// Changes this client makes itself: a claim, a relay change applied or failed.
	const cadreListeners = new Set<() => void>();
	const announceCadre = () => { for (const l of [...cadreListeners]) l(); };
	const reachListeners = new Set<() => void>();
	const announceReach = () => { for (const l of [...reachListeners]) l(); };
	let relayError: string | null = null;
	// Cadrons absent from one complete read: reported removed if the next is the same.
	const missingOnce = new Set<string>();
	const log = opts.log ?? console;
	let claiming = false;
	let ownMachine: { node: CadreNode; at: number; answers: boolean } | null = null;
	const { actions, onChange: onActions } = createActions(host.node);
	const { invitations, onPreferencesChange, names } = createInvitations({
		host, actions, controlReadMs, log,
		machines: async () => { const s = await cadre.status(); return s.ok ? s.value.machines : []; },
	});

	const requireNode = (): CadreNode => {
		const node = host.node.node;
		if (!node) throw new CadreFailure('unavailable', 'The cadre node is not running yet.');
		return node;
	};

	type MemberRow = Awaited<ReturnType<CadreNode['listMembers']>>[number];
	type MachineRecord = Awaited<ReturnType<CadreNode['listMachines']>>[number];
	/**
	 * The last answer to each of the two reads behind the machine list, for the node that gave it.
	 * A read that times out (a cold control database, or one busy with other reads) falls back to
	 * it, so a slow read never looks like "no machines": the list keeps what it last knew.
	 */
	let lastRead: { node: CadreNode; members: MemberRow[] | null; records: MachineRecord[] | null } | null = null;
	let fellBack = false;

	/**
	 * Both reads, bounded. `complete` is false when either fell back to its last answer (or to
	 * nothing, before a first answer): such a read is shown, but compares nothing for removals.
	 */
	async function readCadre(node: CadreNode): Promise<{ members: MemberRow[]; records: MachineRecord[]; complete: boolean }> {
		if (lastRead?.node !== node) lastRead = { node, members: null, records: null };
		const last = lastRead;
		let complete = true;
		const [members, records] = await Promise.all([
			withTimeout(node.listMembers(), controlReadMs, 'listMembers')
				.then(v => { last.members = v; return v; }, () => { complete = false; return last.members ?? []; }),
			withTimeout(node.listMachines(), controlReadMs, 'listMachines')
				.then(v => { last.records = v; return v; }, () => { complete = false; return last.records ?? []; }),
		]);
		if (!complete && !fellBack) log.warn('[cadre-client] a read of the machine list timed out; showing what it last read');
		fellBack = !complete;
		return { members, records, complete };
	}

	/** One machine's summary from the two reads; `addresses` from its member row, else its signed record. */
	async function machineOf(node: CadreNode, id: string, members: MemberRow[], records: MachineRecord[], connected: ReadonlySet<string>): Promise<CadreMachine> {
		const row = members.find(m => m.peerId === id);
		const r = records.find(m => m.peerId === id);
		// Stored comma-joined. The machine list is the authority on which machines are trusted (`trusted`).
		let addresses = row?.multiaddr ? row.multiaddr.split(',').map(a => a.trim()).filter(Boolean) : [];
		// No row addresses: its signed record's, so an app can show which machine it is.
		if (addresses.length === 0) {
			addresses = (await withTimeout(Promise.resolve().then(() => node.resolvePeerAddrs(id)), controlReadMs, 'resolvePeerAddrs')
				.catch(() => [])).map(a => a.toString());
		}
		return {
			peerId: id, thisDevice: false, addresses,
			alwaysOn: r?.alwaysOn ?? null,
			lastSeenAt: r?.lastPublishedAt ?? null,
			connected: connected.has(id),
			trusted: r ? r.trusted : null,
			publicKey: r?.publicKey ?? null,
		};
	}

	const connectedPeers = (node: CadreNode): Set<string> =>
		new Set(node.getControlNode()?.getConnections().map(c => c.remotePeer.toString()) ?? []);

	/** The person's own names and preferred cadrons, onto each summary. */
	async function withPreferences(machines: CadreMachine[]): Promise<void> {
		const { names, preferred } = await invitations.preferences();
		for (const m of machines) {
			m.name = names[m.peerId]?.trim() || null;
			m.preferred = preferred.includes(m.peerId);
		}
	}

	/**
	 * One of the party's always-on machines has a public address an invitation would name,
	 * so it can answer for this device. Best effort and bounded: a read that fails or hangs
	 * counts as no.
	 */
	async function ownMachineAnswers(node: CadreNode, fresh = false): Promise<boolean> {
		const now = Date.now();
		if (!fresh && ownMachine && ownMachine.node === node && now - ownMachine.at < ownMachineTtlMs) return ownMachine.answers;
		let answers: boolean;
		try {
			const [reach, machines] = await Promise.all([
				withTimeout(node.invitationReach(), controlReadMs, 'invitationReach'),
				withTimeout(node.listMachines(), controlReadMs, 'listMachines'),
			]);
			answers = reach === 'anywhere' && machines.some(m => !m.isSelf && m.trusted && m.alwaysOn === true);
		} catch {
			answers = false;
		}
		ownMachine = { node, at: Date.now(), answers };
		return answers;
	}

	async function reachedVia(fresh: boolean): Promise<ReachedVia | null> {
		const node = host.node.node;
		if (!node) return null;
		if (node.getMultiaddrs().length > 0) return 'this-device';
		if (await ownMachineAnswers(node, fresh)) return 'own-machine';
		return null;
	}

	const reachability: ReachabilityModel = {
		async get(): Promise<Reachability> {
			const via = await reachedVia(false);
			const relays = await host.node.getRelayAddrs().catch(() => [] as string[]);
			return {
				reachable: via !== null, via, relayPending: via === null && relays.length > 0 && relayError === null, relays,
				relayStatus: host.node.relayStatus(), relayError,
			};
		},
	};

	const cadre: CadreModel = {
		status: () => cadreAttempt(async (): Promise<CadreStatus> => {
			const node = host.node.node;
			const peerId = node?.peerId?.toString() ?? null;
			// The owner key this node signs with (sereus 1.17: separate from the machine's identity).
			const ownerKey = node?.getOwnerSigner()?.publicKey;
			const machines: CadreMachine[] = peerId
				? [{ peerId, thisDevice: true, addresses: [], alwaysOn: null, lastSeenAt: null, connected: node?.running === true }]
				: [];
			let complete = true;
			if (node) {
				// Best effort and bounded: a read that times out keeps what it last read (`readCadre`).
				const read = await readCadre(node);
				complete = read.complete;
				const connected = connectedPeers(node);
				const ids = [...new Set([...read.records.filter(r => !r.isSelf).map(r => r.peerId), ...read.members.map(m => m.peerId)])]
					.filter(id => id !== peerId);
				machines.push(...await Promise.all(ids.map(id => machineOf(node, id, read.members, read.records, connected))));
			}
			// A machine gone from two complete reads in a row was removed (here or on another device).
			// One short read (the control database still replicating after a restart) reports nothing;
			// a read that timed out is incomplete and compares nothing.
			if (node && complete) {
				const now = new Set(machines.filter(m => !m.thisDevice).map(m => m.peerId));
				for (const id of [...missingOnce]) if (now.has(id)) missingOnce.delete(id);
				if (knownMachines) {
					for (const gone of knownMachines) {
						if (now.has(gone)) continue;
						if (missingOnce.has(gone)) { missingOnce.delete(gone); announceRemoved(gone); } else { missingOnce.add(gone); now.add(gone); }
					}
				}
				knownMachines = now;
			}
			await withPreferences(machines);
			return {
				running: !!node,
				partyId: host.node.partyId(),
				peerId,
				ownerEnrolled: host.node.ownerEnrolled(),
				ownerFingerprint: ownerKey ? ownerFingerprint(ownerKey) : null,
				machines,
			};
		}),

		async inspectNodeCode(text) {
			const reading = readNodeCode(text);
			if (!reading.ok) {
				return cadreFail('invalid-node-code', reading.problem === 'newer-version'
					? 'This code comes from a newer version of the node software; update the app to use it.'
					: reading.problem === 'damaged' ? 'This code is incomplete or damaged.' : 'This is not a node code.',
				{ reason: reading.problem });
			}
			const { peerId, multiaddrs } = reading.payload;
			// A code for a machine already known: say so now, not after a refused claim.
			const node = host.node.node;
			if (node?.peerId?.toString() === peerId) {
				return cadreFail('invalid-node-code', 'This is the code of this device.', { reason: 'this-device' });
			}
			const known = node ? await withTimeout(node.listMachines(), controlReadMs, 'listMachines').catch(() => []) : [];
			if (known.some(m => m.peerId === peerId)) {
				return cadreFail('invalid-node-code', 'This machine is already in your network.', { reason: 'already-a-cadron' });
			}
			const ownerKey = host.node.node?.getOwnerSigner()?.publicKey;
			return cadreOk({
				peerId, addresses: multiaddrs, reach: nodeReach(multiaddrs),
				partyId: host.node.partyId(),
				ownerFingerprint: host.node.ownerEnrolled() && ownerKey ? ownerFingerprint(ownerKey) : null,
			});
		},

		async claimNode(text) {
			const reading = readNodeCode(text);
			if (!reading.ok) return cadreFail('invalid-node-code', 'This is not a usable node code.', { reason: reading.problem });
			if (claiming) return cadreFail('claim-failed', 'A machine is already being added.', { retryable: true, reason: 'busy' });
			claiming = true;
			try {
				const node = host.node.node;
				if (!node) return cadreFail('unavailable', 'The cadre node is not running yet.');
				if (!host.node.ownerEnrolled()) {
					return cadreFail('unavailable', 'This device is not yet an owner of its cadre; try again in a moment.', { reason: 'owner-not-ready' });
				}
				// The code carries the claim secret: log the peer id only.
				log.info('[cadre-client] claiming node', reading.payload.peerId);
				let claim: ClaimNodeResult;
				try {
					claim = await withTimeout(node.claimNode(reading.payload), claimTimeoutMs, 'claimNode');
				} catch (err) {
					const failure = classifyClaimFailure(err, reading.payload);
					const message = failure.kind === 'node-unreachable'
						? (failure.reach === 'home-network'
							? 'Could not reach that machine. It is only reachable on its own network: join that Wi-Fi and try again.'
							: 'Could not reach that machine. Check that it is running and try again.')
						: failure.kind === 'claim-refused'
							? `The machine refused: ${failure.detail}`
							: `Adding the machine did not finish: ${failure.detail}`;
					return cadreFail(failure.kind, message, {
						retryable: failure.retryable,
						reason: failure.kind === 'node-unreachable' ? failure.reach : failure.kind === 'claim-refused' ? failure.refusal : undefined,
						cause: err,
					});
				}
				ownMachine = null; // a new machine may answer for this device now
				log.info('[cadre-client] ✓ node accepted the claim:', reading.payload.peerId);
				// The claim succeeded either way, so this is not a failure for the app.
				const { holdsControlDatabase, actionId } = claim;
				if (!holdsControlDatabase) {
					log.warn("[cadre-client] the claimed machine has not taken this device's cadre settings yet:", claim.incomplete);
				}
				announceCadre(); // the list gains it now, not at the next connection event or poll
				return cadreOk({ holdsControlDatabase, actionId });
			} finally {
				claiming = false;
			}
		},

		connectNode: address => cadreAttempt(async () => {
			const node = requireNode();
			const target = address.trim();
			if (!addressComponents(target)) throw new CadreFailure('invalid-address', 'That is not an address.', { reason: 'unparsable' });
			const peerId = destinationPeerId(target);
			if (!peerId) throw new CadreFailure('invalid-address', 'The address must end in /p2p/<peer id>, so the node can be identified.', { reason: 'no-peer-id' });
			if (!host.node.ownerEnrolled()) throw new CadreFailure('not-supported', 'This device holds no owner key, so it cannot add a node.');
			// Authorizes (an owner-signed record) and mints the seed; dials nothing itself.
			const { seed, encodedSeed, actionId } = await withTimeout(node.addDrone({ dronePeerId: peerId, droneMultiaddrs: [target] }), controlOpMs, 'addDrone');
			log.info('[cadre-client] node authorized:', peerId);
			let delivered = false;
			let reason: string | undefined;
			try {
				const ack = await withTimeout(node.deliverSeed(target, seed), controlOpMs, 'deliverSeed');
				delivered = ack.accepted;
				reason = ack.accepted ? undefined : ack.code ?? ack.reason;
			} catch (err) {
				reason = describeThrown(err);
			}
			// The connection: now rather than at the next timed pass.
			await withTimeout(node.reconcileControlCohort(), controlOpMs, 'reconcileControlCohort').catch(() => undefined);
			ownMachine = null;
			return { peerId, actionId, delivered, ...(reason ? { reason } : {}), ...(delivered ? {} : { seed: encodedSeed }) };
		}),

		createSeed: () => cadreAttempt(async () => {
			const node = requireNode();
			if (!host.node.ownerEnrolled()) throw new CadreFailure('not-supported', 'This device holds no owner key, so it cannot make a seed.');
			return node.encodeSeed(await withTimeout(node.createSeed(), controlOpMs, 'createSeed'));
		}),

		planRemoval: peerId => cadreAttempt(async () => {
			const plan = await withTimeout(requireNode().planMachineRemoval(peerId), controlReadMs, 'planMachineRemoval');
			return {
				refusal: plan.refusal,
				alreadyRemoved: plan.machine === null,
				invitations: plan.invitations.length,
				closedStrands: plan.strands.map(s => ({ strandId: s.strandId, replaced: s.rotation })),
			};
		}),

		removeMachine: peerId => cadreAttempt(async () => {
			let result;
			try {
				// The complete removal: record, invitations, the party's key in each closed strand.
				result = await withTimeout(requireNode().removeMachine(peerId), removeTimeoutMs, 'removeMachine');
			} catch (err) {
				if (err instanceof MachineRemovalRefusedError) {
					throw new CadreFailure('removal-refused', err.code === 'self'
						? 'This is this device: to leave the cadre, stop the app and delete its data.'
						: 'This device holds no owner key, so it cannot remove a machine.', { reason: err.code });
				}
				throw err;
			}
			ownMachine = null;
			knownMachines?.delete(peerId);
			missingOnce.delete(peerId);
			announceRemoved(peerId);
			return {
				withdrawnInvitations: result.withdrawnInvitations.length,
				closedStrands: result.strands.map(s => ({ strandId: s.strandId, outcome: s.outcome })),
			};
		}),

		detail: peerId => cadreAttempt(async (): Promise<MachineDetail> => {
			const node = requireNode();
			// The summary from the same reads the list uses (one of each, falling back to the last
			// answer), not a second `status()`: a detail view must not crowd out the list's refresh.
			const self = peerId === node.peerId?.toString();
			const { members, records } = await readCadre(node);
			const known = self || members.some(m => m.peerId === peerId) || records.some(r => r.peerId === peerId && !r.isSelf);
			if (!known) throw new CadreFailure('not-found', 'No machine of this cadre has that id.');
			const machine: CadreMachine = self
				? { peerId, thisDevice: true, addresses: [], alwaysOn: null, lastSeenAt: null, connected: node.running === true }
				: await machineOf(node, peerId, members, records, connectedPeers(node));
			await withPreferences([machine]);

			// Most useful first: reachable from anywhere, then through a relay, then what this
			// package cannot judge, then the home network and the machine itself.
			const addresses = (self ? node.getMultiaddrs().map(a => a.toString()) : machine.addresses)
				.map(address => ({ address, reach: nodeReach([address]), relayed: address.includes('/p2p-circuit') }))
				.sort((a, b) => addressRank(a.address) - addressRank(b.address));

			// How it came in: the owner key that vouched it, or the invitation it redeemed.
			let admission: MachineAdmission | null = null;
			if (!self) {
				const row = members.find(m => m.peerId === peerId);
				const voucher = records.find(r => r.peerId === peerId)?.vouchedBy ?? row?.vouchOwner ?? null;
				if (row?.vouchUsage) admission = { kind: 'invitation', issuerFingerprint: voucher ? ownerFingerprint(voucher) : null };
				else if (voucher) {
					admission = { kind: 'owner', ownerFingerprint: ownerFingerprint(voucher), byThisDevice: voucher === node.getOwnerSigner()?.publicKey };
				}
			}

			const connections = self ? [] : node.getConnectionPaths().paths
				.filter(p => p.peerId === peerId)
				.map(p => ({ address: p.remoteAddr, path: p.kind, transport: p.transport, direction: p.direction, since: p.openedAtMs }));

			// What it said about itself, from libp2p identify over a live control connection.
			let identity: MachineIdentity | null = null;
			const control = node.getControlNode();
			const connection = self ? undefined : control?.getConnections().find(c => c.remotePeer.toString() === peerId);
			if (control && connection) {
				try {
					const peer = await withTimeout(control.peerStore.get(connection.remotePeer), controlReadMs, 'peerStore.get');
					const agent = peer.metadata.get('AgentVersion');
					const protocols = [...peer.protocols].sort();
					identity = { agent: agent ? uint8ArrayToString(agent) : null, relays: protocols.includes(RELAY_HOP_PROTOCOL), protocols };
				} catch { /* not identified yet: no identity */ }
			}

			// The party's strands it takes part in: one read per strand, so only here, on demand, and
			// one at a time within an overall bound, so they never hold the control database long.
			let strands: MachineDetail['strands'] = null;
			const db = node.getControlDatabase();
			if (db) {
				try {
					const deadline = Date.now() + controlReadMs * 2;
					const left = () => Math.max(1, deadline - Date.now());
					const rows = await withTimeout(db.queryStrands(), left(), 'queryStrands');
					const serves: string[] = [];
					const reads: string[] = [];
					for (const row of rows) {
						const entry = (await withTimeout(db.queryStrandPeers(row.Id), left(), 'queryStrandPeers')).find(p => p.peerId === peerId);
						if (entry) (entry.role === 'client' ? reads : serves).push(row.Id);
					}
					strands = { serves, reads, total: rows.length };
				} catch { strands = null; }
			}

			return { machine, addresses, admission, connections, identity, strands };
		}),
	};

	const relays: RelaysModel = {
		get: () => host.node.getRelayAddrs().catch(() => [] as string[]),
		async set(addrs) {
			// Applying relays can rebuild the node, so it is not awaited: the caller returns at once
			// and the node reconnects behind it. A failure (the node could not be rebuilt with them)
			// shows as `Reachability.relayError`, with a reachability change.
			relayError = null;
			void host.node.applyRelays(addrs).then(
				() => { relayError = null; announceReach(); },
				err => { relayError = describeThrown(err); log.warn('[cadre-client] applying relays failed:', relayError); announceReach(); },
			);
			return cadreOk();
		},
	};

	const onControl = (onChange: () => void) => {
		const off = [
			host.node.on('control:connected', () => onChange()),
			host.node.on('control:disconnected', () => onChange()),
		];
		return () => off.forEach(u => u());
	};

	/**
	 * A machine connecting or dropping. cadre-core emits no per-peer event, so this listens to the
	 * control node's libp2p `peer:connect` / `peer:disconnect`, collapsing a burst into one call
	 * `peerChangeMs` after the last, and re-attaches when the node restarts (`control:connected`).
	 */
	const onPeers = (onChange: () => void) => {
		let timer: unknown = null;
		const fire = () => {
			if (timer !== null) clearTimeout(timer);
			timer = setTimeout(() => { timer = null; onChange(); }, peerChangeMs);
		};
		let detach: (() => void) | null = null;
		const attach = () => {
			detach?.();
			const control = host.node.node?.getControlNode();
			if (!control) { detach = null; return; }
			control.addEventListener('peer:connect', fire);
			control.addEventListener('peer:disconnect', fire);
			detach = () => {
				control.removeEventListener('peer:connect', fire);
				control.removeEventListener('peer:disconnect', fire);
			};
		};
		attach();
		const offStart = host.node.on('control:connected', attach);
		return () => {
			offStart();
			detach?.();
			if (timer !== null) clearTimeout(timer);
		};
	};

	const notifierListeners = new Set<() => void>();
	const notice = opts.notice ?? { title: 'Sereus', text: 'Something new has arrived', link: 'https://sereus.org/' };
	const notifierBackend = opts.notifierSAppId
		? createExtensionNotifierBackend({ node: () => host.node.node, sAppId: opts.notifierSAppId, notice, log })
		: null;
	// A device back in the app reconnects after saying so: say it again to the cadrons that connect.
	if (notifierBackend) {
		onPeers(() => notifierBackend.resendPresence());
		host.node.on('control:connected', () => notifierBackend.resendPresence());
	}
	const notifier = createNotifierModel({
		...(host.notifierState ? { slot: host.notifierState } : {}),
		notice,
		...(notifierBackend ? {
			backend: notifierBackend,
			writes: actionProgressStore({ actions, changes: { actions: onActions } }, actionId('extension-writes', NOTIFIER_EXTENSION_ID)),
		} : {}),
		machines: async () => { const st = await cadre.status(); return st.ok ? st.value.machines : null; },
		onChange: () => { for (const l of [...notifierListeners]) l(); },
		log,
	});

	/** The addresses a cadre invitation or an owner grant names: the person's plan, or none to keep cadre-core's. */
	const plannedMembers = async (): Promise<string[]> => {
		const plan = await invitations.bootstrapPlan();
		return plan.ok ? plan.value.entries.map(e => e.addr) : [];
	};
	const owners = createOwners({ host, requireNode, members: plannedMembers });
	const join = createJoin({ host, owners, identityPeerId: () => identityPeerId(), names });
	const machineList = async () => { const s = await cadre.status(); return s.ok ? s.value.machines : []; };
	const backup = createMemberBackup({
		host, requireNode, owners, join, invitations, machines: machineList,
		preferences: () => invitations.preferences(), identityPeerId: () => identityPeerId(),
	});
	const cadreInvites = createCadreInvites({ requireNode, names, machines: machineList, members: plannedMembers });
	const rentals = createRentals({ requireNode, ...(host.nodeLocalRecords ? { records: () => host.nodeLocalRecords!() } : {}) });
	const joinRequests = createJoinRequests({ owners, identityPeerId: () => identityPeerId(), machines: () => (host.node.node ? machineList() : Promise.resolve([])) });

	/** This device's identity: the host's, readable with no node, else the running node's. */
	async function identityPeerId(): Promise<string | null> {
		if (host.identityPeerId) return await host.identityPeerId();
		return host.node.node?.peerId?.toString() ?? null;
	}

	return {
		cadre,
		reachability,
		relays,
		invitations,
		notifier,
		actions,
		owners,
		join,
		cadreInvites,
		joinRequests,
		rentals,
		backup,
		inspectCredential: text => cadreAttempt(async () => {
			const decoded = decodeCredential(text);
			const [identity, nameMap, status] = await Promise.all([
				identityPeerId(), names(), host.node.node ? cadre.status() : Promise.resolve(null),
			]);
			return previewOf(decoded, {
				identityPeerId: identity, partyId: host.node.partyId(), names: nameMap,
				machines: status?.ok ? status.value.machines : [],
			});
		}),
		changes: {
			notifier(onChange) {
				notifierListeners.add(onChange);
				return () => { notifierListeners.delete(onChange); };
			},
			actions: onActions,
			membership: onChange => host.onStatus?.(() => onChange()) ?? (() => {}),
			cadre: onChange => {
				const offControl = onControl(onChange);
				const offPeers = onPeers(onChange); // `connected` in the machine list
				cadreListeners.add(onChange);
				const offPrefs = onPreferencesChange(onChange); // names and preferred show in the machine list
				return () => { offControl(); offPeers(); offPrefs(); cadreListeners.delete(onChange); };
			},
			invitations(onChange) {
				const offPrefs = onPreferencesChange(onChange);
				const offActions = onActions(onChange); // an invitation's readiness is its action's
				return () => { offPrefs(); offActions(); };
			},
			removed(onRemoved) {
				removedListeners.add(onRemoved);
				return () => { removedListeners.delete(onRemoved); };
			},
			reachability(onChange) {
				const offAddrs = host.node.onReachabilityChange(onChange);
				const offControl = onControl(() => { ownMachine = null; onChange(); });
				reachListeners.add(onChange); // a relay change applied or failed
				return () => { offAddrs(); offControl(); reachListeners.delete(onChange); };
			},
		},
		async invitable() {
			if (!host.node.node) return cadreFail('unavailable', 'The cadre node is not running yet.');
			const via = await reachedVia(false) ?? await reachedVia(true);
			return via ? cadreOk(via) : cadreFail('unreachable', 'There is nowhere for them to answer yet.');
		},
	};
}
