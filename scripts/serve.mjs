import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { createReadStream } from 'node:fs'
import worker from '../dist/server/index.js'
import { localDb } from './local-db.mjs'

const DB = localDb()
const port = Number(process.argv[2] || 8765)
createServer(async (incoming, outgoing) => {
  const options = { method: incoming.method, headers: incoming.headers }
  if (incoming.method !== 'GET' && incoming.method !== 'HEAD') {
    options.body = Readable.toWeb(incoming)
    options.duplex = 'half'
  }
  const request = new Request(new URL(incoming.url, 'http://127.0.0.1:' + port), options)
  const response = await worker.fetch(request, { DB, LOCAL_ENGINE_ASSET: (name, method) => {
    const file = new URL('../../zugraum/dist/vendor/' + name, import.meta.url)
    return new Response(method === 'HEAD' ? null : Readable.toWeb(createReadStream(file)), {
      headers: { 'Content-Type': 'application/octet-stream' },
    })
  } })
  outgoing.writeHead(response.status, Object.fromEntries(response.headers))
  if (response.body) Readable.fromWeb(response.body).pipe(outgoing)
  else outgoing.end()
}).listen(port, '127.0.0.1', () => console.log(`Vorschau unter http://127.0.0.1:${port}/`))
