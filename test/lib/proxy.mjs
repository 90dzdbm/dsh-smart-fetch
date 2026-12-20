/** A minimal CONNECT proxy so the tunnel and absolute-form paths are covered. */
import http from 'node:http'
import net from 'node:net'

/**
 * Start an HTTP proxy that supports CONNECT and absolute-form GET.
 *
 * @returns {Promise<{url: string, connects: string[], close: () => Promise<void>}>}
 */
export async function startProxy() {
  const connects = []
  const server = http.createServer((req, res) => {
    // Absolute-form request: forward it to the origin over a plain socket.
    let target
    try {
      target = new URL(req.url)
    } catch {
      res.writeHead(400)
      res.end('bad absolute URL')
      return
    }
    const upstream = http.request(
      {
        host: target.hostname,
        port: target.port === '' ? 80 : Number(target.port),
        method: req.method,
        path: `${target.pathname}${target.search}`,
        headers: req.headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        upstreamRes.pipe(res)
      },
    )
    upstream.on('error', () => {
      res.writeHead(502)
      res.end('upstream error')
    })
    req.pipe(upstream)
  })

  server.on('connect', (req, clientSocket, head) => {
    connects.push(req.url)
    const [host, port] = String(req.url).split(':')
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head !== undefined && head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}`,
    connects,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}
