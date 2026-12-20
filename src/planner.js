/**
 * Turn a probe result plus the config into a download plan.
 *
 * A plan is a pure data description of the transfer: how many connections,
 * which byte ranges each owns, and why. Keeping it pure makes the planner
 * testable without touching the network.
 */
import { threadsForClass } from './config.js'

/** Split `size` bytes into at most `count` balanced ranges. */
export function splitRanges(size, count) {
  if (!Number.isFinite(size) || size <= 0 || count <= 0) return []
  const total = Math.floor(size)
  const workers = Math.min(count, total)
  const base = Math.floor(total / workers)
  const remainder = total % workers
  const ranges = []
  let start = 0
  for (let index = 0; index < workers; index += 1) {
    const length = base + (index < remainder ? 1 : 0)
    if (length <= 0) continue
    ranges.push({ index: ranges.length, start, end: start + length - 1, length })
    start += length
  }
  return ranges
}

/** Chunked ranges so a stalled connection never owns a huge span. */
export function splitIntoChunks(size, chunkBytes) {
  if (!Number.isFinite(size) || size <= 0 || chunkBytes <= 0) return []
  const chunks = []
  let start = 0
  while (start < size) {
    const end = Math.min(size - 1, start + chunkBytes - 1)
    chunks.push({ index: chunks.length, start, end, length: end - start + 1 })
    start = end + 1
  }
  return chunks
}

export function decideThreads({ probe, config }) {
  const networkClass = probe.networkClass
  const ceiling = threadsForClass(config, networkClass)
  const reasons = [...probe.reasons]
  let threads = ceiling

  if (!probe.ranges) {
    threads = 1
    reasons.push('the server does not accept byte ranges, so only one connection can run')
  } else if (probe.size !== undefined && probe.size < config.multithreadThresholdBytes) {
    threads = 1
    reasons.push(
      `the resource is only ${probe.size} bytes, below the ${config.multithreadThresholdBytes}-byte multithread threshold`,
    )
  } else if (probe.size !== undefined) {
    const maxUseful = Math.max(1, Math.ceil(probe.size / config.minChunkBytes))
    if (maxUseful < threads) {
      threads = maxUseful
      reasons.push(`the resource only has ${maxUseful} chunks of at least ${config.minChunkBytes} bytes`)
    }
  }

  return { threads: Math.max(1, threads), ceiling, networkClass, reasons }
}

/**
 * Build the plan the engine executes.
 *
 * `threads > 1` produces chunked ranges claimed by a shared cursor; `threads
 * === 1` produces a single whole-file range so the resume logic has one code
 * path.
 */
export function planDownload({ probe, config }) {
  const decision = decideThreads({ probe, config })
  const size = probe.size
  const multithread = decision.threads > 1 && probe.ranges && size !== undefined && size > 0

  let ranges
  let chunkBytes = config.chunkBytes
  let threads = 1
  if (multithread) {
    // The chunk must be small enough that every chosen connection owns a whole
    // slice: a resource smaller than one full chunk would otherwise hand out a
    // single range to several idle workers.
    chunkBytes = chooseChunkBytes(size, decision.threads, config)
    ranges = splitIntoChunks(size, chunkBytes)
    threads = Math.max(1, Math.min(decision.threads, ranges.length))
  } else if (size !== undefined && size > 0) {
    ranges = [{ index: 0, start: 0, end: size - 1, length: size }]
  } else {
    ranges = [{ index: 0, start: 0, end: undefined, length: undefined }]
  }

  return {
    url: probe.url,
    size,
    ranges,
    chunkBytes,
    multithread,
    threads,
    ceiling: decision.ceiling,
    networkClass: decision.networkClass,
    hint: probe.hint,
    reasons: decision.reasons,
    etag: probe.etag,
    lastModified: probe.lastModified,
    contentType: probe.contentType,
    filename: probe.filename,
    hostname: probe.hostname,
    route: probe.route,
    sample: probe.sample,
    ranged: probe.ranges,
  }
}

/**
 * Chunk size that gives each of `threads` connections a whole slice.
 *
 * Bounded below by `minChunkBytes` so a small resource cannot be shredded into
 * hundreds of tiny requests, and above by the configured `chunkBytes` so a
 * large one still avoids one enormous range per connection.
 */
export function chooseChunkBytes(size, threads, config) {
  if (!Number.isFinite(size) || size <= 0) return config.chunkBytes
  const wanted = Math.ceil(size / Math.max(1, threads))
  return Math.max(config.minChunkBytes, Math.min(config.chunkBytes, wanted))
}

/** A one-line human summary of the plan, used in tool output and logs. */
export function describePlan(plan, config) {
  const parts = [`class=${plan.networkClass}`]
  if (plan.hint !== undefined) parts.push(`hint=${plan.hint}`)
  parts.push(`ranges=${plan.ranged ? 'yes' : 'no'}`)
  parts.push(`size=${plan.size ?? 'unknown'}`)
  parts.push(`threads=${plan.threads}`)
  if (plan.threads !== plan.ceiling) parts.push(`ceiling=${plan.ceiling}`)
  parts.push(`chunk=${plan.multithread ? plan.chunkBytes : plan.size ?? 0}`)
  return parts.join(' ')
}
