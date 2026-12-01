import { describe, expect, it } from 'vitest';

import { nodeShortId } from '../src/lib/format.js';
import { inAppLine, looksLikeClaimCode } from '../src/lib/hosted-nodes.js';

const PEER = '12D3KooWHA9QDCHrzvezCn4oHuqUfDgdwwQaRdn7bMAyenKmofdM';

describe('nodeShortId', () => {
	it("is the owner's app's form: an ellipsis and the last 8 characters (@serfab/cadre-client shortPeerId)", () => {
		expect(nodeShortId(PEER)).toBe(`…${PEER.slice(-8)}`);
		expect(nodeShortId(undefined)).toBe('—');
	});
});

describe('inAppLine', () => {
	it('names a joined node by its short id, and says nothing before', () => {
		expect(inAppLine({ peerId: PEER, status: 'joined' })).toBe(`In the owner's app this node shows the id …${PEER.slice(-8)}.`);
		expect(inAppLine({ peerId: PEER, status: 'unclaimed' })).toBeNull();
		expect(inAppLine({ status: 'joined' })).toBeNull();
	});
});

describe('looksLikeClaimCode', () => {
	it('spots a claim code pasted where an invitation goes, bare or in a link', () => {
		expect(looksLikeClaimCode('sereus-join:abc123')).toBe(true);
		expect(looksLikeClaimCode('  sereus-join:abc123\n')).toBe(true);
		expect(looksLikeClaimCode('https://sereus.org/join#sereus-join:abc123')).toBe(true);
		expect(looksLikeClaimCode('eyJ0b2tlbiI6Imludml0ZS0x')).toBe(false);
		expect(looksLikeClaimCode('')).toBe(false);
	});
});
