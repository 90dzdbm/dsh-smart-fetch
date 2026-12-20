/**
 * Tool definitions exposed to agents.
 *
 * All tools are plain JSON-Schema registrations (`ctx.tools.register`) so the
 * plugin needs no `@deepseek-ai/*` import at load time. Paths resolve against
 * the calling agent's session working directory and are refused when they
 * escape it, unless `allowOutsideWorkspace` is enabled.
 */
import path from 'node:path'
import fsp from 'node:fs/promises'

import { sanitizeFilename } from './util.js'
import { describeProxy } from './probe.js'
import { formatTaskLine, formatTaskReport } from './tasks.js'

const TEXT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
}

function text(value) {
  return { text: String(value ?? '') }
}

/** Reject anything that would escape the session workspace. */
function insideWorkspace(cwd, target) {
  const relative = path.relative(cwd, target)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

async function resolveTarget(ctx, exec, { url, target, filename, config, subdirectory }) {
  const cwd = await sessionCwd(ctx, exec)
  let name = filename
  if (name === undefined || name === '') {
    const fromUrl = path.basename(new URL(url).pathname)
    name = fromUrl === '' || fromUrl === '/' ? 'download' : fromUrl
  }
  const safe = sanitizeFilename(name)
  const base = subdirectory === undefined || subdirectory === '' ? cwd : path.resolve(cwd, subdirectory)
  const resolved = target === undefined || target === ''
    ? path.join(base, safe)
    : path.resolve(cwd, target)
  if (!config.allowOutsideWorkspace && !insideWorkspace(cwd, resolved)) {
    throw new Error(
      `refusing to write outside the session workspace (${cwd}): ${resolved}. Pass a path inside the workspace, or enable allowOutsideWorkspace in the plugin config.`,
    )
  }
  await fsp.mkdir(path.dirname(resolved), { recursive: true })
  return { target: resolved, cwd }
}

/**
 * Resolve the calling agent's session directory.
 *
 * The working-directory service is optional: a host without it (or a call
 * that carries no agent) falls back to the process directory rather than
 * failing the download.
 */
async function sessionCwd(ctx, exec) {
  if (exec.agent === undefined) return process.cwd()
  try {
    const cwd = await ctx.workingDirectory?.ensure?.(exec.agent, exec.signal)
    if (typeof cwd === 'string' && cwd !== '') return cwd
  } catch (error) {
    if (exec.signal?.aborted) throw error
  }
  return process.cwd()
}

function requireString(args, key) {
  const value = args?.[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`argument "${key}" is required and must be a non-empty string`)
  }
  return value.trim()
}

function parseUrl(value) {
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`not a valid URL: ${value}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`only http and https URLs can be downloaded, got ${parsed.protocol}`)
  }
  return parsed.href
}

function optionalHeaders(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('argument "headers" must be an object')
  const out = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') throw new Error(`header "${key}" must be a string`)
    out[String(key).toLowerCase()] = entry
  }
  return out
}

function optionalInt(value, key, lo, hi) {
  if (value === undefined || value === null) return undefined
  const number = Number(value)
  if (!Number.isInteger(number) || number < lo || number > hi) {
    throw new Error(`argument "${key}" must be an integer between ${lo} and ${hi}`)
  }
  return number
}

function optionalBool(value, key) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new Error(`argument "${key}" must be a boolean`)
  return value
}

/** Build every tool definition for one plugin instance. */
export function createTools({ ctx, getConfig, manager, logger }) {
  const download = {
    name: 'download',
    description:
      'Download an HTTP(S) resource with automatic multi-connection tuning. The plugin measures the link and picks 8 connections for fast direct hosts (domestic CDNs, mirrors), 32-64 for shaped or proxied hosts such as GitHub, and 1 when the server lacks range support or the file is small. Use this instead of curl/wget for anything large or slow. Files are written inside the session workspace; partial downloads resume across sessions. Returns the saved path plus why the thread count was chosen.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: { type: 'string', description: 'Absolute http(s) URL of the resource.' },
        target: {
          type: 'string',
          description: 'Destination file path, relative to the session workspace or absolute inside it. Defaults to the filename from the URL or Content-Disposition.',
        },
        filename: { type: 'string', description: 'Override the filename used when "target" is omitted.' },
        headers: {
          type: 'object',
          description: 'Extra request headers, e.g. {"authorization":"Bearer ..."}.',
          additionalProperties: true,
        },
        threads: {
          type: 'integer',
          description: 'Force a connection count, overriding the automatic decision. Range 1-128.',
        },
        multithread: {
          type: 'boolean',
          description: 'Force multi-connection mode when the automatic decision chose a single connection.',
        },
        singleThread: { type: 'boolean', description: 'Force a single connection, e.g. for a fragile server.' },
        resume: { type: 'boolean', description: 'Set false to discard an existing partial download and start over.' },
        wait: {
          type: 'boolean',
          description: 'Wait for completion (default true). Set false to run in the background and poll with download_status.',
        },
        waitMs: { type: 'integer', description: 'Maximum milliseconds to wait when "wait" is true. Defaults to the plugin waitMs.' },
      },
      required: ['url'],
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const config = getConfig()
      const url = parseUrl(requireString(args, 'url'))
      const headers = optionalHeaders(args.headers)
      const threads = optionalInt(args.threads, 'threads', 1, 128)
      const waitMs = optionalInt(args.waitMs, 'waitMs', 0, 3600000)
      const wait = optionalBool(args.wait, 'wait') ?? true
      const { target, cwd } = await resolveTarget(ctx, exec, {
        url,
        target: args.target,
        filename: args.filename,
        config,
      })
      const task = manager.create({
        url,
        target,
        headers,
        options: {
          threads,
          multithread: optionalBool(args.multithread, 'multithread'),
          singleThread: optionalBool(args.singleThread, 'singleThread'),
          resume: optionalBool(args.resume, 'resume'),
        },
      })
      logger?.debug?.(`[dsh-smart-download] queued ${task.id} -> ${target} (cwd ${cwd})`)
      if (!wait) {
        return text(`started ${task.id}\n${formatTaskLine(task)}\nPoll with download_status {"id":"${task.id}"}.`)
      }
      const budget = waitMs ?? config.waitMs
      const settled = await waitFor(task, budget)
      if (!settled) {
        return text(
          `still running after ${budget}ms: ${task.id}\n${formatTaskLine(task)}\nIt keeps downloading in the background; poll with download_status {"id":"${task.id}"}.`,
        )
      }
      return text(formatTaskReport(task))
    },
  }

  const downloadStatus = {
    name: 'download_status',
    description:
      'Report progress for downloads started by this plugin. With an id, returns one task; without, returns every task this session knows about.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Task id returned by download.' },
        all: { type: 'boolean', description: 'List every task, including finished ones.' },
      },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      const id = args?.id === undefined || args.id === null ? undefined : String(args.id).trim()
      if (id !== undefined && id !== '') {
        const task = manager.get(id)
        if (task === undefined) return text(`no task with id ${id}`)
        return text(formatTaskReport(task))
      }
      const tasks = manager.list()
      if (tasks.length === 0) return text('no downloads in this session')
      const lines = tasks.map((task) => formatTaskLine(task))
      return text(lines.join('\n'))
    },
  }

  const downloadCancel = {
    name: 'download_cancel',
    description: 'Cancel a running or queued download. Partial data is kept for a later resume unless keepPartialOnCancel is false.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Task id returned by download.' },
        all: { type: 'boolean', description: 'Cancel every unfinished task.' },
      },
    },
    output: TEXT_OUTPUT,
    async execute(args) {
      const id = args?.id === undefined || args.id === null ? '' : String(args.id).trim()
      if (args?.all === true) {
        const cancelled = []
        for (const task of manager.tasks.values()) {
          if (task.cancel('cancelled by download_cancel all')) cancelled.push(task.id)
        }
        return text(cancelled.length === 0 ? 'nothing to cancel' : `cancelled: ${cancelled.join(', ')}`)
      }
      if (id === '') throw new Error('argument "id" is required unless "all" is true')
      const task = manager.get(id)
      if (task === undefined) return text(`no task with id ${id}`)
      const ok = task.cancel('cancelled by download_cancel')
      return text(ok ? `cancelled ${id}` : `task ${id} already ${task.state}`)
    },
  }

  const downloadProbe = {
    name: 'download_probe',
    description:
      'Inspect a URL without downloading it: reports size, range support, validators, filename and the network class the plugin would use, including which proxy route and how many connections it would open. Use it to explain or debug a thread-count decision.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: { type: 'string', description: 'Absolute http(s) URL to inspect.' },
        headers: {
          type: 'object',
          description: 'Extra request headers for the probe.',
          additionalProperties: true,
        },
      },
      required: ['url'],
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const config = getConfig()
      const url = parseUrl(requireString(args, 'url'))
      const headers = optionalHeaders(args.headers)
      const { probeResource } = await import('./probe.js')
      const { planDownload } = await import('./planner.js')
      const probe = await probeResource({ url, config, signal: exec.signal, headers })
      const plan = planDownload({ probe, config })
      const proxy = describeProxy(url, config)
      const lines = [
        `url: ${probe.url}`,
        `size: ${probe.size === undefined ? 'unknown' : probe.size}`,
        `range support: ${probe.ranges ? 'yes' : 'no'}`,
        `content-type: ${probe.contentType ?? 'unknown'}`,
        `filename: ${probe.filename ?? 'unknown'}`,
        `etag: ${probe.etag ?? 'none'}`,
        `last-modified: ${probe.lastModified ?? 'none'}`,
        `route: ${probe.route.kind}${proxy.used && probe.route.proxy !== null ? ` via ${probe.route.proxy.host}:${probe.route.proxy.port}` : ''}`,
        `sample: ${probe.sample.bytes} bytes in ${Math.round(probe.sample.elapsedMs)}ms`,
        `network class: ${plan.networkClass}${plan.hint === undefined ? '' : ` (hint: ${plan.hint})`}`,
        `threads: ${plan.threads} (ceiling ${plan.ceiling})`,
        `chunks: ${plan.ranges.length} x up to ${plan.chunkBytes} bytes`,
        `why: ${plan.reasons.join('; ')}`,
      ]
      if (probe.hops.length > 0) {
        lines.push(`redirects: ${probe.hops.map((hop) => `${hop.status} -> ${hop.to}`).join(', ')}`)
      }
      return text(lines.join('\n'))
    },
  }

  const downloadConfig = {
    name: 'download_config',
    description:
      'Show the effective download configuration: thread counts per network class, thresholds, proxy setting and adaptive limits. Read-only; change values in the plugin config.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: TEXT_OUTPUT,
    async execute() {
      const config = getConfig()
      const proxy = describeProxy('https://example.com/', config)
      const lines = [
        `threads: direct=${config.threads.direct} proxied=${config.threads.proxied} severe=${config.threads.severe} max=${config.threads.max}`,
        `multithreadThresholdBytes: ${config.multithreadThresholdBytes}`,
        `chunkBytes: ${config.chunkBytes}`,
        `minChunkBytes: ${config.minChunkBytes}`,
        `probeBytes: ${config.probeBytes}`,
        `proxy: ${config.proxy}${proxy.used ? ` (${proxy.proxy.host}:${proxy.proxy.port})` : ` (${proxy.reason})`}`,
        `insecureTls: ${config.insecureTls}`,
        `connectTimeoutMs: ${config.connectTimeoutMs}`,
        `idleTimeoutMs: ${config.idleTimeoutMs}`,
        `maxRetries: ${config.maxRetries}`,
        `maxConcurrentTasks: ${config.maxConcurrentTasks}`,
        `adaptive: enabled=${config.adaptive.enabled} intervalMs=${config.adaptive.intervalMs} escalateRatio=${config.adaptive.escalateRatio} maxEscalations=${config.adaptive.maxEscalations}`,
        `waitMs: ${config.waitMs}`,
        `keepPartialOnCancel: ${config.keepPartialOnCancel}`,
        `allowOutsideWorkspace: ${config.allowOutsideWorkspace}`,
        `hostClassOverrides: ${JSON.stringify(config.hostClassOverrides)}`,
        `running: ${manager.runningCount} active, ${manager.tasks.size} tracked`,
      ]
      return text(lines.join('\n'))
    },
  }

  return [download, downloadStatus, downloadCancel, downloadProbe, downloadConfig]
}

/** Wait for a task to settle, resolving false when the budget runs out. */
export function waitFor(task, budgetMs) {
  if (task.state === 'completed' || task.state === 'failed' || task.state === 'cancelled') {
    return Promise.resolve(true)
  }
  if (budgetMs <= 0) return Promise.resolve(false)
  return new Promise((resolve) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      resolve(false)
    }, budgetMs)
    timer.unref?.()
    const check = setInterval(() => {
      if (task.state === 'completed' || task.state === 'failed' || task.state === 'cancelled') {
        if (done) return
        done = true
        clearInterval(check)
        clearTimeout(timer)
        resolve(true)
      }
    }, 100)
    check.unref?.()
  })
}
