/** Small dependency-free helpers shared by the dsh-pr-tower Host plugin. */

import { randomUUID } from 'node:crypto'

export class TowerError extends Error {
  /**
   * @param {string} message - Human-readable failure.
   * @param {string} [code] - Stable machine-readable code.
   */
  constructor(message, code = 'PRTOWER_ERROR') {
    super(message)
    this.name = 'TowerError'
    this.code = code
  }
}

/** @param {unknown} error */
export function errorMessage(error) {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}

/** @param {unknown} error */
export function errorCode(error) {
  if (error && typeof error === 'object' && typeof error.code === 'string') return error.code
  return 'PRTOWER_ERROR'
}

export function nowIso(now = Date.now()) {
  return new Date(now).toISOString()
}

/** @param {string} prefix */
export function newId(prefix) {
  return `${prefix}-${randomUUID()}`
}

/** @param {string} text @param {number} max */
export function truncate(text, max = 2000) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

/** @param {unknown} value */
export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Return a plain JSON clone; the plugin state only stores JSON values.
 * @param {unknown} value
 */
export function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/** @param {string} value */
export function normalizeRepo(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(text)
  if (!match) throw new TowerError(`仓库必须是 owner/name 形式，收到 "${text}"`, 'PRTOWER_INVALID_REPO')
  return `${match[1]}/${match[2]}`
}

/** @param {string} value */
export function repoSlug(value) {
  return normalizeRepo(value).replace('/', '--').replace(/[^A-Za-z0-9_.-]/g, '_')
}

/**
 * Parse the repository and number out of a canonical GitHub pull request URL.
 * @param {unknown} value
 * @returns {{ repo: string, number: number } | null}
 */
export function parsePullRequestUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  let url
  try {
    url = new URL(value.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/.exec(url.pathname)
  if (!match) return null
  const number = Number(match[3])
  if (!Number.isSafeInteger(number) || number <= 0) return null
  return { repo: `${match[1]}/${match[2]}`, number }
}

/** @param {number} ms */
export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** @param {unknown} value @param {number} max */
export function safeMessage(value, max = 800) {
  return truncate(errorMessage(value), max)
}
