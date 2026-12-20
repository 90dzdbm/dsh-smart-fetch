/**
 * Packaging: the manifest, the bundle patch, the locale resources and the icon.
 *
 * Plugin Manager reads these files without activating the plugin, and the host
 * refuses to load a bundle whose declared resources are missing, so they are
 * checked here instead of being discovered at install time.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8')
const manifest = JSON.parse(read('package.json'))

test('the manifest declares a loadable host bundle', () => {
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.exports['.'], './index.js')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  // Published to npm, so it must not be private and must resolve against the
  // public registry rather than whatever mirror the machine happens to use.
  assert.equal(manifest.private, undefined)
  assert.equal(manifest.publishConfig.registry, 'https://registry.npmjs.org')
  assert.equal(manifest.repository.url, 'git+https://github.com/90dzdbm/dsh-smart-fetch.git')
})

test('engines.dsh opens upward from 0.2.0 instead of naming lines', () => {
  // DSH matches with includePrerelease, so one open lower bound covers every
  // later line and its prereleases. A caret or an added upper bound rejects
  // each version it does not name: ^0.3.0-rc.4 refused 0.3.0-rc.2, and no
  // caret covers both 0.2.x and 0.4.x.
  assert.equal(manifest.engines.dsh, '>=0.2.0')
})

test('the patch inserts a row named after the package', () => {
  const patch = read('cordis.patch.yml')
  assert.ok(patch.includes('- insert:'), 'the patch must insert a row')
  assert.ok(patch.includes('id: ' + manifest.name))
  assert.ok(patch.includes('name: ' + manifest.name))
})

test('every file the manifest ships exists', () => {
  for (const entry of manifest.files) {
    const target = path.join(root, entry)
    assert.ok(fs.existsSync(target), 'missing packaged entry: ' + entry)
    if (fs.statSync(target).isDirectory()) {
      assert.ok(fs.readdirSync(target).length > 0, 'empty packaged directory: ' + entry)
    }
  }
})

test('both locales describe the plugin and name no detail document', () => {
  for (const locale of ['en', 'zh']) {
    const data = JSON.parse(fs.readFileSync(path.join(root, 'locale', locale + '.json'), 'utf8'))
    assert.ok(data.meta.title.length > 0, locale + ' needs a title')
    assert.ok(data.meta.description.length > 40, locale + ' needs a real description')
    // The description carries function and usage, so no preview document is
    // declared and Plugin Manager falls back to the README.
    assert.equal(data.meta.detail, undefined)
  }
})

test('the icon is a self-contained 36x36 SVG', () => {
  const file = path.join(root, 'icon.svg')
  const svg = fs.readFileSync(file, 'utf8')
  assert.ok(fs.statSync(file).size < 256 * 1024, 'icons are limited to 256 KiB')
  assert.ok(svg.startsWith('<svg'))
  assert.ok(svg.includes('xmlns="http://www.w3.org/2000/svg"'))
  assert.ok(svg.includes('width="36"'))
  assert.ok(svg.includes('height="36"'))
  assert.ok(svg.includes('viewBox="0 0 36 36"'))
  for (const banned of ['<text', '<script', '<style', '<image', 'foreignObject', 'onclick', 'animate']) {
    assert.ok(!svg.includes(banned), 'icon must not contain ' + banned)
  }
  assert.ok(svg.includes('<path') || svg.includes('<rect') || svg.includes('<circle'))
})

test('the entry point exports the plugin the patch names', async () => {
  const module = await import('../index.js')
  assert.equal(module.name, manifest.name)
  assert.deepEqual(module.inject, ['tools'])
  assert.equal(typeof module.apply, 'function')
  assert.equal(module.default.name, module.name)
  assert.equal(module.default.apply, module.apply)
})

test('the src tree is plain ESM with no host dependency', () => {
  const files = fs.readdirSync(path.join(root, 'src')).filter((name) => name.endsWith('.js'))
  assert.ok(files.length >= 8)
  for (const name of files) {
    const source = fs.readFileSync(path.join(root, 'src', name), 'utf8')
    assert.ok(!source.includes("from '@deepseek-ai/"), name + ' must not import a host package')
    assert.ok(!source.includes('require('), name + ' must be ESM')
  }
})
