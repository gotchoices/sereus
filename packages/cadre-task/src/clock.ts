import type { Clock } from './types.js';

/** The host's own time and timers. */
export const realClock: Clock = {
	now: () => Date.now(),
	setTimer: (ms, fire) => setTimeout(fire, ms),
	clearTimer: (handle) => clearTimeout(handle),
};
