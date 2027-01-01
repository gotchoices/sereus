/**
 * `@serfab/cadre-rn/provider` — a hosting provider's tokens in the phone's secure store. Renting,
 * the sign-in and the rental record are platform-neutral, in `@serfab/cadre-client/sereus`
 * (`client.rentals`, `signInWithProvider`); see the kit README's "Provider" section.
 *
 * Imports nothing from React Native or Expo: the app passes the secure store in.
 */
export { providerTokensKey, providerTokensSlot } from './sign-in.js';
