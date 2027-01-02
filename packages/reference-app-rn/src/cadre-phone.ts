/**
 * cadre-phone.ts — this app's phone node, built by `@serfab/cadre-rn/phone-node`.
 *
 * The kit does the bring-up: identity in the secure store, durable node-local records,
 * LevelDB storage per scope, owner genesis, single-flight start, a stop that closes
 * every database, the saved start for unattended starts, and the switch to another
 * party's cadre by machine invitation or owner grant. This module supplies what
 * is this app's: `expo-secure-store`, `@optimystic/rn-leveldb`, the WebRTC transport, native Noise,
 * the demo's unsigned schema policy, and the storage names its devices already hold.
 * The functions below keep the module's earlier surface, so `use-cadre.ts` and the
 * push-wake path call it as before.
 */

import { CADRE_JOIN_REQUEST_MAX_APP_NAME, encodeCadreJoinRequest, resolveStunServers } from '@serfab/cadre-core';
import type {
  CadreJoinReply,
  CadreInviteStatus,
  CadreMachine,
  CadreNode,
  CreateCadreInvitationOptions,
  CreateCadreInvitationResult,
  ControlNetworkSeed,
  ApplySeedResult,
  CadreOwnerKey,
  CreateOwnerGrantOptions,
  CreateOwnerGrantResult,
  ExportedOwnerKey,
  ImportedOwnerKey,
  OwnerGrantStatus,
  OwnerKeyExportOptions,
  OwnerKeyRemovalPlan,
  OwnerKeyRemovalResult,
  RemoveOwnerOptions,
  StrandInstance,
  StrandConfig,
  StrandOfflineMode,
  ConnectionPathSummary,
  MachineRemovalPlan,
  MachineRemovalResult,
  PendingPartyKeyRotation,
  OpenInvitation,
  FormStrandResult,
  RelayReservationState,
  StrandFormationDisclosure,
  StrandMoveReport,
} from '@serfab/cadre-core';
import { multiaddr } from '@multiformats/multiaddr';
import { webSockets } from '@libp2p/websockets';
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { webRTC } from '@libp2p/webrtc';
import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import { LevelDB, LevelDBWriteBatch } from '@optimystic/rn-leveldb';
import {
  createPhoneNode,
  webrtcListenAddrs,
  type DissolveFormerPartyOptions,
  type JoinCadreOptions,
  type JoinCadreResult,
  type JoinCredential,
  type PendingStrandMove,
  type PhoneNodeOptions,
  type PhoneNodeStatus,
  type RedeemedOwnerGrant,
  type SavedStart,
} from '@serfab/cadre-rn/phone-node';
import { buildNoiseCrypto, type NoiseCryptoMode } from '@serfab/cadre-rn/noise-crypto';
import { AppRecommendationStore, LinkRequestStore, type SereusApp } from '@serfab/cadre-client/app-link';
import { providerTokensSlot } from '@serfab/cadre-rn/provider';
import { rentalStore, type ProviderTokensSlot } from '@serfab/cadre-client/sereus';
import { unfinishedActionsStore } from '@serfab/cadre-client';
import { createCadreClient, createClientSharedFolder, edgeNodeHost } from '@serfab/cadre-client/sereus';
import { createNativeFolderAccess } from '@serfab/cadre-rn/shared-folder';
import * as Application from 'expo-application';
import { Platform } from 'react-native';
import { defaultNoiseCryptoMode } from './noise-crypto-config';
import { NODE_LOCAL_DB_NAME, NODE_LOCAL_KV_PREFIX, START_OPTIONS_KV_KEY, STORAGE_PREFIX } from './node-local-names';
import { QueuedMessageRecord } from './queued-messages';
import { resolveRelayAddrs } from './relay-config';

export type { JoinCadreResult, JoinCredential, PhoneJoinProgress, PhoneNodeOptions, PhoneNodeStatus, RedeemedOwnerGrant, StrandMoveOutcome } from '@serfab/cadre-rn/phone-node';
// The errors `use-join-flow.ts` tells apart after a join, re-exported so the hook reaches the kit only
// through this module, which its tests mock.
export { FormerPartyNotEmptyError, StrandMovePendingError } from '@serfab/cadre-rn/phone-node';
export { StrandMoveNotOwnerError } from '@serfab/cadre-core';
export { UnsolicitedJoinResponseError } from '@serfab/cadre-client/app-link';
/** The saved start, under the name this app's code uses for it. */
export type SavedStartOptions = SavedStart;

// NOTE: the secure store is the only identity store this app reads. Development builds
// predating it kept the key in a plaintext `sereus-peer-identity` LevelDB database, and a
// build predating party-scoped storage left an unscoped `sereus-control` one. Nothing
// opens or deletes either. No shipped build wrote the first; the second cannot be adopted,
// since nothing recorded which party its rows belong to. If one is found in the field,
// delete it on start rather than reviving an import path.

/**
 * The phone node. Gating: no `requireAuthentication` (the node must come up headless, and
 * a biometric-set change would invalidate the entry); `AFTER_FIRST_UNLOCK` lets iOS read
 * the identity while the device is locked after the first unlock, which a push-wake start
 * needs. Enabling biometric gating later also requires `NSFaceIDUsageDescription` in
 * app.json and is unsupported under Expo Go.
 */
const phone = createPhoneNode({
  secureStore: SecureStore,
  secureStoreOptions: { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK },
  leveldb: {
    openFn: (n, c, e) => new LevelDB(n, c, e),
    WriteBatch: LevelDBWriteBatch,
    destroy: (name) => LevelDB.destroyDB(name),
  },
  // WebRTC alongside the relay: with a relay reserved the phone also offers a `/webrtc`
  // address (`listenAddrs` below), so another machine can open a direct connection to it,
  // and a relayed `/p2p-circuit` connection can be upgraded to a direct data path with the
  // relay staying signalling-only. Each relay is also a STUN server;
  // `EXPO_PUBLIC_STUN_URLS` overrides the derived list.
  transports: (relayAddrs) => [
    webSockets(),
    circuitRelayTransport(),
    webRTC({ rtcConfiguration: { iceServers: resolveStunServers([...relayAddrs], process.env.EXPO_PUBLIC_STUN_URLS) } }),
  ],
  // The address the transport above is dialable at. Configured separately from it: nothing in
  // cadre-core derives one from the other (`webrtcListenAddrs`).
  listenAddrs: webrtcListenAddrs,
  noiseCrypto: { build: buildNoiseCrypto, defaultMode: defaultNoiseCryptoMode() },
  // The names installed phones' data is filed under, pinned in `node-local-names.ts`.
  names: {
    storagePrefix: STORAGE_PREFIX,
    nodeLocalDb: NODE_LOCAL_DB_NAME,
    nodeLocalKvPrefix: NODE_LOCAL_KV_PREFIX,
    savedStartKey: START_OPTIONS_KV_KEY,
  },
  // Demo opt-out: the chat sApp config is unsigned (its `id` is a name, not an ed25519
  // author key — see getChatSAppConfig). Production nodes must leave the default.
  configure: (config) => ({ ...config, requireSignedSchemas: false }),
});

/** The running node, or null. */
export function getPhoneNode(): CadreNode | null {
  return phone.node;
}

/**
 * The options the node last started with, and whether it should start again unattended;
 * `undefined` when none are saved or the record is unusable. A read fault propagates, so
 * the caller can say the settings could not be read rather than behave as if there were
 * none.
 */
export function loadSavedStartOptions(): Promise<SavedStartOptions | undefined> {
  return phone.loadSavedStart();
}

/**
 * Start the phone node, or join the start in flight. A caller whose options differ gets
 * the running node anyway: whatever is running wins, and only the call that did the work
 * saves its options.
 */
export function startPhoneNode(opts: PhoneNodeOptions): Promise<CadreNode> {
  return phone.start(opts);
}

/**
 * Stop the node: the user logging out (Settings → Disconnect is the only caller), so the
 * next launch or push wake does not start it again by itself.
 *
 * NOTE: a `startPhoneNode` that arrives during the stop runs after it, starts a new node
 * and saves `autoStart: true` over the Disconnect. `use-cadre`'s `stop` clears the
 * runner's options first, and a `loadSavedStartOptions` during the stop answers
 * `autoStart: false`, so the only caller left that can land there is a push wake that read
 * the record before the stop began. If that ever matters, re-check `autoStart` inside the
 * kit's start.
 */
export function stopPhoneNode(): Promise<void> {
  return phone.stop();
}

/**
 * Join the cadre a machine invitation or an owner grant names: the kit stops this app's node and
 * starts it in that party, waiting for one of its always-on machines to admit this phone, as a
 * machine, and with a grant as an owner too. On any failure it goes back to the party it left (or
 * stays stopped when none was running) and rethrows.
 */
export async function joinCadre(credential: JoinCredential, options: JoinCadreOptions = {}): Promise<JoinCadreResult> {
  return phone.joinCadre(credential, { ...await firstLaunchJoinDefaults(), ...options });
}

/**
 * The relays a join reserves on when the kit has no start to take them from (an app that never
 * connected): the build default a Connect tap would use. The Noise mode needs nothing here: the
 * kit falls back to `noiseCrypto.defaultMode` above, which is the Connect default too.
 */
async function firstLaunchJoinDefaults(): Promise<Pick<JoinCadreOptions, 'relayAddrs'>> {
  if (phone.options || await phone.loadSavedStart()) return {};
  return { relayAddrs: resolveRelayAddrs() };
}

/** This app's peer id, the same in every party; read from the secure store when no node runs. */
export function identityPeerId(): Promise<string> {
  return phone.identityPeerId();
}

/**
 * The name this app gives itself to another Sereus app, in a join request and in the answer to
 * one: the app config's `name` (the second install's differs, `app.config.ts`), cut to the
 * request's limit (the answer's is the same).
 */
export function ownAppName(): string {
  return (Constants.expoConfig?.name?.trim() || 'Sereus reference app').slice(0, CADRE_JOIN_REQUEST_MAX_APP_NAME);
}

/**
 * This build's own URL scheme (`scheme` in the app config), at which an owner app on this phone
 * opens the answer to this app's join request. Throws when the build names none or several, since
 * a request names one.
 */
export function ownScheme(): string {
  const scheme = Constants.expoConfig?.scheme;
  if (typeof scheme !== 'string') throw new Error('This build names no single URL scheme, so no other app could answer it');
  return scheme;
}

/**
 * The Sereus apps this build knows beyond the kit's `KNOWN_SEREUS_APPS`: `extra.sereusApps`, which
 * `app.config.ts` fills from the same list it gives the kit's config plugin. A malformed list
 * reads as none, logged, leaving the kit's list.
 */
export function extraSereusApps(): SereusApp[] {
  const apps: unknown = Constants.expoConfig?.extra?.sereusApps;
  if (apps === undefined) return [];
  if (Array.isArray(apps) && apps.every(isSereusApp)) return apps;
  console.warn('[cadre-phone] extra.sereusApps is not a list of { name, scheme, androidPackage?, iosAppStoreId? }; reading it as none:', apps);
  return [];
}

// The forms the kit's config plugin requires of the same fields, so a store link built from them
// stays on the store's own page.
// NOTE: copied from `app.plugin.cjs`, and nothing keeps the two equal; if a third copy is needed,
// export them from `@serfab/cadre-client/app-link` with a spec pinning the plugin's copy to them.
const ANDROID_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const IOS_APP_STORE_ID = /^[0-9]{1,12}$/;

function isSereusApp(value: unknown): value is SereusApp {
  if (typeof value !== 'object' || value === null) return false;
  const { name, scheme, androidPackage, iosAppStoreId } = value as Record<string, unknown>;
  return typeof name === 'string' && name.trim() !== '' && typeof scheme === 'string' && scheme !== ''
    && isAbsentOr(androidPackage, ANDROID_PACKAGE) && isAbsentOr(iosAppStoreId, IOS_APP_STORE_ID);
}

function isAbsentOr(value: unknown, form: RegExp): boolean {
  return value === undefined || (typeof value === 'string' && form.test(value));
}

/**
 * The join request this app shows under "Join my existing cadre": its peer id and {@link ownAppName}.
 * A request opened as a link also carries `reply`, where and with which nonce the owner app answers.
 */
export async function joinRequestText(reply?: CadreJoinReply): Promise<string> {
  return encodeCadreJoinRequest({ v: 1, peerId: await phone.identityPeerId(), appName: ownAppName(), reply });
}

/**
 * The join request this app opened as a link to an owner app, saved in the node-local database so
 * the answer is taken even after the OS killed this app meanwhile; the kit's `LinkRequestStore`
 * takes only the answer to it, once. One per app, as the kit requires.
 */
export const linkRequests = new LinkRequestStore(phone.linkRequestSlot());

/**
 * The Sereus apps the user allowed to join before they asked, when recommending them, saved in the
 * node-local database; the kit's `AppRecommendationStore` returns each once, within the hour, for
 * the party it was allowed in. One per app, as the kit requires.
 */
export const recommendations = new AppRecommendationStore(phone.recommendationSlot());

/**
 * The nodes this app rented from hosting providers, by party, saved in the node-local database so a
 * rental this app was killed in the middle of is found on the next launch; the kit's `rentalStore`.
 * One per app, as the kit requires.
 */
export const rentals = rentalStore(phone.nodeLocalRecords());

/**
 * The chat's messages sent in offline mode that their strand's queue has not settled yet, saved in
 * the node-local database so the chat marks them again after a restart. One per app.
 */
export const queuedMessages = new QueuedMessageRecord(phone.nodeLocalRecords());

/** The cadre client over this phone's node, for the stores and the Sereus folder below. */
export const cadreClient = createCadreClient(edgeNodeHost(phone));

/** Everything this phone was asked to do that the cadre's other machines do not hold yet, from which the strand list marks a new strand. */
export const unfinishedActions = unfinishedActionsStore(cadreClient);

/** The scheme other apps open this one by: the config's first. */
function appScheme(): string | undefined {
  const scheme = Constants.expoConfig?.scheme;
  return Array.isArray(scheme) ? scheme[0] : scheme;
}

/**
 * The Sereus folder, where the Sereus apps on this phone find each other and the person's cadre
 * (docs/design/cadre-client-shared-folder.md). The person's answers to what it offers are kept in the
 * secure store under one key: small, and nothing secret.
 */
/** This app's id in the Sereus folder: its application id. */
export const sereusFolderAppId = Application.applicationId ?? 'org.gotchoices.sereus.chat';

export const sereusFolder = createClientSharedFolder(cadreClient, {
  access: createNativeFolderAccess(),
  app: {
    id: sereusFolderAppId,
    name: Constants.expoConfig?.name ?? 'Sereus P2P Chat',
    platform: Platform.OS,
    ...(appScheme() ? { scheme: appScheme() } : {}),
  },
  answers: ['join-request-link'],
  choices: {
    load: async () => (await SecureStore.getItemAsync('sereus-folder-choices')) ?? undefined,
    save: (text) => SecureStore.setItemAsync('sereus-folder-choices', text),
  },
});

/** Re-read the cadre and rewrite this app's entries in the Sereus folder when the cadre changes. */
cadreClient.changes.cadre(() => { void sereusFolder.refresh(); });

/**
 * Where this app keeps its tokens for the provider `providerId`: the secure store, ungated, with the
 * default accessibility (the tokens are used only while the app is in front, unlike the identity).
 */
export function providerTokens(providerId: string): ProviderTokensSlot {
  return providerTokensSlot(SecureStore, providerId);
}

/** The strand move a join left waiting, or `undefined`. Thin pass-through to the kit's `pendingStrandMove`. */
export function pendingStrandMove(): Promise<PendingStrandMove | undefined> {
  return phone.pendingStrandMove();
}

/**
 * Adopt the waiting strand move on the running node now; `undefined` when none waits. Throws
 * `StrandMoveNotOwnerError` while this app's key is no owner of the running party.
 */
export function finishStrandMove(): Promise<StrandMoveReport | undefined> {
  return phone.finishStrandMove();
}

/**
 * Delete the local storage of the party this app founded and left. Stops and restarts the
 * running node. Refuses with `StrandMovePendingError` or `FormerPartyNotEmptyError`.
 */
export function dissolveFormerParty(options?: DissolveFormerPartyOptions): Promise<void> {
  return phone.dissolveFormerParty(options);
}

/** The options the running node was started with; null unless running. */
export function getRunningOptions(): PhoneNodeOptions | null {
  return phone.options;
}

/** The kit's view of the node: stopped, starting, joining, running, removed or failed. */
export function getPhoneNodeStatus(): PhoneNodeStatus {
  return phone.status;
}

/** Follow the kit's status; returns the unsubscribe. */
export function onPhoneNodeStatus(listener: (status: PhoneNodeStatus) => void): () => void {
  return phone.onStatus(listener);
}

/**
 * The Noise crypto mode the running node was built with, for the Settings Node card to
 * show what a device run is measuring. Null unless running.
 */
export function getNoiseCryptoMode(): NoiseCryptoMode | null {
  return phone.options?.noiseCryptoMode ?? null;
}

/**
 * The public key (base64url) of the owner key this phone's node signs with, for out-of-band
 * pairing and approval prompts; null unless running with one wired. Never private material.
 */
export function getOwnerPublicKey(): string | null {
  return phone.ownerPublicKey();
}

/**
 * The offline mode the running node's strands start in (the `strandOfflineMode` start option);
 * `'online'` when the start named none, and null unless running.
 */
export function getStrandOfflineMode(): StrandOfflineMode | null {
  const options = phone.options;
  return options ? options.strandOfflineMode ?? 'online' : null;
}

/**
 * Put every strand in `mode` now and save it as the start option, so the next start, a background
 * restart and a push wake start every strand in it. Thin pass-through to the kit's `setStrandOfflineMode`.
 */
export function setStrandOfflineMode(mode: StrandOfflineMode): Promise<void> {
  return phone.setStrandOfflineMode(mode);
}

/** The running node, or a throw naming why there is none. */
function running(): CadreNode {
  const node = phone.node;
  if (!node) throw new Error('Phone node not started');
  return node;
}

// ── Seed helpers ─────────────────────────────────────────────────────────────

/**
 * Apply a seed received from the drone (or another owner).
 */
export async function applySeed(seed: ControlNetworkSeed): Promise<ApplySeedResult> {
  return running().applySeed(seed);
}

/**
 * Decode a base64url-encoded seed string into a ControlNetworkSeed object.
 */
export function decodeSeed(encoded: string): ControlNetworkSeed {
  return running().decodeSeed(encoded);
}

// ── Peer helpers ─────────────────────────────────────────────────────────────

/**
 * Dial a peer by multiaddr on the running control network node.
 * Use this to add a drone (or another peer) after starting without bootstrap.
 */
export async function dialPeer(addr: string): Promise<void> {
	const libp2p = running().getControlNode();
	if (!libp2p) throw new Error('Control network not available');
	await libp2p.dial(multiaddr(addr));
}

// ── Diagnostics helpers ───────────────────────────────────────────────────────

/**
 * Classify the phone node's open connections as relayed vs direct (by transport)
 * and surface a stuck-on-relay condition. Read this from the RN debug screen.
 * Throws if the node has not been started, matching the other helpers.
 */
export function getConnectionPaths(settleWindowMs?: number): ConnectionPathSummary {
  return running().getConnectionPaths(settleWindowMs);
}

/**
 * The node's relay-reservation posture — whether this phone currently holds a
 * `/p2p-circuit` address, and if not, whether anything is still trying. Read LIVE
 * from the node on every call: a reservation can be lost after start (the relay
 * restarts, the connection drops), and a cached `reserved` would let the app
 * promise an invitation nobody could redeem.
 *
 * Unlike {@link getConnectionPaths} beside it, this does NOT throw before the node
 * starts — it is read by the chat banner, which renders in every lifecycle state,
 * so "no node" is answered as the posture it is. Mirrors `getRelayState` in
 * `reference-app-web/src/lib/cadre-web.ts`.
 */
export function getRelayState(): RelayReservationState {
  return phone.node?.getRelayReservationState() ?? { status: 'none', addrs: [], circuitAddrs: [], error: null, retryAtMs: null };
}

// ── Strand helpers ───────────────────────────────────────────────────────────

/**
 * Add a strand to this node.  The strand must already exist in the control
 * database (inserted via seed or direct write).
 */
export async function addStrand(config: StrandConfig): Promise<StrandInstance> {
  return running().addStrand(config);
}

// ── Cadre invitation helpers (adding a device or app) ─────────────────────────

/**
 * Mint an invitation into this cadre, for one app's peer id or for whoever redeems it
 * first. Thin pass-through to {@link CadreNode.createCadreInvitation}.
 */
export async function createCadreInvitation(options: CreateCadreInvitationOptions): Promise<CreateCadreInvitationResult> {
  return running().createCadreInvitation(options);
}

/** Every cadre invitation the node holds, with its standing. Thin pass-through to {@link CadreNode.listCadreInvitations}. */
export async function listCadreInvitations(): Promise<CadreInviteStatus[]> {
  return running().listCadreInvitations();
}

/** Withdraw a cadre invitation by its key. Thin pass-through to {@link CadreNode.withdrawCadreInvitation}. */
export async function withdrawCadreInvitation(key: string): Promise<boolean> {
  return running().withdrawCadreInvitation(key);
}

// ── Machine helpers (devices and nodes) ───────────────────────────────────────

/** The cadre's machines. Thin pass-through to {@link CadreNode.listMachines}. */
export async function listMachines(): Promise<CadreMachine[]> {
  return running().listMachines();
}

/** What removing `peerId` would do, read without writing. Thin pass-through to {@link CadreNode.planMachineRemoval}. */
export async function planMachineRemoval(peerId: string): Promise<MachineRemovalPlan> {
  return running().planMachineRemoval(peerId);
}

/** Remove a machine. Thin pass-through to {@link CadreNode.removeMachine}. */
export async function removeMachine(peerId: string): Promise<MachineRemovalResult> {
  return running().removeMachine(peerId);
}

/** The party key replacements still waiting. Thin pass-through to {@link CadreNode.listPendingPartyKeyRotations}. */
export async function listPendingPartyKeyRotations(): Promise<PendingPartyKeyRotation[]> {
  return running().listPendingPartyKeyRotations();
}

// ── Owner-key helpers (Settings → Owner keys) ─────────────────────────────────
// Through the kit, not the node: its calls run in turn with start, stop and join, and an import
// writes the secure store's owner slot.

/** The cadre's live owner keys. Thin pass-through to the kit's `listOwnerKeys`. */
export function listOwnerKeys(): Promise<CadreOwnerKey[]> {
  return phone.listOwnerKeys();
}

/** This app's own owner key as export text, with the key it holds. Thin pass-through to the kit's `exportOwnerKey`. */
export function exportOwnerKey(options: OwnerKeyExportOptions): Promise<ExportedOwnerKey> {
  return phone.exportOwnerKey(options);
}

/** Store an exported owner key in this app's owner slot, wiring it when the cadre lists it. Thin pass-through to the kit's `importOwnerKey`. */
export function importOwnerKey(text: string, passphrase?: string): Promise<ImportedOwnerKey> {
  return phone.importOwnerKey(text, passphrase);
}

/** What removing owner key `key` would do, read without writing. Thin pass-through to the kit's `planOwnerKeyRemoval`. */
export function planOwnerKeyRemoval(key: string): Promise<OwnerKeyRemovalPlan> {
  return phone.planOwnerKeyRemoval(key);
}

/** Remove an owner key, re-vouching first the rows `options.revouch` keeps. Thin pass-through to the kit's `removeOwner`. */
export function removeOwner(key: string, options: RemoveOwnerOptions): Promise<OwnerKeyRemovalResult> {
  return phone.removeOwner(key, options);
}

/** Mint an owner grant: a short-lived one by default, a backup with `expiresInMs: null`. Thin pass-through to the kit's `createOwnerGrant`. */
export function createOwnerGrant(options: CreateOwnerGrantOptions): Promise<CreateOwnerGrantResult> {
  return phone.createOwnerGrant(options);
}

/** Every owner grant the node holds, with its standing. Thin pass-through to the kit's `listOwnerGrants`. */
export function listOwnerGrants(): Promise<OwnerGrantStatus[]> {
  return phone.listOwnerGrants();
}

/** Withdraw an owner grant by its key. Thin pass-through to the kit's `withdrawOwnerGrant`. */
export function withdrawOwnerGrant(key: string): Promise<boolean> {
  return phone.withdrawOwnerGrant(key);
}

/** Make this app an owner of the running cadre with owner-grant text, with its owner slot's key. Thin pass-through to the kit's `redeemOwnerGrant`. */
export function redeemOwnerGrant(text: string): Promise<RedeemedOwnerGrant> {
  return phone.redeemOwnerGrant(text);
}

// ── Formation helpers (closed-strand consent flow) ────────────────────────────

/**
 * Mint an out-of-band {@link OpenInvitation} for a closed strand. Thin
 * pass-through to {@link CadreNode.createOpenInvitation}.
 */
export async function createOpenInvitation(
  sAppId: string,
  expirationMs?: number,
): Promise<OpenInvitation> {
  return running().createOpenInvitation(sAppId, expirationMs);
}

/**
 * Perform the invitee-side consent handshake: dial the host's cadre with our
 * disclosure and let the host validate the formation token. Thin pass-through
 * to {@link CadreNode.formStrand}.
 */
export async function formStrand(
  invitation: OpenInvitation,
  disclosure?: StrandFormationDisclosure,
): Promise<FormStrandResult> {
  return running().formStrand(invitation, disclosure);
}

