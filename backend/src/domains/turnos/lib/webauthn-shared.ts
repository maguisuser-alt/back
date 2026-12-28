/** Ajustes y conversiones de WebAuthn (huella / Face ID) compartidos por la marcación y el ingreso. */
import type { WebAuthnCredential } from '@simplewebauthn/server'
import type { StoredWebAuthnCredential } from '../types.js'

export const rpName = process.env.WEBAUTHN_RP_NAME ?? 'Ommex Turnos'
export const rpID = process.env.WEBAUTHN_RP_ID ?? 'localhost'
export const expectedOrigins = (process.env.WEBAUTHN_EXPECTED_ORIGINS ??
  'http://localhost:5173,http://localhost:4173,http://localhost:3000').split(',').map((item) => item.trim())

export function toStoredCredential(credential: WebAuthnCredential): StoredWebAuthnCredential {
  return {
    id: credential.id,
    publicKey: Array.from(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports,
    createdAt: new Date().toISOString(),
  }
}

export function toWebAuthnCredential(credential: StoredWebAuthnCredential): WebAuthnCredential {
  return {
    id: credential.id,
    publicKey: new Uint8Array(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports as WebAuthnCredential['transports'],
  }
}

export function encodeUserId(userId: string) {
  return new TextEncoder().encode(userId)
}

/** rpID según el origen de la petición (el dominio desde el que se usa la app). */
export function rpIdFromOrigin(origin: string | undefined, fallback = rpID): string {
  try { return origin ? new URL(origin).hostname : fallback } catch { return fallback }
}

/** Orígenes aceptados: los configurados más el que reporta el navegador en clientDataJSON. */
export function originsFor(responseJSON: unknown): string[] {
  try {
    const raw = (responseJSON as { response?: { clientDataJSON?: string } }).response?.clientDataJSON
    const origin = raw ? (JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) as { origin?: string }).origin : undefined
    return origin && !expectedOrigins.includes(origin) ? [...expectedOrigins, origin] : expectedOrigins
  } catch { return expectedOrigins }
}
