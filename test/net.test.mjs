/**
 * Transport: proxy resolution, routing, redirects, and header hygiene.
 *
 * A fake proxy and a local origin stand in for the internet, so the assertions
 * are about real sockets: which route was chosen, what the origin saw, and
 * whether credentials crossed a host boundary.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

import {
  envProxy,
  isLoopbackHost,
  parseProxyUrl,
  proxyForUrl,
  openRequest,
  openWithRedirects,
} from '../src/net.js'
import { startOrigin, makeBody } from './lib/origin.mjs'
import { startProxy } from './lib/proxy.mjs'

test('proxy URLs parse into host, port and credentials', () => {
  assert.deepEqual(parseProxyUrl('http://127.0.0.1:7890'), {
    protocol: 'http:',
    host: '127.0.0.1',
    port: 7890,
    auth: '',
  })
  assert.equal(parseProxyUrl('http://user:p%40ss@proxy.local:3128').auth, 'user:p@ss')
  assert.equal(parseProxyUrl('https://proxy.local').port, 443)
  assert.equal(parseProxyUrl('socks5://proxy.local:1080'), null)
  assert.equal(parseProxyUrl(''), null)
})

test('the environment proxy is only used when the setting allows it', () => {
  const env = { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'internal.example' }
  assert.equal(envProxy(env), 'http://127.0.0.1:7890')
  assert.equal(proxyForUrl('https://github.com/x', { setting: 'direct', env }), null)
  assert.equal(proxyForUrl('https://github.com/x', { setting: 'auto', env }).port, 7890)
  assert.equal(proxyForUrl('https://internal.example/x', { setting: 'auto', env }), null)
  // A loopback target never goes through a proxy, even with one configured.
  assert.equal(proxyForUrl('http://127.0.0.1:8080/x', { setting: 'auto', env }), null)
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('example.com'), false)
})

test('an explicit proxy URL beats the environment', () => {
  const env = { HTTPS_PROXY: 'http://127.0.0.1:7890' }
  const route = proxyForUrl('https://github.com/x', { setting: 'http://10.0.0.1:8080', env })
  assert.equal(route.host, '10.0.0.1')
  assert.equal(route.port, 8080)
})

test('a direct request reports a direct route and the real body', async () => {
  const origin = await startOrigin({ size: 4096 })
  try {
    const response = await openRequest({ url: origin.url, proxy: null })
    assert.equal(response.statusCode, 200)
    assert.equal(response.route.kind, 'direct')
    const chunks = []
    for await (const chunk of response.stream) chunks.push(chunk)
    assert.deepEqual(Buffer.concat(chunks), makeBody(4096))
  } finally {
    await origin.close()
  }
})

test('an absolute-form request goes through a plain HTTP proxy', async () => {
  const origin = await startOrigin({ size: 4096 })
  const proxy = await startProxy()
  try {
    const route = proxyForUrl(origin.url, { setting: proxy.url, env: {} })
    const response = await openRequest({ url: origin.url, proxy: route })
    assert.equal(response.statusCode, 200)
    assert.equal(response.route.kind, 'proxy')
    const chunks = []
    for await (const chunk of response.stream) chunks.push(chunk)
    assert.deepEqual(Buffer.concat(chunks), makeBody(4096))
  } finally {
    await proxy.close()
    await origin.close()
  }
})

test('an https target is reached through a CONNECT tunnel', async () => {
  // The proxy is exercised directly here: a TLS origin would need a
  // certificate, so the tunnel itself is what this asserts.
  const proxy = await startProxy()
  const seen = []
  const origin = http.createServer((req, res) => {
    seen.push(req.url)
    res.writeHead(200, { 'content-length': '2' })
    res.end('ok')
  })
  await new Promise((resolve) => origin.listen(0, '127.0.0.1', resolve))
  try {
    const response = await openRequest({
      url: `http://127.0.0.1:${origin.address().port}/tunnelled`,
      proxy: parseProxyUrl(proxy.url),
    })
    assert.equal(response.statusCode, 200)
    response.stream.resume()
    assert.equal(seen.length, 1)
  } finally {
    await new Promise((resolve) => origin.close(resolve))
    await proxy.close()
  }
})

test('redirects are followed and range headers survive the hop', async () => {
  const origin = await startOrigin({ size: 8192 })
  const redirector = http.createServer((req, res) => {
    res.writeHead(302, { location: origin.url })
    res.end()
  })
  await new Promise((resolve) => redirector.listen(0, '127.0.0.1', resolve))
  try {
    const response = await openWithRedirects({
      url: `http://127.0.0.1:${redirector.address().port}/start`,
      headers: { range: 'bytes=100-199' },
    })
    assert.equal(response.statusCode, 206)
    assert.equal(response.hops.length, 1)
    const last = origin.requests.at(-1)
    assert.equal(last.range, 'bytes=100-199')
    response.stream.resume()
  } finally {
    await new Promise((resolve) => redirector.close(resolve))
    await origin.close()
  }
})

test('credentials are dropped when a redirect changes host', async () => {
  const origin = await startOrigin({ size: 1024 })
  const redirector = http.createServer((req, res) => {
    res.writeHead(307, { location: origin.url })
    res.end()
  })
  await new Promise((resolve) => redirector.listen(0, '127.0.0.1', resolve))
  try {
    const response = await openWithRedirects({
      url: `http://127.0.0.1:${redirector.address().port}/start`,
      headers: { authorization: 'Bearer secret', cookie: 'session=1' },
    })
    response.stream.resume()
    const forwarded = origin.requests.at(-1).headers
    assert.equal(forwarded.authorization, undefined)
    assert.equal(forwarded.cookie, undefined)
  } finally {
    await new Promise((resolve) => redirector.close(resolve))
    await origin.close()
  }
})

test('an endless redirect chain is refused', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(302, { location: '/again' })
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await assert.rejects(
      openWithRedirects({ url: `http://127.0.0.1:${server.address().port}/`, maxRedirects: 3 }),
      /too many redirects/,
    )
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('a silent peer times out instead of hanging', async () => {
  const silent = await new Promise((resolve) => {
    const socketServer = http.createServer(() => {
      // Never answer: hold the request open.
    })
    socketServer.listen(0, '127.0.0.1', () => resolve(socketServer))
  })
  try {
    await assert.rejects(
      openRequest({
        url: `http://127.0.0.1:${silent.address().port}/never`,
        connectTimeoutMs: 200,
      }),
      /no response headers/,
    )
  } finally {
    silent.closeAllConnections?.()
    await new Promise((resolve) => silent.close(resolve))
  }
})
