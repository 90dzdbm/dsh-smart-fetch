/**
 * Durable download state: the `.part` payload plus a `.part.json` sidecar.
 *
 * Resuming across sessions is a promise of this plugin, so the sidecar records
 * everything needed to decide whether the bytes on disk still match the
 * resource: URL, validators, size and the completed chunk list. The sidecar is
 * written atomically so a crash mid-write cannot corrupt a resumable state.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

export const PART_SUFFIX = '.part'
export const STATE_SUFFIX = '.part.json'

export function partPaths(target) {
  return { part: `${target}${PART_SUFFIX}`, state: `${target}${STATE_SUFFIX}` }
}

function emptyState(url) {
  return {
    version: 1,
    url,
    etag: undefined,
    lastModified: undefined,
    size: undefined,
    chunkBytes: undefined,
    ranges: undefined,
    completed: [],
    bytes: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

/** Read a sidecar, returning `undefined` when it is missing or unreadable. */
export async function readState(statePath) {
  let text
  try {
    text = await fsp.readFile(statePath, 'utf8')
  } catch {
    return undefined
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1) return undefined
  if (!Array.isArray(parsed.completed)) parsed.completed = []
  if (typeof parsed.bytes !== 'number' || !Number.isFinite(parsed.bytes)) parsed.bytes = 0
  return parsed
}

/** Write a sidecar through a temporary file so readers never see a partial one. */
export async function writeState(statePath, state) {
  state.updatedAt = new Date().toISOString()
  const temp = `${statePath}.${process.pid}.tmp`
  const text = `${JSON.stringify(state, null, 2)}\n`
  await fsp.writeFile(temp, text, 'utf8')
  await fsp.rename(temp, statePath)
}

/**
 * Decide whether an existing partial download can be continued.
 *
 * Returns `{ resumable: false, reason }` unless every check passes, so a
 * caller never silently appends bytes from a different version of the file.
 */
export function evaluateResume({ state, probe, size, etag, lastModified }) {
  if (state === undefined) return { resumable: false, reason: 'no saved state' }
  if (!probe.ranges) return { resumable: false, reason: 'the server does not accept byte ranges' }
  if (state.url !== probe.url) {
    return { resumable: false, reason: `saved state belongs to ${state.url}` }
  }
  if (size !== undefined && state.size !== undefined && size !== state.size) {
    return { resumable: false, reason: `size changed from ${state.size} to ${size}` }
  }
  if (etag !== undefined && state.etag !== undefined && etag !== state.etag) {
    return { resumable: false, reason: 'ETag changed' }
  }
  if (
    lastModified !== undefined &&
    state.lastModified !== undefined &&
    lastModified !== state.lastModified
  ) {
    return { resumable: false, reason: 'Last-Modified changed' }
  }
  if (state.size === undefined && size !== undefined) {
    return { resumable: false, reason: 'saved state has no size to verify against' }
  }
  return { resumable: true }
}

export function freshState(url, { size, etag, lastModified, chunkBytes, ranges }) {
  const state = emptyState(url)
  state.size = size
  state.etag = etag
  state.lastModified = lastModified
  state.chunkBytes = chunkBytes
  state.ranges = ranges
  return state
}

/** Sum the completed chunk lengths recorded in a state. */
export function completedBytes(state, ranges) {
  if (!Array.isArray(ranges) || ranges.length === 0) return state.bytes ?? 0
  const done = new Set(state.completed)
  let total = 0
  for (const range of ranges) {
    if (done.has(range.index)) total += range.length ?? 0
  }
  return total
}

/**
 * Prepare the payload file for writing.
 *
 * A fresh download truncates; a resume opens for update and leaves existing
 * bytes in place. `sparse` pre-sizing is used only when the final size is
 * known, so a partial file still reports the true progress on disk.
 */
export async function openPayload(partPath, { size, resume }) {
  const handle = await fsp.open(partPath, resume ? 'r+' : 'w+')
  if (!resume && size !== undefined && size > 0) {
    try {
      await handle.truncate(size)
    } catch {
      // Filesystems that reject sparse pre-sizing still accept sequential writes.
    }
  }
  return handle
}

/** fsync and close a payload handle, tolerating a closed handle. */
export async function closePayload(handle) {
  if (handle === undefined || handle === null) return
  try {
    await handle.sync()
  } catch {}
  try {
    await handle.close()
  } catch {}
}

/** Remove the sidecar and payload for a target, ignoring missing files. */
export async function discardPartial(target) {
  const { part, state } = partPaths(target)
  for (const file of [state, part]) {
    try {
      await fsp.rm(file, { force: true })
    } catch {}
  }
}

/** Move the finished payload onto its final name. */
export async function commitPayload(partPath, target) {
  try {
    await fsp.rename(partPath, target)
    return true
  } catch (error) {
    if (error?.code === 'EXDEV' || error?.code === 'EPERM' || error?.code === 'EACCES') {
      await fsp.copyFile(partPath, target)
      await fsp.rm(partPath, { force: true })
      return true
    }
    throw error
  }
}

/** Size of an existing file, or `undefined` when it does not exist. */
export async function fileSize(file) {
  try {
    const info = await fsp.stat(file)
    return info.isFile() ? info.size : undefined
  } catch {
    return undefined
  }
}

export function ensureDirectorySync(directory) {
  fs.mkdirSync(directory, { recursive: true })
}

export function joinTarget(directory, filename) {
  return path.join(directory, filename)
}
