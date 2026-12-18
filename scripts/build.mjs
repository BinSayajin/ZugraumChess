import { mkdir, readFile, writeFile } from 'node:fs/promises'

const root = new URL('../', import.meta.url)
const assetPaths = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/styles.css': ['styles.css', 'text/css'],
  '/room-client.js': ['room-client.js', 'text/javascript'],
  '/presence.js': ['presence.js', 'text/javascript'],
  '/figures.svg': ['figures.svg', 'image/svg+xml'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/vendor/chess.js': ['vendor/chess.js', 'text/javascript'],
  '/vendor/chess.js-LICENSE.txt': ['vendor/chess.js-LICENSE.txt', 'text/plain'],
  '/vendor/qrcode-generator.mjs': ['vendor/qrcode-generator.mjs', 'text/javascript'],
  '/vendor/qrcode-LICENSE.txt': ['vendor/qrcode-LICENSE.txt', 'text/plain'],
  '/robots.txt': ['robots.txt', 'text/plain'],
  '/play/': ['play/index.html', 'text/html'],
  '/play/app.js': ['play/app.js', 'text/javascript'],
  '/play/online-game.js': ['play/online-game.js', 'text/javascript'],
  '/play/engine.js': ['play/engine.js', 'text/javascript'],
  '/play/review.js': ['play/review.js', 'text/javascript'],
  '/play/styles.css': ['play/styles.css', 'text/css'],
  '/play/figures.svg': ['play/figures.svg', 'image/svg+xml'],
  '/play/icon.svg': ['play/icon.svg', 'image/svg+xml'],
  '/play/openings.json': ['play/openings.json', 'application/json'],
  '/play/credits.html': ['play/credits.html', 'text/html'],
  '/play/vendor/stockfish-worker.js': ['play/vendor/stockfish-worker.js', 'text/javascript'],
  '/play/vendor/stockfish-19-single.js': ['play/vendor/stockfish-19-single.js', 'text/javascript'],
  '/play/vendor/stockfish-LICENSE.txt': ['play/vendor/stockfish-LICENSE.txt', 'text/plain'],
  '/play/fonts/inter.woff2': ['play/fonts/inter.woff2', 'font/woff2'],
  '/play/fonts/space.woff2': ['play/fonts/space.woff2', 'font/woff2'],
  '/play/fonts/Inter-OFL.txt': ['play/fonts/Inter-OFL.txt', 'text/plain'],
  '/play/fonts/SpaceGrotesk-OFL.txt': ['play/fonts/SpaceGrotesk-OFL.txt', 'text/plain'],
}
const assets = Object.fromEntries(await Promise.all(Object.entries(assetPaths).map(async ([route, [file, type]]) => {
  const content = await readFile(new URL('web/' + file, root))
  const asset = type.startsWith('font/')
    ? { type, binary: content.toString('base64') }
    : { type: type + '; charset=utf-8', text: content.toString('utf8') }
  return [route, asset]
})))
const vendor = assets['/vendor/chess.js'].text.replace(/^\/\/# sourceMappingURL=.*$/m, '')
assets['/vendor/chess.js'].text = vendor
assets['/play/vendor/chess.js'] = assets['/vendor/chess.js']
assets['/play/vendor/chess.js-LICENSE.txt'] = assets['/vendor/chess.js-LICENSE.txt']
for (const [route, asset] of Object.entries(assets)) {
  if (route.startsWith('/play/')) assets[route.replace('/play/', '/training/')] = asset
}
assets['/training/'] = { ...assets['/play/'], text: assets['/play/'].text
  .replace('<body data-online>', '<body>')
  .replace('Freundespartie</h2>', 'Training</h2>')
  .replace('class="settings-form" hidden', 'class="settings-form"')
  .replace('class="friend-controls"', 'class="friend-controls" hidden')
  .replace('>Einladungen</a>', '>Lobby</a>') }
const worker = await readFile(new URL('worker/index.js', root), 'utf8')
const exportLine = /^export \{[^}]*\bChess\b[^}]*\};$/m
if (!exportLine.test(vendor)) throw new Error('Chess module export declaration missing.')
const standalone = vendor.replace(exportLine, '') +
  '\nconst assets = ' + JSON.stringify(assets) + '\n' +
  worker.replace(/^import .*\r?\n/gm, '')
const output = new URL('dist/server/', root)
await mkdir(output, { recursive: true })
await writeFile(new URL('index.js', output), standalone)
