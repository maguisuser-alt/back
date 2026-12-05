/**
 * Límites de tamaño del cuerpo JSON por tipo de ruta.
 *
 * Antes había un único `express.json({ limit: '60mb' })` global: cualquier ruta
 * (incluido el login) aceptaba 60 MB. Ahora cada dominio monta su parser:
 *  - UPLOAD (60 MB): rutas que reciben fotos/documentos en base64.
 *  - DEFAULT (10 MB): el resto de rutas de datos (límite histórico de turnos).
 *  - AUTH (100 KB): logins y canje de sesión.
 *
 * body-parser no vuelve a leer un cuerpo ya leído, así que el primer parser
 * que se monte para una ruta es el que manda.
 */
import express from 'express'

export const jsonUpload = express.json({ limit: '60mb' })
export const jsonDefault = express.json({ limit: '10mb' })
export const jsonAuth = express.json({ limit: '100kb' })
