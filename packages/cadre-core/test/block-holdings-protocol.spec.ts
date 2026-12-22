import { expect, it } from 'vitest';
import { decideHoldings } from '../src/block-holdings-protocol.js';

/** docs/cadre/action-progress.md → "Checking with the other machines". */
it('holds a block at the revision asked or a later one, and not at an earlier one or uncommitted', () => {
	const at = (rev: number) => ({ latest: { rev, actionId: `action-${rev}` } });
	const metadata = new Map<string, { latest?: ReturnType<typeof at>['latest'] }>([['equal', at(3)], ['higher', at(4)], ['lower', at(2)], ['uncommitted', {}]]);
	const asked = ['equal', 'higher', 'lower', 'uncommitted', 'absent'].map((blockId) => ({ blockId, rev: 3 }));
	expect(decideHoldings(metadata, asked)).toEqual(['equal', 'higher']);
});
