/**
 * Configuration schema and validation.
 *
 * These defaults are the shipped policy: `cordis.patch.yml` inserts the row
 * with an empty `config`, so this object is what the plugin actually runs with.
 */

export const CLASSES = ['direct', 'proxied', 'severe']

export const DEFAULT_CONFIG = Object.freeze({
  threads: Object.freeze({ direct: 8, proxied: 32, severe: 64, max: 64 }),
  multithreadThresholdBytes: 2 * 1024 * 1024,
  chunkBytes: 8 * 1024 * 1024,
  // A 1 MiB floor silently capped a shaped 10 MB resource at 11 connections,
  // which defeats the escalation this plugin exists for. 128 KiB keeps each
  // request substantial while still letting a severe host reach 64.
  minChunkBytes: 128 * 1024,
  probeBytes: 512 * 1024,
  proxy: 'auto',
  insecureTls: false,
  connectTimeoutMs: 15000,
  idleTimeoutMs: 60000,
  maxRetries: 3,
  retryDelayMs: 800,
  maxConcurrentTasks: 3,
  adaptive: Object.freeze({ enabled: true, intervalMs: 2500, escalateRatio: 0.4, maxEscalations: 2 }),
  waitMs: 60000,
  keepPartialOnCancel: true,
  allowOutsideWorkspace: false,
  hostClassOverrides: Object.freeze({}),
})

const THREAD_KEYS = new Set(['direct', 'proxied', 'severe', 'max'])
const ADAPTIVE_KEYS = new Set(['enabled', 'intervalMs', 'escalateRatio', 'maxEscalations'])
const TOP_KEYS = new Set(Object.keys(DEFAULT_CONFIG))

export class ConfigError extends Error {
  constructor(message, key) {
    super(message)
    this.name = 'ConfigError'
    this.key = key
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function intIn(value, key, lo, hi, fallback) {
  if (value === undefined || value === null) return fallback
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number) || !Number.isInteger(number)) {
    throw new ConfigError(`config "${key}" must be an integer`, key)
  }
  if (number < lo || number > hi) {
    throw new ConfigError(`config "${key}" must be between ${lo} and ${hi}, got ${number}`, key)
  }
  return number
}

function boolIn(value, key, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw new ConfigError(`config "${key}" must be a boolean`, key)
  return value
}

function proxyIn(value, key, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') throw new ConfigError(`config "${key}" must be a string`, key)
  const text = value.trim()
  if (text === '') return fallback
  if (text === 'auto' || text === 'env' || text === 'direct') return text
  if (!/^https?:\/\//i.test(text)) {
    throw new ConfigError(`config "${key}" must be "auto", "direct", or an http(s):// proxy URL`, key)
  }
  return text
}

function hostOverridesIn(value, key, fallback) {
  if (value === undefined || value === null) return fallback
  if (!isPlainObject(value)) throw new ConfigError(`config "${key}" must be an object`, key)
  const out = {}
  for (const [host, cls] of Object.entries(value)) {
    const name = String(host).trim().toLowerCase()
    if (name === '') throw new ConfigError(`config "${key}" has an empty host name`, key)
    if (!CLASSES.includes(cls)) {
      throw new ConfigError(`config "${key}.${name}" must be one of ${CLASSES.join(', ')}`, key)
    }
    out[name] = cls
  }
  return out
}

/**
 * Normalise a user config object into a complete, frozen config.
 *
 * Unknown keys are errors that name the key, so a typo never silently
 * changes download behaviour.
 */
export function resolveConfig(raw) {
  if (raw === undefined || raw === null) raw = {}
  if (!isPlainObject(raw)) throw new ConfigError('config must be an object', '')
  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.has(key)) throw new ConfigError(`unknown config key "${key}"`, key)
  }

  const threadsRaw = raw.threads ?? {}
  if (!isPlainObject(threadsRaw)) throw new ConfigError('config "threads" must be an object', 'threads')
  for (const key of Object.keys(threadsRaw)) {
    if (!THREAD_KEYS.has(key)) throw new ConfigError(`unknown config key "threads.${key}"`, 'threads')
  }
  const max = intIn(threadsRaw.max, 'threads.max', 1, 128, DEFAULT_CONFIG.threads.max)
  const threads = {
    direct: Math.min(intIn(threadsRaw.direct, 'threads.direct', 1, 128, DEFAULT_CONFIG.threads.direct), max),
    proxied: Math.min(intIn(threadsRaw.proxied, 'threads.proxied', 1, 128, DEFAULT_CONFIG.threads.proxied), max),
    severe: Math.min(intIn(threadsRaw.severe, 'threads.severe', 1, 128, DEFAULT_CONFIG.threads.severe), max),
    max,
  }

  const adaptiveRaw = raw.adaptive ?? {}
  if (!isPlainObject(adaptiveRaw)) throw new ConfigError('config "adaptive" must be an object', 'adaptive')
  for (const key of Object.keys(adaptiveRaw)) {
    if (!ADAPTIVE_KEYS.has(key)) throw new ConfigError(`unknown config key "adaptive.${key}"`, 'adaptive')
  }
  const adaptive = {
    enabled: boolIn(adaptiveRaw.enabled, 'adaptive.enabled', DEFAULT_CONFIG.adaptive.enabled),
    intervalMs: intIn(adaptiveRaw.intervalMs, 'adaptive.intervalMs', 250, 60000, DEFAULT_CONFIG.adaptive.intervalMs),
    escalateRatio: (() => {
      const value = adaptiveRaw.escalateRatio
      if (value === undefined || value === null) return DEFAULT_CONFIG.adaptive.escalateRatio
      const number = Number(value)
      if (!Number.isFinite(number) || number <= 0 || number >= 1) {
        throw new ConfigError('config "adaptive.escalateRatio" must be between 0 and 1 exclusive', 'adaptive')
      }
      return number
    })(),
    maxEscalations: intIn(adaptiveRaw.maxEscalations, 'adaptive.maxEscalations', 0, 8, DEFAULT_CONFIG.adaptive.maxEscalations),
  }

  const minChunkBytes = intIn(raw.minChunkBytes, 'minChunkBytes', 64 * 1024, 64 * 1024 * 1024, DEFAULT_CONFIG.minChunkBytes)
  const chunkBytes = Math.max(
    minChunkBytes,
    intIn(raw.chunkBytes, 'chunkBytes', 64 * 1024, 256 * 1024 * 1024, DEFAULT_CONFIG.chunkBytes),
  )

  const config = {
    threads,
    multithreadThresholdBytes: intIn(
      raw.multithreadThresholdBytes,
      'multithreadThresholdBytes',
      0,
      8 * 1024 * 1024 * 1024,
      DEFAULT_CONFIG.multithreadThresholdBytes,
    ),
    chunkBytes,
    minChunkBytes,
    probeBytes: intIn(raw.probeBytes, 'probeBytes', 64 * 1024, 16 * 1024 * 1024, DEFAULT_CONFIG.probeBytes),
    proxy: proxyIn(raw.proxy, 'proxy', DEFAULT_CONFIG.proxy),
    insecureTls: boolIn(raw.insecureTls, 'insecureTls', DEFAULT_CONFIG.insecureTls),
    connectTimeoutMs: intIn(raw.connectTimeoutMs, 'connectTimeoutMs', 1000, 300000, DEFAULT_CONFIG.connectTimeoutMs),
    idleTimeoutMs: intIn(raw.idleTimeoutMs, 'idleTimeoutMs', 0, 3600000, DEFAULT_CONFIG.idleTimeoutMs),
    maxRetries: intIn(raw.maxRetries, 'maxRetries', 0, 20, DEFAULT_CONFIG.maxRetries),
    retryDelayMs: intIn(raw.retryDelayMs, 'retryDelayMs', 0, 60000, DEFAULT_CONFIG.retryDelayMs),
    maxConcurrentTasks: intIn(raw.maxConcurrentTasks, 'maxConcurrentTasks', 1, 16, DEFAULT_CONFIG.maxConcurrentTasks),
    adaptive,
    waitMs: intIn(raw.waitMs, 'waitMs', 0, 3600000, DEFAULT_CONFIG.waitMs),
    keepPartialOnCancel: boolIn(raw.keepPartialOnCancel, 'keepPartialOnCancel', DEFAULT_CONFIG.keepPartialOnCancel),
    allowOutsideWorkspace: boolIn(raw.allowOutsideWorkspace, 'allowOutsideWorkspace', DEFAULT_CONFIG.allowOutsideWorkspace),
    hostClassOverrides: hostOverridesIn(raw.hostClassOverrides, 'hostClassOverrides', { ...DEFAULT_CONFIG.hostClassOverrides }),
  }
  return Object.freeze(config)
}

/** Thread count this config assigns to a network class. */
export function threadsForClass(config, networkClass) {
  if (networkClass === 'severe') return config.threads.severe
  if (networkClass === 'proxied') return config.threads.proxied
  return config.threads.direct
}
