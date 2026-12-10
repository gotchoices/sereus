import { describe, it, expect } from 'vitest';
import {
	pendingExtensionMove,
	recordAfterAdoption,
	type ExtensionMoveRecord,
} from '../src/edge-node/extension-move.js';
import type { AdoptedExtension, ExtensionBundle, ExtensionMoveReport } from '../src/extension-move.js';

/**
 * What the edge node's extension move record keeps after an adoption, which is what the dissolve of
 * the left party reads (docs/cadre/apps.md → "Dissolving the party it left"). The rows themselves
 * are `extension-move.spec.ts`; this is the bookkeeping over them, and it decides whether a party's
 * storage may be deleted.
 */

function record(ids: string[]): ExtensionMoveRecord {
	const bundle: ExtensionBundle = {
		v: 1,
		partyId: 'party-left',
		exportedAt: 0,
		extensions: ids.map((id) => ({ id, installedVersion: 1, schema: `declare schema ${id} { }`, tables: [] })),
		leftBehind: [],
	};
	return { v: 1, targetPartyId: 'party-joined', bundle, moved: [], refused: [] };
}

function report(...extensions: Array<Pick<AdoptedExtension, 'id' | 'state'>>): ExtensionMoveReport {
	return {
		fromPartyId: 'party-left',
		leftBehind: [],
		extensions: extensions.map((outcome) => ({ ...outcome, rowsMoved: 0, rowsRefused: 0, rowsFailed: 0 })),
	};
}

describe('the extension move record after an adoption', () => {
	it('is deleted once every extension it carries has moved', () => {
		expect(recordAfterAdoption(record(['notes', 'positions']), report({ id: 'notes', state: 'moved' }, { id: 'positions', state: 'moved' })))
			.toBeUndefined();
	});

	it('keeps an extension the joined party refused for good, so the dissolve still names it', () => {
		// The rows of a refused extension are still in the party being left: no later attempt moves
		// them, and deleting that party would delete them.
		const kept = recordAfterAdoption(record(['notes', 'positions']), report({ id: 'notes', state: 'moved' }, { id: 'positions', state: 'refused' }));

		expect(kept).toMatchObject({ moved: ['notes'], refused: ['positions'] });
		expect(kept && pendingExtensionMove(kept).extensionIds).toEqual(['positions']);
	});
});
