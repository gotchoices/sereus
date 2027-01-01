/**
 * Signing in to a hosting provider: the OAuth 2 + PKCE handshake cadre-core's `provider/oauth.ts`
 * defines, with the system browser opened through a function the app passes in, and the shape of
 * the slot an app keeps the tokens in. Platform-neutral: each platform supplies the browser
 * (`OpenAuthSession`) and a secure slot (`ProviderTokensSlot`; on React Native,
 * `@serfab/cadre-rn/provider`'s `providerTokensSlot`).
 *
 * Codes and tokens are credentials: none is ever logged.
 */
import {
	authorizationUrl,
	createAuthorizationState,
	createPkce,
	exchangeAuthorizationCode,
	ProviderAuthError,
	readAuthorizationRedirect,
	type ProviderDescriptor,
	type ProviderTokens,
} from '@serfab/cadre-core';

/**
 * What the system browser came back with, as `expo-web-browser`'s `openAuthSessionAsync`
 * reports it: the redirect URL on success, otherwise only why the session ended without one
 * (cancelled, dismissed, locked, or on Android merely opened). The second arm's `type` is any
 * string, since expo-web-browser spells its values as a string enum, which does not assign to a
 * literal union; a result without a URL is a cancellation whatever it says.
 */
export type AuthSessionResult =
	| { type: 'success'; url: string }
	| { type: string; url?: undefined };

/**
 * Open `url` in the system browser and resolve when the browser is sent to a URL starting with
 * `redirectUri`, or when the user closes it. `expo-web-browser`'s `openAuthSessionAsync` is one;
 * in a browser app, a popup or a redirect flow wrapped to this shape.
 */
export type OpenAuthSession = (url: string, redirectUri: string) => Promise<AuthSessionResult>;

export interface SignInWithProviderOptions {
	descriptor: ProviderDescriptor;
	/** The client id the app registered with the provider. */
	clientId: string;
	/** One of that client's registered redirect URIs, exactly as registered (`sereus-chat://provider-auth`). */
	redirectUri: string;
	openAuthSession: OpenAuthSession;
	/** Scopes to ask for; defaults to every scope the descriptor lists. */
	scopes?: readonly string[];
	fetch?: typeof fetch;
}

/**
 * Sign in: mint a PKCE pair and a state, open the provider's authorize URL in the system
 * browser, read the redirect it comes back with and exchange the code for tokens.
 *
 * `'cancelled'` when the browser closed without a redirect (the user cancelled or dismissed it,
 * or the device locked): nothing was created and nothing is stored. Throws `ProviderAuthError`
 * when the redirect carries the provider's refusal (`access_denied`, `invalid_scope`, ...), when
 * its state is not this sign-in's, or when the token exchange is refused; the provider's own
 * page handles an unknown client or redirect URI and never comes back.
 */
export async function signInWithProvider(options: SignInWithProviderOptions): Promise<ProviderTokens | 'cancelled'> {
	const { descriptor, clientId, redirectUri } = options;
	const pkce = createPkce();
	const state = createAuthorizationState();
	const url = authorizationUrl(descriptor, { clientId, redirectUri, state, challenge: pkce.challenge, scopes: options.scopes });
	const result = await options.openAuthSession(url, redirectUri);
	if (result.type !== 'success' || result.url === undefined) return 'cancelled';
	const redirect = readAuthorizationRedirect(result.url, { expectedState: state });
	if ('error' in redirect) throw new ProviderAuthError(redirect.error, redirect.description);
	return await exchangeAuthorizationCode(descriptor, { clientId, redirectUri, code: redirect.code, verifier: pkce.verifier, fetch: options.fetch });
}

/** Where an app keeps one provider's tokens: a secure slot on each platform. */
export interface ProviderTokensSlot {
	/** The stored pair, or `undefined` when none is stored or the record is unreadable as one. A denied or failed read throws. */
	load(): Promise<ProviderTokens | undefined>;
	/** Store a pair: the one the sign-in yielded, and each one a refresh rotates to (`createTokenSource`'s `persist`). */
	save(tokens: ProviderTokens): Promise<void>;
	/** Sign out: delete the pair. */
	clear(): Promise<void>;
}

/**
 * A stored pair read back, or `undefined`, logged, when the text is not one: the app then signs
 * in again. For a platform's `ProviderTokensSlot.load`. The text itself is never logged.
 */
export function parseProviderTokens(text: string, providerId: string): ProviderTokens | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (err) {
		console.warn(`[cadre-client/provider] the stored tokens for provider ${providerId} are not JSON; reading them as signed out:`, err);
		return undefined;
	}
	const { accessToken, refreshToken, expiresAt, scopes } = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>;
	if (typeof accessToken !== 'string' || typeof refreshToken !== 'string' || typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)
		|| !Array.isArray(scopes) || !scopes.every((scope): scope is string => typeof scope === 'string')) {
		console.warn(`[cadre-client/provider] the stored tokens for provider ${providerId} have the wrong shape; reading them as signed out`);
		return undefined;
	}
	return { accessToken, refreshToken, expiresAt, scopes };
}
