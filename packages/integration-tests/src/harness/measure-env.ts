/**
 * Strict readers for the variables of an opt-in measurement. A mistyped number or arm name throws:
 * read leniently, it would give a passing run that measured nothing.
 */

export interface MeasureEnv {
	/** The variable's trimmed value; undefined when unset or empty, or when the measurement is off. */
	text(name: string): string | undefined;
	integer(name: string, min: number, fallback: number): number;
	/** A comma-separated list of integers. */
	integers(name: string, min: number, fallback: readonly number[]): readonly number[];
	/** A comma-separated subset of `known`, in the order given; all of `known` when unset. */
	list<T extends string>(name: string, known: readonly T[]): readonly T[];
}

function parseInteger(name: string, raw: string, min: number): number {
	const value = Number(raw);
	if (raw.trim() === '' || !Number.isInteger(value) || value < min) {
		throw new Error(`${name} must be an integer >= ${min}, not ${JSON.stringify(raw)}`);
	}
	return value;
}

/** With `enabled` false every variable reads as unset, so a stray one cannot fail a skipped run. */
export function measureEnv(enabled: boolean): MeasureEnv {
	const text = (name: string): string | undefined => (enabled && process.env[name]?.trim()) || undefined;
	return {
		text,
		integer: (name, min, fallback) => {
			const raw = text(name);
			return raw === undefined ? fallback : parseInteger(name, raw, min);
		},
		integers: (name, min, fallback) => text(name)?.split(',').map((entry) => parseInteger(name, entry, min)) ?? fallback,
		list: (name, known) => text(name)?.split(',').map((entry) => {
			const found = known.find((candidate) => candidate === entry.trim());
			if (found === undefined) throw new Error(`${name} names no such arm: ${JSON.stringify(entry)} (have: ${known.join(', ')})`);
			return found;
		}) ?? known,
	};
}
