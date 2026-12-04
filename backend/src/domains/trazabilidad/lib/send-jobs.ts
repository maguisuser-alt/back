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
 */
import { randomBytes } from 'node:crypto'

export type JobState = 'running' | 'done' | 'error'

export interface SendJob {
  id: string
  owner: string
  companyId: string
  kind: string
  state: JobState
  httpStatus?: number
  result?: unknown
  createdAt: string
  updatedAt: string
}

/** Persistencia opcional (Mongo). Si falla, el trabajo sigue en memoria. */
export interface JobPersistence {
  save(job: SendJob): Promise<void>
  load(id: string): Promise<SendJob | null>
}

const MEMORY_TTL_MS = 2 * 60 * 60 * 1000
/** Un trabajo que sigue "running" pasado este tiempo se da por perdido (p. ej. reinicio del servidor). */
export const LOST_AFTER_MS = 30 * 60 * 1000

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
  return {
    async create(input: { owner: string; companyId: string; kind: string }): Promise<SendJob> {
      prune()
      const iso = new Date(now()).toISOString()
      const job: SendJob = { id: randomBytes(12).toString('hex'), ...input, state: 'running', createdAt: iso, updatedAt: iso }
      await save(job)
      return job
    },
    async finish(id: string, httpStatus: number, result: unknown): Promise<void> {
      const job = mem.get(id)
      if (!job || job.state !== 'running') return
      const done: SendJob = {
        ...job,
        state: httpStatus >= 200 && httpStatus < 300 ? 'done' : 'error',
        httpStatus,
        result,
        updatedAt: new Date(now()).toISOString(),
      }
      await save(done)
    },
    /** Trabajo del dueño indicado (null si no existe o es de otra persona). */
    async get(id: string, owner: string): Promise<SendJob | null> {
      let job = mem.get(id) ?? null
      if (!job && persist) { try { job = await persist.load(id) } catch { job = null } }
      if (!job || job.owner !== owner) return null
      if (job.state === 'running' && now() - Date.parse(job.createdAt) > LOST_AFTER_MS) {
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
