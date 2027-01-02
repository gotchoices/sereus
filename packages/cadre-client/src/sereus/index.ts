/**
 * `@serfab/cadre-client/sereus`: the cadre client over a running cadre-core node, and
 * reading node codes (both load cadre-core).
 */
export * from './host.js';
export * from './node-code.js';
export * from './client.js';
export * from './edge-host.js';
export { createExtensionNotifierBackend, type ExtensionNotifierBackend, type ExtensionNotifierBackendOptions } from './notifier-backend.js';
export {
	createClientSharedFolder, selfFactsOf, JOIN_OFFER_LABEL, JOIN_OFFER_TIMES_MS, JOIN_OFFER_USES,
	type ClientSharedFolderModel, type ClientSharedFolderOptions, type FolderAppIdentity, type JoinOffer,
} from './shared-folder.js';
export { createRentals, type RentalProvider, type RentalsModel, type RentalsDeps } from './rentals.js';
export { rentalStore, rentalsKvKey, type RentalStore } from './provider/rental-store.js';
export { recordingClient } from './provider/recording-client.js';
export {
	parseProviderTokens, signInWithProvider,
	type AuthSessionResult, type OpenAuthSession, type ProviderTokensSlot, type SignInWithProviderOptions,
} from './provider/sign-in.js';
export { decodeCredential, decodeCredentialOf, type DecodedCredential } from './credentials.js';
