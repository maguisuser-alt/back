/**
 * Recorrido de un producto: los registros (operaciones) por los que pasó, en
 * orden, con su tipo, lugar o vehículo, responsable y estado. Solo cuentan los
 * registros que existen hoy: si se borra un registro, deja de aparecer, y los
 * movimientos de ubicación que venían de él también.
 */
import type { LineaBlancaProduct, LocationRef, OperationLog } from '../types.js'

export type JourneyStep = {
  trackingCode: string
  operationType: OperationLog['operationType']
  operationStatus: OperationLog['status']
  productStatus: LineaBlancaProduct['status']
  operatorName: string
  vehiclePlate?: string
  from: LocationRef | null
  to: LocationRef | null
  /** Nombre del lugar del registro (si no hay traspaso). */
  locationName?: string
  isTransfer: boolean
  /** Movimiento de ubicación inferido (no declarado en el registro). */
  inferred: boolean
  photos: number
  at: string
  completedAt?: string
}

type Movement = { trackingCode: string; from?: LocationRef | null; to: LocationRef; inferred?: boolean; at: string }

/** ¿Este producto del registro es el buscado? (código, código de orden o "CÓDIGO · DESCRIPCIÓN"). */
export function isSameProduct(p: Pick<LineaBlancaProduct, 'productCode' | 'orderCode'>, code: string): boolean {
  const c = code.trim().toLowerCase()
  if (!c) return false
  const pc = String(p.productCode ?? '').trim().toLowerCase()
  return pc === c || String(p.orderCode ?? '').trim().toLowerCase() === c || pc.split(' · ')[0] === c
}

export function buildJourney(operations: OperationLog[], movements: Movement[], code: string): JourneyStep[] {
  const moveByOp = new Map<string, Movement>()
  for (const m of movements) moveByOp.set(m.trackingCode, m)
  const steps: JourneyStep[] = []
  for (const op of operations) {
    const product = (op.lineaBlanca ?? []).find((p) => isSameProduct(p, code))
    if (!product) continue
    const move = moveByOp.get(op.trackingCode)
    steps.push({
      trackingCode: op.trackingCode,
      operationType: op.operationType,
      operationStatus: op.status,
      productStatus: product.status,
      operatorName: op.operatorName,
      ...(op.vehiclePlate ? { vehiclePlate: op.vehiclePlate } : {}),
      from: move?.from ?? op.origin ?? null,
      to: move?.to ?? op.destination ?? null,
      ...(op.locationName ? { locationName: op.locationName } : {}),
      isTransfer: op.isTransfer === true,
      inferred: Boolean(move?.inferred),
      photos: (product.photos ?? []).filter((ph) => ph && (ph as { fileId?: string }).fileId !== 'note').length,
      // Cuándo pasó por este registro: cuando se agregó el producto (o el registro, si no lo dice).
      at: product.createdAt || op.createdAt,
      ...(op.completedAt ? { completedAt: op.completedAt } : {}),
    })
  }
  return steps.sort((a, b) => a.at.localeCompare(b.at))
}
