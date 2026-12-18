import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import worker from '../dist/server/index.js'

// Keep both deployments on the same authoritative room store.
const roomService = 'https://zugraum-freunde.afootmaple16.chatgpt.site'
const port = Number(process.env.PORT || 10000)

async function handle (incoming) {
  const path = new URL(incoming.url, 'http://localhost').pathname
  if (path === '/health') return new Response('ok')
  if (path === '/api/rooms' || path.startsWith('/api/rooms/') || path === '/api/lobby' || path.startsWith('/api/lobby/')) {
    if (!['GET', 'POST'].includes(incoming.method)) return new Response(null, { status: 405 })
    const headers = new Headers()
    for (const name of ['authorization', 'content-type']) {
      if (incoming.headers[name]) headers.set(name, incoming.headers[name])
    }
    return fetch(roomService + path, {
      method: incoming.method,
      headers,
      body: incoming.method === 'POST' ? Readable.toWeb(incoming) : undefined,
      duplex: 'half',
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    })
  }
  if (!['GET', 'HEAD'].includes(incoming.method)) return new Response(null, { status: 405 })
  return worker.fetch(new Request('http://localhost' + path, { method: incoming.method }), {})
}

createServer(async (incoming, outgoing) => {
  try {
    const response = await handle(incoming)
    const headers = new Headers(response.headers)
    // Node fetch delivers a decoded body even if the upstream used compression.
    headers.delete('content-encoding')
    headers.delete('content-length')
    outgoing.writeHead(response.status, Object.fromEntries(headers))
    if (response.body) await pipeline(Readable.fromWeb(response.body), outgoing)
    else outgoing.end()
  } catch {
    if (!outgoing.headersSent) outgoing.writeHead(502, { 'Content-Type': 'application/json' })
    outgoing.end(JSON.stringify({ error: 'Der Spielraum ist gerade nicht erreichbar.' }))
  }
}).listen(port, '0.0.0.0')
