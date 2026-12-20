/**
 * A configurable local HTTP origin used by the suites.
 *
 * The server records every request so a test can assert how many connections
 * the engine really opened, and it can misbehave on purpose: ignore Range,
 * drip bytes slowly, fail the first N attempts, or change its ETag.
 */
import http from 'node:http'

/** Deterministic body: byte `i` is `i % 251`, so any offset error is visible. */
export function makeBody(size) {
  const body = Buffer.alloc(size)
  for (let index = 0; index < size; index += 1) body[index] = index % 251
  return body
}

function parseRange(header, size) {
  const match = /^bytes=(\d+)-(\d*)$/.exec(String(header).trim())
  if (match === null) return null
  const start = Number(match[1])
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
  if (!Number.isFinite(start) || start > end) return null
  return { start, end }
}

/**
 * Start an origin.
 *
 * @param {object} [options]
 * @param {number} [options.size] body size in bytes.
 * @param {boolean} [options.ranges] answer Range requests with 206.
 * @param {string} [options.etag] ETag to advertise.
 * @param {number} [options.dripBytes] write at most this many bytes per tick.
 * @param {number} [options.dripMs] tick length for `dripBytes`.
 * @param {number} [options.failAfter] start failing after this many requests.
 * @param {number} [options.failCount] how many requests to fail with 500.
 * @param {number} [options.hangChunk] never finish the chunk with this index.
 * @param {number} [options.chunkBytes] chunk size used by `hangChunk`.
 * @returns {Promise<{url: string, port: number, requests: object[], stats: () => object, close: () => Promise<void>}>}
 */
export async function startOrigin(options = {}) {
  const size = options.size ?? 1024 * 1024
  const body = makeBody(size)
  const ranges = options.ranges ?? true
  const etag = options.etag ?? '"v1"'
  const chunkBytes = options.chunkBytes ?? 256 * 1024
  const requests = []
  let inFlight = 0
  let peakInFlight = 0
  const failAfter = options.failAfter ?? Infinity
  const failCount = options.failCount ?? 0
  let failures = 0

  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, range: req.headers.range ?? null, headers: { ...req.headers } })
    inFlight += 1
    if (inFlight > peakInFlight) peakInFlight = inFlight
    res.on('close', () => {
      inFlight -= 1
    })

    if (requests.length - 1 >= failAfter && failures < failCount) {
      failures += 1
      res.writeHead(500, { 'content-length': '0' })
      res.end()
      return
    }

    const range = ranges ? parseRange(req.headers.range, size) : null
    if (req.headers.range !== undefined && ranges === false) {
      // A server that ignores Range answers with the whole body.
      res.writeHead(200, { 'content-length': String(size), 'accept-ranges': 'none', etag })
      res.end(body)
      return
    }
    if (range === null) {
      res.writeHead(200, {
        'content-length': String(size),
        'accept-ranges': ranges ? 'bytes' : 'none',
        etag,
        'content-type': 'application/octet-stream',
      })
      res.end(body)
      return
    }

    const slice = body.subarray(range.start, range.end + 1)
    res.writeHead(206, {
      'content-range': `bytes ${range.start}-${range.end}/${size}`,
      'content-length': String(slice.length),
      'accept-ranges': 'bytes',
      etag,
      'content-type': 'application/octet-stream',
    })

    if (options.hangChunk !== undefined && range.start === options.hangChunk * chunkBytes) {
      // Send half the chunk, then stall forever so the client must time out.
      res.write(slice.subarray(0, Math.floor(slice.length / 2)))
      return
    }

    if (options.dripBytes !== undefined) {
      let offset = 0
      const timer = setInterval(() => {
        if (offset >= slice.length) {
          clearInterval(timer)
          res.end()
          return
        }
        const next = Math.min(slice.length, offset + options.dripBytes)
        res.write(slice.subarray(offset, next))
        offset = next
      }, options.dripMs ?? 10)
      res.on('close', () => clearInterval(timer))
      return
    }

    res.end(slice)
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}/blob.bin`,
    port,
    requests,
    stats: () => ({ count: requests.length, peakInFlight, inFlight }),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}
