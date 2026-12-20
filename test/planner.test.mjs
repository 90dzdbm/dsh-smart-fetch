/**
 * The network classifier and the thread planner.
 *
 * These are the decisions the plugin exists for, so they are asserted
 * directly: a domestic direct host must settle on 8 connections, a shaped
 * overseas host must escalate to 32 or 64, and a server without range support
 * must fall back to one connection whatever the class says.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  classifyNetwork,
  hostClassHint,
  describeProxy,
  SEVERE_RATE_BPS,
  FAST_RATE_BPS,
} from '../src/probe.js'
import { chooseChunkBytes, decideThreads, planDownload, splitIntoChunks, splitRanges } from '../src/planner.js'
import { resolveConfig, threadsForClass, ConfigError, DEFAULT_CONFIG } from '../src/config.js'

/** A sample fast enough and long enough to count as a measurement. */
function sample(bytesPerSecond) {
  return { bytes: 256 * 1024, elapsedMs: 1000, bytesPerSecond, firstByteMs: 20 }
}

test('a domestic mirror on a direct route gets 8 connections', () => {
  const config = resolveConfig({})
  const classification = classifyNetwork({
    hostname: 'registry.npmmirror.com',
    routeKind: 'direct',
    sample: sample(12 * 1024 * 1024),
  })
  assert.equal(classification.networkClass, 'direct')
  assert.equal(classification.hint, 'direct')
  assert.equal(threadsForClass(config, classification.networkClass), 8)
})

test('github through a proxy escalates to 32 or more', () => {
  const config = resolveConfig({})
  const classification = classifyNetwork({
    hostname: 'objects.githubusercontent.com',
    routeKind: 'tunnel',
    sample: sample(900 * 1024),
  })
  assert.equal(classification.networkClass, 'severe')
  assert.ok(threadsForClass(config, classification.networkClass) >= 32)
  assert.equal(threadsForClass(config, classification.networkClass), 64)
})

test('a shaped link wins over an optimistic host hint', () => {
  const classification = classifyNetwork({
    hostname: 'registry.npmmirror.com',
    routeKind: 'direct',
    sample: sample(SEVERE_RATE_BPS / 2),
  })
  assert.equal(classification.networkClass, 'severe')
  assert.ok(classification.reasons.some((reason) => reason.includes('shaped')))
})

test('a fast unknown host is not treated as severe', () => {
  const classification = classifyNetwork({
    hostname: 'example.invalid',
    routeKind: 'direct',
    sample: sample(FAST_RATE_BPS * 2),
  })
  assert.equal(classification.networkClass, 'direct')
})

test('a proxied route never classifies as direct', () => {
  const classification = classifyNetwork({
    hostname: 'registry.npmmirror.com',
    routeKind: 'tunnel',
    sample: sample(FAST_RATE_BPS * 2),
  })
  assert.equal(classification.networkClass, 'proxied')
})

test('an unmeasured unknown direct host defaults to direct', () => {
  const classification = classifyNetwork({ hostname: 'example.invalid', routeKind: 'direct' })
  assert.equal(classification.networkClass, 'direct')
})

test('host overrides win over the built-in tables', () => {
  const hint = hostClassHint('mirror.example.com', { 'mirror.example.com': 'severe' })
  assert.equal(hint, 'severe')
  assert.equal(hostClassHint('sub.registry.npmmirror.com'), 'direct')
  assert.equal(hostClassHint('raw.githubusercontent.com'), 'severe')
  assert.equal(hostClassHint('unknown.invalid'), undefined)
})

test('a server without range support forces a single connection', () => {
  const config = resolveConfig({})
  const decision = decideThreads({
    probe: { networkClass: 'severe', ranges: false, size: 100 * 1024 * 1024, reasons: [] },
    config,
  })
  assert.equal(decision.threads, 1)
  assert.ok(decision.reasons.some((reason) => reason.includes('does not accept byte ranges')))
})

test('a small resource is downloaded on one connection', () => {
  const config = resolveConfig({ multithreadThresholdBytes: 4 * 1024 * 1024 })
  const decision = decideThreads({
    probe: { networkClass: 'direct', ranges: true, size: 1024, reasons: [] },
    config,
  })
  assert.equal(decision.threads, 1)
  assert.ok(decision.reasons.some((reason) => reason.includes('below the')))
})

test('the thread count is capped by how many whole chunks fit', () => {
  const config = resolveConfig({ minChunkBytes: 1024 * 1024, multithreadThresholdBytes: 0 })
  const decision = decideThreads({
    probe: { networkClass: 'severe', ranges: true, size: 3 * 1024 * 1024, reasons: [] },
    config,
  })
  assert.equal(decision.threads, 3)
  assert.equal(decision.ceiling, 64)
})

test('a multithread plan splits the file into bounded chunks', () => {
  const config = resolveConfig({ chunkBytes: 1024 * 1024, minChunkBytes: 64 * 1024 })
  const plan = planDownload({
    probe: { url: 'http://x/y', networkClass: 'direct', ranges: true, size: 5 * 1024 * 1024, reasons: [] },
    config,
  })
  assert.equal(plan.multithread, true)
  assert.equal(plan.threads, 8)
  // Eight connections need eight slices, so the chunk shrinks to fit them all.
  assert.equal(plan.ranges.length, 8)
  assert.equal(plan.chunkBytes, 640 * 1024)
  assert.equal(plan.ranges[0].start, 0)
  assert.equal(plan.ranges.at(-1).end, 5 * 1024 * 1024 - 1)
})

test('a resource smaller than one chunk still feeds every connection', () => {
  // 5.5 MB with an 8 MB chunk used to plan 6 threads and hand out 1 range,
  // leaving five workers with nothing to claim.
  const config = resolveConfig({})
  const size = 5825770
  const plan = planDownload({
    probe: { url: 'http://x/y', networkClass: 'direct', ranges: true, size, reasons: [] },
    config,
  })
  assert.ok(plan.threads > 1)
  assert.equal(plan.threads, plan.ranges.length)
  assert.equal(plan.ranges.at(-1).end, size - 1)
  const covered = plan.ranges.reduce((sum, range) => sum + range.length, 0)
  assert.equal(covered, size)
})

test('chunk sizing respects both the floor and the ceiling', () => {
  const config = resolveConfig({ chunkBytes: 8 * 1024 * 1024, minChunkBytes: 1024 * 1024 })
  // A tiny file cannot shred into sub-minimum slices.
  assert.equal(chooseChunkBytes(3 * 1024 * 1024, 64, config), 1024 * 1024)
  // A huge file keeps the configured chunk instead of one giant range.
  assert.equal(chooseChunkBytes(1024 * 1024 * 1024, 8, config), 8 * 1024 * 1024)
  // In between, the chunk is exactly one slice per connection.
  assert.equal(chooseChunkBytes(8 * 1024 * 1024, 4, config), 2 * 1024 * 1024)
})

test('a single-connection plan covers the whole file in one range', () => {
  const config = resolveConfig({})
  const plan = planDownload({
    probe: { url: 'http://x/y', networkClass: 'direct', ranges: false, size: 4096, reasons: [] },
    config,
  })
  assert.equal(plan.multithread, false)
  assert.equal(plan.threads, 1)
  assert.deepEqual(plan.ranges, [{ index: 0, start: 0, end: 4095, length: 4096 }])
})

test('chunk splitting covers every byte exactly once', () => {
  const chunks = splitIntoChunks(10, 4)
  assert.deepEqual(
    chunks.map((chunk) => [chunk.start, chunk.end]),
    [[0, 3], [4, 7], [8, 9]],
  )
  const ranges = splitRanges(10, 3)
  assert.equal(ranges.reduce((sum, range) => sum + range.length, 0), 10)
})

test('an unknown size still produces one open-ended range', () => {
  const config = resolveConfig({})
  const plan = planDownload({
    probe: { url: 'http://x/y', networkClass: 'direct', ranges: true, size: undefined, reasons: [] },
    config,
  })
  assert.equal(plan.multithread, false)
  assert.equal(plan.ranges.length, 1)
  assert.equal(plan.ranges[0].end, undefined)
})

test('the proxy setting is described without touching the network', () => {
  assert.equal(describeProxy('https://example.com/', resolveConfig({ proxy: 'direct' })).used, false)
  const explicit = describeProxy('https://example.com/', resolveConfig({ proxy: 'http://127.0.0.1:7890' }))
  assert.equal(explicit.used, true)
  assert.equal(explicit.proxy.port, 7890)
})

test('config rejects unknown keys and out-of-range values', () => {
  assert.throws(() => resolveConfig({ nope: 1 }), ConfigError)
  assert.throws(() => resolveConfig({ threads: { direct: 0 } }), ConfigError)
  assert.throws(() => resolveConfig({ proxy: 'socks5://x' }), ConfigError)
  assert.throws(() => resolveConfig({ adaptive: { escalateRatio: 1 } }), ConfigError)
  assert.throws(() => resolveConfig({ threads: { severe: 200 } }), ConfigError)
  // `threads.max` is a ceiling, not a range: a larger per-class value is clamped.
  const config = resolveConfig({ threads: { proxied: 100, max: 32 } })
  assert.equal(config.threads.proxied, 32)
  assert.equal(config.threads.direct, 8)
})

test('the default config matches the documented thread policy', () => {
  assert.equal(DEFAULT_CONFIG.threads.direct, 8)
  assert.equal(DEFAULT_CONFIG.threads.proxied, 32)
  assert.equal(DEFAULT_CONFIG.threads.severe, 64)
})
