/* Resolves the unmodified Stockfish.js loader's WASM request. */
const engineFile = new URL('./stockfish-19-single.js', self.location)
const wasmFile = new URL('./stockfish-19-single.wasm', self.location)
const publishedWasm = 'https://unpkg.com/stockfish@19.0.1/bin/stockfish-19-single.wasm'
const integrity = 'sha384-NqkhDf5UWHo7Zpmc7rAPtFJfEOEU9qlXTHE1mA72Rj2WF0L3PejMnyNcLSN9hpee'
const partNames = Array.from({ length: 5 }, (_, index) =>
  new URL(`./stockfish-19-single.part${index}`, self.location)
)
const totalBytes = 99_169_054
const fetchAsset = self.fetch.bind(self)

self.fetch = async (input, options) => {
  if (String(input) !== wasmFile.href) return fetchAsset(input, options)
  if (!['localhost', '127.0.0.1'].includes(self.location.hostname)) {
    const response = await fetchAsset(publishedWasm, { integrity, credentials: 'omit' })
    if (!response.ok) throw new Error(`Stockfish: ${response.status}`)
    self.postMessage({ type: 'download', loaded: totalBytes, total: totalBytes })
    return response
  }
  let loaded = 0
  const parts = await Promise.all(partNames.map(async url => {
    const response = await fetchAsset(url)
    if (!response.ok) throw new Error(`Stockfish: ${response.status} (${url.pathname})`)
    const part = await response.blob()
    loaded += part.size
    self.postMessage({ type: 'download', loaded, total: totalBytes })
    return part
  }))
  const binary = new Blob(parts, { type: 'application/wasm' })
  if (binary.size !== totalBytes) throw new Error('Stockfish: unvollständiger Download.')
  return new Response(binary, { headers: { 'Content-Type': 'application/wasm' } })
}

importScripts(engineFile.href)
