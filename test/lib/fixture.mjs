/** Shared helpers for building configs, temp targets and running a transfer. */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { resolveConfig } from '../../src/config.js'
import { probeResource } from '../../src/probe.js'
import { planDownload } from '../../src/planner.js'
import { runDownload } from '../../src/engine.js'
import { partPaths, openPayload, closePayload, commitPayload, freshState, writeState } from '../../src/resume.js'

/** Config overridden for fast, local, deterministic transfers. */
export function testConfig(overrides = {}) {
  return resolveConfig({
    proxy: 'direct',
    probeBytes: 64 * 1024,
    chunkBytes: 256 * 1024,
    minChunkBytes: 64 * 1024,
    multithreadThresholdBytes: 1024,
    connectTimeoutMs: 5000,
    idleTimeoutMs: 2000,
    maxRetries: 2,
    retryDelayMs: 10,
    ...overrides,
  })
}

/** A fresh temporary directory the caller removes with `cleanup`. */
export async function tempDir(prefix = 'dsh-sd-') {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  return {
    dir,
    target: (name = 'blob.bin') => path.join(dir, name),
    cleanup: () => fsp.rm(dir, { recursive: true, force: true }),
  }
}

/**
 * Run the whole pipeline (probe, plan, resume state, transfer, commit) for one
 * URL, the way `DownloadManager.transfer` does, and report what happened.
 */
export async function downloadOnce({ url, target, config, signal = new AbortController().signal, headers = {} }) {
  const probe = await probeResource({ url, config, signal, headers })
  const plan = planDownload({ probe, config })
  const { part, state: statePath } = partPaths(target)
  const state = freshState(plan.url, {
    size: plan.size,
    etag: plan.etag,
    lastModified: plan.lastModified,
    chunkBytes: config.chunkBytes,
    ranges: plan.ranges,
  })
  await writeState(statePath, state)
  const handle = await openPayload(part, { size: plan.size, resume: false })
  let result
  try {
    result = await runDownload({
      plan,
      config,
      handle,
      signal,
      headers,
      onChunkDone: (index) => {
        state.completed.push(index)
      },
    })
  } finally {
    await closePayload(handle)
  }
  await commitPayload(part, target)
  const written = await fsp.readFile(target)
  return { probe, plan, state, result, written }
}
