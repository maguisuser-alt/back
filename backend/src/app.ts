/**
 * Backend unificado Ommex.
 *
 * Un solo proceso Express que contiene los dominios TURNOS, TRAZABILIDAD y
 * ACADEMIA. Cada dominio conserva SUS rutas internas (/api/...), por eso se
 * montan bajo un prefijo de dominio:
 *
 *   /turnos/api/...        (antes: back-turnos-ommex.fly.dev/api/...)
 *   /trazabilidad/api/...  (antes: trasabilidad backend /api/...)
 *   /academia/api/...      (antes: academia-ommex.fly.dev/api/...)
 *   /health, /health/db    (contracto único de salud para el gateway/monitores)
 *
 * La base de datos NO cambia: cada dominio sigue leyendo la misma base y las
 * mismas colecciones, solo que a través de un único MongoClient (core/mongo.ts).
 */
import cors from 'cors'
import express from 'express'
import helmet from 'helmet'
import { createErrorHandler, notFoundHandler } from './core/http.js'
import { dbNameOf, ping } from './core/mongo.js'
import { turnosRouter } from './domains/turnos/index.js'
import { trazabilidadRouter } from './domains/trazabilidad/index.js'
import { academiaRouter } from './domains/academia/index.js'
import { whatsAppFailoverStatus } from './whatsapp/relay.js'
import { cachedServerRouting } from './core/server-routing.js'

export const app = express()

// ETag desactivado: evita 304 con cuerpo vacío en el polling de operaciones.
app.set('etag', false)

// Render (y Fly) ponen un proxy delante: confiar en 1 salto para que req.ip sea
// la IP del cliente (la usan los límites de intentos de login). Ajustable con TRUST_PROXY_HOPS.
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1))

// Cabeceras de seguridad. Sin CSP (es una API; Swagger UI la necesitaría relajada),
// sin X-Frame-Options (los frontends pueden mostrar documentos servidos aquí) y con
// CORP cross-origin para que los frontends en otros dominios sigan cargando imágenes.
app.use(helmet({
  contentSecurityPolicy: false,
  frameguard: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}))

// Dev local: CUALQUIER puerto en `localhost` o `127.0.0.1`. Vite imprime la URL
// como http://127.0.0.1:517x, que antes no estaba en la lista blanca: el
// navegador bloqueaba TODAS las peticiones al backend y el front lo mostraba
// como error de red genérico ("El servidor está iniciando..."), aunque el
// servidor estuviera arriba. Un `origin` no permitido deja la respuesta sin
// `Access-Control-Allow-Origin` y el navegador descarta la respuesta.
const LOCAL_DEV_ORIGIN = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/

app.use(cors({
  origin: [
    LOCAL_DEV_ORIGIN,
    'https://asignacion-register.vercel.app',
    /\.vercel\.app$/,
    /\.onrender\.com$/,
    /\.fly\.dev$/,
  ],
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization'],
}))

// El parser JSON (y su límite de tamaño) se define en cada dominio: 60 MB solo en
// las rutas que reciben fotos/documentos en base64; el resto usa límites menores.
// Ver core/body-limits.ts.

/**
 * Nivel de la API. Los frontends solo usan un servidor cuyo nivel sea igual o
 * mayor al que necesitan: así un servidor con código viejo (p. ej. uno que se
 * reactivó sin actualizar) no recibe peticiones que no sabe atender ("Ruta no
 * encontrada", marcas que se pierden). Súbelo cuando un frontend dependa de
 * rutas o reglas nuevas, junto con MIN_API_LEVEL en backend-failover.ts.
 */
export const API_LEVEL = 4

// ── Salud unificada (liveness + readiness por dominio) ──
app.get('/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({
    status: 'ok',
    service: 'ommex-backend',
    apiLevel: API_LEVEL,
    commit: (process.env.RENDER_GIT_COMMIT ?? '').slice(0, 7) || undefined,
    whatsapp: whatsAppFailoverStatus(),
    routing: { preferred: cachedServerRouting().preferred },
    timestamp: new Date().toISOString(),
  })
})

app.get('/health/db', async (_req, res) => {
  // Pings en paralelo y con tope de 3 s: con Mongo caído responde 503 rápido
  // en vez de tardar ~30 s (QA-15).
  const TIMEOUT_MS = 3000
  const domains = ['turnos', 'trazabilidad', 'academia'] as const
  const results = await Promise.allSettled(domains.map((domain) => Promise.race([
    ping(domain),
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS).unref()),
  ])))
  const databases: Record<string, string> = {}
  let allOk = true
  results.forEach((result, i) => {
    const domain = domains[i]
    const ok = result.status === 'fulfilled'
    databases[domain] = `${dbNameOf(domain)}:${ok ? 'connected' : 'disconnected'}`
    if (!ok) allOk = false
  })
  res.status(allOk ? 200 : 503).json({ status: allOk ? 'ok' : 'degraded', databases })
})

// ── Dominios (namespaceados para evitar el choque de /api) ──
app.use('/turnos', turnosRouter)
app.use('/trazabilidad', trazabilidadRouter)
app.use('/academia', academiaRouter)

app.use(notFoundHandler)
app.use(createErrorHandler())
