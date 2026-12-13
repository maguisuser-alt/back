/**
 * Marca por empresa (ADR 0009): validación del color y del logo, vista pública y ETag.
 *
 * El servidor guarda el color tal cual lo eligió el admin (en mayúsculas): la paleta y el contraste los
 * calcula el cliente. El logo solo puede ser PNG o JPG, se verifica por bytes mágicos (nunca por lo que
 * declare el cliente) y se entrega como `data:` URL dentro del JSON: jamás como ruta servida ni como SVG.
 */
import type { Company, CompanyBranding, CompanyLogoDoc } from '../types.js'

export const LOGO_MAX_BYTES = 96 * 1024
export const LOGO_MAX_SIDE = 1024

export type BrandingView = {
  companyId: string
  primaryColor: string | null
  version: number
  logo: { dataUrl: string; version: number; width: number; height: number } | null
  updatedAt: string | null
}

/** Marca resumida que viaja en GET /auth/session (sin el logo, que pesa). */
export type SessionBranding = { primaryColor: string | null; version: number; logoVersion: number }

export function sessionBranding(branding: CompanyBranding | null | undefined): SessionBranding {
  return {
    primaryColor: branding?.primaryColor ?? null,
    version: branding?.version ?? 0,
    logoVersion: branding?.logoVersion ?? 0,
  }
}

export function buildBrandingView(company: Pick<Company, 'id' | 'branding'>, logo: CompanyLogoDoc | null): BrandingView {
  const b = company.branding ?? null
  // El logo solo se muestra si su versión coincide con la de la empresa (evita servir uno huérfano).
  const showLogo = logo && b?.logoVersion && logo.version === b.logoVersion
  return {
    companyId: company.id,
    primaryColor: b?.primaryColor ?? null,
    version: b?.version ?? 0,
    logo: showLogo
      ? { dataUrl: `data:${logo.mime};base64,${logo.data}`, version: logo.version, width: logo.width, height: logo.height }
      : null,
    updatedAt: b?.updatedAt ?? null,
  }
}

export function brandingEtag(view: Pick<BrandingView, 'version' | 'logo'>): string {
  return `"b${view.version}-l${view.logo?.version ?? 0}"`
}

/** `If-None-Match` puede traer varios valores y el prefijo débil W/. */
export function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false
  return header.split(',').map((v) => v.trim().replace(/^W\//, '')).some((v) => v === etag || v === '*')
}

// ── Color ───────────────────────────────────────────────────────────────────
export type ColorResult = { ok: true; value: string | null } | { ok: false; code: 'INVALID_COLOR'; message: string }

/** `null` = restablecer a la marca Klock. Acepta `#RRGGBB` (cualquier caja) y lo guarda en mayúsculas. */
export function validatePrimaryColor(input: unknown): ColorResult {
  if (input === null) return { ok: true, value: null }
  if (typeof input === 'string' && /^#[0-9a-fA-F]{6}$/.test(input.trim())) {
    return { ok: true, value: input.trim().toUpperCase() }
  }
  return { ok: false, code: 'INVALID_COLOR', message: 'Elige un color en formato #RRGGBB.' }
}

// ── Logo ────────────────────────────────────────────────────────────────────
export type LogoError =
  | { ok: false; status: 413; code: 'IMAGE_TOO_LARGE'; message: string }
  | { ok: false; status: 415; code: 'UNSUPPORTED_IMAGE'; message: string }
  | { ok: false; status: 400; code: 'INVALID_IMAGE'; message: string }
export type ParsedLogo = { ok: true; mime: 'image/png' | 'image/jpeg'; data: string; width: number; height: number; bytes: number }

const TOO_LARGE: LogoError = { ok: false, status: 413, code: 'IMAGE_TOO_LARGE', message: 'El logo debe pesar menos de 96 KB. Lo reducimos automáticamente; prueba con otra imagen.' }
const UNSUPPORTED: LogoError = { ok: false, status: 415, code: 'UNSUPPORTED_IMAGE', message: 'Solo se aceptan logos PNG o JPG.' }
const INVALID: LogoError = { ok: false, status: 400, code: 'INVALID_IMAGE', message: 'No pudimos leer la imagen.' }

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const startsWith = (buf: Buffer, magic: number[]) => buf.length >= magic.length && magic.every((b, i) => buf[i] === b)

/**
 * PNG: recorre los chunks hasta IEND y exige que no sobren bytes (rechaza polyglots con datos añadidos).
 * Devuelve las dimensiones del IHDR o null si la estructura no es válida.
 */
function readPng(buf: Buffer): { width: number; height: number } | null {
  let pos = 8
  let width = 0
  let height = 0
  let first = true
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('latin1', pos + 4, pos + 8)
    const end = pos + 12 + len
    if (end > buf.length) return null
    if (first) {
      if (type !== 'IHDR' || len !== 13) return null
      width = buf.readUInt32BE(pos + 8)
      height = buf.readUInt32BE(pos + 12)
      first = false
    }
    if (type === 'IEND') return end === buf.length ? { width, height } : null
    pos = end
  }
  return null
}

/** JPEG: busca el marcador SOFn (dimensiones) y exige que termine en EOI (FF D9). */
function readJpeg(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) return null
  let pos = 2
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) return null
    let marker = buf[pos + 1]
    while (marker === 0xff && pos + 2 < buf.length) { pos++; marker = buf[pos + 1] } // relleno
    pos += 2
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue // sin longitud
    if (marker === 0xd9) return null // EOI antes de hallar SOF
    if (pos + 2 > buf.length) return null
    const len = buf.readUInt16BE(pos)
    if (len < 2 || pos + len > buf.length) return null
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      if (len < 8) return null
      return { height: buf.readUInt16BE(pos + 3), width: buf.readUInt16BE(pos + 5) }
    }
    pos += len
  }
  return null
}

/**
 * Valida un `data:image/(png|jpeg);base64,…`. SVG y GIF (declarados o reales) → 415; tamaño > 96 KB → 413;
 * bytes que no cuadran con el tipo declarado, estructura rota o lado > 1024 → 400.
 */
export function parseLogoDataUrl(dataUrl: unknown): ParsedLogo | LogoError {
  if (typeof dataUrl !== 'string') return INVALID
  const m = /^data:([a-zA-Z0-9.+/-]+);base64,([A-Za-z0-9+/]*={0,2})$/.exec(dataUrl.trim())
  if (!m) return INVALID
  const declared = m[1].toLowerCase()
  if (declared !== 'image/png' && declared !== 'image/jpeg') return UNSUPPORTED
  const b64 = m[2]
  // Tamaño antes de decodificar: no se reserva memoria para cargas enormes.
  if (Math.floor((b64.length * 3) / 4) > LOGO_MAX_BYTES + 3) return TOO_LARGE
  const buf = Buffer.from(b64, 'base64')
  if (buf.length === 0) return INVALID
  if (buf.length > LOGO_MAX_BYTES) return TOO_LARGE

  const isPng = startsWith(buf, PNG_MAGIC)
  const isJpeg = startsWith(buf, [0xff, 0xd8, 0xff])
  if (!isPng && !isJpeg) {
    // GIF o SVG disfrazados: tipo no soportado; el resto, imagen ilegible.
    const head = buf.toString('latin1', 0, 256).trimStart().toLowerCase()
    if (head.startsWith('gif8') || head.startsWith('<svg') || head.startsWith('<?xml') || head.startsWith('<!doctype')) return UNSUPPORTED
    return INVALID
  }
  const mime = isPng ? 'image/png' : 'image/jpeg'
  if (mime !== declared) return INVALID
  const dims = isPng ? readPng(buf) : readJpeg(buf)
  if (!dims || dims.width < 1 || dims.height < 1 || dims.width > LOGO_MAX_SIDE || dims.height > LOGO_MAX_SIDE) return INVALID
  return { ok: true, mime, data: buf.toString('base64'), width: dims.width, height: dims.height, bytes: buf.length }
}
