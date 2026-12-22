/**
 * `@serfab/cadre-core/edge-node` — build and run an edge device's cadre node the prescribed way:
 * `createEdgeNode(platform)` over the app's key store and storage. A subpath rather than the root
 * export, so cadre-host and the CLI never load it; the React Native kit's `createPhoneNode`
 * (`@serfab/cadre-rn/phone-node`) is this over the secure store and `@optimystic/rn-leveldb`, and
 * the browser and NativeScript reference apps run it over IndexedDB and SQLite.
 */
export {
	createEdgeNode,
	type EdgeJoinProgress,
	type EdgeNode,
	type EdgeNodeStatus,
	type JoinCadreOptions,
	type JoinCadreResult,
	type UnfinishedRemoval,
} from './edge-node.js';
// What the extension calls on `EdgeNode` take and hand back — `ExtensionDefinition`,
// `ExtensionHandle`, `InstalledExtension` and the refusal classes — comes from the ROOT entry,
// `@serfab/cadre-core`, which is where they are defined and where every app already imports
// `CadreNode` from. Not re-exported here, for the reason `StrandMoveReport` is not: one import
// path per type, so the two entries cannot drift into two spellings of one thing.
export {
	DEFAULT_DEVICE_STORAGE_ALLOTMENT_BYTES,
	DEFAULT_EDGE_NODE_NAMES,
	type EdgeNodeNames,
	type EdgeNodePlatform,
	type EdgeNodeStorage,
	type RemovableSlot,
} from './platform.js';
export {
	isNoiseCryptoMode,
	NOISE_CRYPTO_MODES,
	parseSavedStart,
	serializeSavedStart,
	type EdgeNodeOptions,
	type EdgeNodeOrigin,
	type NoiseCryptoMode,
	type SavedStart,
} from './options.js';
export {
	buildEdgeNodeConfig,
	DEFAULT_OWNER_GENESIS_TIMEOUT_MS,
	DEFAULT_OWNER_KEY_LABEL,
	runOwnerGenesis,
	wireJoinedOwnerKey,
	type EdgeNodeConfigInputs,
	type JoinedOwnerKeyOptions,
	type OwnerGenesisOptions,
	type OwnerGenesisResult,
} from './config.js';
export { webrtcListenAddrs } from './listen-addrs.js';
export { attachStrandWhenWritable, DEFAULT_STRAND_PATIENCE_MS, retryAfterRestart } from './strands.js';
export { StrandsNeedOwnerJoinError, type MoveDeferral, type PendingStrandMove, type StrandMoveOutcome } from './strand-move.js';
// The extension half of a move. Its report types come from the ROOT entry, as `StrandMoveReport`
// does: one import path per type.
export { type ExtensionMoveOutcome, type PendingExtensionMove } from './extension-move.js';
export { isOwnerGrant, type JoinCredential } from './join-credential.js';
export { type RedeemedOwnerGrant } from './owner-grant.js';
export { FormerPartyNotEmptyError, StrandMovePendingError, type DissolveFormerPartyOptions } from './dissolve.js';
export {
	actionProgressKvKey,
	bootstrapPeersKvKey,
	enrolledMachinesKvKey,
	extensionMoveKvKey,
	kvStoreSlot,
	strandListenPortsKvKey,
	strandNetworkKvKey,
	trustedOwnersKvKey,
	type KvStoreApi,
	type NodeLocalKv,
} from './node-local.js';
