/** The runner's defaults (docs/design/cadre-task.md → "Who does a task"). */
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
