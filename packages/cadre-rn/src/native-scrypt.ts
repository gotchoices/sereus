/**
 * Native scrypt for sealing under a password (a member backup, the Sereus folder's join grant):
 * react-native-quick-crypto's, handed to `@serfab/cadre-client/passphrase-seal`. In pure JavaScript
 * under Hermes one derivation at the seal's cost took about 34 s on a Galaxy S20; natively about
 * 140 ms. `@serfab/cadre-rn/polyfills/native-crypto` installs it at boot.
 */
import { setPassphraseScrypt, type PassphraseScrypt } from '@serfab/cadre-client/passphrase-seal';

/** The Node-style `scrypt` quick-crypto and `node:crypto` both have. */
export type NodeStyleScrypt = (
	password: Uint8Array, salt: Uint8Array, keylen: number,
	options: { N: number; r: number; p: number; maxmem: number },
	callback: (err: Error | null, key: Uint8Array) => void,
) => void;

/** A Node-style scrypt as the seal's. */
export function passphraseScryptOf(scrypt: NodeStyleScrypt): PassphraseScrypt {
	return (password, salt, { N, r, p, dkLen, maxmem }) => new Promise((resolve, reject) => {
		scrypt(password, salt, dkLen, { N, r, p, maxmem }, (err, key) => {
			if (err) reject(err);
			else resolve(new Uint8Array(key.buffer, key.byteOffset, key.byteLength));
		});
	});
}

/** Seal and open with `scrypt` from now on. */
export function installNativeScrypt(scrypt: NodeStyleScrypt): void {
	setPassphraseScrypt(passphraseScryptOf(scrypt));
}
