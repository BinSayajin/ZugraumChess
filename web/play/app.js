import { Chess } from './vendor/chess.js'
import { Engine, classifyMove, moveFromUci, rateMove, ratings, uci } from './engine.js'
import { canReview, isKeyRating, notation, reviewReason, scoreLabel, tacticalAttacks, variationPosition, visibleVariation } from './review.js'
import { presence } from '../presence.js'

const $ = id => document.getElementById(id)
const onlineModule = document.body.hasAttribute('data-online') ? await import('./online-game.js') : null
const online = onlineModule?.connectOnline(receiveOnline) ?? null
const game = new Chess()
const engine = new Engine(progress => {
  $('engine-text').textContent = `Stockfish 19 lädt · ${Math.round(progress * 100)} %`
})
const board = $('board')
const play = board.closest('.play')
const stage = board.closest('.board-stage')
const layer = document.createElement('div')
layer.className = 'pieces-layer'
layer.setAttribute('aria-hidden', 'true')
const ratingMarker = document.createElement('div')
ratingMarker.className = 'rating-marker'
ratingMarker.hidden = true
ratingMarker.setAttribute('aria-hidden', 'true')
stage.append(ratingMarker)

const pieceNames = { k: 'König', q: 'Dame', r: 'Turm', b: 'Läufer', n: 'Springer', p: 'Bauer' }
const figureSymbols = { k: 'king', q: 'queen', r: 'rook', b: 'bishop', n: 'knight', p: 'pawn' }
const figureTop = { k: .07, q: .025, r: .12, b: .06, n: .06, p: .16 }
const svgNamespace = 'http://www.w3.org/2000/svg'
const strength = {
  easy: { skill: 4, milliseconds: 450 },
  normal: { skill: 12, milliseconds: 850 },
  hard: { skill: 20, milliseconds: 1600 },
}
const files = 'abcdefgh'
const tiles = new Map()
const pieces = new Map()
const records = []
let mode = online ? 'online' : 'computer'
let level = 'normal'
let generation = 0
let busy = false
let engineFailed = false
let flipped = online?.session.color === 'b'
let selected = null
let premove = null
let targets = []
let drag = null
let focused = 'e2'
let historicalBoard = null
let shown = -1
let followLive = true
let popupEntry = null
let reviewOpen = false
let preview = null
let pendingReply = null
let matePosition = ''
let sharedEngine = null
let analyserReady = false
let analysingShared = false
let onlineNotice = ''
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')

const openingBook = fetch('./openings.json').then(response => {
  if (!response.ok) throw new Error('Das Eröffnungsbuch fehlt.')
  return response.json()
}).catch(() => ({}))

const idleMarkup = $('analysis-content').innerHTML

function position (square) {
  const file = files.indexOf(square[0])
  const rank = Number(square[1]) - 1
  return flipped ? [7 - file, rank] : [file, 7 - rank]
}

function squareAt (column, row) {
  return (flipped ? files[7 - column] : files[column]) + (flipped ? row + 1 : 8 - row)
}

function figureFor (color, type) {
  const figure = document.createElementNS(svgNamespace, 'svg')
  figure.setAttribute('class', `chess-figure ${color === 'b' ? 'slate' : 'ice'}`)
  figure.setAttribute('viewBox', '0 0 100 100')
  figure.setAttribute('aria-hidden', 'true')
  const use = document.createElementNS(svgNamespace, 'use')
  use.setAttribute('href', `./figures.svg#${figureSymbols[type]}`)
  figure.append(use)
  return figure
}

function placement (element, square) {
  const [column, row] = position(square)
  element.style.transform = `translate(${column * 100}%, ${row * 100}%)`
}

function setTiles () {
  const fragment = document.createDocumentFragment()
  for (let row = 0; row < 8; row++) {
    for (let column = 0; column < 8; column++) {
      const square = squareAt(column, row)
      const tile = tiles.get(square) || document.createElement('button')
      tile.type = 'button'
      tile.dataset.square = square
      tile.className = `square ${(column + row) % 2 ? 'dark' : 'light'}`
      tile.replaceChildren()
      if (column === 0) tile.append(coordinate('rank', square[1]))
      if (row === 7) tile.append(coordinate('file', square[0]))
      tiles.set(square, tile)
      fragment.append(tile)
    }
  }
  board.replaceChildren(fragment, layer)
}

function positionRatingPopup () {
  if (!popupEntry) return
  const { move } = popupEntry
  const piece = game.get(move.to)
  if (!records.includes(popupEntry) || !piece || piece.color !== move.color || piece.type !== (move.promotion || move.piece)) {
    popupEntry = null
    ratingMarker.hidden = true
    ratingMarker.replaceChildren()
    return
  }
  const [column, row] = position(move.to)
  ratingMarker.style.setProperty('--popup-x', `${(column + .5) * 12.5}%`)
  ratingMarker.style.top = `${(row + figureTop[piece.type]) * 12.5}%`
}

function showRatingPopup (entry) {
  if (preview) return
  popupEntry = entry
  const { rating } = entry.result
  const { label, symbol } = ratings[rating]
  const message = document.createElement('span')
  message.className = `rating-popover ${rating}`
  const badge = document.createElement('span')
  badge.className = 'rating-symbol'
  badge.textContent = symbol
  message.append(badge, label)
  ratingMarker.replaceChildren(message)
  ratingMarker.hidden = false
  positionRatingPopup()
}

function coordinate (kind, text) {
  const element = document.createElement('span')
  element.className = `coordinate ${kind}`
  element.setAttribute('aria-hidden', 'true')
  element.textContent = text
  return element
}

function syncPieces (move, reverse = false) {
  const display = preview?.position ?? historicalBoard ?? game
  const next = new Map(display.board().flat().filter(Boolean).map(piece => [piece.square, piece]))
  if (move) {
    const [from, to] = reverse ? [move.to, move.from] : [move.from, move.to]
    const moving = pieces.get(from)
    if (moving) {
      const captured = pieces.get(to)
      if (captured) removePiece(captured)
      pieces.delete(from)
      pieces.set(to, moving)
    }
    if (move.isKingsideCastle() || move.isQueensideCastle()) {
      const rank = move.from[1]
      const rookFrom = (move.isKingsideCastle() ? 'h' : 'a') + rank
      const rookTo = (move.isKingsideCastle() ? 'f' : 'd') + rank
      const [origin, destination] = reverse ? [rookTo, rookFrom] : [rookFrom, rookTo]
      const rook = pieces.get(origin)
      if (rook) {
        pieces.delete(origin)
        pieces.set(destination, rook)
      }
    }
  }
  for (const [square, element] of pieces) {
    if (next.has(square)) continue
    removePiece(element)
    pieces.delete(square)
  }
  for (const [square, piece] of next) {
    let element = pieces.get(square)
    const code = piece.color + piece.type
    if (!element) {
      element = document.createElement('div')
      element.className = move ? 'piece entering' : 'piece'
      pieces.set(square, element)
      layer.append(element)
    }
    if (element.dataset.code !== code) {
      element.dataset.code = code
      element.replaceChildren(figureFor(piece.color, piece.type))
    }
    placement(element, square)
  }
}

function removePiece (element) {
  element.classList.add('removed')
  setTimeout(() => element.remove(), 150)
}

function interactive () {
  if (online) {
    const state = online.state
    return !preview && !busy && online.connected && state?.ready && !state.outcome &&
      !state.pause && !state.analysisWait && game.turn() === state.color
  }
  return !preview && !busy && !game.isGameOver() && (mode === 'local' || game.turn() === 'w')
}

function canPremove () {
  if (preview || historicalBoard || game.isGameOver()) return false
  if (online) return Boolean(online.connected && online.state?.ready && !online.state.outcome && game.turn() !== online.state.color)
  return mode === 'computer' && game.turn() === 'b'
}

function playerColor () {
  return online?.state?.color ?? (mode === 'computer' ? 'w' : game.turn())
}

function premoveTargets (from) {
  const piece = game.get(from)
  if (!piece || piece.color !== playerColor()) return []
  const result = []
  for (const to of tiles.keys()) {
    if (from === to || game.get(to)?.color === piece.color) continue
    const dx = Math.abs(files.indexOf(from[0]) - files.indexOf(to[0]))
    const signed = (Number(to[1]) - Number(from[1])) * (piece.color === 'w' ? 1 : -1)
    const dy = Math.abs(signed)
    const straight = dx === 0 || dy === 0
    const diagonal = dx === dy
    const legal = { p: signed === 1 && dx <= 1 || dx === 0 && signed === 2 && from[1] === (piece.color === 'w' ? '2' : '7'),
      n: dx * dy === 2, b: diagonal, r: straight, q: diagonal || straight,
      k: Math.max(dx, dy) === 1 || dx === 2 && dy === 0 }[piece.type]
    if (legal) result.push({ from, to, color: piece.color, promotion: piece.type === 'p' && ['1','8'].includes(to[1]) ? 'q' : undefined })
  }
  return result
}

function executePremove () {
  if (!premove || !interactive()) return
  const queued = premove
  premove = null
  const move = game.moves({ square: queued.from, verbose: true }).find(m => m.to === queued.to && m.promotion === queued.promotion)
  selected = null
  targets = []
  updateTiles()
  if (move) commit(move)
}

function updateTiles () {
  const display = preview?.position ?? historicalBoard ?? game
  const last = preview ? preview.moves[preview.ply - 1] ?? (preview.key === 'played' ? preview.entry.move : null) : (historicalBoard ? records[shown] : records.at(-1))?.move
  const movable = interactive()
  const turn = display.turn()
  const check = display.inCheck()
  board.classList.toggle('locked', !movable)
  board.classList.toggle('premove-ready', canPremove())
  for (const [square, tile] of tiles) {
    const piece = display.get(square)
    const legal = !preview && targets.some(move => move.to === square)
    const active = !preview && selected === square
    tile.classList.toggle('owned', movable && piece?.color === turn)
    tile.classList.toggle('recent', last?.from === square || last?.to === square)
    tile.classList.toggle('premove', premove?.from === square || premove?.to === square)
    tile.classList.toggle('selected', active)
    tile.classList.toggle('can-capture', legal && Boolean(piece))
    tile.classList.toggle('can-move', legal && !piece)
    tile.classList.toggle('in-check', check && piece?.type === 'k' && piece.color === turn)
    tile.tabIndex = square === focused ? 0 : -1
    tile.setAttribute('aria-pressed', String(active))
    if (preview) tile.setAttribute('aria-disabled', 'true')
    else tile.removeAttribute('aria-disabled')
    const occupant = piece ? `, ${pieceNames[piece.type]} (${piece.color === 'w' ? 'Weiß' : 'Schwarz'})` : ''
    tile.setAttribute('aria-label', square + occupant + (legal ? ', legaler Zielpunkt' : ''))
  }
  updateMateEffect(display, check)
}

function updateMateEffect (display, check) {
  const marker = $('mate-effect')
  if (!check || !display.isCheckmate()) {
    marker.hidden = true
    matePosition = ''
    return
  }
  const king = display.board().flat().find(piece => piece?.type === 'k' && piece.color === display.turn())
  const [col, row] = position(king.square)
  marker.style.left = `${(col + .5) * 12.5}%`
  marker.style.top = `${(row + .07) * 12.5}%`
  const key = `${preview ? 'preview' : 'live'}:${display.fen()}`
  if (matePosition !== key) {
    const tag = document.createElement('span')
    tag.textContent = 'Matt'
    marker.replaceChildren(tag)
    matePosition = key
  }
  marker.hidden = false
}

function select (square) {
  selected = square
  targets = square ? (canPremove() ? premoveTargets(square) : game.moves({ square, verbose: true })) : []
  updateTiles()
}

function updatePlayers () {
  const remote = online?.state
  const done = game.isGameOver() || Boolean(remote?.outcome)
  $('postgame').hidden = !done || !records.length
  $('post-open').hidden = Boolean(historicalBoard)
  $('post-nav').hidden = !historicalBoard
  if (historicalBoard) {
    $('post-label').textContent = 'Partieanalyse · ' + notation(records[shown].move)
    $('post-prev').disabled = shown === 0
    $('post-next').disabled = shown >= records.length - 1
  }
  const side = remote?.color ?? online?.session.color
  $('white-name').textContent = online ? (side === 'w' ? 'Du' : 'Dein Freund') : mode === 'computer' ? 'Du' : 'Spieler Weiß'
  $('opponent-name').textContent = online ? (side === 'b' ? 'Du' : 'Dein Freund') : mode === 'computer' ? 'Computer' : 'Spieler Schwarz'
  $('opponent-icon').setAttribute('href', mode === 'computer' ? '#cpu' : '#user')
  $('top-turn').hidden = Boolean(preview) || done || game.turn() === 'w'
  $('bottom-turn').hidden = Boolean(preview) || done || game.turn() === 'b'
  $('top-turn').textContent = mode === 'computer'
    ? (pendingReply ? 'Pausiert' : engineFailed ? 'Wartet auf Engine' : 'Überlegt …')
    : 'Am Zug'
  $('reply-hold').hidden = !pendingReply || Boolean(preview)
  if (pendingReply) $('reply-rating').textContent = ratings[pendingReply.result.rating].label
  $('undo-button').disabled = records.length === 0
  let status = ''
  if (game.isCheckmate()) status = `Schachmatt · ${game.turn() === 'w' ? 'Schwarz' : 'Weiß'} gewinnt.`
  else if (game.isStalemate()) status = 'Remis durch Patt.'
  else if (game.isThreefoldRepetition()) status = 'Remis durch dreifache Stellungswiederholung.'
  else if (game.isInsufficientMaterial()) status = 'Remis wegen unzureichenden Materials.'
  else if (game.isDraw()) status = 'Remis durch die 50-Züge-Regel.'
  else if (game.inCheck()) status = `${game.turn() === 'w' ? 'Weiß' : 'Schwarz'} steht im Schach.`
  if (online) {
    const pause = remote?.pause
    $('friend-auto-pause').checked = Boolean(remote?.autoPause)
    $('friend-auto-pause').disabled = busy || !online.connected || side !== 'w' || done
    $('friend-pause-help').textContent = side === 'b'
      ? 'Die einladende Person bestimmt diese Einstellung für euch beide.'
      : 'Pausiert bei groben Fehlern, tollen und brillanten Zügen.'
    document.body.classList.toggle('awaiting-friend', !remote?.ready && Boolean(online.session.invite))
    $('friend-invite').hidden = Boolean(remote?.ready) || !online.session.invite
    $('friend-state').textContent = online.failed || (remote?.ready ? 'Dein Freund ist beigetreten.' : 'Warte auf deinen Freund.')
    $('reply-hold').hidden = !pause || Boolean(preview)
    if (pause) {
      $('reply-rating').textContent = ratings[records[pause.ply]?.result?.rating]?.label ?? 'Analysepause'
      $('reply-hold').querySelector('.reply-message span').textContent = 'Die Partie geht weiter, sobald ihr beide bereit seid.'
    }
    $('continue-computer').textContent = pause?.[side] ? 'Bereit' : 'Weiterspielen'
    $('continue-computer').disabled = busy || !online.connected || Boolean(pause?.[side])
    $('undo-button').textContent = remote?.undo && remote.undo !== side ? 'Rücknahme annehmen' : 'Rücknahme anfragen'
    $('undo-button').disabled = busy || !records.length || done || !online.connected || !remote?.ready || remote.undo === side
    $('cancel-undo').hidden = !remote?.undo
    $('cancel-undo').textContent = remote?.undo === side ? 'Anfrage zurückziehen' : 'Ablehnen'
    $('cancel-undo').disabled = busy || !online.connected
    $('friend-resign').hidden = !remote?.ready || done
    $('friend-resign').disabled = busy || !online.connected
    $('friend-rematch').hidden = !done || !remote?.ready
    $('friend-rematch').disabled = busy || !online.connected || Boolean(remote?.rematch?.own)
    $('friend-rematch').textContent = remote?.rematch?.own ? 'Warte auf Rückkampf …' : remote?.rematch?.other ? 'Rückkampf annehmen' : 'Rückkampf'
    if (!remote?.ready || pause || remote.analysisWait || remote.outcome || !online.connected) {
      $('top-turn').hidden = true
      $('bottom-turn').hidden = true
    }
    if (remote?.outcome?.kind === 'resignation') status = remote.outcome.winner === side ? 'Dein Freund hat aufgegeben.' : 'Du hast aufgegeben.'
    else if (!done && remote?.undo) status = remote.undo === side ? 'Rücknahme angefragt.' : 'Dein Freund möchte den letzten Zug zurücknehmen.'
    else if (!done && remote?.analysisWait) status = 'Stockfish analysiert den letzten Zug …'
    else if (!done && remote?.ready && !status && !pause) status = game.turn() === side ? 'Du bist am Zug.' : 'Dein Freund ist am Zug.'
    if (onlineNotice || online.failed) status = onlineNotice || online.failed
  }
  if ($('game-status').textContent !== status) $('game-status').textContent = status
}

function engineState (state) {
  engineFailed = state === 'error'
  $('engine-status').dataset.state = state
  $('engine-text').textContent = { loading: 'Stockfish 19 lädt', ready: 'Stockfish 19 bereit', error: 'Stockfish 19 offline' }[state]
  $('retry-engine').hidden = !engineFailed
  updatePlayers()
}

function showEvaluation (result) {
  const evaluation = result?.evaluation ?? { kind: 'cp', score: 0, cp: 0 }
  const share = 100 / (1 + Math.exp(-.0038 * evaluation.cp))
  const formatted = evaluation.kind === 'mate'
    ? `${evaluation.score < 0 ? '−' : '+'}M${Math.abs(evaluation.score)}`
    : new Intl.NumberFormat('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1, signDisplay: 'exceptZero' }).format(evaluation.score / 100)
  $('evaluation').style.setProperty('--white-share', `${Math.max(4, Math.min(96, share))}%`)
  $('evaluation').setAttribute('aria-label', `Stellungsbewertung aus Sicht von Weiß: ${formatted}`)
  $('evaluation').title = `Stellungsbewertung aus Sicht von Weiß: ${formatted}`
  $('eval-score').textContent = formatted
}

function showAnalysis () {
  const entry = records[shown]
  const container = $('analysis-content')
  renderReview()
  if (!entry && !engineFailed) {
    container.innerHTML = idleMarkup
    return
  }

  const pane = document.createElement('div')
  const icon = document.createElement('span')
  const title = document.createElement('strong')
  const content = document.createElement('p')
  icon.className = 'feedback-icon'
  icon.setAttribute('aria-hidden', 'true')
  if (entry?.result) {
    const { rating, opening, checkmate } = entry.result
    const { label, symbol, text } = ratings[rating]
    pane.className = `feedback ${rating}`
    icon.textContent = symbol
    const caption = document.createElement('div')
    caption.className = 'move-caption'
    const moveName = document.createElement('span')
    moveName.textContent = entry.move.san
    title.textContent = label
    caption.append(title, moveName)
    content.textContent = checkmate ? 'Dieser Zug setzt den gegnerischen König matt.' : text
    if (rating === 'opening' && opening) content.textContent = opening
    pane.append(icon, caption, content)
  } else {
    pane.className = 'analysis-idle'
    icon.innerHTML = '<svg><use href="#pulse"/></svg>'
    icon.classList.toggle('pending-icon', !engineFailed)
    title.textContent = engineFailed ? 'Analyse gerade nicht verfügbar' : `${entry.move.san} wird analysiert …`
    content.textContent = engineFailed ? 'Verbinde die Engine erneut, um weiter zu analysieren.' : 'Stockfish vergleicht den Zug mit den besten Fortsetzungen.'
    pane.append(icon, title, content)
  }
  container.replaceChildren(pane)
}

function addReviewLine (parent, entry, key, title, line, variation) {
  const section = document.createElement('section')
  section.className = 'review-line'
  section.dataset.variantLine = key
  const heading = document.createElement('h4')
  heading.textContent = title
  const score = document.createElement('span')
  score.className = 'review-score'
  score.textContent = scoreLabel(line, entry.move.color)
  const controls = document.createElement('div')
  controls.className = 'review-line-controls'
  controls.append(score)
  if (variation.moves.length) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'review-play secondary'
    button.setAttribute('aria-label', `${title} am Brett ansehen`)
    button.textContent = 'Am Brett ansehen'
    button.addEventListener('click', () => startPreview(entry, key, title, variation))
    controls.append(button)
  }
  const sequence = document.createElement('ol')
  sequence.className = 'review-sequence'
  for (const move of variation.moves) {
    const item = document.createElement('li')
    item.textContent = notation(move)
    sequence.append(item)
  }
  section.append(heading, controls, sequence)
  if (variation.withheld) {
    const status = document.createElement('p')
    status.className = 'review-withheld'
    status.textContent = 'Fortsetzung ab der aktuellen Stellung gesperrt.'
    section.append(status)
  }
  parent.append(section)
}

function updatePreviewControls () {
  const active = Boolean(preview)
  play.classList.toggle('previewing', active)
  board.setAttribute('aria-label', active ? 'Schachbrett, Varianten-Vorschau' : 'Schachbrett')
  $('live-controls').hidden = active
  $('variant-controls').hidden = !active
  $('evaluation').hidden = active
  $('game-status').hidden = active
  $('tactical-overlay').hidden = !active
  if (!preview) {
    $('move-review').querySelector('[aria-current="step"]')?.removeAttribute('aria-current')
    return
  }

  const { key, title, ply, moves } = preview
  $('variant-title').textContent = `Varianten-Vorschau · ${title}`
  const initial = key === 'played' ? 'Nach deinem Zug' : 'Ausgangsstellung'
  $('variant-step').textContent = `${ply ? notation(moves[ply - 1]) : initial} · ${ply} / ${moves.length}`
  for (const [id, atEnd] of [['variant-back', ply === 0], ['variant-next', ply === moves.length]]) {
    const button = $(id)
    if (atEnd && document.activeElement === button) $('variant-controls').focus({ preventScroll: true })
    button.disabled = atEnd
  }
  for (const line of $('move-review').querySelectorAll('[data-variant-line]')) {
    for (const [index, item] of Array.from(line.querySelectorAll('li')).entries()) {
      if (line.dataset.variantLine === key && index === ply - 1) item.setAttribute('aria-current', 'step')
      else item.removeAttribute('aria-current')
    }
  }
  updateTactics()
}

function updateTactics () {
  const marks = $('tactical-marks')
  const { entry, key, moves, ply, withheld } = preview
  const next = moves[ply]
  const current = moves[ply - 1] ?? (key === 'played' ? entry.move : null)
  const attacks = withheld && !next ? [] : tacticalAttacks(current).slice(0, 4)
  const danger = key === 'played' && entry.result.rating === 'blunder'
  const fragment = document.createDocumentFragment()
  const markerFor = (from, to, kind) => {
    const [x1, y1] = position(from).map(value => value + .5)
    const [x2, y2] = position(to).map(value => value + .5)
    const distance = Math.hypot(x2 - x1, y2 - y1)
    const dx = (x2 - x1) / distance
    const dy = (y2 - y1) / distance
    const dot = document.createElementNS(svgNamespace, 'circle')
    dot.setAttribute('class', `tactic-target ${kind}`)
    dot.setAttribute('cx', x2)
    dot.setAttribute('cy', y2)
    dot.setAttribute('r', '.42')
    const arrow = document.createElementNS(svgNamespace, 'path')
    arrow.setAttribute('class', `tactic-arrow ${kind}`)
    arrow.setAttribute('d', `M${x1 + dx * .23} ${y1 + dy * .23} L${x2 - dx * .23} ${y2 - dy * .23}`)
    arrow.setAttribute('marker-end', `url(#arrow-${kind})`)
    fragment.append(dot, arrow)
  }
  for (const attack of attacks) {
    if (attack.from !== next?.from || attack.to !== next?.to) {
      markerFor(attack.from, attack.to, danger && current.color !== entry.move.color ? 'danger' : 'threat')
    }
  }
  if (next) markerFor(next.from, next.to, danger && next.color !== entry.move.color ? 'danger' : 'plan')
  marks.replaceChildren(fragment)
  const threats = attacks.length ? `Angriffe auf ${attacks.map(({ name, to }) => `${name} ${to}`).join(', ')}` : ''
  const plan = next ? `Danach ${notation(next)}` : ''
  $('variant-tactics').textContent = [threats, plan].filter(Boolean).join(' · ')
}

function resetBoardPieces () {
  layer.replaceChildren()
  pieces.clear()
  syncPieces()
}

function goToPreviewStep (next) {
  if (!preview) return
  const { before, moves, ply } = preview
  next = Math.max(0, Math.min(next, moves.length))
  if (next === ply) return
  preview.ply = next
  preview.position = variationPosition(before, moves, next)
  const adjacent = moves[Math.max(next, ply) - 1]
  if (Math.abs(next - ply) === 1 && adjacent) syncPieces(adjacent, next < ply)
  else resetBoardPieces()
  updateTiles()
  updatePreviewControls()
}

function startPreview (entry, key, title, variation) {
  if (drag && board.hasPointerCapture(drag.id)) board.releasePointerCapture(drag.id)
  drag = null
  board.classList.remove('drag-active')
  popupEntry = null
  ratingMarker.hidden = true
  const { before, moves, withheld } = variation
  preview = { entry, key, title, before, moves, withheld, ply: 0, position: variationPosition(before, moves, 0) }
  resetBoardPieces()
  updatePlayers()
  updateTiles()
  updatePreviewControls()
  $('variant-controls').focus({ preventScroll: true })
  play.scrollIntoView({ block: 'nearest', behavior: reducedMotion.matches ? 'instant' : 'smooth' })
}

function stopPreview () {
  if (!preview) return
  preview = null
  resetBoardPieces()
  updatePlayers()
  updateTiles()
  updatePreviewControls()
}

function renderReview () {
  const toggle = $('review-toggle')
  const panel = $('move-review')
  const finished = game.isGameOver() || Boolean(online?.state?.outcome)
  const unlocked = online ? Boolean(records[shown]?.result) : canReview(records, shown, mode, finished)
  if (!unlocked) reviewOpen = false
  toggle.dataset.locked = String(!unlocked)
  toggle.setAttribute('aria-disabled', String(!unlocked))
  toggle.setAttribute('aria-expanded', String(reviewOpen))
  const hint = unlocked
    ? 'Zugbegründung und Stockfish-Varianten anzeigen.'
    : 'Zugfolgen werden nach deinem Zug freigegeben.'
  toggle.title = hint
  $('review-hint').textContent = hint
  panel.hidden = !reviewOpen
  if (!reviewOpen) {
    stopPreview()
    panel.replaceChildren()
    return
  }

  const entry = records[shown]
  const { move, result } = entry
  const { played, other } = result.review
  const protectTurn = online ? !online.state?.pause && game.turn() === online.state?.color : mode === 'local' || game.turn() === 'w'
  const live = !finished && protectTurn ? game.fen() : null
  const playedVariation = visibleVariation(move.before, played, live)
  const continuation = { ...playedVariation, before: move.after, moves: playedVariation.moves.slice(1) }
  const otherVariation = other && { ...visibleVariation(move.before, other, live), before: move.before }
  const heading = document.createElement('h3')
  heading.textContent = `${notation(move)} · ${ratings[result.rating].label}`
  const reason = document.createElement('p')
  reason.className = 'review-reason'
  reason.textContent = reviewReason(entry, playedVariation)
  const content = document.createDocumentFragment()
  content.append(heading, reason)
  const continuationTitle = ['blunder', 'mistake', 'inaccuracy'].includes(result.rating) ? 'Antwort des Gegners' : 'Stockfishs Fortsetzung'
  if (continuation.moves.length || continuation.withheld) {
    addReviewLine(content, entry, 'played', continuationTitle, played, continuation)
  }
  if (other) {
    const title = result.bestMove === move.san ? 'Nächste Alternative' : 'Beste Alternative'
    addReviewLine(content, entry, 'other', title, other, otherVariation)
  }
  panel.replaceChildren(content)
  if (preview) {
    const variation = preview.key === 'played' ? continuation : otherVariation
    if (preview.entry !== entry || !variation?.moves.length) stopPreview()
    else {
      preview.moves = variation.moves
      preview.withheld = variation.withheld
      if (preview.ply > preview.moves.length) goToPreviewStep(preview.moves.length)
      else updatePreviewControls()
    }
  }
}

function updateNotation () {
  const list = $('move-list')
  const fragment = document.createDocumentFragment()
  const wasAtBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 34
  records.forEach((entry, index) => {
    if (index % 2 === 0) {
      const row = document.createElement('li')
      const number = document.createElement('span')
      number.className = 'turn-number'
      number.textContent = `${index / 2 + 1}.`
      row.append(number)
      fragment.append(row)
    }
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.moveIndex = index
    button.title = `Bewertung zu ${entry.move.san} anzeigen`
    button.append(entry.move.san)
    const badge = document.createElement('span')
    if (entry.result) {
      badge.className = entry.result.rating
      badge.textContent = ratings[entry.result.rating].symbol
    } else {
      badge.textContent = '…'
    }
    button.append(badge)
    fragment.lastElementChild.append(button)
  })
  const keyboardIndex = document.activeElement?.dataset.moveIndex
  const oldScroll = list.scrollTop
  list.replaceChildren(fragment)
  if (keyboardIndex !== undefined) list.querySelector(`[data-move-index="${keyboardIndex}"]`)?.focus({ preventScroll: true })
  list.scrollTop = wasAtBottom ? list.scrollHeight : oldScroll
  $('move-count').textContent = records.length
  $('notation-empty').hidden = records.length > 0
  markNotation()
}

function markNotation () {
  for (const button of $('move-list').querySelectorAll('button')) {
    button.setAttribute('aria-current', String(Number(button.dataset.moveIndex) === shown))
  }
}

function redraw (move) {
  if (!preview) syncPieces(move)
  updateTiles()
  updatePlayers()
  updateNotation()
  showAnalysis()
  positionRatingPopup()
  showEvaluation(historicalBoard ? records[shown]?.result : records.at(-1)?.result ?? records.at(-2)?.result)
}

function reviewPly (index) {
  const entry = records[index]
  if (!entry) return
  stopPreview()
  shown = index
  historicalBoard = new Chess(entry.move.after)
  ratingMarker.hidden = true
  popupEntry = null
  reviewOpen = Boolean(entry.result)
  resetBoardPieces()
  redraw()
}
$('post-open').addEventListener('click', () => reviewPly(0))
$('post-prev').addEventListener('click', () => reviewPly(shown - 1))
$('post-next').addEventListener('click', () => reviewPly(shown + 1))
$('post-close').addEventListener('click', () => {
  stopPreview()
  historicalBoard = null
  shown = records.length - 1
  reviewOpen = false
  resetBoardPieces()
  redraw()
})

function addMove (move) {
  const entry = { move, result: null, draw: game.isDraw() }
  records.push(entry)
  selected = null
  targets = []
  if (!(mode === 'computer' && move.color === 'b' && records[shown])) shown = records.length - 1
  redraw(move)
  return entry
}

async function calculateReview (entry, token) {
  const book = await openingBook
  if (token !== generation) return
  const opening = book[entry.move.after.split(' ').slice(0, 4).join(' ')]
  const index = records.indexOf(entry)
  const result = await rateMove(engine, enginePosition(index), entry.move, opening, entry.draw, records[index - 1]?.result?.rating)
  if (token !== generation) return
  const after = new Chess(entry.move.after)
  if (isKeyRating(result.rating) && !entry.draw && !after.isGameOver()) {
    // Search the response directly so the review shows the continuation from
    // the played position rather than only the short root comparison.
    try {
      const { candidates } = await engine.analyse(enginePosition(index + 1), { milliseconds: 1700 })
      if (candidates[0]?.pv.length && (!result.review.played.pv[1] || result.review.played.pv[1] === candidates[0].pv[0])) result.review.played.pv = [uci(entry.move), ...candidates[0].pv]
    } catch (error) {
      console.warn('Zusätzliche Variantenanalyse nicht verfügbar:', error)
    }
  }
  if (token !== generation) return
  return result
}

async function analyse (entry, token) {
  const result = await calculateReview(entry, token)
  if (!result) return
  entry.result = result
  engineState('ready')
  updateNotation()
  if (records[shown] === entry) showAnalysis()
  if (records.at(-1) === entry) {
    showEvaluation(result)
    showRatingPopup(entry)
  }
}

function enginePosition (ply = records.length) {
  if (!ply) return 'startpos'
  return 'startpos moves ' + records.slice(0, ply).map(({ move }) => uci(move)).join(' ')
}

async function runTurn (entry, token = generation) {
  busy = true
  updateTiles()
  try {
    if (entry) await analyse(entry, token)
    if (token !== generation || game.isGameOver() || mode === 'local' || game.turn() === 'w') return

    if (entry?.move.color === 'w' && isKeyRating(entry.result.rating)) {
      pendingReply = entry
      updatePlayers()
      return
    }
    const pause = new Promise(resolve => setTimeout(resolve, entry ? 850 : 0))
    const opponent = await engine.analyse(enginePosition(), strength[level])
    await pause
    if (token !== generation) return
    const reply = moveFromUci(game, opponent.best)
    await analyse(addMove(reply), token)
  } catch (error) {
    console.error(error)
    if (token === generation) {
      engineState('error')
      showAnalysis()
    }
  } finally {
    if (token === generation) {
      busy = false
      updateTiles()
      executePremove()
    }
  }
}

function commit (move) {
  if (!interactive()) return
  if (online) {
    followLive = true
    onlineAction('move', { move: uci(move) })
    return
  }
  busy = true
  const played = game.move({ from: move.from, to: move.to, promotion: move.promotion })
  runTurn(addMove(played))
}

function receiveOnline (changed) {
  if (!online?.state?.outcome) historicalBoard = null
  const state = online?.state
  if (state && changed) {
    const replace = records.length > state.moves.length || records.some(({ move }, index) => uci(move) !== state.moves[index])
    if (replace) {
      premove = null
      followLive = true
      generation++
      game.reset()
      records.length = 0
      stopPreview()
      popupEntry = null
      ratingMarker.hidden = true
    }
    const start = records.length
    let animated
    for (const token of state.moves.slice(start)) {
      const move = moveFromUci(game, token)
      records.push({ move, result: null, draw: game.isDraw() })
      if (!replace && start === state.moves.length - 1) animated = move
    }
    let newest
    state.reviews.forEach((result, index) => {
      const entry = records[index]
      if (!entry.result) newest = entry
      entry.result = result
      entry.revisedRating ??= classifyMove(entry.move, result, records[index - 1]?.result?.rating)
      entry.result.rating = entry.revisedRating
    })
    if (start !== state.moves.length || replace) {
      if (replace || (followLive && !preview)) shown = records.length - 1
      selected = null
      targets = []
    }
    if (replace || (start !== state.moves.length && !animated && !preview)) resetBoardPieces()
    redraw(animated)
    if (newest && !records.slice(state.reviews.length).some(({ move }) => move.from === newest.move.to || move.to === newest.move.to)) {
      showRatingPopup(newest)
    }
  } else {
    updatePlayers()
    updateTiles()
  }
  if (state?.color === 'w' && !sharedEngine && !analyserReady && !engineFailed) readySharedEngine()
  pumpSharedReview()
  if (state?.outcome) premove = null
  executePremove()
}

async function onlineAction (action, data) {
  if (!online?.state || busy) return
  busy = true
  onlineNotice = ''
  updateTiles()
  updatePlayers()
  try {
    await online.play(action, data)
  } catch (failure) {
    onlineNotice = onlineModule.errorText(failure)
  } finally {
    busy = false
    updateTiles()
    updatePlayers()
    executePremove()
  }
}

function readySharedEngine () {
  if (sharedEngine || analyserReady) return sharedEngine
  engineState('loading')
  sharedEngine = engine.ready().then(() => {
    analyserReady = true
    engineState('ready')
  }).catch(() => {
    engineState('error')
  }).finally(() => {
    sharedEngine = null
    if (analyserReady) pumpSharedReview()
  })
  return sharedEngine
}

async function pumpSharedReview () {
  const state = online?.state
  if (!online?.connected || !state?.ready || analysingShared || state.reviews.length >= records.length) return
  if (state.color === 'b' && state.guestWait > 0) return
  if (!analyserReady) {
    if (!engineFailed) readySharedEngine()
    return
  }

  const index = state.reviews.length
  const token = generation
  analysingShared = true
  try {
    const claim = await online.claim(index)
    if (token !== generation || !records[index]) return
    const result = await calculateReview(records[index], token)
    if (!result) return
    await online.publish(claim, result)
  } catch (failure) {
    if (!failure.status) {
      analyserReady = false
      engineState('error')
    } else if (failure.status !== 409) {
      console.error(failure)
    }
  } finally {
    analysingShared = false
  }
}

function chooseDestination (from, to) {
  if (canPremove()) {
    const move = premoveTargets(from).find(m => m.to === to)
    if (!move) return false
    premove = move
    select(null)
    return true
  }
  const options = game.moves({ square: from, verbose: true }).filter(move => move.to === to)
  if (!options.length) return false
  if (!options[0].promotion) {
    commit(options[0])
    return true
  }
  const choices = $('promotion-options')
  choices.replaceChildren()
  for (const move of options) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'secondary promotion-piece'
    button.setAttribute('aria-label', pieceNames[move.promotion])
    button.title = pieceNames[move.promotion]
    button.append(figureFor(move.color, move.promotion))
    button.addEventListener('click', () => {
      $('promotion-dialog').close()
      commit(move)
    }, { once: true })
    choices.append(button)
  }
  $('promotion-dialog').showModal()
  return true
}

function tap (square) {
  if (!interactive() && !canPremove()) return
  if (premove && (premove.from === square || premove.to === square) && !selected) {
    premove = null
    updateTiles()
    return
  }
  if (selected === square) select(null)
  else if (selected && chooseDestination(selected, square)) return
  else select(game.get(square)?.color === (canPremove() ? playerColor() : game.turn()) ? square : null)
}

board.addEventListener('pointerdown', event => {
  const tile = event.target.closest('.square')
  if (!tile || (!interactive() && !canPremove()) || !event.isPrimary || event.button !== 0) return
  const square = tile.dataset.square
  focused = square
  drag = { id: event.pointerId, square, x: event.clientX, y: event.clientY, piece: null }
  board.setPointerCapture(event.pointerId)
})

board.addEventListener('pointermove', event => {
  if (drag?.id !== event.pointerId) return
  const dx = event.clientX - drag.x
  const dy = event.clientY - drag.y
  if (!drag.piece && Math.hypot(dx, dy) > 5 && game.get(drag.square)?.color === (canPremove() ? playerColor() : game.turn())) {
    drag.piece = pieces.get(drag.square)
    drag.piece.classList.add('dragging')
    board.classList.add('drag-active')
    select(drag.square)
  }
  if (drag.piece) {
    const [column, row] = position(drag.square)
    drag.piece.style.transform = `translate(calc(${column * 100}% + ${dx}px), calc(${row * 100}% + ${dy}px))`
  }
})

function releasePointer (event, cancelled = false) {
  if (drag?.id !== event.pointerId) return
  const { square, piece } = drag
  drag = null
  board.classList.remove('drag-active')
  if (piece) {
    piece.classList.remove('dragging')
    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.square')?.dataset.square
    if (cancelled || !target || !chooseDestination(square, target) || $('promotion-dialog').open || premove) placement(piece, square)
  } else if (!cancelled) {
    tap(square)
  }
}

board.addEventListener('pointerup', releasePointer)
board.addEventListener('pointercancel', event => releasePointer(event, true))
board.addEventListener('click', event => {
  const square = event.target.closest('.square')?.dataset.square
  if (event.detail === 0 && square) tap(square)
})
board.addEventListener('keydown', event => {
  if (preview) return
  const square = event.target.closest('.square')?.dataset.square
  if (!square) return
  const shifts = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }
  if (event.key === 'Escape') {
    premove = null
    select(null)
    return
  }
  const shift = shifts[event.key]
  if (!shift) return
  event.preventDefault()
  const [column, row] = position(square)
  const limit = number => Math.max(0, Math.min(7, number))
  focused = squareAt(limit(column + shift[0]), limit(row + shift[1]))
  updateTiles()
  tiles.get(focused).focus()
})

$('move-list').addEventListener('click', event => {
  const item = event.target.closest('button[data-move-index]')
  if (!item) return
  if (historicalBoard) return reviewPly(Number(item.dataset.moveIndex))
  shown = Number(item.dataset.moveIndex)
  followLive = shown === records.length - 1
  markNotation()
  showAnalysis()
})

const reviewToggle = $('review-toggle')
const reviewMagnet = $('review-magnet')
reviewToggle.addEventListener('click', () => {
  if (reviewToggle.getAttribute('aria-disabled') === 'true') {
    if (!reducedMotion.matches) {
      reviewToggle.querySelector('svg').animate(
        [{ transform: 'rotate(0)' }, { transform: 'rotate(-12deg)' }, { transform: 'rotate(10deg)' }, { transform: 'rotate(0)' }],
        { duration: 230, easing: 'ease-out' },
      )
    }
    return
  }
  reviewOpen = !reviewOpen
  renderReview()
})
reviewMagnet.addEventListener('pointermove', event => {
  if (event.pointerType !== 'mouse' || reducedMotion.matches) return
  const rect = reviewMagnet.getBoundingClientRect()
  const pull = (point, start, size, range) => Math.max(-1, Math.min(1, (point - start) * 2 / size - 1)) * range
  reviewToggle.style.setProperty('--magnet-x', `${pull(event.clientX, rect.left, rect.width, 5.5)}px`)
  reviewToggle.style.setProperty('--magnet-y', `${pull(event.clientY, rect.top, rect.height, 4.5)}px`)
})
reviewMagnet.addEventListener('pointerleave', () => {
  reviewToggle.style.removeProperty('--magnet-x')
  reviewToggle.style.removeProperty('--magnet-y')
})

$('flip-button').addEventListener('click', () => {
  flipped = !flipped
  play.classList.toggle('flipped', flipped)
  $('flip-button').setAttribute('aria-pressed', String(flipped))
  setTiles()
  syncPieces()
  updateTiles()
  positionRatingPopup()
})

$('undo-button').addEventListener('click', () => {
  premove = null
  if (preview || !records.length) return
  if (online) {
    onlineAction('undo')
    return
  }
  generation++
  busy = false
  pendingReply = null
  historicalBoard = null
  const reverse = game.undo()
  records.pop()
  if (mode === 'computer' && reverse.color === 'b') {
    game.undo()
    records.pop()
  }
  selected = null
  targets = []
  shown = records.length - 1
  layer.replaceChildren()
  pieces.clear()
  redraw()
  const unrated = records.at(-1)
  if (unrated && !unrated.result && !engineFailed) runTurn(unrated)
})

function restart () {
  premove = null
  historicalBoard = null
  generation++
  busy = false
  pendingReply = null
  game.reset()
  records.length = 0
  mode = $('mode').value
  level = $('level').value
  selected = null
  targets = []
  shown = -1
  reviewOpen = false
  layer.replaceChildren()
  pieces.clear()
  redraw()
}

$('variant-back').addEventListener('click', () => goToPreviewStep(preview.ply - 1))
$('variant-next').addEventListener('click', () => goToPreviewStep(preview.ply + 1))
$('variant-exit').addEventListener('click', () => {
  stopPreview()
  tiles.get(focused).focus({ preventScroll: true })
})
$('review-reply').addEventListener('click', () => {
  if (preview || (!pendingReply && !online?.state?.pause)) return
  shown = online ? online.state.pause.ply : records.indexOf(pendingReply)
  reviewOpen = true
  markNotation()
  showAnalysis()
  $('move-review').querySelector('[data-variant-line="played"] .review-play')?.click()
})
$('continue-computer').addEventListener('click', () => {
  if (online) {
    onlineAction('continue')
    return
  }
  if (!pendingReply || preview) return
  pendingReply = null
  updatePlayers()
  runTurn(null)
})
$('friend-auto-pause').addEventListener('change', event => {
  onlineAction('settings', { autoPause: event.currentTarget.checked })
})
play.addEventListener('keydown', event => {
  if (!preview) return
  if (event.key === 'Escape') {
    event.preventDefault()
    $('variant-exit').click()
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault()
    goToPreviewStep(preview.ply + (event.key === 'ArrowLeft' ? -1 : 1))
  }
})

$('mode').addEventListener('change', () => {
  $('level-wrap').hidden = $('mode').value === 'local'
  if (!records.length) restart()
})
$('level').addEventListener('change', () => {
  level = $('level').value
})
$('new-game').addEventListener('click', () => {
  if (!records.length || game.isGameOver()) restart()
  else $('restart-dialog').showModal()
})
$('restart-dialog').addEventListener('close', () => {
  if ($('restart-dialog').returnValue === 'restart') restart()
  $('restart-dialog').returnValue = ''
})

$('retry-engine').addEventListener('click', () => {
  if (busy) return
  if (online) {
    readySharedEngine()
    return
  }
  initialiseEngine(true)
})

async function initialiseEngine (retry = false) {
  engineState('loading')
  try {
    await engine.ready()
    engineState('ready')
    if (retry && !busy) {
      const token = generation
      busy = true
      updateTiles()
      for (const entry of records.filter(record => !record.result)) {
        await analyse(entry, token)
        if (generation !== token) return
      }
      if (!pendingReply) await runTurn(null, token)
    }
    showAnalysis()
  } catch (error) {
    console.error(error)
    if (retry) busy = false
    engineState('error')
    updateTiles()
    showAnalysis()
  }
}

for (const [rating, { label, symbol }] of Object.entries(ratings)) {
  const item = document.createElement('li')
  const icon = document.createElement('span')
  icon.className = `legend-icon ${rating}`
  icon.textContent = symbol
  icon.setAttribute('aria-hidden', 'true')
  item.append(icon, label)
  $('legend-list').append(item)
}

if (online) {
  presence('playing')
  $('friend-rematch').addEventListener('click', () => onlineAction('rematch'))
  play.classList.toggle('flipped', flipped)
  $('flip-button').setAttribute('aria-pressed', String(flipped))
  $('cancel-undo').addEventListener('click', () => onlineAction('cancel-undo'))
  $('friend-resign').addEventListener('click', () => $('friend-resign-dialog').showModal())
  $('friend-resign-dialog').addEventListener('close', () => {
    if ($('friend-resign-dialog').returnValue === 'resign') onlineAction('resign')
    $('friend-resign-dialog').returnValue = ''
  })
}
setTiles()
redraw()
if (online) {
  $('engine-text').textContent = 'Gemeinsame Live-Analyse'
  online.refresh()
} else if (!onlineModule) {
  presence('training')
  initialiseEngine()
}
