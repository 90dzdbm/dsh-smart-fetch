/**
 * Durable download state: the sidecar, the payload, and the resumability rules.
 *
 * A wrong answer here silently corrupts a resumed file, so every rejection
 * reason is asserted explicitly.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'

import {
  PART_SUFFIX,
  STATE_SUFFIX,
  partPaths,
  readState,
  writeState,
  evaluateResume,
  freshState,
  completedBytes,
  openPayload,
  closePayload,
  discardPartial,
  commitPayload,
  fileSize,
} from '../src/resume.js'
import { tempDir } from './lib/fixture.mjs'

test('the payload and sidecar sit beside the target name', () => {
  const paths = partPaths('C:/tmp/blob.bin')
  assert.equal(PART_SUFFIX, '.part')
  assert.equal(STATE_SUFFIX, '.part.json')
  assert.equal(paths.part, 'C:/tmp/blob.bin.part')
  assert.equal(paths.state, 'C:/tmp/blob.bin.part.json')
})

test('a sidecar survives a write and read round trip', async () => {
  const work = await tempDir()
  try {
    const { state: statePath } = partPaths(work.target())
    const state = freshState('http://origin/blob.bin', {
      size: 1024,
      etag: '"v1"',
      chunkBytes: 256,
      ranges: true,
    })
    state.completed.push(0, 1)
    state.bytes = 512
    await writeState(statePath, state)
    const read = await readState(statePath)
    assert.equal(read.version, 1)
    assert.equal(read.url, 'http://origin/blob.bin')
    assert.equal(read.size, 1024)
    assert.equal(read.etag, '"v1"')
    assert.equal(read.chunkBytes, 256)
    assert.deepEqual(read.completed, [0, 1])
    assert.equal(typeof read.updatedAt, 'string')
  } finally {
    await work.cleanup()
  }
})

test('a missing or damaged sidecar reads as undefined', async () => {
  const work = await tempDir()
  try {
    const { state: statePath } = partPaths(work.target())
    assert.equal(await readState(statePath), undefined)
    await fsp.writeFile(statePath, 'not json')
    assert.equal(await readState(statePath), undefined)
    await fsp.writeFile(statePath, JSON.stringify({ version: 9 }))
    assert.equal(await readState(statePath), undefined)
  } finally {
    await work.cleanup()
  }
})

test('a sidecar write leaves no temporary file behind', async () => {
  const work = await tempDir()
  try {
    const { state: statePath } = partPaths(work.target())
    const state = freshState('http://origin/a', { size: 10 })
    await writeState(statePath, state)
    await writeState(statePath, state)
    const names = await fsp.readdir(work.dir)
    assert.deepEqual(names, ['blob.bin.part.json'])
  } finally {
    await work.cleanup()
  }
})

test('resume is refused whenever the bytes on disk cannot be trusted', () => {
  const state = {
    url: 'http://origin/blob.bin',
    size: 100,
    etag: '"v1"',
    lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
  }
  const base = { probe: { url: state.url, ranges: true }, size: 100, etag: '"v1"' }
  assert.deepEqual(evaluateResume({ ...base, state }), { resumable: true })

  const noState = evaluateResume({ ...base, state: undefined })
  assert.equal(noState.resumable, false)
  assert.match(noState.reason, /no saved state/)

  const noRanges = evaluateResume({ ...base, state, probe: { url: state.url, ranges: false } })
  assert.equal(noRanges.resumable, false)
  assert.match(noRanges.reason, /byte ranges/)

  const otherUrl = evaluateResume({ ...base, state: { ...state, url: 'http://other/x' } })
  assert.equal(otherUrl.resumable, false)
  assert.match(otherUrl.reason, /belongs to/)

  const resized = evaluateResume({ ...base, state, size: 200 })
  assert.equal(resized.resumable, false)
  assert.match(resized.reason, /size changed/)

  const revalidated = evaluateResume({ ...base, state, etag: '"v2"' })
  assert.equal(revalidated.resumable, false)
  assert.match(revalidated.reason, /ETag changed/)

  const touched = evaluateResume({ ...base, state, lastModified: 'Tue, 02 Jan 2024 00:00:00 GMT' })
  assert.equal(touched.resumable, false)
  assert.match(touched.reason, /Last-Modified changed/)

  const unverifiable = evaluateResume({ ...base, state: { url: state.url, completed: [] } })
  assert.equal(unverifiable.resumable, false)
  assert.match(unverifiable.reason, /no size/)
})

test('completed bytes count only ranges recorded as done', () => {
  const ranges = [
    { index: 0, start: 0, end: 99, length: 100 },
    { index: 1, start: 100, end: 199, length: 100 },
    { index: 2, start: 200, end: 299, length: 100 },
  ]
  assert.equal(completedBytes({ completed: [0, 2] }, ranges), 200)
  assert.equal(completedBytes({ completed: [], bytes: 42 }, ranges), 0)
  assert.equal(completedBytes({ completed: [], bytes: 42 }, undefined), 42)
})

test('a fresh payload is pre-sized and a resumed one keeps its bytes', async () => {
  const work = await tempDir()
  try {
    const { part } = partPaths(work.target())
    const fresh = await openPayload(part, { size: 4096, resume: false })
    await closePayload(fresh)
    assert.equal((await fsp.stat(part)).size, 4096)

    await fsp.writeFile(part, Buffer.from('keep-me'))
    const resumed = await openPayload(part, { size: 4096, resume: true })
    await closePayload(resumed)
    assert.equal(await fsp.readFile(part, 'utf8'), 'keep-me')
  } finally {
    await work.cleanup()
  }
})

test('committing renames the payload and a discard removes both files', async () => {
  const work = await tempDir()
  try {
    const target = work.target('final.bin')
    const { part, state } = partPaths(target)
    await fsp.writeFile(part, 'payload')
    await fsp.writeFile(state, '{}')
    assert.equal(await commitPayload(part, target), true)
    assert.equal(await fsp.readFile(target, 'utf8'), 'payload')
    assert.equal(await fileSize(part), undefined)

    await fsp.writeFile(part, 'payload')
    await discardPartial(target)
    assert.equal(await fileSize(part), undefined)
    assert.equal(await fileSize(state), undefined)
    assert.equal(await fileSize(target), 7)
  } finally {
    await work.cleanup()
  }
})

test('committing a payload that does not exist fails loudly', async () => {
  const work = await tempDir()
  try {
    await assert.rejects(commitPayload(partPaths(work.target()).part, work.target()), { code: 'ENOENT' })
  } finally {
    await work.cleanup()
  }
})

