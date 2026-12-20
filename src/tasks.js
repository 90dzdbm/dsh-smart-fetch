/**
 * Download tasks: the orchestration layer between the tools and the engine.
 *
 * A task owns a URL, a destination, a plan and a lifecycle. Tasks run in the
 * background so a long transfer does not block the agent's turn, and a
 * concurrency gate keeps many parallel downloads from starving the host.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'

import { probeResource } from './probe.js'
import { planDownload, describePlan, splitIntoChunks, chooseChunkBytes } from './planner.js'
import { runDownload, CancelledError, RangeUnsupportedError } from './engine.js'
import {
  partPaths,
  readState,
  writeState,
  evaluateResume,
  freshState,
  completedBytes,
  openPayload,
  closePayload,
  commitPayload,
  discardPartial,
  fileSize,
} from './resume.js'
import { nextTaskId, formatBytes, formatRate, formatDuration } from './util.js'

export const TASK_STATES = ['queued', 'probing', 'running', 'completed', 'failed', 'cancelled']

/** Serialise persistence of one task's sidecar so writes never interleave. */
function createWriter(statePath, state) {
  let chain = Promise.resolve()
  return (immediate = false) => {
    if (!immediate) return
    chain = chain.then(() => writeState(statePath, state)).catch(() => {})
    return chain
  }
}

export class DownloadTask {
  constructor({ url, target, config, env, headers, options, manager }) {
    this.id = nextTaskId()
    this.url = url
    this.target = target
    this.config = config
    this.env = env
    this.headers = headers ?? {}
    this.options = options ?? {}
    this.manager = manager
    this.state = 'queued'
    this.createdAt = new Date().toISOString()
    this.startedAt = undefined
    this.finishedAt = undefined
    this.plan = undefined
    this.probe = undefined
    this.progress = { transferred: 0, total: undefined, percent: undefined, rate: 0, elapsedMs: 0 }
    this.error = undefined
    this.resumed = false
    this.escalations = []
    this.controller = new AbortController()
    this.promise = undefined
  }

  get signal() {
    return this.controller.signal
  }

  /** Cancel the task; a queued task cancels without ever starting. */
  cancel(reason = 'cancelled by the agent') {
    if (this.state === 'completed' || this.state === 'failed' || this.state === 'cancelled') return false
    this.cancelReason = reason
    this.controller.abort()
    if (this.state === 'queued') this.finish('cancelled')
    return true
  }

  finish(state) {
    this.state = state
    this.finishedAt = new Date().toISOString()
    this.manager.settled(this)
  }

  toJSON() {
    return {
      id: this.id,
      state: this.state,
      url: this.url,
      target: this.target,
      resumed: this.resumed,
      plan: this.plan === undefined
        ? undefined
        : {
            networkClass: this.plan.networkClass,
            hint: this.plan.hint,
            threads: this.plan.threads,
            ceiling: this.plan.ceiling,
            multithread: this.plan.multithread,
            size: this.plan.size,
            ranged: this.plan.ranged,
            chunks: this.plan.ranges.length,
            reasons: this.plan.reasons,
            route: this.plan.route?.kind,
          },
      progress: { ...this.progress },
      escalations: [...this.escalations],
      error: this.error,
      createdAt: this.createdAt,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
    }
  }
}

export class DownloadManager {
  constructor({ config, env = process.env, logger }) {
    this.config = config
    this.env = env
    this.logger = logger
    this.tasks = new Map()
    this.active = 0
    this.waiters = []
  }

  get runningCount() {
    let count = 0
    for (const task of this.tasks.values()) {
      if (task.state === 'probing' || task.state === 'running') count += 1
    }
    return count
  }

  list() {
    return [...this.tasks.values()].map((task) => task.toJSON())
  }

  get(id) {
    return this.tasks.get(id)
  }

  settled(task) {
    this.active = Math.max(0, this.active - 1)
    const next = this.waiters.shift()
    if (next !== undefined) next()
  }

  async acquire() {
    if (this.active < this.config.maxConcurrentTasks) {
      this.active += 1
      return
    }
    await new Promise((resolve) => this.waiters.push(resolve))
    this.active += 1
  }

  /** Drop finished tasks once the registry grows large. */
  prune(keep = 50) {
    const finished = [...this.tasks.values()].filter(
      (task) => task.state === 'completed' || task.state === 'failed' || task.state === 'cancelled',
    )
    if (finished.length <= keep) return
    for (const task of finished.slice(0, finished.length - keep)) this.tasks.delete(task.id)
  }

  /**
   * Create a task and start it.
   *
   * With `wait: true` the caller awaits completion; otherwise the promise is
   * left running and the caller receives the queued task immediately.
   */
  create({ url, target, headers, options }) {
    const task = new DownloadTask({
      url,
      target,
      config: this.config,
      env: this.env,
      headers,
      options,
      manager: this,
    })
    this.tasks.set(task.id, task)
    this.prune()
    task.promise = this.execute(task).catch((error) => {
      task.error = { message: error?.message ?? String(error), code: error?.code }
      if (task.state !== 'cancelled') task.finish('failed')
    })
    return task
  }

  async execute(task) {
    try {
      await this.acquire()
    } catch (error) {
      task.error = { message: error?.message ?? String(error) }
      task.finish('failed')
      return
    }
    if (task.signal.aborted) {
      task.finish('cancelled')
      return
    }
    task.state = 'probing'
    task.startedAt = new Date().toISOString()
    try {
      await this.transfer(task)
    } catch (error) {
      if (error instanceof CancelledError || task.signal.aborted) {
        task.state = 'cancelled'
        task.error = task.cancelReason === undefined ? undefined : { message: task.cancelReason, code: 'CANCELLED' }
        await this.afterCancel(task)
        task.finish('cancelled')
        return
      }
      task.error = { message: error?.message ?? String(error), code: error?.code }
      task.finish('failed')
    }
  }

  async afterCancel(task) {
    if (this.config.keepPartialOnCancel) return
    try {
      await discardPartial(task.target)
    } catch {}
  }

  async transfer(task) {
    const probe = await probeResource({
      url: task.url,
      config: task.config,
      signal: task.signal,
      headers: task.headers,
    })
    task.probe = probe
    task.state = 'running'

    let plan = planDownload({ probe, config: task.config })
    if (task.options.threads !== undefined) {
      plan = this.applyThreadOverride(plan, task.options.threads, probe, task.config)
    }
    if (task.options.singleThread === true) {
      plan = this.applyThreadOverride(plan, 1, probe, task.config)
    } else if (task.options.multithread === true && plan.threads === 1 && probe.ranges) {
      plan = this.applyThreadOverride(plan, plan.ceiling, probe, task.config)
    }
    task.plan = plan

    this.logger?.debug?.(`[dsh-smart-download] ${task.id} ${describePlan(plan, task.config)}`)

    const { part, state: statePath } = partPaths(task.target)
    await fsp.mkdir(path.dirname(task.target), { recursive: true })

    const existing = task.options.resume === false ? undefined : await readState(statePath)
    const decision = evaluateResume({
      state: existing,
      probe,
      size: plan.size,
      etag: plan.etag,
      lastModified: plan.lastModified,
    })
    const resuming = existing !== undefined && decision.resumable && plan.multithread
    if (existing !== undefined && !decision.resumable) {
      this.logger?.debug?.(`[dsh-smart-download] ${task.id} not resuming: ${decision.reason}`)
    }

    const state = resuming
      ? existing
      : freshState(plan.url, {
          size: plan.size,
          etag: plan.etag,
          lastModified: plan.lastModified,
          chunkBytes: plan.chunkBytes,
          ranges: plan.ranges.map((range) => ({ index: range.index, start: range.start, end: range.end, length: range.length })),
        })
    state.url = plan.url
    state.size = plan.size
    state.etag = plan.etag
    state.lastModified = plan.lastModified
    state.chunkBytes = plan.chunkBytes
    state.ranges = plan.ranges.map((range) => ({ index: range.index, start: range.start, end: range.end, length: range.length }))

    // A resumed plan may have a different chunking than the saved one; keep only
    // chunks whose recorded span still matches.
    let completed = new Set()
    if (resuming) {
      const saved = new Map((existing.ranges ?? []).map((range) => [range.index, range]))
      for (const range of plan.ranges) {
        const prior = saved.get(range.index)
        if (prior !== undefined && prior.start === range.start && prior.end === range.end && existing.completed.includes(range.index)) {
          completed.add(range.index)
        }
      }
      const already = completedBytes({ ...existing, completed: [...completed] }, plan.ranges)
      if (already > 0) {
        task.resumed = true
        task.progress.transferred = already
      }
    }
    state.completed = [...completed]
    state.bytes = completedBytes(state, plan.ranges)

    const handle = await openPayload(part, { size: plan.size, resume: resuming })
    const persist = createWriter(statePath, state)
    await writeState(statePath, state)

    try {
      const result = await runDownload({
        plan,
        config: task.config,
        handle,
        signal: task.signal,
        env: task.env,
        completed,
        headers: task.headers,
        onProgress: (snapshot) => {
          task.progress = snapshot
        },
        onChunkDone: (index, snapshot) => {
          if (!state.completed.includes(index)) state.completed.push(index)
          state.bytes = completedBytes(state, plan.ranges)
          task.progress = snapshot
          persist(true)
        },
        onEscalate: (event) => {
          task.escalations.push(event)
        },
      })
      task.progress = result
    } finally {
      await closePayload(handle)
    }

    const written = await fileSize(part)
    if (plan.size !== undefined && written !== plan.size) {
      throw new Error(`downloaded ${formatBytes(written)} but the resource is ${formatBytes(plan.size)}`)
    }
    await commitPayload(part, task.target)
    try {
      await fsp.rm(statePath, { force: true })
    } catch {}
    task.progress = { ...task.progress, transferred: plan.size ?? task.progress.transferred }
    task.finish('completed')
  }

  applyThreadOverride(plan, threads, probe, config) {
    const wanted = Math.max(1, Math.min(Math.floor(threads), config.threads.max))
    const reasons = [...plan.reasons, `thread count overridden to ${wanted}`]
    if (wanted === 1 || !probe.ranges || plan.size === undefined) {
      return { ...plan, threads: 1, multithread: false, ranges: plan.ranges, reasons }
    }
    const chunkBytes = chooseChunkBytes(plan.size, wanted, config)
    const ranges = splitIntoChunks(plan.size, chunkBytes)
    const count = Math.max(1, Math.min(wanted, ranges.length))
    return { ...plan, threads: count, multithread: count > 1, ranges, reasons }
  }
}

/** Render one task as compact text for a tool result. */
export function formatTaskLine(task) {
  const view = task.toJSON !== undefined ? task.toJSON() : task
  const percent = view.progress?.percent
  const bits = [
    `${view.id}`,
    view.state,
    percent === undefined ? formatBytes(view.progress?.transferred ?? 0) : `${percent.toFixed(1)}%`,
  ]
  if (view.progress?.total !== undefined) bits.push(`of ${formatBytes(view.progress.total)}`)
  if (view.state === 'running' && view.progress?.rate > 0) bits.push(formatRate(view.progress.rate))
  if (view.state === 'running' && view.plan !== undefined) bits.push(`${view.plan.threads} conn`)
  if (view.error !== undefined) bits.push(`error=${view.error.message}`)
  return bits.join(' ')
}

/** Render a finished task as a multi-line report. */
export function formatTaskReport(task) {
  const view = task.toJSON !== undefined ? task.toJSON() : task
  const lines = [`task ${view.id}: ${view.state}`]
  lines.push(`url: ${view.url}`)
  lines.push(`saved to: ${view.target}`)
  if (view.plan !== undefined) {
    lines.push(
      `network: ${view.plan.networkClass}${view.plan.hint === undefined ? '' : ` (host hint: ${view.plan.hint})`} via ${view.plan.route ?? 'direct'}`,
    )
    lines.push(`threads: ${view.plan.threads}${view.plan.ceiling !== view.plan.threads ? ` (ceiling ${view.plan.ceiling})` : ''}`)
    lines.push(`size: ${view.plan.size === undefined ? 'unknown' : formatBytes(view.plan.size)}`)
    if (view.plan.reasons?.length > 0) lines.push(`why: ${view.plan.reasons.join('; ')}`)
  }
  if (view.progress?.transferred > 0) {
    // A finished transfer is described by its average rate: the instantaneous
    // meter reads the tail of its window, which is near empty once the last
    // chunk lands, so a 7-second 10 MB download would otherwise report KB/s.
    const averageRate = view.progress.elapsedMs > 0
      ? (view.progress.transferred * 1000) / view.progress.elapsedMs
      : view.progress.rate
    const rate = view.state === 'running' ? view.progress.rate : averageRate
    lines.push(
      `transferred: ${formatBytes(view.progress.transferred)} in ${formatDuration(view.progress.elapsedMs)} at ${formatRate(rate)}`,
    )
  }
  if (view.resumed) lines.push('resumed: yes')
  if (view.escalations?.length > 0) {
    lines.push(`escalations: ${view.escalations.map((event) => `${event.from}->${event.to}`).join(', ')}`)
  }
  if (view.error !== undefined) lines.push(`error: ${view.error.message}`)
  return lines.join('\n')
}
