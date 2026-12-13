/**
 * Enlace público de respuesta a una solicitud de turno (sin sesión). Ver lib/turn-request-public.ts.
 *
 *  GET  /public/turn-requests/:token          → datos mínimos del turno
 *  POST /public/turn-requests/:token/respond  → { decision: 'aceptar'|'rechazar', reason? }
 *
 * Límite de tasa por IP (por servidor): 30 GET y 10 POST cada 10 min. Cabeceras: no-store, noindex,
 * no-referrer. Con TURN_REQUESTS_ENABLED=false responde 503 FEATURE_DISABLED.
 */
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express'
import { rateLimit } from 'express-rate-limit'
import { isTurnRequestsEnabled } from '../../../core/config.js'
import { getPublicRequest, MSG, respondPublicRequest, type PublicDeps } from '../lib/turn-request-public.js'

export type PublicLimitOptions = { windowMs?: number; getLimit?: number; postLimit?: number }

/** Limitador por IP: GET/HEAD con un cupo y el resto (POST) con otro. */
export function createPublicTurnRequestLimiter(opts: PublicLimitOptions = {}): RequestHandler {
  const common = {
    windowMs: opts.windowMs ?? 10 * 60_000,
    standardHeaders: 'draft-7' as const,
    legacyHeaders: false,
    message: { code: 'TOO_MANY_ATTEMPTS', message: MSG.TOO_MANY_ATTEMPTS },
  }
  const reads = rateLimit({ ...common, limit: opts.getLimit ?? 30 })
  const writes = rateLimit({ ...common, limit: opts.postLimit ?? 10 })
  return (req, res, next) => (req.method === 'GET' || req.method === 'HEAD' ? reads(req, res, next) : writes(req, res, next))
}

export function createPublicTurnRequestsRouter(deps: PublicDeps): Router {
  const router = Router()

  router.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Robots-Tag', 'noindex')
    res.setHeader('Referrer-Policy', 'no-referrer')
    if (!isTurnRequestsEnabled()) {
      res.status(503).json({ code: 'FEATURE_DISABLED', message: 'El envío de solicitudes está desactivado temporalmente.' })
      return
    }
    next()
  })

  router.get('/:token', async (req, res, next) => {
    try {
      const out = await getPublicRequest(deps, req.params.token)
      res.status(out.status).json(out.body)
    } catch (error) { next(error) }
  })

  router.post('/:token/respond', async (req, res, next) => {
    try {
      const out = await respondPublicRequest(deps, req.params.token, req.body)
      res.status(out.status).json(out.body)
    } catch (error) { next(error) }
  })

  return router
}
