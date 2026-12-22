import debug from 'debug';
import { actionId, type ActionGap, type ActionProgressTracker } from './action-progress.js';
import type { InvitationToAsk } from './action-progress-store.js';
import {
	describeFormationReadiness,
	FORMATION_READY_POLL_MAX_MS,
	formationReadinessReport,
	nextFormationReadyPoll,
	type MachineFormationReadiness
} from './formation-readiness-protocol.js';
import { groupAddrsByPeerId } from './peer-addr-book.js';
import { secretTag } from './secret-tag.js';
import { defaultTimeoutScheduler } from './timeout-scheduler.js';
import type { OpenInvitation } from './types.js';

const log = debug('sereus:cadre:invitation-progress');

/** How long asking stays on `nextFormationReadyPoll`, whose longest wait is 15 seconds. */
export const INVITATION_ASK_OFTEN_MS = 2 * 60 * 1_000;
/** The longest wait after that. A named machine that comes online starts the waits over. */
export const INVITATION_ASK_MAX_MS = 5 * 60 * 1_000;
/** The most invitations asked about at once; the others wait their turn. */
export const MAX_INVITATIONS_ASKED_AT_ONCE = 8;
/** Invitations whose machines are remembered before they are published. The oldest is forgotten first. */
const NAMED_LIMIT = 256;

/** The id of the action that follows `invitation`, for `CadreNode.actionProgress` and its like. */
export function invitationActionId({ token }: Pick<OpenInvitation, 'token'>): string {
	return actionId('invitation', secretTag(token));
}

export interface InvitationProgressOptions {
	readonly tracker: ActionProgressTracker;
	/** This machine's control peer id. */
	readonly selfPeerId: string;
	/** Whether this machine could answer a redemption of `token` now. Never rejects. */
	askSelf(token: string): Promise<MachineFormationReadiness>;
	/** Whether the party's machine `peerId` could. Never rejects. */
	ask(peerId: string, token: string): Promise<MachineFormationReadiness>;
}

/** When one invitation is asked about next. At most one round of it runs at a time. */
interface Ladder {
	readonly id: string;
	/** When the waits last started over. */
	startedAt: number;
	/** Waits since then. */
	waits: number;
	/** Waits since {@link INVITATION_ASK_OFTEN_MS} ran out. */
	lateWaits: number;
	timer?: unknown;
	asking: boolean;
	/** The invitation was given other machines while a round was asking the old ones. */
	renamed: boolean;
}

/**
 * Follows each invitation this machine publishes until another machine it names could answer the
 * guest, or the invitation is used up or expires (docs/cadre/action-progress.md → "Invitations"). It
 * asks whether or not an app is listening, which is what makes the answer survive a restart.
 */
export class InvitationProgress {
	private readonly ladders = new Map<string, Ladder>();
	/** By token, the other machines an invitation names, for one not published yet. */
	private readonly named = new Map<string, readonly string[]>();
	/** Due for a round, behind {@link MAX_INVITATIONS_ASKED_AT_ONCE} running ones. */
	private readonly due: Ladder[] = [];
	private running = 0;
	private stopped = false;

	constructor(private readonly options: InvitationProgressOptions) {}

	/** Carry on with the invitations an earlier run left unfinished. */
	start(): void {
		for (const { id } of this.options.tracker.list({ kind: 'invitation', unfinished: true })) {
			this.follow(id);
		}
	}

	stop(): void {
		this.stopped = true;
		this.due.length = 0;
		for (const ladder of this.ladders.values()) {
			defaultTimeoutScheduler.clearTimeout(ladder.timer);
		}
		this.ladders.clear();
	}

	/**
	 * `bootstrap` is the address list the invitation is handed out with. Whoever mints it or changes the
	 * list says so, before or after it is published: its published row does not carry the list.
	 */
	names({ token, bootstrap }: Pick<OpenInvitation, 'token' | 'bootstrap'>): void {
		const machines = [...groupAddrsByPeerId(bootstrap).keys()].filter((peerId) => peerId !== this.options.selfPeerId);
		this.named.delete(token);
		this.named.set(token, machines);
		if (this.named.size > NAMED_LIMIT) {
			this.named.delete(this.named.keys().next().value!);
		}
		this.rename(invitationActionId({ token }), machines);
	}

	/** The invitation's row is about to be written. */
	begin(token: string, expiresAtMs: number | undefined): void {
		// NOTE: an invitation nobody named the machines of is taken to name this one alone, so it never
		// reads as ready by mistake. If an app is seen publishing one minted elsewhere or before a
		// restart without `CadreNode.setInvitationBootstrap`, say so in a log line here.
		const machines = this.named.get(token) ?? [];
		this.options.tracker.begin('invitation', secretTag(token), 'answerable', {
			invitation: { token, machines, ...(expiresAtMs !== undefined && { expiresAtMs }) }
		});
	}

	/** The row was refused. */
	withdraw(token: string): void {
		this.options.tracker.withdraw(invitationActionId({ token }));
	}

	/** The row is stored, written now or by a call that was interrupted. Returns the action's id. */
	published(token: string, expiresAtMs: number | undefined): string {
		const id = invitationActionId({ token });
		this.begin(token, expiresAtMs);
		this.countStoredRow(id);
		this.follow(id, true);
		return id;
	}

	/** The party's machine `peerId` came online: the invitations that name it are asked about soon. */
	machineOnline(peerId: string): void {
		for (const ladder of this.ladders.values()) {
			if (this.options.tracker.invitation(ladder.id)?.machines.includes(peerId)) {
				this.startOver(ladder);
			}
		}
	}

	private rename(id: string, machines: readonly string[]): void {
		this.options.tracker.nameMachines(id, machines);
		const ladder = this.ladders.get(id);
		if (ladder) {
			ladder.renamed = ladder.asking;
			this.startOver(ladder);
		} else {
			// Finished on the word of a machine it no longer names, so there is something to ask again.
			this.follow(id);
		}
	}

	/**
	 * Count the row of an invitation whose commit was never counted: an earlier run stored it and stopped
	 * before saving that, or kept no record. Nothing says which blocks it is in.
	 */
	private countStoredRow(id: string): void {
		if (this.options.tracker.get(id)?.reached === undefined) {
			this.options.tracker.awaitUntraced(id, 1);
		}
	}

	/** Ask about `id` from now on, if it is unfinished and not followed yet. `atOnce`: with no wait before the first round. */
	private follow(id: string, atOnce = false): void {
		const { tracker } = this.options;
		const progress = tracker.get(id);
		if (this.stopped || this.ladders.has(id) || !tracker.invitation(id) || !progress || this.endIfExpired(id)) {
			return;
		}
		const ladder: Ladder = { id, startedAt: Date.now(), waits: 0, lateWaits: 0, asking: false, renamed: false };
		this.ladders.set(id, ladder);
		tracker.setAwaiting(id, progress.awaiting, true);
		if (atOnce) {
			this.enqueue(ladder);
		} else {
			this.arm(ladder);
		}
	}

	private arm(ladder: Ladder): void {
		ladder.timer = defaultTimeoutScheduler.setTimeout(() => {
			ladder.timer = undefined;
			this.enqueue(ladder);
		}, nextWait(ladder));
	}

	private enqueue(ladder: Ladder): void {
		this.due.push(ladder);
		this.runDue();
	}

	private startOver(ladder: Ladder): void {
		ladder.startedAt = Date.now();
		ladder.waits = 0;
		ladder.lateWaits = 0;
		if (ladder.timer !== undefined) {
			defaultTimeoutScheduler.clearTimeout(ladder.timer);
			this.arm(ladder);
		}
	}

	private runDue(): void {
		while (this.running < MAX_INVITATIONS_ASKED_AT_ONCE && this.due.length > 0) {
			void this.run(this.due.shift()!);
		}
	}

	private async run(ladder: Ladder): Promise<void> {
		this.running++;
		ladder.asking = true;
		try {
			await this.round(ladder);
		} catch (error) {
			log('a round about %s failed; asking again later: %o', ladder.id, error);
		} finally {
			this.running--;
			ladder.asking = false;
			ladder.renamed = false;
			this.afterRound(ladder);
			this.runDue();
		}
	}

	private afterRound(ladder: Ladder): void {
		if (this.stopped) {
			return;
		}
		if (this.options.tracker.invitation(ladder.id)) {
			this.arm(ladder);
		} else {
			this.ladders.delete(ladder.id);
		}
	}

	private async round(ladder: Ladder): Promise<void> {
		const { id } = ladder;
		const invitation = this.options.tracker.invitation(id);
		if (!invitation || this.endIfExpired(id)) {
			return;
		}
		// This machine first: it knows of a guest it admitted itself, and its answer costs no request.
		const own = await this.options.askSelf(invitation.token);
		if (this.stopped || this.endIfSpent(id, invitation, [own]) || this.withdrawIfUnwritten(id, own)) {
			return;
		}
		if (own.outcome !== 'unavailable') {
			this.countStoredRow(id);
		}
		const others = await Promise.all(invitation.machines.map((peerId) => this.options.ask(peerId, invitation.token)));
		if (!this.stopped && !ladder.renamed && !this.endIfSpent(id, invitation, others)) {
			this.answered(id, others);
		}
	}

	private answered(id: string, others: readonly MachineFormationReadiness[]): void {
		const report = formationReadinessReport(others);
		log('%s: %s', id, describeFormationReadiness(report));
		if (report.answerable) {
			this.options.tracker.reach(id, 'answerable');
		} else {
			this.options.tracker.setAwaiting(id, others.flatMap(gapsOf), true);
		}
	}

	private endIfExpired(id: string): boolean {
		const expired = isPast(this.options.tracker.invitation(id));
		if (expired) {
			this.options.tracker.expire(id, 'expired');
		}
		return expired;
	}

	/** One machine reading the invitation as dead settles it: a machine that saw it used is ahead of one that did not. */
	private endIfSpent(id: string, invitation: InvitationToAsk, machines: readonly MachineFormationReadiness[]): boolean {
		const spent = machines.some(({ outcome }) => outcome === 'spent');
		if (spent) {
			this.options.tracker.expire(id, isPast(invitation) ? 'expired' : 'spent');
		}
		return spent;
	}

	/** An earlier run stopped between beginning the action and committing its row. */
	private withdrawIfUnwritten(id: string, own: MachineFormationReadiness): boolean {
		const unwritten = this.options.tracker.get(id)?.reached === undefined && own.gaps.includes('invitation-record');
		if (unwritten) {
			this.options.tracker.withdraw(id);
		}
		return unwritten;
	}
}

/** The wait before the next round, counted as taken. */
function nextWait(ladder: Ladder): number {
	if (Date.now() - ladder.startedAt < INVITATION_ASK_OFTEN_MS) {
		return nextFormationReadyPoll(ladder.waits++);
	}
	return Math.min(FORMATION_READY_POLL_MAX_MS * 2 ** ++ladder.lateWaits, INVITATION_ASK_MAX_MS);
}

function isPast(invitation: InvitationToAsk | undefined): boolean {
	return invitation?.expiresAtMs !== undefined && invitation.expiresAtMs <= Date.now();
}

/** A machine that was reached and could not say (`unavailable`) names nothing it lacks. */
function gapsOf({ peerId, outcome, gaps }: MachineFormationReadiness): ActionGap[] {
	return outcome === 'unreachable' ? [{ gap: 'machine-unreachable', peerId }] : gaps.map((gap) => ({ gap, peerId }));
}
