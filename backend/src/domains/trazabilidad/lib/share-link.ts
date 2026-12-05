/**
 * Enlaces públicos de solo lectura de un registro (QA-10).
 *
 * El trackingCode es adivinable (OP-AAAAMMDD-NNN), así que el enlace público
 * lleva una firma HMAC del código: /share/:trackingCode?s=<firma>. Sin firma
 * válida el endpoint público responde 404.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { getJwtSecret } from '../../../core/config.js'

export function shareSignature(trackingCode: string): string {
  return createHmac('sha256', getJwtSecret()).update(`tracer-share:${trackingCode}`).digest('base64url').slice(0, 32)
}

export function isValidShareSignature(trackingCode: string, signature: unknown): boolean {
  if (typeof signature !== 'string' || !signature) return false
  const a = Buffer.from(signature)
  const b = Buffer.from(shareSignature(trackingCode))
  return a.length === b.length && timingSafeEqual(a, b)
}

type AnyRecord = Record<string, unknown>

/** Proyección mínima para la página pública: sin URLs de fotos ni datos internos. */
export function toPublicShare(op: AnyRecord): AnyRecord {
  const photos = Array.isArray(op.photos) ? (op.photos as AnyRecord[]) : []
  const products = Array.isArray(op.lineaBlanca) ? (op.lineaBlanca as AnyRecord[]) : []
  return {
    trackingCode: op.trackingCode,
    operationType: op.operationType,
    status: op.status,
    operatorName: op.operatorName,
    vehiclePlate: op.vehiclePlate,
    createdAt: op.createdAt,
    completedAt: op.completedAt,
    photos: photos.map((p) => ({
      fileId: p.fileId === 'note' ? 'note' : 'hidden',
      comment: p.comment,
      stepName: p.stepName,
      mediaType: p.mediaType,
      timestamp: p.timestamp,
    })),
    lineaBlanca: products.map((p) => ({
      productCode: p.productCode,
      isLineaBlanca: p.isLineaBlanca,
      labelData: p.labelData,
      photos: Array.isArray(p.photos) ? (p.photos as unknown[]).map(() => ({})) : [],
    })),
  }
}
