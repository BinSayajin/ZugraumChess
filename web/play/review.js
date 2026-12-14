import { Chess } from './vendor/chess.js'
import { moveFromUci } from './engine.js'

const pieces = {
  p: 'einen Bauern',
  n: 'einen Springer',
  b: 'einen Läufer',
  r: 'einen Turm',
  q: 'die Dame',
}
const german = { R: 'T', N: 'S', B: 'L', Q: 'D', K: 'K' }
const attackNames = { k: 'König', q: 'Dame', r: 'Turm', b: 'Läufer', n: 'Springer' }
const attackPriority = { k: 5, q: 4, r: 3, n: 2, b: 2 }
const signed = new Intl.NumberFormat('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: 'exceptZero' })
const decimal = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 2 })
const list = new Intl.ListFormat('de-DE')

export function isKeyRating (rating) {
  return ['blunder', 'great', 'brilliant'].includes(rating)
}

export function canReview (records, index, mode, finished) {
  const entry = records[index]
  return Boolean(entry?.result && (finished || mode === 'local' || entry.move.color === 'w' || records[index + 1]?.move.color === 'w'))
}

function positionKey (fen) {
  return fen.split(' ', 4).join(' ')
}

export function visibleVariation (before, line, liveFen) {
  const board = new Chess(before)
  const live = liveFen && positionKey(liveFen)
  const moves = []
  for (const token of line?.pv ?? []) {
    if (live && positionKey(board.fen()) === live) return { moves, withheld: true }
    moves.push(moveFromUci(board, token))
  }
  return { moves, withheld: false }
}

export function variationPosition (before, moves, ply) {
  return new Chess(moves[ply - 1]?.after ?? before)
}

export function tacticalAttacks (move) {
  if (!move) return []
  const before = new Chess(move.before)
  const after = new Chess(move.after)
  return after.board().flat()
    .filter(piece => piece && piece.color !== move.color && attackPriority[piece.type])
    .flatMap(piece => {
      const previous = before.attackers(piece.square, move.color)
      const current = after.attackers(piece.square, move.color)
      const from = current.includes(move.to) ? move.to : current.find(square => !previous.includes(square))
      return from ? [{ from, to: piece.square, type: piece.type, name: attackNames[piece.type] }] : []
    })
    .sort((a, b) => attackPriority[b.type] - attackPriority[a.type])
}

export function notation (move) {
  const moveNumber = move.before.split(' ')[5]
  const san = move.san.replace(/^[RNBQK]|(?<==)[RNBQ]/g, symbol => german[symbol])
  return `${moveNumber}.${move.color === 'b' ? ' …' : ''} ${san}`
}

export function scoreLabel (line, side) {
  const favor = line.score < 0 ? (side === 'w' ? 'Schwarz' : 'Weiß') : (side === 'w' ? 'Weiß' : 'Schwarz')
  if (line.kind === 'mate') return `Matt in ${Math.abs(line.score)} für ${favor}`
  if (!line.score) return 'Ausgeglichen (0,00)'
  return `${favor} ${signed.format(Math.abs(line.score) / 100)}`
}

function captureOfReply (variation) {
  const reply = variation.moves[1]
  if (!reply?.captured) return null
  let square = reply.to
  for (const move of variation.moves.slice(2)) {
    const capturedOn = move.isEnPassant() ? move.to[0] + move.from[1] : move.to
    if (move.captured && capturedOn === square) return { reply, recovery: move }
    if (move.from === square) square = move.to
  }
  return { reply, recovery: null }
}

function captureText (reply) {
  const actor = reply.color === 'w' ? 'Weiß' : 'Schwarz'
  return `Mit ${notation(reply)} schlägt ${actor} ${pieces[reply.captured]}.`
}

function knightRetreat (move) {
  if (move.piece !== 'n') return ''
  const board = new Chess(move.after)
  const opponent = move.color === 'w' ? 'b' : 'w'
  const files = 'abcdefgh'
  const file = files.indexOf(move.to[0])
  const rank = Number(move.to[1])
  const steps = [[-2,-1], [-2,1], [-1,-2], [-1,2], [1,-2], [1,2], [2,-1], [2,1]]
  const exits = steps.flatMap(([dx, dy]) => {
    const column = files[file + dx]
    const row = rank + dy
    if (!column || row < 1 || row > 8) return []
    const square = column + row
    return board.get(square)?.color === move.color ? [] : [square]
  })
  if (!exits.length || exits.some(square => !board.isAttacked(square, opponent))) return ''
  const fields = new Intl.ListFormat('de-DE').format(exits)
  return ` Die Rückzugsfelder des Springers auf ${move.to} sind angegriffen (${fields}).`
}

export function reviewReason (entry, variation) {
  const { rating, review, checkmate } = entry.result
  const { played, scoreLoss, pointsLoss } = review
  const behavior = captureOfReply(variation)
  const reply = variation.moves[1]
  const attacks = tacticalAttacks(entry.move)
  const attackText = attacks.length > 1
    ? ` Der Zug greift zugleich ${list.format(attacks.map(attack => `${attack.name} auf ${attack.to}`))} an.`
    : ''

  if (rating === 'forced' || new Chess(entry.move.before).moves().length === 1) return 'Dies war der einzige legale Zug.' + (reply?.san.endsWith('#') ? ' Danach setzt ' + notation(reply) + ' matt.' : '')
  if (checkmate) return 'Dieser Zug beendet die Partie mit Schachmatt.'
  if (rating === 'brilliant') {
    const position = scoreLabel(played, entry.move.color)
    if (!reply?.captured) return `Das Figurenopfer gehört zu Stockfishs stärksten Zügen.${attackText} Die Variante erhält die Bewertung „${position}“.`
    const counter = variation.moves[2]
    const compensation = counter?.captured ? ` ${captureText(counter)}` : ''
    const recovery = behavior.recovery
    const recap = recovery ? ` Mit ${notation(recovery)} wird die schlagende Figur später zurückgewonnen.` : ''
    return `${captureText(reply)}${compensation}${knightRetreat(reply)}${recap}${attackText} Die Variante erhält die Bewertung „${position}“.`
  }
  if (['blunder', 'mistake', 'inaccuracy'].includes(rating)) {
    const reasons = []
    const other = review.other
    if (other?.kind === 'mate' && other.score > 0 && played.kind === 'cp') {
      reasons.push('Mit ' + entry.result.bestMove + ' zeigte Stockfish ein erzwungenes Matt in ' + other.score + '.')
    }
    if (played.kind === 'mate' && played.score < 0 && other?.kind === 'cp') {
      reasons.push('Mit ' + entry.result.bestMove + ' ließ sich diese Mattfolge vermeiden.')
    }
    if (scoreLoss >= 50) reasons.push(`Gegenüber dem besten Zug fällt die Bewertung um ${decimal.format(scoreLoss / 100)} Punkte.`)
    else if (pointsLoss > 0) reasons.push(`Gegenüber dem besten Zug sinken die erwarteten Punkte um ${Math.round(pointsLoss * 100)} Prozentpunkte.`)
    const immediateMate = reply?.san.endsWith('#')
    if (immediateMate) reasons.push(`Mit ${notation(reply)} setzt der Gegner sofort matt.`)
    else if (reply?.captured) reasons.push(captureText(reply))
    else if (reply) reasons.push(`Stockfish nutzt den Fehler mit ${notation(reply)} aus.`)
    const laterCapture = variation.moves.slice(3).find(move => move.color !== entry.move.color && move.captured && move.captured !== 'p')
    if (laterCapture) reasons.push(captureText(laterCapture))
    if (!immediateMate && played.kind === 'mate' && played.score < 0) reasons.push(`Die Variante führt zu ${scoreLabel(played, entry.move.color)}.`)
    return reasons.join(' ')
  }
  if (rating === 'miss') return 'Nach dem gegnerischen Fehler gab ' + entry.result.bestMove + ' eine Gewinnchance. Die Varianten zeigen beide Fortsetzungen.'
  if (rating === 'opening') return 'Der Zug gehört zu einer Variante aus dem Eröffnungsbuch.'
  if (rating === 'great') {
    if (attackText) return `Stockfish bewertet den Zug deutlich besser als die Alternativen.${attackText}`
    if (played.kind === 'mate' && played.score > 0) return `Die Variante erzwingt ${scoreLabel(played, entry.move.color)}.`
    const followup = variation.moves.slice(2).find(move => move.color === entry.move.color && move.captured && move.captured !== 'p')
    const delta = review.other?.kind === 'cp' && played.kind === 'cp' ? played.score - review.other.score : 0
    if (followup) return `Der Zug verbessert die Stellung. ${captureText(followup)}`
    if (delta > 0) return `Stockfish bewertet den Zug um ${decimal.format(delta / 100)} Punkte höher als die nächste Alternative.`
    return 'Stockfish sieht diesen Zug deutlich vor den nächstbesten Alternativen.'
  }
  if (rating === 'best') return 'Die Bewertung liegt sehr nah an Stockfishs bester Fortsetzung.'
  return 'Der Zug verändert die erwarteten Punkte nur leicht.'
}
