/** The runner's defaults (docs/cadre/tasks.md → "Who does a task"). */
export const TASK_DEFAULTS = {
	/**
	 * The wait per rank: long enough for one machine's attempt row to reach the others before the
	 * next machine's turn, on a party whose machines are connected.
	 */
	slotMs: 4_000,
	/**
	 * How often a runner re-reads recorded tasks with no change heard. A table watch can miss the
	 * first rows a table receives on a machine (docs/cadre/control-convergence.md → "What it hears
	 * and does not hear"), so the runner does not rely on it alone.
	 */
	backstopMs: 60_000,
} as const;

/**
 * A slot shorter than this is warned of on a cadron: between machines that reach each other through
 * a relay, an attempt row can take longer than that to arrive, and the next machine then does the
 * task too (docs/cadre/tasks.md → "What \"once\" means"). Tests on one process use shorter ones.
 */
export const SHORT_SLOT_MS = 2_000;
