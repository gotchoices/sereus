/**
 * WORKAROUND(sereus#72): get a joiner of a closed strand admitted without waiting 15 minutes.
 *
 * A joiner's machine presents an admission proof to the strand's other machines when its strand
 * node starts, and again only at the presenter's sweep, every 15 minutes. A machine that cannot
 * place the proof yet (its membership snapshot predates the joiner's invitation) refuses it, and
 * the joiner then waits out the sweep while `attachStrandWhenWritable` gives up at 10 minutes. The
 * refusal is temporary: the same proof is granted once presented again. Putting the strand to sleep
 * and waking it starts a fresh presenter, which presents at once.
 *
 * For cadre-core 2.0.0 only. cadre-core after 2.0.0 (master `e3b4cecc`) re-presents a proof that was
 * not granted on a per-peer ladder (1 s doubling to 60 s), which makes this unnecessary: remove the
 * call (and this file) with the release that carries it.
 *
 * EXPLICIT ONLY. Nothing in this package calls it: an app calls it after a join it wants to finish
 * soon, so that tests and apps built on cadre-client still see #72 for what it is.
 *
 * Each nudge restarts the strand's node, which re-dials its peers; on a slow link it also restarts a
 * first sync in progress. It acts only while the strand has no database. Call it for a CLOSED
 * strand only (the formation result carries a member key): an open strand has no admission gate.
 */
import type { CadreNode } from '@serfab/cadre-core';

export type AdmissionRetryOutcome =
	/** The strand has its database: admitted and seated. */
	| 'writable'
	/** `maxMs` passed without a database. */
	| 'gave-up'
	/** `stop()` was called. */
	| 'stopped';

export interface AdmissionRetryOptions {
	/**
	 * Waits before each nudge (ms). After the last, each wait doubles. Default 5 s, 15 s, then 30 s,
	 * 60 s, 120 s, …
	 */
	schedule?: readonly number[];
	/** Give up this long after the call (ms). Default 10 minutes, `attachStrandWhenWritable`'s limit. */
	maxMs?: number;
	log?: { info(...args: unknown[]): void; warn(...args: unknown[]): void };
}

export interface AdmissionRetry {
	/** Settles once the strand is writable, is open, the time is up, or `stop()` is called. */
	readonly done: Promise<AdmissionRetryOutcome>;
	stop(): void;
}

const DEFAULT_SCHEDULE = [5_000, 15_000];
const DEFAULT_MAX_MS = 10 * 60 * 1000;

/**
 * Nudge `strandId` on `node` (a closed strand this machine just joined) until it is writable: while
 * it has no database, put it to sleep and wake it on `schedule`.
 */
export function retryStrandAdmission(node: CadreNode, strandId: string, opts: AdmissionRetryOptions = {}): AdmissionRetry {
	const schedule = opts.schedule?.length ? opts.schedule : DEFAULT_SCHEDULE;
	const maxMs = opts.maxMs ?? DEFAULT_MAX_MS;
	const log = opts.log ?? console;
	const waitBefore = (n: number) => n <= schedule.length ? schedule[n - 1]! : schedule[schedule.length - 1]! * 2 ** (n - schedule.length);
	const started = Date.now();
	let stopped = false;
	let wake: (() => void) | null = null;

	const sleep = (ms: number) => new Promise<void>(resolve => {
		const timer = setTimeout(() => { wake = null; resolve(); }, ms);
		wake = () => { clearTimeout(timer); wake = null; resolve(); };
	});

	const done = (async (): Promise<AdmissionRetryOutcome> => {
		for (let n = 1; ; n++) {
			const wait = Math.min(waitBefore(n), maxMs - (Date.now() - started));
			if (wait <= 0) return 'gave-up';
			await sleep(wait);
			if (stopped) return 'stopped';
			const strand = node.getStrands().get(strandId);
			if (strand?.database) return 'writable';
			if (!strand) continue; // not launched yet, or being rebuilt
			log.info(`[cadre-client] strand ${strandId} not writable ${Math.round((Date.now() - started) / 1000)} s after joining (${strand.status}); `
				+ 'restarting it to present its admission again (WORKAROUND sereus#72)');
			try {
				await node.hibernateStrand(strandId);
				await node.wakeStrand(strandId);
			} catch (err) {
				log.warn(`[cadre-client] restarting strand ${strandId} failed:`, err instanceof Error ? err.message : err);
			}
		}
	})();

	return {
		done,
		stop() {
			stopped = true;
			wake?.();
		},
	};
}
