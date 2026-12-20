/**
 * Network classification: decide how well a resource can be reached and how
 * many connections it is likely to reward.
 *
 * The plugin's core promise is that the same `download` call behaves well on
 * a direct domestic CDN (few threads are enough) and on a throttled overseas
 * link such as GitHub (many threads recover throughput that one connection
 * cannot). That decision is made here from three inputs: the host, the route
 * actually used (direct vs proxy tunnel), and a measured single-connection
 * sample.
 */
import { openWithRedirects, parseProxyUrl } from './net.js'
import { parseContentRange, parseContentDispositionFilename, formatBytes, formatRate } from './util.js'

/** Hosts that are reachable directly and are usually fast from mainland China. */
const DIRECT_HOSTS = [
  'npmmirror.com',
  'registry.npmmirror.com',
  'cdn.npmmirror.com',
  'aliyun.com',
  'aliyuncs.com',
  'aliyuncs.com.cn',
  'aliyuncdn.com',
  'alicdn.com',
  'myqcloud.com',
  'tencentcloud.com',
  'tencent.com',
  'qcloud.com',
  'huaweicloud.com',
  'huaweicloud.com.cn',
  'hwcdn.net',
  'jd.com',
  '360buyimg.com',
  'pddpic.com',
  'bytecdn.cn',
  'bytedance.com',
  'bytednsdoc.com',
  'douyinpic.com',
  'bilibili.com',
  'bilivideo.com',
  'hdslb.com',
  'gitee.com',
  'gitee.io',
  'coding.net',
  'mirrors.tuna.tsinghua.edu.cn',
  'mirrors.ustc.edu.cn',
  'mirrors.aliyun.com',
  'mirrors.cloud.tencent.com',
  'mirrors.huaweicloud.com',
  'mirrors.163.com',
  'mirrors.sjtug.sjtu.edu.cn',
  'mirror.nju.edu.cn',
  'mirrors.zju.edu.cn',
  'mirrors.bfsu.edu.cn',
  'mirrors.cernet.edu.cn',
  'mirror.iscas.ac.cn',
  'mirrors.ustc.edu.cn',
  'cnpmjs.org',
  'taobao.com',
  'tmall.com',
  'qq.com',
  'weixin.qq.com',
  'zhihu.com',
  'zhimg.com',
  'sinaimg.cn',
  'weibo.com',
  'csdn.net',
  'cnblogs.com',
  'oschina.net',
  'jianshu.com',
  'segmentfault.com',
]

/**
 * Hosts known to be slow from mainland China even through a proxy: a single
 * connection is capped by shaping rather than by the link, so extra parallel
 * connections genuinely add throughput.
 */
const SEVERE_HOSTS = [
  'github.com',
  'githubusercontent.com',
  'githubassets.com',
  'github-releases.githubusercontent.com',
  'objects.githubusercontent.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'gist.githubusercontent.com',
  'avatars.githubusercontent.com',
  'ghcr.io',
  'github.io',
  'gitlab.com',
  'bitbucket.org',
  'sourceforge.net',
  'pypi.org',
  'files.pythonhosted.org',
  'pythonhosted.org',
  'npmjs.com',
  'registry.npmjs.org',
  'nodejs.org',
  'go.dev',
  'proxy.golang.org',
  'golang.org',
  'rust-lang.org',
  'static.rust-lang.org',
  'crates.io',
  'docker.com',
  'docker.io',
  'registry-1.docker.io',
  'huggingface.co',
  'hf.co',
  'cdn-lfs.huggingface.co',
  'civitai.com',
  'google.com',
  'googleapis.com',
  'gstatic.com',
  'youtube.com',
  'googlevideo.com',
  'openai.com',
  'anthropic.com',
  'cloudflare.com',
  'akamai.net',
  'fastly.net',
  'amazonaws.com',
  'cloudfront.net',
  'azureedge.net',
  'windowsupdate.com',
  'microsoft.com',
]

function matchesHost(hostname, entry) {
  return hostname === entry || hostname.endsWith(`.${entry}`)
}

/** Look up a static hint for a host, ignoring any measurement. */
export function hostClassHint(hostname, overrides = {}) {
  const host = String(hostname ?? '').toLowerCase()
  if (host === '') return undefined
  for (const [pattern, cls] of Object.entries(overrides)) {
    if (matchesHost(host, pattern) || host === pattern) return cls
  }
  if (SEVERE_HOSTS.some((entry) => matchesHost(host, entry))) return 'severe'
  if (DIRECT_HOSTS.some((entry) => matchesHost(host, entry))) return 'direct'
  return undefined
}

/** Rate below which one connection is clearly being shaped, not filled. */
export const SEVERE_RATE_BPS = 1.5 * 1024 * 1024

/** Rate above which the link is saturated and extra threads would not help. */
export const FAST_RATE_BPS = 6 * 1024 * 1024

/**
 * Combine route, host hint and measurement into a network class.
 *
 * Measurement wins over the static table when it is decisive: a "slow" host
 * that is currently fast is treated as normal, and an unknown host that is
 * currently shaped is treated as severe.
 */
export function classifyNetwork({ hostname, routeKind = 'direct', sample, overrides = {} }) {
  const reasons = []
  const hint = hostClassHint(hostname, overrides)
  const rate = sample?.bytesPerSecond ?? 0
  const measured = sample !== undefined && sample.bytes >= 64 * 1024 && sample.elapsedMs >= 250

  if (hint !== undefined) reasons.push(`host ${hostname} is on the ${hint} list`)

  if (measured) {
    reasons.push(
      `single connection reached ${formatRate(rate)} over ${formatBytes(sample.bytes)}`,
    )
  }

  let networkClass
  if (measured && rate < SEVERE_RATE_BPS) {
    networkClass = 'severe'
    reasons.push(`throughput is below ${formatRate(SEVERE_RATE_BPS)}, so the link is shaped rather than filled`)
  } else if (measured && rate >= FAST_RATE_BPS) {
    networkClass = routeKind === 'direct' ? 'direct' : 'proxied'
    reasons.push(`throughput is above ${formatRate(FAST_RATE_BPS)}, so more threads would not add bandwidth`)
  } else if (hint !== undefined) {
    networkClass = hint
  } else if (routeKind !== 'direct') {
    networkClass = 'proxied'
    reasons.push('the request goes through a proxy, which usually caps each connection')
  } else {
    networkClass = 'direct'
    reasons.push('no host hint and no shaping detected')
  }

  if (routeKind !== 'direct' && networkClass === 'direct') {
    networkClass = 'proxied'
    reasons.push('a proxied route cannot be treated as a direct one')
  }

  return { networkClass, hint, reasons }
}

function headerValue(headers, name) {
  const value = headers[name]
  if (Array.isArray(value)) return value[0] ?? ''
  return typeof value === 'string' ? value : ''
}

function parseLength(text) {
  if (typeof text !== 'string' || text.trim() === '') return undefined
  const number = Number(text)
  return Number.isFinite(number) && number >= 0 ? number : undefined
}

/**
 * Read at most `maxBytes` from a response body, stopping at the deadline.
 *
 * The measurement only needs a stable rate, so a short sample is enough; the
 * rest of the response is discarded.
 */
async function measureStream(stream, { maxBytes, deadlineMs, signal }) {
  const startedAt = performance.now()
  let bytes = 0
  let firstByteMs
  const deadline = new Promise((resolve) => {
    const timer = setTimeout(() => resolve('deadline'), Math.max(50, deadlineMs))
    timer.unref?.()
  })
  const onAbort = () => {}
  if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
  try {
    for await (const chunk of stream) {
      if (bytes === 0) firstByteMs = performance.now() - startedAt
      bytes += chunk.length
      if (bytes >= maxBytes) break
      if (performance.now() - startedAt >= deadlineMs) break
      const raced = await Promise.race([deadline, Promise.resolve('go')])
      if (raced === 'deadline') break
    }
  } catch (error) {
    if (bytes === 0) throw error
  } finally {
    if (signal !== undefined) signal.removeEventListener('abort', onAbort)
    stream.destroy()
  }
  const elapsedMs = Math.max(1, performance.now() - startedAt)
  return { bytes, elapsedMs, firstByteMs: firstByteMs ?? elapsedMs, bytesPerSecond: (bytes * 1000) / elapsedMs }
}

/**
 * Probe a URL: resolve its size, range support, validators and filename, and
 * measure one connection's throughput.
 *
 * `probeBytes` of data is fetched and thrown away; a server that ignores the
 * Range header still yields a usable size from Content-Length, at the cost of
 * one wasted sample.
 */
export async function probeResource({
  url,
  config,
  signal,
  headers = {},
  proxySetting = config.proxy,
  env = process.env,
}) {
  const requestHeaders = {
    'user-agent': 'dsh-smart-download/0.1',
    accept: '*/*',
    ...headers,
  }
  requestHeaders.range = `bytes=0-${Math.max(0, config.probeBytes - 1)}`

  const response = await openWithRedirects({
    url,
    method: 'GET',
    headers: requestHeaders,
    proxySetting,
    env,
    signal,
    connectTimeoutMs: config.connectTimeoutMs,
    insecureTls: config.insecureTls,
  })

  const status = response.statusCode
  const headersOut = response.headers
  const contentRange = parseContentRange(headerValue(headersOut, 'content-range'))
  const contentLength = parseLength(headerValue(headersOut, 'content-length'))
  const acceptRanges = headerValue(headersOut, 'accept-ranges').toLowerCase()

  let size
  let ranges = false
  if (status === 206 && contentRange !== null) {
    ranges = true
    size = contentRange.total ?? undefined
  } else if (status === 200) {
    size = contentLength
    ranges = acceptRanges === 'bytes' && contentLength !== undefined && contentLength > 0
  } else if (status === 416) {
    // The resource is smaller than the probe window; ask again without a range.
    response.close()
    const plain = await openWithRedirects({
      url,
      method: 'GET',
      headers: { ...requestHeaders, range: undefined },
      proxySetting,
      env,
      signal,
      connectTimeoutMs: config.connectTimeoutMs,
      insecureTls: config.insecureTls,
    })
    const total = parseContentRange(headerValue(plain.headers, 'content-range'))
    const length = parseLength(headerValue(plain.headers, 'content-length'))
    const sample = await measureStream(plain.stream, {
      maxBytes: config.probeBytes,
      deadlineMs: 4000,
      signal,
    })
    return finishProbe({
      response: plain,
      finalUrl: plain.url,
      hops: plain.hops,
      size: total?.total ?? length,
      ranges: false,
      sample,
      config,
      headers: plain.headers,
    })
  } else {
    response.close()
    throw new Error(`probe failed: HTTP ${status} ${response.statusMessage}`.trim())
  }

  const sample = await measureStream(response.stream, {
    maxBytes: config.probeBytes,
    deadlineMs: 4000,
    signal,
  })

  return finishProbe({
    response,
    finalUrl: response.url,
    hops: response.hops,
    size,
    ranges,
    sample,
    config,
    headers: headersOut,
  })
}

function finishProbe({ response, finalUrl, hops, size, ranges, sample, config, headers }) {
  const etag = headerValue(headers, 'etag') || undefined
  const lastModified = headerValue(headers, 'last-modified') || undefined
  const contentType = headerValue(headers, 'content-type') || undefined
  const disposition = headerValue(headers, 'content-disposition')
  const filename = parseContentDispositionFilename(disposition) ?? undefined
  const hostname = new URL(finalUrl).hostname
  const classification = classifyNetwork({
    hostname,
    routeKind: response.route.kind,
    sample,
    overrides: config.hostClassOverrides,
  })
  const closed = () => {
    try {
      response.close()
    } catch {}
  }
  closed()
  return {
    url: finalUrl,
    requestedUrl: response.url,
    hops,
    size,
    ranges,
    etag,
    lastModified,
    contentType,
    filename,
    hostname,
    route: response.route,
    sample,
    networkClass: classification.networkClass,
    hint: classification.hint,
    reasons: classification.reasons,
  }
}

/** Resolve the proxy that would be used for a URL, for diagnostics. */
export function describeProxy(url, config, env = process.env) {
  const setting = config.proxy
  if (setting === 'direct') return { used: false, reason: 'config.proxy is "direct"' }
  const explicit = setting !== 'auto' && setting !== 'env' ? parseProxyUrl(setting) : null
  if (explicit !== null) return { used: true, proxy: explicit, reason: 'config.proxy is an explicit proxy URL' }
  const fromEnv = parseProxyUrl(envProxyText(env))
  if (fromEnv === null) return { used: false, reason: 'no proxy in the environment' }
  return { used: true, proxy: fromEnv, reason: 'proxy taken from the environment' }
}

function envProxyText(env) {
  for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const value = env?.[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}
