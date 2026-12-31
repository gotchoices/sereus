/**
 * The person's answers to what the folder offered, kept in the app's own storage
 * (docs/design/cadre-client-shared-folder.md → "Permission", "Remembered choices"). Each answer
 * records the `updatedAt` of the entry it answered, so an entry is offered again only when it
 * has changed since.
 */

import { writable, type Readable } from '../store.js';

/** Where the answers are kept: the app's node-local storage, as text. */
export interface ChoicesSlot {
	load(): Promise<string | undefined>;
	save(text: string): Promise<void>;
}

/** One answer, and the version of the entry it answered. */
export interface Choice {
	answer: string;
	seenAt: number;
}

type ChoiceMap = Record<string, Choice>;

const keyOf = (kind: string, id: string) => `${kind}/${id}`;

/** Stored text as answers; text this version cannot read starts afresh, with a warning. */
function parseChoices(text: string | undefined): ChoiceMap {
	if (!text) return {};
	try {
		const v: unknown = JSON.parse(text);
		if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('not an object');
		return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, c]) => {
			const choice = c as Partial<Choice> | null;
			return typeof choice?.answer === 'string' && typeof choice.seenAt === 'number';
		})) as ChoiceMap;
	} catch (err) {
		console.warn('[cadre-client] remembered folder choices unreadable; starting afresh', err);
		return {};
	}
}

/** The answers, loaded once and saved on each change. */
export interface Choices {
	readonly all: Readable<ChoiceMap>;
	load(): Promise<void>;
	get(kind: string, id: string): Choice | undefined;
	set(kind: string, id: string, choice: Choice): Promise<void>;
	clear(): Promise<void>;
}

export function createChoices(slot: ChoicesSlot): Choices {
	const all = writable<ChoiceMap>({});
	const persist = (next: ChoiceMap) => {
		all.set(next);
		return slot.save(JSON.stringify(next));
	};
	return {
		all,
		load: async () => all.set(parseChoices(await slot.load())),
		get: (kind, id) => all.get()[keyOf(kind, id)],
		set: (kind, id, choice) => persist({ ...all.get(), [keyOf(kind, id)]: choice }),
		clear: () => persist({}),
	};
}
