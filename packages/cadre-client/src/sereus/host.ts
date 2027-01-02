/**
 * What an app supplies to run the cadre client: its running node, behind a small host
 * interface, and where it keeps its owner key.
 *
 * The app builds and owns the node (on React Native, `@serfab/cadre-rn`'s
 * `createPhoneNode`; on the web or NativeScript, cadre-core's `createEdgeNode`); the client
 * never constructs one. A host over an edge node is a thin adapter: `node`, `on` and the
 * relay calls map onto it directly.
 */
import type { CadreNode, CadreNodeEvents, KeyStore, StrandMoveReport } from '@serfab/cadre-core';
import type {
	DissolveFormerPartyOptions, EdgeNode, EdgeNodeStatus, JoinCadreOptions, JoinCadreResult, JoinCredential,
	KvStoreApi, PendingStrandMove, SavedStart, UnfinishedRemoval,
} from '@serfab/cadre-core/edge-node';

/** The edge node's owner-key and owner-grant calls, taken whole: an app has them all or none. */
export type CadreHostOwners = Pick<EdgeNode,
	'listOwnerKeys' | 'exportOwnerKey' | 'importOwnerKey' | 'planOwnerKeyRemoval' | 'removeOwner' |
	'createOwnerGrant' | 'listOwnerGrants' | 'withdrawOwnerGrant' | 'redeemOwnerGrant'>;

export interface CadreNodeHost {
	/** The running node, or null while stopped or starting. */
	readonly node: CadreNode | null;
	/**
	 * Subscribe to node events for the life of the host, not of one node: the host
	 * re-attaches the handler to every node it builds, so a restart drops nothing.
	 */
	on<K extends keyof CadreNodeEvents>(event: K, handler: (data: CadreNodeEvents[K]) => void): () => void;
	/**
	 * Relays live in the node's start options. These read them, and change them
	 * (restarting the node if it runs: libp2p reads relays only when a node is built).
	 */
	getRelayAddrs(): Promise<string[]>;
	applyRelays(addrs: string[]): Promise<void>;
	/** This party's id: the node's, or the one the next start will use. */
	partyId(): string | null;
	/** This device is an enrolled owner (owner genesis ran), so it can sign claims. */
	ownerEnrolled(): boolean;
	/** The relay reservation's status now (`RelayReservationState.status`), or null with no node. */
	relayStatus(): string | null;
	/** This device's addresses changed (a reservation granted, lost or moved), or its node restarted. */
	onReachabilityChange(callback: () => void): () => void;
}

export interface CadreHost {
	node: CadreNodeHost;
	/**
	 * Where this device keeps its owner key (cadre-core's owner slot, `DEFAULT_OWNER_KEY_ID`),
	 * separate from the machine's identity since sereus 1.17. Read only to export the key for
	 * backup; absent, there is nothing to export.
	 */
	ownerKeyStore?: KeyStore;
	/**
	 * Where this device keeps its cadron preferences (preferred bootstrap cadrons, their names,
	 * how many addresses an invitation names): one small text value. Absent, they last for the
	 * session only.
	 */
	preferences?: { load(): Promise<string | undefined>; save(text: string): Promise<void> };
	/**
	 * Where this device keeps its notifier value (its registration until cadre-core holds it,
	 * presence marks, offers made): one small text value. Absent, it lasts for the session only.
	 * It holds the notification service's secret.
	 */
	notifierState?: { load(): Promise<string | undefined>; save(text: string): Promise<void> };
	/**
	 * The owner key's private half, for an app that keeps it its own way (not in a key store's owner
	 * slot, say derived from the node's identity). Used by `exportOwnerKey` instead of
	 * `ownerKeyStore`; null when there is none to export. Never log what it returns.
	 */
	exportOwnerKey?: () => Promise<string | null>;

	// ── Joining and ownership: optional, each over the EdgeNode call of the same name. `edgeNodeHost`
	// supplies them all; without one, the client answers `not-supported` for what needs it. ──

	/** This device's identity, readable with no node running. */
	identityPeerId?(): Promise<string>;
	joinCadre?(credential: JoinCredential, opts: JoinCadreOptions): Promise<JoinCadreResult>;
	/** The edge node's status now (`EdgeNode.status`). */
	status?(): EdgeNodeStatus;
	onStatus?(listener: (status: EdgeNodeStatus) => void): () => void;
	unfinishedRemoval?(): UnfinishedRemoval | null;
	pendingStrandMove?(): Promise<PendingStrandMove | undefined>;
	finishStrandMove?(): Promise<StrandMoveReport | undefined>;
	dissolveFormerParty?(opts?: DissolveFormerPartyOptions): Promise<void>;
	loadSavedStart?(): Promise<SavedStart | undefined>;
	owners?: CadreHostOwners;
	/** The edge node's node-local records, where the client keeps this device's rental record. */
	nodeLocalRecords?(): KvStoreApi;
	/**
	 * Optional: this machine's identity key (libp2p protobuf, base64), for a member backup's
	 * device-identity mode; null when there is none. Never log what it returns.
	 */
	exportIdentityKey?(): Promise<string | null>;
}
