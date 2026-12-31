/**
 * The certificate behind the relay's `/webrtc-direct` listener.
 *
 * A browser accepts this listener because the address it dials carries the certificate's hash
 * (`/certhash/…`), not because an authority signed it. The hash is therefore part of the
 * relay's published address, exactly like its peer id, and has to survive a restart. Left to
 * itself `@libp2p/webrtc` makes a certificate that lasts 30 days, so a published address
 * would stop working; this one is kept beside the identity key and does not expire in practice.
 */
import 'reflect-metadata'
import { webcrypto } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { BasicConstraintsExtension, PemConverter, X509Certificate, X509CertificateGenerator, cryptoProvider } from '@peculiar/x509'
import type { TransportCertificate } from '@libp2p/webrtc'
import { base64url } from 'multiformats/bases/base64'
import { sha256 } from 'multiformats/hashes/sha2'

const FILE_NAME = 'webrtc-direct-certificate.pem'
const LIFETIME_YEARS = 50
/** What `@libp2p/webrtc` uses for the certificates it makes itself. */
const ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }

/** The stored certificate, or a new one when there is none yet. */
export async function loadOrCreateCertificate (dataDir: string): Promise<TransportCertificate> {
  const file = path.join(dataDir, FILE_NAME)
  const stored = await readIfPresent(file)
  if (stored !== undefined) return parseCertificate(file, stored)
  const pem = await createCertificatePem()
  await fs.mkdir(dataDir, { recursive: true })
  // `wx`: never write over a certificate, whose hash clients may already have.
  await fs.writeFile(file, pem, { mode: 0o600, flag: 'wx' })
  console.log(`generated a new WebRTC-Direct certificate: ${file}`)
  return parseCertificate(file, pem)
}

/** As with the identity key, only a missing file may lead to a new one. */
async function readIfPresent (file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`Cannot read the WebRTC-Direct certificate ${file}: ${messageOf(err)}. Refusing to generate a new one - that would change this relay's published address.`, { cause: err })
  }
}

async function parseCertificate (file: string, text: string): Promise<TransportCertificate> {
  try {
    const blocks = PemConverter.decodeWithHeaders(text)
    const key = blocks.find(({ type }) => type === 'PRIVATE KEY')
    const certificate = blocks.find(({ type }) => type === 'CERTIFICATE')
    if (key === undefined || certificate === undefined) throw new Error('it needs a private key and a certificate')
    return {
      privateKey: PemConverter.encode(key.rawData, 'PRIVATE KEY'),
      pem: new X509Certificate(certificate.rawData).toString('pem'),
      certhash: base64url.encode((await sha256.digest(new Uint8Array(certificate.rawData))).bytes)
    }
  } catch (err) {
    throw new Error(`${file} is not a valid certificate file: ${messageOf(err)}. Restore it from backup (ops/docs/keys.md); deleting it would change this relay's published address.`, { cause: err })
  }
}

async function createCertificatePem (): Promise<string> {
  cryptoProvider.set(webcrypto as Crypto)
  const keys = await webcrypto.subtle.generateKey(ALGORITHM, true, ['sign', 'verify']) as CryptoKeyPair
  const notAfter = new Date()
  notAfter.setFullYear(notAfter.getFullYear() + LIFETIME_YEARS)
  const certificate = await X509CertificateGenerator.createSelfSigned({
    name: 'CN=sereus-relay', notAfter, signingAlgorithm: ALGORITHM, keys,
    extensions: [new BasicConstraintsExtension(false, undefined, true)]
  })
  const key = await webcrypto.subtle.exportKey('pkcs8', keys.privateKey)
  return `${PemConverter.encode(key, 'PRIVATE KEY')}\n${certificate.toString('pem')}\n`
}

const messageOf = (err: unknown): string => err instanceof Error ? err.message : String(err)
