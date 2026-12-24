/**
 * Calling a package a cadron of this party serves (sereus `docs/cadre/extensions.md` → "One
 * request/response protocol per name"): one request, one reply, over the party's control network.
 * cadre-core builds the protocol id and frames both sides; this names them for a device.
 */
import { callExtensionProtocol, extensionProtocolId, type CadreNode } from '@serfab/cadre-core';

/**
 * The party's machines this device is connected to right now, by peer id: the ones a call can
 * reach without dialing anyone new.
 */
export function connectedMachines(node: CadreNode): string[] {
	const control = node.getControlNode();
	if (!control) return [];
	return [...new Set(control.getConnections().map((c) => c.remotePeer.toString()))];
}

/**
 * Send `request` to the package serving `name` for `extensionId` on `peerId`, and return its
 * reply. Throws when the machine cannot be reached, does not serve the protocol (it does not run
 * the package), or does not answer within `timeoutMs`.
 */
export async function callExtension(
	node: CadreNode,
	peerId: string,
	extensionId: string,
	name: string,
	request: Uint8Array,
	timeoutMs: number,
): Promise<Uint8Array> {
	const control = node.getControlNode();
	if (!control) throw new Error('The node is not running');
	return await callExtensionProtocol(control, peerId, extensionProtocolId(extensionId, name), request, timeoutMs);
}
