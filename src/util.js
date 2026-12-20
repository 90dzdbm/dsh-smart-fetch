/**
 * Small shared helpers: numeric clamping, human formatting, and the header
 * parsers used by the probe and the transfer engine.
 */

export function clamp(value, lo, hi) {
  const n = Number(value)
  if (!Number.isFinite(n)) return lo
  return Math.min(hi, Math.max(lo, n))
}

export function isPositiveInt(value) {
  const n = Number(value)
  return Number.isInteger(n) && n > 0
}

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB']

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'n/a'
  const sign = bytes < 0 ? '-' : ''
  let value = Math.abs(bytes)
  let unit = 0
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2
  return sign + value.toFixed(digits) + ' ' + UNITS[unit]
}

export function formatRate(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '0 B/s'
  return formatBytes(bytesPerSecond) + '/s'
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'n/a'
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return totalSeconds + 's'
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return minutes + 'm' + String(seconds).padStart(2, '0') + 's'
  const hours = Math.floor(minutes / 60)
  return hours + 'h' + String(minutes % 60).padStart(2, '0') + 'm'
}

/** Parses `Content-Range: bytes 0-0/12345` (total may be `*`). */
export function parseContentRange(value) {
  if (!value) return null
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value).trim())
  if (!match) return null
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === '*' ? null : Number(match[3]),
  }
}

/** Parses `Content-Disposition`, preferring the RFC 5987 `filename*` form. */
export function parseContentDispositionFilename(value) {
  if (!value) return null
  const extended = /filename\*\s*=\s*([^;]+)/i.exec(value)
  if (extended) {
    const raw = extended[1].trim().replace(/^"|"$/g, '')
    const split = raw.split("''")
    const encoded = split.length === 2 ? split[1] : raw
    try {
      const decoded = decodeURIComponent(encoded)
      if (decoded) return decoded
    } catch {
      /* fall through to the plain form */
    }
  }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(value)
  if (plain) {
    const raw = (plain[2] ?? plain[1] ?? '').trim()
    try {
      return decodeURIComponent(raw) || null
    } catch {
      return raw || null
    }
  }
  return null
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

/** Makes an untrusted name safe to join onto a directory. */
export function sanitizeFilename(name) {
  let value = String(name ?? '')
    .replace(/[\\/]+/g, '_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
  value = value.replace(/^\.+/, '').replace(/[. ]+$/, '')
  if (!value) return 'download'
  if (WINDOWS_RESERVED.test(value)) value = '_' + value
  if (value.length > 180) {
    const dot = value.lastIndexOf('.')
    const ext = dot > 0 && value.length - dot <= 12 ? value.slice(dot) : ''
    value = value.slice(0, 180 - ext.length) + ext
  }
  return value
}

let sequence = 0

export function nextTaskId() {
  sequence += 1
  return 'sd' + Date.now().toString(36) + '-' + sequence.toString(36)
}

/** A windowed throughput meter: push byte counts, read a rate. */
export class SpeedMeter {
  constructor(windowMs = 2000, capacity = 64) {
    this.windowMs = windowMs
    this.capacity = capacity
    this.total = 0
    this.samples = []
    this.peak = 0
  }

  add(bytes) {
    if (bytes > 0) this.total += bytes
  }

  /** Bytes per second across the trailing window. */
  rate(now = Date.now()) {
    this.samples.push({ at: now, total: this.total })
    while (this.samples.length > 2 && now - this.samples[0].at > this.windowMs) {
      this.samples.shift()
    }
    if (this.samples.length > this.capacity) this.samples.splice(0, this.samples.length - this.capacity)
    const first = this.samples[0]
    const elapsed = now - first.at
    if (elapsed <= 0) return 0
    const rate = ((this.total - first.total) / elapsed) * 1000
    if (rate > this.peak) this.peak = rate
    return rate
  }
}
