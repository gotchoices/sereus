/**
 * What one machine should do about one task now, from what the party's records say
 * (docs/cadre/tasks.md → "When a machine does not finish"). Pure, so every rule is testable without a store
 * or a clock.
 */
import { turnDelay } from './rank.js';
import type { AttemptRow, DoneRow } from './schema.js';

export interface TurnInput {
	/** This machine's id. */
	readonly me: string;
	/** The eligible machines in rank order. */
	readonly order: readonly string[];
	readonly notBefore: number;
	readonly deadline: number;
	readonly attempts: readonly AttemptRow[];
	readonly results: readonly DoneRow[];
	readonly now: number;
	readonly slotMs: number;
	/** How many failures give the task up. */
	readonly maxFailures: number;
	/** Whether a machine counts as up; absent, every machine does. */
	readonly isUp?: (machine: string) => boolean;
}

export type TurnDecision =
	/** Nothing more for this machine to do: the task is settled, or this machine already failed it. */
	| { readonly kind: 'drop'; readonly reason: string }
	/** Ask again at `at`. */
	| { readonly kind: 'wait'; readonly at: number }
	/** Run the handler now. */
	| { readonly kind: 'act' }
	/** Record the task given up now. */
	| { readonly kind: 'abandon'; readonly reason: string };

export function decideTurn(input: TurnInput): TurnDecision {
	const settled = input.results.find((r) => r.Outcome === 'done' || r.Outcome === 'abandoned');
	if (settled) {
		return { kind: 'drop', reason: `${settled.Outcome} by ${settled.Machine}` };
	}
	if (input.now >= input.deadline) {
		return giveUp(input, input.deadline, 'its deadline passed');
	}
	const failed = new Set(input.results.filter((r) => r.Outcome === 'failed').map((r) => r.Machine));
	if (failed.size >= input.maxFailures) {
		return giveUp(input, Math.max(...input.results.map((r) => r.At)), `${failed.size} machine(s) failed it`);
	}
	if (failed.has(input.me)) {
		return { kind: 'drop', reason: 'this machine already failed it' };
	}
	const live = input.attempts.filter((a) => a.Machine !== input.me && a.Until > input.now && !failed.has(a.Machine));
	if (live.length > 0) {
		return { kind: 'wait', at: Math.max(...live.map((a) => a.Until)) };
	}
	return nextInLine(input, failed);
}

/**
 * The machines that already tried — failed, or let an attempt run out — step aside, and the rest
 * take turns from the moment the last of those tries ended. This machine's own expired attempt
 * does not set it aside: a machine that restarted mid-task may try again.
 */
function nextInLine(input: TurnInput, failed: ReadonlySet<string>): TurnDecision {
	const tried = new Set([...failed, ...input.attempts.map((a) => a.Machine)]);
	tried.delete(input.me);
	const remaining = input.order.filter((m) => !tried.has(m) || m === input.me);
	// A try ends when its machine records a failure, or else when its attempt runs out.
	const failedAt = new Map(input.results.filter((r) => r.Outcome === 'failed').map((r) => [r.Machine, r.At]));
	const ends = [
		...input.attempts.filter((a) => a.Machine !== input.me).map((a) => failedAt.get(a.Machine) ?? a.Until),
		...failedAt.values(),
	];
	const base = Math.max(input.notBefore, ...ends);
	const delay = turnDelay(remaining, input.me, input.slotMs, input.isUp) ?? 0;
	const at = base + delay;
	return at <= input.now ? { kind: 'act' } : { kind: 'wait', at };
}

/** Giving up is staggered like acting, so one machine records it rather than every machine. */
function giveUp(input: TurnInput, from: number, reason: string): TurnDecision {
	const at = from + (turnDelay(input.order, input.me, input.slotMs, input.isUp) ?? 0);
	return at <= input.now ? { kind: 'abandon', reason } : { kind: 'wait', at };
}
