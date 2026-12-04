/**
 * Envíos por WhatsApp como TRABAJOS en segundo plano.
 *
 * Antes el teléfono mantenía abierta la petición mientras el servidor enviaba
 * todo el registro (varios minutos). Con señal débil la conexión se cortaba y
 * la app mostraba "Sin conexión a internet", aunque el servidor siguiera
 * enviando. Ahora la petición responde al instante con un `jobId`, el envío
 * sigue en el servidor y el teléfono consulta el estado con peticiones cortas.
 *
 * Los trabajos viven en memoria y, si hay base de datos, también en Mongo (los
 * dos servidores de Render comparten la base: si una consulta cae en el otro
 * servidor, igual encuentra el resultado).
 *
 * Trabajos "queued": el envío llegó al servidor que NO tiene la sesión de
 * WhatsApp; queda en cola y lo toma el servidor que sí la tiene (`claim`).
 */
import { randomBytes } from 'node:crypto'

export type JobState = 'queued' | 'running' | 'done' | 'error'

export interface RelayPayload {
  path: string
  body: Record<string, unknown>
  session: Record<string, unknown>
  /** Sesión de WhatsApp (companyId::userId) que debe ejecutar el envío. */
  sessionKey: string
}

export interface SendJob {
  id: string
  owner: string
  companyId: string
  kind: string
  state: JobState
  httpStatus?: number
  result?: unknown
  relay?: RelayPayload
  claimedBy?: string
  createdAt: string
  updatedAt: string
}

/** Persistencia opcional (Mongo). Si falla, el trabajo sigue en memoria. */
export interface JobPersistence {
  save(job: SendJob): Promise<void>
  load(id: string): Promise<SendJob | null>
  /** Toma un trabajo en cola de alguna de esas sesiones (atómico). */
  claim?(sessionKeys: string[], claimer: string, nowIso: string): Promise<SendJob | null>
}

const MEMORY_TTL_MS = 2 * 60 * 60 * 1000
/** Un trabajo que sigue "running" pasado este tiempo se da por perdido (p. ej. reinicio del servidor). */
export const LOST_AFTER_MS = 30 * 60 * 1000
/** Un trabajo en cola que nadie tomó en este tiempo se da por fallido. */
export const QUEUE_TIMEOUT_MS = 3 * 60 * 1000

export function createJobStore(persist?: JobPersistence, now: () => number = Date.now) {
  const mem = new Map<string, SendJob>()
  const prune = () => {
    const t = now()
    for (const [k, j] of mem) if (t - Date.parse(j.createdAt) > MEMORY_TTL_MS) mem.delete(k)
  }
  const save = async (job: SendJob) => {
    mem.set(job.id, job)
    if (persist) { try { await persist.save(job) } catch { /* memoria basta */ } }
  }
  const newJob = (input: { owner: string; companyId: string; kind: string }, state: JobState, relay?: RelayPayload): SendJob => {
    const iso = new Date(now()).toISOString()
    return { id: randomBytes(12).toString('hex'), ...input, state, ...(relay ? { relay } : {}), createdAt: iso, updatedAt: iso }
  }
  return {
    async create(input: { owner: string; companyId: string; kind: string }): Promise<SendJob> {
      prune()
      const job = newJob(input, 'running')
      await save(job)
      return job
    },
    /** Trabajo para el otro servidor (requiere persistencia). */
    async createQueued(input: { owner: string; companyId: string; kind: string }, relay: RelayPayload): Promise<SendJob> {
      prune()
      const job = newJob(input, 'queued', relay)
      mem.set(job.id, job)
      if (!persist) throw new Error('Sin base de datos para pasar el envío al otro servidor.')
      await persist.save(job)
      return job
    },
    async claim(sessionKeys: string[], claimer: string): Promise<SendJob | null> {
      if (!persist?.claim || sessionKeys.length === 0) return null
      try {
        const job = await persist.claim(sessionKeys, claimer, new Date(now()).toISOString())
        if (job) mem.set(job.id, job)
        return job
      } catch { return null }
    },
    async finish(id: string, httpStatus: number, result: unknown): Promise<void> {
      let job = mem.get(id) ?? null
      if (!job && persist) { try { job = await persist.load(id) } catch { job = null } }
      if (!job || job.state === 'done' || job.state === 'error') return
      const done: SendJob = {
        ...job,
        state: httpStatus >= 200 && httpStatus < 300 ? 'done' : 'error',
        httpStatus,
        result,
        relay: undefined,
        updatedAt: new Date(now()).toISOString(),
      }
      await save(done)
    },
    /** Trabajo del dueño indicado (null si no existe o es de otra persona). */
    async get(id: string, owner: string): Promise<SendJob | null> {
      let job = mem.get(id) ?? null
      // Sin terminar aquí: puede haberlo terminado el otro servidor.
      if ((!job || job.state === 'queued' || job.state === 'running') && persist) {
        try { job = (await persist.load(id)) ?? job } catch { /* lo de memoria */ }
      }
      if (!job || job.owner !== owner) return null
      const age = now() - Date.parse(job.createdAt)
      if (job.state === 'queued' && age > QUEUE_TIMEOUT_MS) {
        return { ...job, state: 'error', httpStatus: 503, result: { message: 'El servidor de WhatsApp no tomó el envío. Intenta de nuevo.' } }
      }
      if (job.state === 'running' && age > LOST_AFTER_MS) {
        return { ...job, state: 'error', httpStatus: 504, result: { message: 'El envío no terminó (el servidor se reinició). Revisa el chat y reenvía lo que falte.' } }
      }
      return job
    },
  }
}

/**
 * Respuesta "falsa" para ejecutar un handler de Express sin cliente conectado:
 * guarda el código y el cuerpo, y avisa una sola vez cuando el handler responde.
 */
export function captureResponse(onDone: (status: number, body: unknown) => void) {
  let statusCode = 200
  let finished = false
  const headers: Record<string, unknown> = {}
  const finish = (body: unknown) => {
    if (finished) return
    finished = true
    onDone(statusCode, body)
  }
  const res = {
    locals: {} as Record<string, unknown>,
    get headersSent() { return finished },
    get statusCode() { return statusCode },
    set statusCode(v: number) { statusCode = v },
    status(code: number) { statusCode = code; return res },
    sendStatus(code: number) { statusCode = code; finish(null); return res },
    set(field: string | Record<string, unknown>, value?: unknown) {
      if (typeof field === 'string') headers[field.toLowerCase()] = value
      else for (const [k, v] of Object.entries(field)) headers[k.toLowerCase()] = v
      return res
    },
    setHeader(field: string, value: unknown) { headers[field.toLowerCase()] = value; return res },
    getHeader(field: string) { return headers[field.toLowerCase()] },
    json(body: unknown) { finish(body); return res },
    send(body?: unknown) {
      if (typeof body === 'string') { try { finish(JSON.parse(body)) } catch { finish({ message: body }) } } else finish(body ?? null)
      return res
    },
    end(body?: unknown) { finish(body ?? null); return res },
    on() { return res },
    once() { return res },
  }
  return res
}
