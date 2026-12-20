/**
 * Minimal dependency-free OTLP/HTTP JSON trace exporter.
 *
 * Each software-team action becomes one INTERNAL span POSTed to
 * `<endpoint>/v1/traces` with a shared per-Service trace id. Export is
 * best-effort: network failures/timeouts are counted and never affect tool
 * results, evidence, or merge decisions.
 */

import { randomBytes } from 'node:crypto'

const SPAN_KIND_INTERNAL = 1
const STATUS_OK = 1
const STATUS_ERROR = 2

/** @param {number} bytes */
function randomHex(bytes) {
  return randomBytes(bytes).toString('hex')
}

/** @param {unknown} value */
function anyValue(value) {
  if (typeof value === 'string') return { stringValue: value }
  if (typeof value === 'boolean') return { boolValue: value }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value }
  }
  if (value === null || value === undefined) return { stringValue: '' }
  try {
    return { stringValue: JSON.stringify(value).slice(0, 4_000) }
  } catch {
    return { stringValue: String(value).slice(0, 4_000) }
  }
}

/** @param {string} key @param {unknown} value */
function attribute(key, value) {
  return { key, value: anyValue(value) }
}

/**
 * @param {string} endpoint
 * @returns {string}
 */
export function otlpTraceUrl(endpoint) {
  const trimmed = endpoint.trim().replace(/\/+$/, '')
  return trimmed.endsWith('/v1/traces') ? trimmed : `${trimmed}/v1/traces`
}

/**
 * @param {object} options
 * @param {string} [options.endpoint]
 * @param {string} [options.serviceName]
 * @param {number} [options.timeoutMs]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {{ warn?: Function }} [options.logger]
 */
export function createOtelEmitter(options = {}) {
  const endpoint = typeof options.endpoint === 'string' ? options.endpoint.trim() : ''
  const enabled = endpoint.length > 0
  const serviceName = typeof options.serviceName === 'string' && options.serviceName.trim().length > 0
    ? options.serviceName.trim()
    : 'dsh-agent-team-for-software'
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1, options.timeoutMs) : 2_000
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch
  const traceId = randomHex(16)
  const stats = { emitted: 0, sent: 0, failed: 0, lastError: undefined }
  /** @type {Set<Promise<void>>} */
  const pending = new Set()
  const url = enabled ? otlpTraceUrl(endpoint) : ''

  /**
   * @param {string} name
   * @param {Record<string, unknown>} [attributes]
   * @param {{ startTimeMs?: number, endTimeMs?: number, error?: boolean }} [timing]
   */
  function emit(name, attributes = {}, timing = {}) {
    if (!enabled || typeof fetchImpl !== 'function') return
    const endTimeMs = Number.isFinite(timing.endTimeMs) ? timing.endTimeMs : Date.now()
    const startTimeMs = Number.isFinite(timing.startTimeMs) ? timing.startTimeMs : endTimeMs
    const span = {
      traceId,
      spanId: randomHex(8),
      name: String(name),
      kind: SPAN_KIND_INTERNAL,
      startTimeUnixNano: String(Math.round(startTimeMs * 1_000_000)),
      endTimeUnixNano: String(Math.round(Math.max(startTimeMs, endTimeMs) * 1_000_000)),
      attributes: [
        attribute('service.name', serviceName),
        ...Object.entries(attributes)
          .filter(([, value]) => value !== undefined)
          .map(([key, value]) => attribute(key, value)),
      ],
      status: { code: timing.error === true ? STATUS_ERROR : STATUS_OK },
    }
    const body = {
      resourceSpans: [{
        resource: { attributes: [attribute('service.name', serviceName)] },
        scopeSpans: [{
          scope: { name: 'dsh-agent-team-for-software', version: '1.1.0' },
          spans: [span],
        }],
      }],
    }
    stats.emitted += 1
    let operation
    try {
      operation = fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      stats.failed += 1
      stats.lastError = error instanceof Error ? error.message : String(error)
      return
    }
    const task = Promise.resolve(operation)
      .then(async response => {
        if (!response?.ok) {
          stats.failed += 1
          stats.lastError = `OTLP endpoint returned HTTP ${response?.status ?? 'unknown'}`
          return
        }
        stats.sent += 1
      })
      .catch(error => {
        stats.failed += 1
        stats.lastError = error instanceof Error ? error.message : String(error)
      })
      .finally(() => {
        pending.delete(task)
      })
    pending.add(task)
  }

  async function flush() {
    await Promise.allSettled([...pending])
  }

  return {
    enabled,
    url,
    traceId,
    stats,
    emit,
    flush,
  }
}

export default createOtelEmitter
