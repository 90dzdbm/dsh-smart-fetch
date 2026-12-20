/**
 * The transfer engine: a bounded worker pool over byte ranges.
 *
 * One engine instance owns one download. It claims chunks from a shared
 * cursor, writes each chunk at its file offset, retries the unwritten tail of a
 * failed chunk, and can escalate its worker count when the measured throughput
 * says the link is being shaped per connection rather than filled.
 */
import { openWithRedirects } from './net.js'
import { SpeedMeter, formatBytes } from './util.js'

export class RangeUnsupportedError extends Error {
  constructor(message) {
    super(message)
    this.name = 'RangeUnsupportedError'
    this.code = 'RANGE_UNSUPPORTED'
  }
}

export class CancelledError extends Error {
  constructor(message = 'download cancelled') {
    super(message)
    this.name = 'CancelledError'
    this.code = 'CANCELLED'
  }
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = () => {
      cleanup()
      reject(new CancelledError())
    }
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    if (signal?.aborted) {
      cleanup()
      reject(new CancelledError())
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function headerValue(headers, name) {
  const value = headers?.[name]
  if (Array.isArray(value)) return value[0] ?? ''
  return typeof value === 'string' ? value : ''
}

/**
 * Write `chunk` to `position`, tolerating short writes.
 *
 * `FileHandle.write` may write fewer bytes than asked on some platforms, so the
 * loop advances the offset until the buffer is drained.
 */
async function writeAll(handle, buffer, position) {
  let offset = 0
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, position + offset)
    if (bytesWritten <= 0) throw new Error('failed to write downloaded bytes')
    offset += bytesWritten
  }
}

/** Validate a ranged response against what the chunk asked for. */
function checkRange(response, expectedStart) {
  if (response.statusCode === 200) {
    throw new RangeUnsupportedError('server returned the whole file instead of the requested range')
  }
  if (response.statusCode !== 206) {
    throw new Error(`range request failed: HTTP ${response.statusCode} ${response.statusMessage}`.trim())
  }
  const contentRange = headerValue(response.headers, 'content-range')
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange.trim())
  if (match === null) throw new Error(`range response had no usable Content-Range: "${contentRange}"`)
  const start = Number(match[1])
  if (start !== expectedStart) {
    throw new Error(`server returned bytes from ${start} but ${expectedStart} was requested`)
  }
  return { start, end: Number(match[2]), total: match[3] === '*' ? undefined : Number(match[3]) }
}

/**
 * Run one ranged chunk, resuming from `chunk.written` on each attempt.
 *
 * Returns the number of bytes added by this call; the caller updates totals so
 * a retry never double-counts.
 */
async function fetchChunk({
  chunk,
  engine,
  signal,
  onBytes,
}) {
  let added = 0
  for (let attempt = 0; ; attempt += 1) {
    if (signal.aborted) throw new CancelledError()
    const start = chunk.start + chunk.written
    if (start > chunk.end) return added
    let response
    try {
      response = await openWithRedirects({
        url: engine.plan.url,
        method: 'GET',
        headers: {
          'user-agent': engine.userAgent,
          accept: '*/*',
          range: `bytes=${start}-${chunk.end}`,
          'accept-encoding': 'identity',
          ...engine.headers,
          ...engine.validators,
        },
        proxySetting: engine.config.proxy,
        env: engine.env,
        signal,
        connectTimeoutMs: engine.config.connectTimeoutMs,
        idleTimeoutMs: engine.config.idleTimeoutMs,
        insecureTls: engine.config.insecureTls,
      })
      const range = checkRange(response, start)
      if (range.total !== undefined && engine.plan.size !== undefined && range.total !== engine.plan.size) {
        response.close()
        throw new Error(`resource size changed from ${engine.plan.size} to ${range.total}`)
      }
      let position = start
      for await (const raw of response.stream) {
        if (signal.aborted) throw new CancelledError()
        const remaining = chunk.end - position + 1
        if (remaining <= 0) break
        const buffer = raw.length > remaining ? raw.subarray(0, remaining) : raw
        await writeAll(engine.handle, buffer, position)
        position += buffer.length
        chunk.written += buffer.length
        added += buffer.length
        onBytes(buffer.length)
        if (chunk.written >= chunk.length) break
      }
      response.close()
      if (chunk.written >= chunk.length) return added
      if (attempt >= engine.config.maxRetries) {
        throw new Error(
          `chunk ${chunk.index} stalled after ${chunk.written}/${chunk.length} bytes`,
        )
      }
      await sleep(engine.config.retryDelayMs * (attempt + 1), signal)
    } catch (error) {
      response?.close()
      if (error instanceof CancelledError || signal.aborted) throw new CancelledError()
      if (error instanceof RangeUnsupportedError) throw error
      if (attempt >= engine.config.maxRetries) {
        throw new Error(
          `chunk ${chunk.index} failed after ${attempt + 1} attempts: ${error?.message ?? error}`,
        )
      }
      await sleep(engine.config.retryDelayMs * (attempt + 1), signal)
    }
  }
}

/**
 * Stream a whole response sequentially, for servers without range support.
 *
 * Progress is still reported so a caller can show a rate; resume is not
 * possible in this mode and the caller is told so.
 */
async function fetchSequential({ engine, signal, onBytes }) {
  const response = await openWithRedirects({
    url: engine.plan.url,
    method: 'GET',
    headers: {
      'user-agent': engine.userAgent,
      accept: '*/*',
      'accept-encoding': 'identity',
      ...engine.headers,
    },
    proxySetting: engine.config.proxy,
    env: engine.env,
    signal,
    connectTimeoutMs: engine.config.connectTimeoutMs,
    idleTimeoutMs: engine.config.idleTimeoutMs,
    insecureTls: engine.config.insecureTls,
  })
  if (response.statusCode !== 200 && response.statusCode !== 206) {
    response.close()
    throw new Error(`download failed: HTTP ${response.statusCode} ${response.statusMessage}`.trim())
  }
  let position = 0
  try {
    for await (const chunk of response.stream) {
      if (signal.aborted) throw new CancelledError()
      await writeAll(engine.handle, chunk, position)
      position += chunk.length
      onBytes(chunk.length)
    }
  } finally {
    response.close()
  }
  return position
}

/**
 * Execute a plan.
 *
 * `onProgress` receives a snapshot at most a few times per second; `onState`
 * is called whenever a chunk completes so the caller can persist resume state.
 */
export async function runDownload({
  plan,
  config,
  handle,
  signal,
  env = process.env,
  completed = new Set(),
  headers = {},
  onProgress,
  onChunkDone,
  onEscalate,
  userAgent = 'dsh-smart-download/0.1',
}) {
  const engine = {
    plan,
    config,
    handle,
    env,
    userAgent,
    // Caller headers (authorization, cookies, a referer) must reach every
    // chunk request, not only the probe that discovered the resource.
    headers,
    validators: {},
  }
  if (plan.etag !== undefined) engine.validators['if-range'] = plan.etag
  else if (plan.lastModified !== undefined) engine.validators['if-range'] = plan.lastModified

  const ranges = plan.ranges
  const totalBytes = plan.size
  const chunks = ranges.map((range) => ({
    index: range.index,
    start: range.start,
    end: range.end,
    length: range.length,
    written: completed.has(range.index) ? range.length : 0,
    done: completed.has(range.index),
  }))
  let cursor = 0
  const claim = () => {
    while (cursor < chunks.length) {
      const chunk = chunks[cursor]
      cursor += 1
      if (!chunk.done) return chunk
    }
    return undefined
  }

  const meter = new SpeedMeter(2000, 128)
  let doneBytes = 0
  for (const chunk of chunks) if (chunk.done) doneBytes += chunk.length ?? 0
  let runningBytes = 0
  let workers = 0
  const pending = new Set()
  const startedAt = performance.now()

  const snapshot = () => {
    const transferred = doneBytes + runningBytes
    const elapsedMs = Math.max(1, performance.now() - startedAt)
    return {
      transferred,
      total: totalBytes,
      percent: totalBytes === undefined || totalBytes === 0 ? undefined : (transferred / totalBytes) * 100,
      rate: meter.rate(),
      peakRate: meter.peak,
      elapsedMs,
      workers: workers,
      threads: plan.threads,
      chunksDone: chunks.filter((chunk) => chunk.done).length,
      chunksTotal: chunks.length,
    }
  }

  let lastEmit = 0
  const emit = (force = false) => {
    if (onProgress === undefined) return
    const now = performance.now()
    if (!force && now - lastEmit < 250) return
    lastEmit = now
    onProgress(snapshot())
  }

  const onBytes = (count) => {
    runningBytes += count
    meter.add(count)
    emit()
  }

  let escalations = 0
  let failed

  const runWorker = async () => {
    for (;;) {
      if (signal.aborted) return
      const chunk = claim()
      if (chunk === undefined) return
      await fetchChunk({ chunk, engine, signal, onBytes })
      chunk.done = true
      doneBytes += chunk.length ?? 0
      runningBytes -= chunk.length ?? 0
      onChunkDone?.(chunk.index, snapshot())
      emit(true)
    }
  }

  const spawn = (count) => {
    for (let index = 0; index < count; index += 1) {
      workers += 1
      pending.add(
        runWorker().catch((error) => {
          if (error instanceof CancelledError) return
          if (failed === undefined) failed = error
        }),
      )
    }
  }

  let adaptiveTimer
  if (config.adaptive.enabled && plan.multithread) {
    adaptiveTimer = setInterval(() => {
      if (signal.aborted || failed !== undefined) return
      if (workers >= plan.ceiling) return
      if (escalations >= config.adaptive.maxEscalations) return
      const rate = meter.rate()
      if (rate <= 0) return
      if (rate >= meter.peak * config.adaptive.escalateRatio) return
      const step = Math.min(plan.ceiling - workers, Math.max(1, Math.ceil(workers / 2)))
      if (step <= 0) return
      escalations += 1
      spawn(step)
      onEscalate?.({ from: workers - step, to: workers, rate, peak: meter.peak })
    }, config.adaptive.intervalMs)
    adaptiveTimer.unref?.()
  }

  try {
    if (!plan.multithread) {
      workers = 1
      pending.add(
        fetchSequential({ engine, signal, onBytes }).then(() => {
          for (const chunk of chunks) {
            if (!chunk.done) {
              chunk.done = true
              chunk.written = chunk.length ?? 0
            }
          }
          doneBytes = runningBytes
          runningBytes = 0
        }).catch((error) => {
          if (error instanceof CancelledError) return
          if (failed === undefined) failed = error
        }),
      )
    } else {
      spawn(plan.threads)
    }
    while (pending.size > 0) {
      const batch = [...pending]
      await Promise.allSettled(batch)
      for (const item of batch) pending.delete(item)
      if (failed !== undefined) break
      if (signal.aborted) break
      if (pending.size === 0) break
    }
    if (failed !== undefined) throw failed
    if (signal.aborted) throw new CancelledError()
    emit(true)
    return snapshot()
  } finally {
    if (adaptiveTimer !== undefined) clearInterval(adaptiveTimer)
  }
}

export { formatBytes }
