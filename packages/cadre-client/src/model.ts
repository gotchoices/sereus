/**
 * The cadre as an app sees it: this party's own machines, the owner key that binds them,
 * and whether anybody can reach this device to answer an invitation.
 *
 * Machines join the way sereus 1.14 has them join: a node waiting to be claimed shows a
 * node code (`sereus-join:1.…`, as a QR code, a link or text); the owner's device reads
 * it, the person approves, and the device claims the node. A code carries the node's
 * one-time claim secret: it is never logged, and only the peer id appears in logs.
 *
 * These are interfaces. `@serfab/cadre-client/sereus` implements them over a running
 * cadre-core node; an app's mock implements them over sample data.
 */
import type { FormationReadinessGap } from '@serfab/cadre-core';
import type { CadreResult } from './result.js';
import type { BootstrapPlan, CadronPreferences } from './bootstrap.js';
import type { InvitationText } from './invitation-text.js';

export type CadreMachine = {
	peerId: string;
	/** This device. */
	thisDevice: boolean;
	/** Where the cadre last recorded it as reachable; may be empty. */
	addresses: string[];
	/** The machine says it stays on (a server, a cadre-host node); null until it has said, or for this device. */
	alwaysOn: boolean | null;
	/** When the machine last re-published its own record (epoch ms): roughly when it was last heard from. Null when unknown. */
	lastSeenAt: number | null;
	/**
	 * This device holds a control-network connection to it right now (any kind, relayed included).
	 * Reliable for an always-on cadron, which every machine dials; two phones are rarely connected
	 * to each other even while both run, so for a phone read `lastSeenAt` too (`cadronPresence`).
	 * For this device: its own node is running.
	 */
	connected: boolean;
	/** The person's own name for it (`CadronPreferences.names`), or null. */
	name?: string | null;
	/**
	 * It passes this device's membership check (an owner vouched for it, or it redeemed a valid
	 * invitation); false for a row that does not, null before its record has reached this device.
	 * Show an untrusted cadron as such, not like the others.
	 */
	trusted?: boolean | null;
	/** Its identity key (base64url), or null when not known. */
	publicKey?: string | null;
	/** Named first in invitations (`CadronPreferences.preferred`). */
	preferred?: boolean;
};

/**
 * A cadron: one machine of a person's cadre (a phone, a home server, a rented node). The term
 * this package introduces; sereus's own APIs say machine, node or peer.
 */
export type Cadron = CadreMachine;

export type CadreStatus = {
	running: boolean;
	partyId: string | null;
	peerId: string | null;
	/** This device is an enrolled owner of its cadre, so it can claim and remove machines. */
	ownerEnrolled: boolean;
	/** First characters of the owner key: the fingerprint a claimed node shows as its owner. */
	ownerFingerprint: string | null;
	/** This device first, then the others. */
	machines: CadreMachine[];
};

/** Where this device can reach a node from: `anywhere` (a public address or name) or `home-network`. */
export type NodeReach = 'anywhere' | 'home-network';

/** What a node code says, shown for approval before a claim. Never includes the secret. */
export type NodeCodePreview = {
	peerId: string;
	addresses: string[];
	reach: NodeReach;
	/** The cadre it would join: this device's network id, for the approval prompt. Null before the node starts. */
	partyId: string | null;
	/** This device's owner key fingerprint, which the node shows as its owner once it joins. Null when none is enrolled. */
	ownerFingerprint: string | null;
};

/** What removing a cadron would do, for the confirmation (`CadreModel.planRemoval`). */
export type RemovalPlan = {
	/** Why it would be refused, or null: `not-an-owner` (no owner key here), `self` (this device). */
	refusal: 'not-an-owner' | 'self' | null;
	/** No live record names it here: already removed. */
	alreadyRemoved: boolean;
	/** Invitations it could come back through, which the removal withdraws. */
	invitations: number;
	/**
	 * Each closed strand the party holds a key for, where that key is replaced so the removed cadron
	 * reads nothing new there: `here` (by this removal), `later` (by a machine that runs the strand),
	 * `another-party` (the strand's host must re-invite the party).
	 */
	closedStrands: Array<{ strandId: string; replaced: 'here' | 'later' | 'another-party' }>;
};

/** What a removal did (`CadreModel.removeMachine`). */
export type RemovalOutcome = {
	/** Invitations withdrawn, which the removed cadron could have come back through. */
	withdrawnInvitations: number;
	/** Per closed strand: `rotated` (done), `pending` (finishes on a machine that runs it), `needs-another-party`. */
	closedStrands: Array<{ strandId: string; outcome: 'rotated' | 'pending' | 'needs-another-party' }>;
};

/** What claiming a node did (`CadreModel.claimNode`). The machine is in the cadre either way. */
export type ClaimNodeOutcome = {
	/**
	 * The machine took this device's copy of the cadre's settings within the claim's wait. Until it has, it
	 * can change nothing in the cadre and admit nobody, so this device has to stay on.
	 */
	holdsControlDatabase: boolean;
	/** The action that follows the machine until it does, for `actionProgressStore`. */
	actionId: string;
};

/** What connecting to a node by its address did (`CadreModel.connectNode`). */
export type ConnectNodeOutcome = {
	peerId: string;
	/** The action that follows the machine until it holds the cadre's settings, for `actionProgressStore`. */
	actionId: string;
	/** The node took the seed over the network. */
	delivered: boolean;
	/** Why it did not (the node's refusal, or no answer), when not delivered. */
	reason?: string;
	/**
	 * When not delivered: the seed to hand the node another way (`cadre start --seed …`). The node is
	 * already authorized either way. Not a secret, but there is no reason to log it.
	 */
	seed?: string;
};

export interface CadreModel {
	status(): Promise<CadreResult<CadreStatus>>;
	/** Read scanned or pasted text. Fails `invalid-node-code` with the problem as `reason`. */
	inspectNodeCode(text: string): Promise<CadreResult<NodeCodePreview>>;
	/**
	 * Claim the node the code names, after the person approved (a link can be sent by
	 * anyone, so a code never claims on its own). Can take two minutes when no address
	 * answers. Fails `invalid-node-code`, `node-unreachable`, `claim-refused` (`retryable`
	 * says whether the same code can still work) or `claim-failed`.
	 */
	claimNode(text: string): Promise<CadreResult<ClaimNodeOutcome>>;
	/**
	 * Add a node by its address (`/…/p2p/<peerId>`), for a node started to listen for seeds: authorize
	 * it (an owner-signed record), then deliver the seed. When the node does not take it over the
	 * network, the outcome carries the seed to deliver another way. Fails `invalid-address`,
	 * `unavailable`, or `not-supported` with no owner key here.
	 */
	connectNode(address: string): Promise<CadreResult<ConnectNodeOutcome>>;
	/**
	 * A seed for a node not created yet (a provider-hosted node made from it), as text. It carries the
	 * cadre's addresses but does NOT authorize anything: once the node exists, add it with
	 * `connectNode` or a claim, or its traffic is refused.
	 */
	createSeed(): Promise<CadreResult<string>>;
	/** What removing a cadron would do: for the confirmation ("this also closes 2 invitations"). */
	planRemoval(peerId: string): Promise<CadreResult<RemovalPlan>>;
	/**
	 * Take a cadron out of the cadre completely: its record, the invitations it could come back
	 * through, and the party's key in each closed strand (so it reads nothing new there). Fails
	 * `removal-refused` with `reason` `not-an-owner` or `self`.
	 */
	removeMachine(peerId: string): Promise<CadreResult<RemovalOutcome>>;
	/**
	 * The owner key's private half, for an offline backup. It is the secret that controls
	 * the cadre: only behind an explicit, confirmed action, and never logged.
	 */
	exportOwnerKey(): Promise<CadreResult<string>>;
	/**
	 * Everything this device knows about one cadron, for a detail view opened on demand: more
	 * reads than `status()` (one per strand of the party), so not for a list. Optional, so an
	 * implementation without it (a mock, an older client) still satisfies the model; a screen
	 * falls back to the summary. Fails `not-found` when no cadron has that peer id.
	 */
	detail?(peerId: string): Promise<CadreResult<CadronDetail>>;
}

/** One address a cadron published, judged for where it can be reached from. */
export type CadronAddress = {
	address: string;
	/** `anywhere`: a public IP or a DNS name (a relayed address is judged by its relay); `home-network` otherwise. */
	reach: NodeReach;
	/** Through a relay (`/p2p-circuit`). */
	relayed: boolean;
};

/** One open connection from this device to the cadron. */
export type CadronConnection = {
	/** The address the connection uses. */
	address: string;
	/** `direct`, or `relayed` through a circuit relay. */
	path: 'direct' | 'relayed';
	/** As cadre-core classifies it: `websocket`, `webrtc`, `webrtc-direct`, `circuit-relay`, `tcp` or `unknown`. */
	transport: string;
	/** `outbound`: this device dialed it. */
	direction: 'inbound' | 'outbound';
	/** When it opened (epoch ms), when libp2p records it. */
	since: number | null;
};

/** What a cadron said about itself when this device identified it (libp2p identify). */
export type CadronIdentity = {
	/** Its software, as it reports it: free text, not a version to compare. */
	agent: string | null;
	/** It offers a circuit relay, so other machines can reach the party through it. */
	relays: boolean;
	/** Every protocol it announced, for whoever needs the detail. */
	protocols: string[];
};

/** How a cadron came into the cadre. */
export type CadronAdmission =
	/** An owner key vouched for it (a claim, or an owner adding it by address). */
	| { kind: 'owner'; ownerFingerprint: string; /** It is the owner key this device signs with. */ byThisDevice: boolean }
	/** It redeemed a cadre invitation; `issuerFingerprint` is the owner key that issued it. */
	| { kind: 'invitation'; issuerFingerprint: string | null };

/** Everything this device knows about one cadron (`CadreModel.detail`). */
export type CadronDetail = {
	/** The summary `status()` gives: name, presence, trust, preference. */
	machine: CadreMachine;
	/** Its published addresses, judged; empty when this device has seen none. */
	addresses: CadronAddress[];
	/** How it came into the cadre; null when its record does not say, and for this device. */
	admission: CadronAdmission | null;
	/** Open connections from this device to it now; empty when not connected. */
	connections: CadronConnection[];
	/** What it said about itself when identified; null when this device holds no connection to ask over. */
	identity: CadronIdentity | null;
	/**
	 * The party's strands it takes part in: `serves` (it stores the strand's data) and `reads` (it
	 * takes part without storing any), out of `total` strands the party holds. Null when the reads
	 * did not finish in time.
	 */
	strands: { serves: string[]; reads: string[]; total: number } | null;
};

/**
 * Who answers an invitation from this device:
 * - `this-device`: it has an address of its own (a relay reservation, on a phone);
 * - `own-machine`: one of the party's always-on machines has a public address, and an
 *   invitation names it, so a relay is not needed.
 */
export type ReachedVia = 'this-device' | 'own-machine';

export type Reachability = {
	/** Can anybody answer an invitation from this device right now? */
	reachable: boolean;
	/** How, when reachable; null when not. */
	via: ReachedVia | null;
	/**
	 * Not reachable, but a relay is chosen and still connecting. Must not be shown as
	 * "nowhere to be reached": the user has just done what that screen asked of them.
	 */
	relayPending: boolean;
	/** The relays this device is configured with. */
	relays: string[];
	/**
	 * The relay reservation, read live: a configured relay is not a working one. `null`
	 * when there is no node (a mock, or before start).
	 */
	relayStatus: 'none' | 'dialing' | 'reserved' | 'retrying' | 'error' | (string & {}) | null;
	/**
	 * Why the relays last set could not be applied (the node could not be rebuilt with them), or
	 * null. `relays.set` returns at once; this is where its failure shows.
	 */
	relayError?: string | null;
};

export interface ReachabilityModel {
	get(): Promise<Reachability>;
}

export interface RelaysModel {
	get(): Promise<string[]>;
	/**
	 * Replace the relays. Applying them restarts the node, so this returns at once and the
	 * node reconnects behind it; watch reachability for the reservation.
	 */
	set(addrs: string[]): Promise<CadreResult<void>>;
}

/**
 * What a machine of the party is missing before it could answer a join through an invitation,
 * as cadre-core names it (`docs/strands/formation.md` → "Whether a named machine can answer
 * yet"). Re-exported so a screen can label the gaps without importing cadre-core.
 */
export type { FormationReadinessGap };

/**
 * Whether a new invitation can be handed out with this device about to go quiet: the action
 * cadre-core follows it as (docs/cadre/action-progress.md → "Invitations"), as one answer.
 */
export interface InvitationReadiness {
	/**
	 * - `ready`: another of the party's machines said it can answer a join through this
	 *   invitation, so this device may go quiet. Never taken back, even once it is used up;
	 * - `waiting`: none of them can yet, and `missing` says what they lack. Also the answer, for
	 *   good, for an invitation another of the person's devices published;
	 * - `no-cadron`: the invitation names no machine but this one, so only this device can ever
	 *   answer it. Waiting changes nothing: stay open until the guest joins, or add a machine
	 *   that stays on and make a new invitation;
	 * - `spent`: the invitation is expired or used up, so no machine will answer it; the remedy
	 *   is a new invitation.
	 */
	state: 'ready' | 'waiting' | 'no-cadron' | 'spent';
	/**
	 * What the other machines are missing, each gap once, in the order they reported it. Empty
	 * unless `state` is `waiting`, and empty there too when no machine has answered: unreachable,
	 * too busy to decide, or not asked yet.
	 */
	missing: readonly FormationReadinessGap[];
}

/**
 * What goes into an invitation, and whether it is ready to hand out. The app mints the
 * invitation (cadre-core's `createOpenInvitation`), passes it through `withBootstrap` before
 * encoding it, and shows `readiness` and `describe` on its invitation screen.
 */
export interface InvitationsModel {
	preferences(): Promise<CadronPreferences>;
	/** Merge and keep; returns what is kept (made whole and in range). */
	setPreferences(changes: Partial<CadronPreferences>): Promise<CadreResult<CadronPreferences>>;
	/** The addresses an invitation made now would name, and what to warn about. */
	bootstrapPlan(): Promise<CadreResult<BootstrapPlan>>;
	/**
	 * The invitation with its bootstrap list replaced by the plan's. Never fails: on any problem,
	 * or an empty plan, it returns the invitation as it came. Before or after publishing it; the
	 * machines whose answer `readiness` waits for are the ones on the new list.
	 */
	withBootstrap<T extends { token: string; bootstrap: string[] }>(invitation: T): Promise<T>;
	/**
	 * Whether another machine can answer a join through this invitation. The encoded invitation,
	 * not a strand id: half the question is whether that invitation's own record has reached the
	 * machine that would answer.
	 *
	 * Synchronous: it reads the invitation's action as last stored, and asks nothing.
	 * `changes.invitations` fires when the answer may have changed.
	 */
	readiness(token: string): InvitationReadiness;
	/**
	 * An invitation in words, from its encoded form. `link`: the text actually shared (the URL the
	 * QR code carries), for its length; the token's length otherwise. Its addresses grouped by
	 * machine, how each machine is (as the cadre screen shows it), and the other addresses it
	 * could name now, for a screen that lets the person change the list (`rebootstrap`).
	 */
	describe(token: string, link?: string): Promise<CadreResult<InvitationText>>;
	/**
	 * The encoded invitation with its addresses replaced by `addrs`, in that order: the person's
	 * own choice for this one invitation, whose machines `readiness` then waits for. The token and
	 * its terms are the same, so a link already handed out still works, with the addresses it had. Fails `invalid-address` for an address
	 * that names no peer, or an empty list.
	 */
	rebootstrap(token: string, addrs: readonly string[]): Promise<CadreResult<string>>;
}

/** What an invitation screen needs. */
export interface InvitationsView {
	invitations: InvitationsModel;
	changes: { invitations(onChange: () => void): () => void };
}

/** What a cadre screen needs: its operations, and a signal to re-read on. An app's whole model can be passed if it has both. */
export interface CadreView {
	cadre: CadreModel;
	changes: { cadre(onChange: () => void): () => void };
}

/** What a reachability display needs. */
export interface ReachabilityView {
	reachability: ReachabilityModel;
	changes: { reachability(onChange: () => void): () => void };
}

/**
 * How recently a cadron was alive, for a status dot:
 * - `connected`: this device holds a connection to it now (`CadreMachine.connected`);
 * - `recent`: not connected, but it published its record within `RECENT_RECORD_MS`, so it is
 *   running somewhere (a phone usually reads this way);
 * - `quiet`: heard from, longer ago;
 * - `unknown`: never heard from (its record has not reached this device).
 */
export type CadronPresence = 'connected' | 'recent' | 'quiet' | 'unknown';

/**
 * A running machine re-publishes its record every 7.5 minutes, and a record older than 15 is
 * stale: cadre-core's `DEFAULT_PEER_RECORD_HEARTBEAT_MS` and `DEFAULT_PEER_RECORD_MAX_AGE_MS`
 * (repeated here; this entry point loads no cadre-core).
 */
export const RECENT_RECORD_MS = 15 * 60 * 1000;

export function cadronPresence(machine: Pick<CadreMachine, 'connected' | 'lastSeenAt'>, now: number = Date.now()): CadronPresence {
	if (machine.connected) return 'connected';
	if (machine.lastSeenAt === null) return 'unknown';
	return now - machine.lastSeenAt < RECENT_RECORD_MS ? 'recent' : 'quiet';
}

/** First 8 characters of an owner key: the fingerprint a claimed node shows as its owner. */
export function ownerFingerprint(publicKeyB64: string): string {
	return publicKeyB64.slice(0, 8);
}

/** `…` + the last 8 characters: enough to match the peer id a node prints. */
export function shortPeerId(peerId: string): string {
	return peerId.length > 12 ? `…${peerId.slice(-8)}` : peerId;
}
