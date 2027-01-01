/**
 * Joining the person's cadre, and where this device stands in it (`client.join`). Types only: the
 * model over a running edge node is `@serfab/cadre-client/sereus`.
 *
 * docs/design/cadre-client-formation.md → "Joining" and "Membership states" has the rules; the
 * mechanism is docs/cadre/apps.md → "An app joins an existing cadre".
 */
import type { CadreError, CadreResult } from './result.js';
import type { Readable } from './store.js';

/** One address a join tried, in the words the cadre screen uses for its machine. */
export interface JoinMachineOutcome {
	peerId: string;
	/** The person's name for the machine, else its host name, else its short peer id. */
	label: string;
	addr: string;
	/** The machine's refusal code when it answered (`busy`, `issuer-unknown`, …); null when it did not answer. */
	code: string | null;
}

/** How far a join has got, for the joining screen. Only `starting`, `redeeming` and `waiting` can be cancelled. */
export type JoinProgress =
	| { state: 'idle' }
	/** Stopping this app's node and starting it in the other cadre. */
	| { state: 'starting' }
	/** Asking one of the person's machines; `pass` counts the rounds over every address. */
	| { state: 'redeeming'; pass: number }
	/**
	 * `no-member-answered`: none of the machines answered; waiting for one that stays on.
	 * `member-not-ready`: one answered and is not ready yet. Either way it tries again at `retryAtMs`.
	 */
	| { state: 'waiting'; reason: 'no-member-answered' | 'member-not-ready'; retryAtMs: number; machines: JoinMachineOutcome[] }
	| { state: 'admitted'; asOwner: boolean }
	/** Adding this app's strands to the cadre. No data is copied. */
	| { state: 'moving' }
	| { state: 'done'; outcome: JoinOutcome }
	| { state: 'failed'; error: CadreError };

/** What the app does after a join, in order. */
export type JoinNextStep =
	/** A move of this app's strands or extensions did not finish; `finishMove` retries it. */
	| 'finish-move'
	/** Delete the cadre this app founded and left (`dissolveFormer`). */
	| 'dissolve-former'
	/** Joined with a grant, and this device does not sign with the owner key yet; the next start wires it. */
	| 'wire-owner-later'
	/** Joined with a machine invitation: the app cannot found or join a strand until an owner grant makes it an owner. */
	| 'needs-ownership';

export interface MoveOutcome {
	/** `deferred`: nothing moved yet (the owner key is not wired, or the adoption failed). */
	state: 'done' | 'partial' | 'deferred';
	moved: number;
	refused: number;
	failed: number;
	/** Why it was deferred. */
	reason?: 'owner-key-not-wired' | 'adoption-failed';
}

export interface JoinOutcome {
	partyId: string;
	asOwner: boolean;
	/** This device signs with its owner key now. */
	ownerWired: boolean;
	/** The machine that admitted this device, when known. */
	answeredBy: string | null;
	formerPartyId?: string;
	move?: MoveOutcome;
	next: JoinNextStep[];
}

export interface PendingMove {
	fromPartyId: string;
	toPartyId: string;
	strands: number;
	refused: number;
	extensions: number;
}

/** Where this device stands, for the cadre screen. */
export type Membership =
	/** Running in the cadre this app founded. */
	| { state: 'founded' }
	| { state: 'joined'; formerPartyId?: string }
	| { state: 'joining' }
	/** Another machine removed this one. `by`: the owner key that did, when it verified. The app offers to go back or start again. */
	| { state: 'removed'; partyId: string; by: string | null; formerPartyId?: string }
	| { state: 'stopped' }
	| { state: 'failed'; message: string };

export interface MembershipStatus {
	membership: Membership;
	/** A removal of the party this app left that the last start could not finish. */
	unfinishedRemoval: { partyId: string; message: string } | null;
	/** After this device removed a machine: closed strands whose party key still needs replacing. */
	pendingKeyRotations: { strandId: string; waitingOn: 'another-party' | 'sealed' | 'owner-machine' }[];
}

/** What a fresh install must ask before it starts a node. */
export interface FirstLaunch {
	/** No saved start: ask "new cadre" or "join my cadre" before starting anything. */
	needsChoice: boolean;
	/** This device's identity, for the join request it shows. */
	identityPeerId: string;
}

export interface JoinModel {
	/** Join the cadre a credential names: a cadre invitation or an owner grant, or text holding one. */
	join(credential: string, opts?: { signal?: AbortSignal; relayAddrs?: string[] }): Promise<CadreResult<JoinOutcome>>;
	/** The running (or last) join's progress. */
	readonly progress: Readable<JoinProgress>;
	/** A strand or extension move this device has not finished; null when none. */
	pendingMove(): Promise<CadreResult<PendingMove | null>>;
	/** Retry an unfinished move; null when there was none. */
	finishMove(): Promise<CadreResult<MoveOutcome | null>>;
	/** Delete the cadre this app founded and left, once nothing waits in it; `discard` the ids the person agreed to lose. */
	dissolveFormer(opts?: { discard?: readonly string[] }): Promise<CadreResult<void>>;
	membership(): Promise<CadreResult<MembershipStatus>>;
	/** Read once before the app starts anything. */
	firstLaunch(): Promise<CadreResult<FirstLaunch>>;
}
