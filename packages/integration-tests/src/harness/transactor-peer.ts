/** Shared by the tallies that wrap `NetworkTransactor.prototype` and keep nodes apart. */

import type { Libp2p } from 'libp2p';
import type { NetworkTransactor } from '@optimystic/db-core';

/** What {@link transactorPeerId} answers when the transactor's node cannot be named. */
export const UNNAMED_NODE = '?';

/**
 * Which node a transactor works for. From its key network and not from `localPeerId`, which is unset
 * on a client's transactor. Both are private, and nothing public on the class names the node.
 */
export function transactorPeerId(transactor: NetworkTransactor): string {
	const { keyNetwork } = transactor as unknown as { keyNetwork: { libp2p?: Pick<Libp2p, 'peerId'> } };
	return keyNetwork.libp2p?.peerId.toString() ?? UNNAMED_NODE;
}
