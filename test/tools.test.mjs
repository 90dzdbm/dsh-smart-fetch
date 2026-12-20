/**
 * The agent-facing tools, exercised against a real local origin.
 *
 * These assertions cover the contract the agent actually sees: the rendered
 * text, the workspace guard, the background/cancel path, and the fact that a
 * finished download leaves the exact bytes of the resource on disk.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { createTools, waitFor } from '../src/tools.js'
import { DownloadManager } from '../src/tasks.js'
import { apply } from '../index.js'
import { startOrigin, makeBody } from './lib/origin.mjs'
import { tempDir, testConfig } from './lib/fixture.mjs'

/** A stand-in DSH context that reports one session directory. */
function fakeContext(dir) {
  const registered = []
  return {
    registered,
    ctx: {
      tools: { register: (tool) => registered.push(tool) },
      workingDirectory: { ensure: async () => dir },
      logger: {},
      effect: () => () => {},
    },
  }
}

/** Wire the tools the way index.js does, for one config. */
function build(dir, configOverrides = {}) {
  const { ctx, registered } = fakeContext(dir)
  const config = testConfig(configOverrides)
  const manager = new DownloadManager({ config, env: {} })
  const tools = createTools({ ctx, getConfig: () => config, manager, logger: {} })
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  return { config, manager, tools, registered, byName }
}

const exec = { agent: 'agent-1', signal: new AbortController().signal }

test('every tool declares a schema, a renderer and a description', () => {
  const { tools } = build('C:/tmp/never-used')
  assert.equal(tools.length, 5)
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['download', 'download_status', 'download_cancel', 'download_probe', 'download_config'],
  )
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 20, tool.name + ' needs a real description')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(tool.output.schema.type, 'object')
    assert.deepEqual(tool.output.render({}, { text: 'hello' }), [{ type: 'text', text: 'hello' }])
    assert.equal(typeof tool.execute, 'function')
  }
  const download = tools[0]
  assert.deepEqual(download.parameters.required, ['url'])
})

test('a download writes the resource and reports why that thread count', async () => {
  const origin = await startOrigin({ size: 3 * 1024 * 1024, dripBytes: 64 * 1024, dripMs: 3 })
  const work = await tempDir()
  try {
    const { byName } = build(work.dir)
    const result = await byName.get('download').execute({ url: origin.url }, exec)
    assert.match(result.text, /^task sd[a-z0-9]+-[a-z0-9]+: completed$/m)
    assert.match(result.text, /threads: 8\b/)
    assert.match(result.text, /network: direct/)
    assert.match(result.text, /saved to: /)
    assert.deepEqual(await fsp.readFile(path.join(work.dir, 'blob.bin')), makeBody(3 * 1024 * 1024))
  } finally {
    await work.cleanup()
    await origin.close()
  }
})

test('a forced thread count overrides the automatic decision', async () => {
  const origin = await startOrigin({ size: 2 * 1024 * 1024, dripBytes: 128 * 1024, dripMs: 3 })
  const work = await tempDir()
  try {
    const { byName } = build(work.dir)
    const result = await byName.get('download').execute({ url: origin.url, threads: 3 }, exec)
    assert.match(result.text, /threads: 3\b/)
    assert.deepEqual(await fsp.readFile(path.join(work.dir, 'blob.bin')), makeBody(2 * 1024 * 1024))
  } finally {
    await work.cleanup()
    await origin.close()
  }
})

test('a destination outside the session workspace is refused', async () => {
  const work = await tempDir()
  try {
    const { byName } = build(work.dir)
    await assert.rejects(
      byName.get('download').execute({ url: 'http://127.0.0.1:9/x.bin', target: '../escape.bin' }, exec),
      /outside the session workspace/,
    )
    await assert.rejects(
      byName.get('download').execute({ url: 'http://127.0.0.1:9/x.bin', target: 'C:/Windows/x.bin' }, exec),
      /outside the session workspace/,
    )
  } finally {
    await work.cleanup()
  }
})

test('a filename cannot walk out of the workspace either', async () => {
  const origin = await startOrigin({ size: 64 * 1024 })
  const work = await tempDir()
  try {
    const { byName } = build(work.dir)
    await byName.get('download').execute({ url: origin.url, filename: '../../escape.bin' }, exec)
    const names = await fsp.readdir(work.dir)
    // Separators and a leading dot-run are flattened, so the file lands here.
    assert.deepEqual(names, ['_.._escape.bin'])
  } finally {
    await work.cleanup()
    await origin.close()
  }
})

test('only http and https URLs are accepted', async () => {
  const work = await tempDir()
  try {
    const { byName } = build(work.dir)
    const download = byName.get('download')
    await assert.rejects(download.execute({ url: 'ftp://example.com/x' }, exec), /only http and https/)
    await assert.rejects(download.execute({ url: 'not a url' }, exec), /not a valid URL/)
    await assert.rejects(download.execute({}, exec), /argument "url" is required/)
    await assert.rejects(
      download.execute({ url: 'http://example.com/x', headers: { a: 1 } }, exec),
      /must be a string/,
    )
    await assert.rejects(
      download.execute({ url: 'http://example.com/x', threads: 0 }, exec),
      /between 1 and 128/,
    )
  } finally {
    await work.cleanup()
  }
})

test('a background download is polled and cancelled by id', async () => {
  const origin = await startOrigin({ size: 16 * 1024 * 1024, dripBytes: 4096, dripMs: 5 })
  const work = await tempDir()
  try {
    const { byName, manager } = build(work.dir)
    const started = await byName.get('download').execute({ url: origin.url, wait: false }, exec)
    const id = /\b(sd[a-z0-9]+-[a-z0-9]+)\b/.exec(started.text)[1]
    assert.match(started.text, /^started /)
    assert.match(started.text, /download_status/)

    const listed = await byName.get('download_status').execute({}, exec)
    assert.match(listed.text, new RegExp(id))

    // Cancel only once the payload exists, so this asserts the partial data is
    // kept rather than the task never reaching the transfer.
    const task = manager.get(id)
    for (let attempt = 0; attempt < 300 && task.state !== 'running'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(task.state, 'running')

    const cancelled = await byName.get('download_cancel').execute({ id }, exec)
    assert.match(cancelled.text, /cancel/)
    const settled = await waitFor(manager.get(id), 5000)
    assert.equal(settled, true)
    assert.equal(manager.get(id).state, 'cancelled')

    const after = await byName.get('download_status').execute({ id }, exec)
    assert.match(after.text, /cancelled/)
    // The default keeps partial data so a later call can resume it.
    assert.ok((await fsp.stat(path.join(work.dir, 'blob.bin.part'))).size > 0)
  } finally {
    await work.cleanup()
    await origin.close()
  }
})

test('status and cancel are honest about unknown ids', async () => {
  const work = await tempDir()
  try {
    const { byName } = build(work.dir)
    assert.match(await byName.get('download_status').execute({}, exec).then((r) => r.text), /no downloads/)
    assert.match(await byName.get('download_status').execute({ id: 'nope' }, exec).then((r) => r.text), /no task with id nope/)
    assert.match(await byName.get('download_cancel').execute({ id: 'nope' }, exec).then((r) => r.text), /no task with id nope/)
  } finally {
    await work.cleanup()
  }
})

test('a probe reports the decision without writing a file', async () => {
  const origin = await startOrigin({ size: 4 * 1024 * 1024 })
  const work = await tempDir()
  try {
    const { byName } = build(work.dir)
    const result = await byName.get('download_probe').execute({ url: origin.url }, exec)
    assert.match(result.text, /network class: direct/)
    assert.match(result.text, /threads: 8/)
    assert.match(result.text, /chunks: 16 x up to 262144 bytes/)
    assert.deepEqual(await fsp.readdir(work.dir), [])
  } finally {
    await work.cleanup()
    await origin.close()
  }
})

test('the configuration report matches the documented policy', async () => {
  const work = await tempDir()
  try {
    const { byName } = build(work.dir)
    const result = await byName.get('download_config').execute({}, exec)
    assert.match(result.text, /threads: direct=8 proxied=32 severe=64/)
    assert.match(result.text, /proxy: direct/)
  } finally {
    await work.cleanup()
  }
})

test('the plugin entry point survives an invalid config and still registers', () => {
  // index.js reports the config error and falls back to defaults rather than
  // letting a typo prevent the host from booting.
  const { ctx, registered } = fakeContext('C:/tmp/never-used')
  const warnings = []
  ctx.logger = { warn: (message) => warnings.push(message) }
  apply(ctx, { threads: { direct: 0 } })
  assert.equal(registered.length, 5)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /threads\.direct/)
})
