/**
 * HTTP transport with proxy support.
 *
 * Every request goes through `openWithRedirects`, which picks a route
 * (direct socket, CONNECT tunnel, or absolute-form through a plain HTTP
 * proxy), follows redirects, and reports timings the network classifier
 * uses to decide how many threads a resource deserves.
 */
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308])
const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']
const MAX_CONNECT_HEAD = 64 * 1024

/** Parse `http://user:pass@host:port` into a proxy descriptor. */
export function parseProxyUrl(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return null
  let parsed
  try {
    parsed = new URL(text.includes('://') ? text : `http://${text}`)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  const port = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  const auth = parsed.username === ''
    ? ''
    : `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`
  return { protocol: parsed.protocol, host: parsed.hostname, port, auth }
}

/** First proxy URL found in the environment, if any. */
export function envProxy(env = process.env) {
  for (const key of PROXY_ENV_KEYS) {
    const value = env?.[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

function noProxyList(env = process.env) {
  const raw = env?.NO_PROXY ?? env?.no_proxy ?? ''
  return String(raw)
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '')
}

export function isLoopbackHost(hostname) {
  const host = String(hostname ?? '').toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host.endsWith('.localhost')
}

function bypassesProxy(hostname, env) {
  if (isLoopbackHost(hostname)) return true
  const host = String(hostname).toLowerCase()
  for (const entry of noProxyList(env)) {
    if (entry === '*') return true
    const bare = entry.startsWith('.') ? entry.slice(1) : entry
    if (host === bare || host.endsWith(`.${bare}`)) return true
  }
  return false
}

/**
 * Decide how to reach `url`.
 *
 * `setting` is the user-facing config value: `'auto'` uses the environment
 * proxy (falling back to direct), `'direct'` never proxies, and any other
 * string is treated as an explicit proxy URL.
 */
export function proxyForUrl(url, { setting = 'auto', env = process.env } = {}) {
  const hostname = typeof url === 'string' ? new URL(url).hostname : url.hostname
  if (setting === 'direct') return null
  if (typeof setting === 'string' && setting !== 'auto' && setting !== 'env') {
    const explicit = parseProxyUrl(setting)
    if (explicit !== null) return explicit
  }
  if (bypassesProxy(hostname, env)) return null
  return parseProxyUrl(envProxy(env))
}

function basicAuthHeader(auth) {
  return `Basic ${Buffer.from(auth, 'utf8').toString('base64')}`
}

/** Read the proxy's CONNECT response head, leaving any extra bytes in the socket. */
function readConnectHead(socket) {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0)
    const cleanup = () => {
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
    }
    const onData = (chunk) => {
      buffered = Buffer.concat([buffered, chunk])
      const index = buffered.indexOf('\r\n\r\n')
      if (index < 0) {
        if (buffered.length > MAX_CONNECT_HEAD) {
          cleanup()
          reject(new Error('proxy CONNECT response header too large'))
        }
        return
      }
      cleanup()
      const head = buffered.subarray(0, index).toString('latin1')
      const rest = buffered.subarray(index + 4)
      if (rest.length > 0) socket.unshift(rest)
      resolve(head)
    }
    const onError = (error) => {
      cleanup()
      reject(error)
    }
    const onClose = () => {
      cleanup()
      reject(new Error('proxy closed the CONNECT connection'))
    }
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
  })
}

function connectSocket({ host, port, secure, servername, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const options = { host, port }
    const socket = secure
      ? tls.connect({ ...options, servername: servername ?? host, ALPNProtocols: ['http/1.1'] })
      : net.connect(options)
    const event = secure ? 'secureConnect' : 'connect'
    let settled = false
    const timer = timeoutMs > 0
      ? setTimeout(() => fail(new Error(`connect to ${host}:${port} timed out after ${timeoutMs}ms`)), timeoutMs)
      : undefined
    const fail = (error) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      socket.removeListener(event, ok)
      socket.removeListener('error', fail)
      socket.destroy()
      reject(error)
    }
    const ok = () => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      socket.removeListener('error', fail)
      if (signal?.aborted) {
        socket.destroy()
        reject(new Error('aborted'))
        return
      }
      resolve(socket)
    }
    socket.once(event, ok)
    socket.once('error', fail)
  })
}

/** Open a TCP tunnel to `target` through an HTTP proxy via CONNECT. */
async function openTunnel({ proxy, target, signal, connectTimeoutMs }) {
  const socket = await connectSocket({
    host: proxy.host,
    port: proxy.port,
    secure: proxy.protocol === 'https:',
    servername: proxy.host,
    signal,
    timeoutMs: connectTimeoutMs,
  })
  const authority = target.port === 443 || target.port === 80
    ? target.host
    : `${target.host}:${target.port}`
  const lines = [
    `CONNECT ${target.host}:${target.port} HTTP/1.1`,
    `Host: ${authority}`,
    'Proxy-Connection: keep-alive',
  ]
  if (proxy.auth !== '') lines.push(`Proxy-Authorization: ${basicAuthHeader(proxy.auth)}`)
  socket.write(`${lines.join('\r\n')}\r\n\r\n`)
  const head = await readConnectHead(socket)
  const statusLine = head.split('\r\n', 1)[0] ?? ''
  const match = /^HTTP\/1\.[01]\s+(\d{3})/.exec(statusLine)
  if (match === null || match[1] !== '200') {
    socket.destroy()
    throw new Error(`proxy refused CONNECT ${target.host}:${target.port}: ${statusLine || 'empty response'}`)
  }
  return socket
}

function stripHopByHop(headers) {
  const copy = { ...headers }
  delete copy.connection
  delete copy['keep-alive']
  delete copy['proxy-connection']
  delete copy['proxy-authorization']
  delete copy['transfer-encoding']
  delete copy.upgrade
  return copy
}

/**
 * Issue one request and resolve as soon as response headers arrive.
 *
 * The returned `stream` is the response body; callers must consume or destroy
 * it. `route` reports which path was taken so the classifier can tell a
 * proxied transfer from a direct one.
 */
export async function openRequest({
  url,
  method = 'GET',
  headers = {},
  proxy = null,
  signal,
  connectTimeoutMs = 15000,
  idleTimeoutMs = 0,
  insecureTls = false,
}) {
  const target = url instanceof URL ? url : new URL(url)
  const secure = target.protocol === 'https:'
  if (!secure && target.protocol !== 'http:') {
    throw new Error(`unsupported protocol: ${target.protocol}`)
  }
  const host = target.hostname
  const port = target.port === '' ? (secure ? 443 : 80) : Number(target.port)
  const path = `${target.pathname}${target.search}`
  const requestHeaders = stripHopByHop({ host: target.host, ...headers })

  let socket
  let routeKind = 'direct'
  let absoluteForm = false
  let connectHost = host
  let connectPort = port
  let socketSecure = secure

  if (proxy !== null) {
    if (secure) {
      routeKind = 'tunnel'
      const tunnel = await openTunnel({
        proxy,
        target: { host, port },
        signal,
        connectTimeoutMs,
      })
      socket = tls.connect({
        socket: tunnel,
        servername: host,
        ALPNProtocols: ['http/1.1'],
        rejectUnauthorized: !insecureTls,
      })
      await new Promise((resolve, reject) => {
        socket.once('secureConnect', resolve)
        socket.once('error', reject)
      })
      if (proxy.auth !== '') requestHeaders['proxy-authorization'] = basicAuthHeader(proxy.auth)
    } else {
      routeKind = 'proxy'
      absoluteForm = true
      connectHost = proxy.host
      connectPort = proxy.port
      socketSecure = proxy.protocol === 'https:'
      if (proxy.auth !== '') requestHeaders['proxy-authorization'] = basicAuthHeader(proxy.auth)
    }
  }

  const startedAt = performance.now()
  const transport = socketSecure ? https : http
  const requestOptions = {
    method,
    path: absoluteForm ? target.href : path,
    headers: requestHeaders,
    agent: false,
    setHost: false,
    // `createConnection` below supplies the socket whenever one was opened
    // here; without it (the direct case) Node dials `host`/`port`, so they must
    // always name the peer actually being connected to — the proxy for an
    // absolute-form request, the origin otherwise.
    host: connectHost,
    port: connectPort,
  }
  if (socket !== undefined) requestOptions.createConnection = () => socket

  const response = await new Promise((resolve, reject) => {
    let settled = false
    const settle = (fn, value) => {
      if (settled) return false
      settled = true
      signal?.removeEventListener('abort', onAbort)
      fn(value)
      return true
    }
    const onAbort = () => {
      const error = new Error(`request to ${target.host} was aborted`)
      error.name = 'AbortError'
      if (settle(reject, error)) req?.destroy(error)
    }
    const req = transport.request(requestOptions, (res) => {
      if (!settle(resolve, { req, res })) {
        res.resume()
        return
      }
    })
    req.setTimeout(connectTimeoutMs > 0 ? connectTimeoutMs : 15000, () => {
      const error = new Error(`no response headers from ${target.host} within ${connectTimeoutMs}ms`)
      if (settle(reject, error)) req.destroy(error)
    })
    req.once('error', (error) => {
      settle(reject, error)
    })
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    req.end()
  })

  const ttfbMs = performance.now() - startedAt
  const stream = response.res
  if (idleTimeoutMs > 0) {
    stream.setTimeout(idleTimeoutMs, () => {
      stream.destroy(new Error(`connection idle for ${idleTimeoutMs}ms`))
    })
  }
  return {
    url: target.href,
    statusCode: response.res.statusCode ?? 0,
    statusMessage: response.res.statusMessage ?? '',
    headers: response.res.headers,
    stream,
    route: { kind: routeKind, proxy },
    timings: { connectMs: ttfbMs, ttfbMs },
    close() {
      try {
        response.req.destroy()
      } catch {}
      try {
        stream.destroy()
      } catch {}
      try {
        socket?.destroy()
      } catch {}
    },
  }
}

function headerValue(headers, name) {
  const value = headers[name]
  if (Array.isArray(value)) return value[0] ?? ''
  return typeof value === 'string' ? value : ''
}

/**
 * Follow redirects and return the final response.
 *
 * Range and validator headers survive the hop; each hop re-resolves its route
 * because a redirect may cross from a proxied host to a direct one.
 */
export async function openWithRedirects({
  url,
  method = 'GET',
  headers = {},
  proxySetting = 'auto',
  env = process.env,
  signal,
  maxRedirects = 10,
  connectTimeoutMs = 15000,
  idleTimeoutMs = 0,
  insecureTls = false,
  onHop,
}) {
  let current = new URL(url)
  let currentMethod = method
  let currentHeaders = { ...headers }
  const hops = []
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const proxy = proxyForUrl(current, { setting: proxySetting, env })
    const response = await openRequest({
      url: current,
      method: currentMethod,
      headers: currentHeaders,
      proxy,
      signal,
      connectTimeoutMs,
      idleTimeoutMs,
      insecureTls,
    })
    const location = headerValue(response.headers, 'location')
    if (!REDIRECT_CODES.has(response.statusCode) || location === '') {
      return { ...response, hops }
    }
    hops.push({ from: current.href, status: response.statusCode, to: location })
    response.close()
    let next
    try {
      next = new URL(location, current)
    } catch {
      throw new Error(`server sent an unusable redirect location: ${location}`)
    }
    if (response.statusCode === 303) currentMethod = 'GET'
    if (response.statusCode === 301 || response.statusCode === 302) {
      // Keep the method for 301/302: ranged GETs must stay ranged.
      currentMethod = currentMethod === 'HEAD' ? 'HEAD' : currentMethod
    }
    // Authorization must not leak across hosts.
    if (next.host !== current.host) {
      currentHeaders = { ...currentHeaders }
      delete currentHeaders.authorization
      delete currentHeaders.cookie
    }
    onHop?.(current.href, next.href)
    current = next
  }
  throw new Error(`too many redirects (>${maxRedirects}) starting at ${url}`)
}
