/**
 * A hosting provider's tokens in the platform secure store: the React Native `ProviderTokensSlot`.
 * The sign-in itself is platform-neutral (`signInWithProvider` in `@serfab/cadre-client/sereus`).
 *
 * Tokens are credentials: none is ever logged.
 */
import { parseProviderTokens, type ProviderTokensSlot } from '@serfab/cadre-client/sereus';
import {
	forwardedSecureStoreOptions,
	secureStoreKeySegment,
	type SecureStoreApi,
	type SecureStoreKeyStoreOptions,
} from '../key-store.js';

/**
 * Secure-store key prefix for a provider's tokens. Its own prefix, outside the `sereus.ks.`
 * namespace `SecureStoreKeyStore` owns (whose `__index` must never see a foreign entry) and
 * the anchor's `sereus.anchor.`.
 */
const TOKENS_KEY_PREFIX = 'sereus.provider-tokens.';

/** Secure-store key for a provider's tokens; the provider id is base64url-encoded, as a secure-store key allows only `[A-Za-z0-9._-]`. */
export function providerTokensKey(providerId: string): string {
	return TOKENS_KEY_PREFIX + secureStoreKeySegment(providerId);
}

/**
 * One provider's tokens in the platform secure store, under {@link providerTokensKey}. They
 * are credentials for the customer's account at the provider, so they go where the identity
 * key goes. A pair is two opaque strings and two small fields, far under the secure store's
 * ~2048-byte value limit. `options` as for the key store; the slot must be ungated.
 */
export function providerTokensSlot(secureStore: SecureStoreApi, providerId: string, options: SecureStoreKeyStoreOptions = {}): ProviderTokensSlot {
	if (options.requireAuthentication === true) {
		// A gated entry reads `null` when its biometric set changed, which `load` would take as signed out
		// and the next save would then overwrite. Refuse up front, as `secureStoreSlot` does.
		throw new Error('providerTokensSlot: a gated (requireAuthentication) slot cannot treat a null read as signed out');
	}
	const forwarded = forwardedSecureStoreOptions(options);
	const key = providerTokensKey(providerId);
	return {
		async load() {
			const text = await secureStore.getItemAsync(key, forwarded);
			return text === null ? undefined : parseProviderTokens(text, providerId);
		},
		save: (tokens) => secureStore.setItemAsync(key, JSON.stringify(tokens), forwarded),
		clear: () => secureStore.deleteItemAsync(key, forwarded),
	};
}
