/**
 * Rutas PÚBLICAS de trazabilidad (sin token).
 *  GET /api/public/share/:trackingCode?s=<firma> → resumen de solo lectura del registro.
 */
import { Router } from 'express'
import { getOperationsCollection } from '../lib/mongodb.js'
import { isValidShareSignature, toPublicShare } from '../lib/share-link.js'

export const publicShareRouter = Router()

publicShareRouter.get('/share/:trackingCode', async (req, res) => {
  const { trackingCode } = req.params
  res.setHeader('Cache-Control', 'no-store')
  if (!isValidShareSignature(trackingCode, req.query.s)) {
    res.status(404).json({ message: 'Registro no encontrado.' })
    return
  }
  try {
    const op = await getOperationsCollection().findOne({ trackingCode: String(trackingCode) })
    if (!op) { res.status(404).json({ message: 'Registro no encontrado.' }); return }
    res.json(toPublicShare(op as Record<string, unknown>))
  } catch (err) {
    console.error('[public-share] Error:', err)
    res.status(503).json({ message: 'No se pudo cargar el registro.', code: 'DB_UNAVAILABLE' })
  }
})
