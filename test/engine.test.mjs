/**
 * The transfer engine against a real local origin.
 *
 * Every assertion here is about bytes on disk or connections on the wire: the
 * suite never mocks the network, because the behaviour that matters is the
 * parallel ranged fetch and its recovery.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'

import { runDownload, CancelledError } from '../src/engine.js'
import { partPaths, openPayload, closePayload } from '../src/resume.js'
import { startOrigin, makeBody } from './lib/origin.mjs'
import { downloadOnce, tempDir, testConfig } from './lib/fixture.mjs'

test('a multithread transfer writes every byte to its offset', async () => {
  // Dripping the body keeps several responses open at once, so the origin can
  // observe real overlap instead of a sequence of instantly answered requests.
  const origin = await startOrigin({ size: 3 * 1024 * 1024, dripBytes: 96 * 1024, dripMs: 4 })
  const work = await tempDir()
  try {
    const { plan, result, written } = await downloadOnce({
      url: origin.url,
      target: work.target(),
      config: testConfig(),
    })
    assert.equal(plan.threads, 8)
    assert.equal(result.transferred, 3 * 1024 * 1024)
    assert.equal(result.workers, 8)
    assert.deepEqual(written, makeBody(3 * 1024 * 1024))
    assert.ok(origin.requests.every((request) => request.range !== null))
    // One probe request plus exactly one ranged request per chunk.
    assert.equal(origin.requests.length, plan.ranges.length + 1)
    assert.ok(origin.stats().peakInFlight > 1, `expected overlap, saw ${origin.stats().peakInFlight}`)
  } finally {
    await work.cleanup()
    await origin.close()
  }
})

test('a server that ignores Range falls back to one connection', async () => {
  const origin = await startOrigin({ size: 512 * 1024, ranges: false })
  const work = await tempDir()
  try {
    const { plan, result, written } = await downloadOnce({
      url: origin.url,
      target: work.target(),
      config: testConfig(),
    })
    assert.equal(plan.multithread, false)
    assert.equal(plan.ranges.length, 1)
    assert.equal(plan.threads, 1)
    assert.equal(result.transferred, 512 * 1024)
    assert.deepEqual(written, makeBody(512 * 1024))
  } finally {
    await work.cleanup()
    await origin.close()
  }
})

test('a transient failure is retried and the download still completes', async () => {
  // The probe succeeds; the first two ranged requests then fail with 500.
  const origin = await startOrigin({ size: 1024 * 1024, failAfter: 1, failCount: 2 })
  const work = await tempDir()
  try {
    const { plan, written, result } = await downloadOnce({
      url: origin.url,
      target: work.target(),
      config: testConfig({ maxRetries: 4 }),
    })
    assert.deepEqual(written, makeBody(1024 * 1024))
    assert.equal(result.transferred, 1024 * 1024)
    assert.ok(
      origin.requests.length > plan.ranges.length,
      `failed requests must be retried: ${origin.requests.length} requests for ${plan.ranges.length} chunks`,
    )
  } finally {
    await work.cleanup()
    await origin.close()
  }
})

test('a stalled chunk is abandoned after the retry budget', async () => {
  const origin = await startOrigin({
    size: 2 * 1024 * 1024,
    chunkBytes: 256 * 1024,
    hangChunk: 1,
  })
  const work = await tempDir()
  try {
    await assert.rejects(
      downloadOnce({
        url: origin.url,
        target: work.target(),
        config: testConfig({ maxRetries: 0, idleTimeoutMs: 300 }),
      }),
      /chunk 1/,
    )
  } finally {
    await work.cleanup()
    await origin.close()
  }
})

test('cancelling the signal stops the transfer and reports cancellation', async () => {
  const origin = await startOrigin({ size: 8 * 1024 * 1024, dripBytes: 4096, dripMs: 10 })
  const work = await tempDir()
  const controller = new AbortController()
  try {
    const promise = downloadOnce({
      url: origin.url,
      target: work.target(),
      config: testConfig(),
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 120)
    await assert.rejects(promise, (error) => error instanceof CancelledError || error?.code === 'CANCELLED')
  } finally {
    await work.cleanup()
    await origin.close()
  }
})

test('resume skips the chunks already recorded in state', async () => {
  const origin = await startOrigin({ size: 2 * 1024 * 1024 })
  const work = await tempDir()
  try {
    const config = testConfig()
    const target = work.target()
    const { probe, plan } = await downloadOnce({ url: origin.url, target, config })
    // A committed download leaves no payload behind, so rebuild one holding the
    // first half of the bytes, exactly as an interrupted run would.
    const paths = partPaths(target)
    const half = Math.floor(plan.ranges.length / 2)
    const completed = new Set(plan.ranges.slice(0, half).map((range) => range.index))
    await fsp.writeFile(paths.part, makeBody(plan.size).subarray(0, plan.ranges[half - 1].end + 1))
    origin.requests.length = 0
    const handle = await openPayload(paths.part, { size: plan.size, resume: true })
    try {
      const result = await runDownload({
        plan,
        config,
        handle,
        signal: new AbortController().signal,
        completed,
      })
      assert.equal(result.chunksDone, plan.ranges.length)
    } finally {
      await closePayload(handle)
    }
    // The skipped ranges were never requested a second time.
    const requested = new Set(origin.requests.map((request) => request.range))
    for (const range of plan.ranges.slice(0, half)) {
      assert.ok(!requested.has(`bytes=${range.start}-${range.end}`), `chunk ${range.index} was re-fetched`)
    }
    assert.equal(origin.requests.length, plan.ranges.length - half)
    assert.ok(probe.ranges)
  } finally {
    await work.cleanup()
    await origin.close()
  }
})

test('a changed ETag invalidates the saved state', async () => {
  const work = await tempDir()
  try {
    const target = work.target()
    const { writeState, readState, freshState, partPaths, evaluateResume } = await import('../src/resume.js')
    const { state: statePath } = partPaths(target)
    await writeState(statePath, freshState('http://x/blob', { size: 100, etag: '"v1"', chunkBytes: 1024, ranges: true }))
    const state = await readState(statePath)
    assert.equal(state.etag, '"v1"')
    const decision = evaluateResume({
      state,
      probe: { url: 'http://x/blob', ranges: true },
      size: 100,
      etag: '"v2"',
    })
    assert.equal(decision.resumable, false)
    assert.match(decision.reason, /ETag/)
  } finally {
    await work.cleanup()
  }
})

test('the payload is committed under its final name and the sidecar removed', async () => {
  const origin = await startOrigin({ size: 256 * 1024 })
  const work = await tempDir()
  try {
    const target = work.target('final.bin')
    await downloadOnce({ url: origin.url, target, config: testConfig() })
    const info = await fsp.stat(target)
    assert.equal(info.size, 256 * 1024)
    await assert.rejects(fsp.stat(`${target}.part`), { code: 'ENOENT' })
  } finally {
    await work.cleanup()
    await origin.close()
  }
})
