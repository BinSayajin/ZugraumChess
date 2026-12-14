import { Chess } from './vendor/chess.js'

const workerUrl = new URL('./vendor/stockfish-worker.js#' +
  encodeURIComponent(new URL('./vendor/stockfish-19-single.wasm', import.meta.url).href), import.meta.url)
const value = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 }

export const ratings = {
  forced: { label: 'Erzwungener Zug', symbol: '□', text: 'In dieser Stellung gab es genau einen legalen Zug.' },
  mate: { label: 'Schachmatt', symbol: '#', text: 'Dieser Zug beendet die Partie mit Matt.' },
  opening: { label: 'Eröffnung', symbol: '◈', text: 'Ein Zug aus der bekannten Eröffnungstheorie.' },
  brilliant: { label: 'Brillant', symbol: '!!', text: 'Ein Figurenopfer, das die Engine als starken Zug bestätigt.' },
  great: { label: 'Toller Zug', symbol: '!', text: 'Dieser Zug hebt sich deutlich von den Alternativen ab.' },
  excellent: { label: 'Ausgezeichneter Zug', symbol: '✓', text: 'Der Zug erhält fast alle erwarteten Punkte.' },
  miss: { label: 'Verpasste Chance', symbol: '×', text: 'Nach dem gegnerischen Fehler war ein Gewinn möglich.' },
  best: { label: 'Bester Zug', symbol: '✓', text: 'Dieser Zug liegt nahe an der besten Fortsetzung.' },
  good: { label: 'Guter Zug', symbol: '✓', text: 'Deine Chancen ändern sich durch diesen Zug kaum.' },
  inaccuracy: { label: 'Ungenauigkeit', symbol: '?!', text: 'Eine andere Fortsetzung hätte deine Chancen verbessert.' },
  mistake: { label: 'Fehler', symbol: '?', text: 'Dieser Zug verschlechtert die Stellung spürbar.' },
  blunder: { label: 'Grober Fehler', symbol: '??', text: 'Dieser Zug verschlechtert die Stellung deutlich.' },
}

export class Engine {
  constructor (onDownload = () => {}) {
    this.queue = Promise.resolve()
    this.onDownload = onDownload
  }

  async request (commands, end, receive = () => {}, timeoutMs = 12000) {
    const worker = this.worker
    return new Promise((resolve, reject) => {
      const finish = (error, line) => {
        clearTimeout(timeout)
        worker.removeEventListener('message', onMessage)
        worker.removeEventListener('error', onError)
        if (error) {
          worker.terminate()
          this.worker = null
          reject(error)
        } else {
          resolve(line)
        }
      }
      const onMessage = ({ data }) => {
        for (const line of String(data).split('\n')) {
          receive(line)
          if (end.test(line)) {
            finish(null, line)
            break
          }
        }
      }
      const onError = () => finish(new Error('Stockfish konnte nicht geladen werden.'))
      const timeout = setTimeout(() => finish(new Error('Die Engine antwortet nicht.')), timeoutMs)
      worker.addEventListener('message', onMessage)
      worker.addEventListener('error', onError)
      for (const command of commands) worker.postMessage(command)
    })
  }

  schedule (task) {
    const result = this.queue.then(async () => {
      if (!this.worker) {
        this.worker = new Worker(workerUrl)
        this.worker.addEventListener('message', ({ data }) => {
          if (data?.type === 'download') this.onDownload(data.loaded / data.total)
        })
        await this.request(['uci'], /^uciok/, undefined, 180000)
        await this.request([
          'setoption name Hash value 32',
          'setoption name UCI_ShowWDL value true',
          'isready',
        ], /^readyok/)
      }
      return task()
    })
    this.queue = result.catch(() => {})
    return result
  }

  ready () {
    return this.schedule(() => {})
  }

  analyse (position, { lines = 1, milliseconds = 1000, depth, searchMove, skill = 20 } = {}) {
    return this.schedule(async () => {
      const results = new Map()
      const depthLimit = depth ? ` depth ${depth}` : ''
      const moveLimit = searchMove ? ` searchmoves ${searchMove}` : ''
      const best = await this.request([
        `setoption name Skill Level value ${skill}`,
        `setoption name MultiPV value ${lines}`,
        `position ${position}`,
        `go movetime ${milliseconds}${depthLimit}${moveLimit}`,
      ], /^bestmove /, line => {
        const info = line.match(/^info depth (\d+).*? multipv (\d+) score (cp|mate) (-?\d+) (?:.*? )?pv (.+)$/)
        if (!info || /(?:upperbound|lowerbound)/.test(line)) return
        const [, depth, rank, kind, score, pv] = info
        const [, wins, draws] = line.match(/\bwdl (\d+) (\d+) \d+/) || []
        const likelihood = wins === undefined ? undefined : (Number(wins) + Number(draws) / 2) / 1000
        if (!results.has(Number(depth))) results.set(Number(depth), [])
        results.get(Number(depth))[Number(rank) - 1] = {
          depth: Number(depth), kind, score: Number(score), likelihood, pv: pv.trim().split(/\s+/),
        }
      })
      const byDepth = [...results.values()].reverse()
      const candidates = byDepth.find(group => group.filter(Boolean).length >= lines) ?? byDepth.find(group => group[0]) ?? []
      return { candidates, best: best.split(' ')[1] }
    })
  }
}

export function uci (move) {
  return move.from + move.to + (move.promotion || '')
}

export function moveFromUci (board, move) {
  return board.move({ from: move.slice(0, 2), to: move.slice(2, 4), promotion: move[4] })
}

function centipawns (line) {
  if (line.kind === 'cp') return line.score
  return Math.sign(line.score || -1) * (10000 - Math.abs(line.score) * 10)
}

function chances (line) {
  if (line.kind === 'mate') return line.score > 0 ? 1 : 0
  if (line.likelihood !== undefined) return line.likelihood
  return 1 / (1 + Math.exp(-.004 * centipawns(line)))
}

function material (board, side) {
  return board.board().flat().reduce((sum, piece) => {
    if (!piece) return sum
    return sum + value[piece.type] * (piece.color === side ? 1 : -1)
  }, 0)
}

function isSacrifice (move, line) {
  const before = new Chess(move.before)
  const after = new Chess(move.after)
  if (after.isGameOver() || !line.pv[1]) return false
  const reply = moveFromUci(after, line.pv[1])
  if (!reply.captured || reply.captured === 'p') return false
  const baseline = material(before, move.color)
  if (material(after, move.color) > baseline - 2) return false
  for (const next of line.pv.slice(2, 4)) moveFromUci(after, next)
  return material(after, move.color) <= baseline - 2
}

// Maximum material gain from a sequence of captures on this square.
// Each side can stop the exchange. chess.js supplies only legal captures.
function exchangeGain (board, square) {
  let gain = 0
  for (const capture of board.moves({ verbose: true })) {
    if (capture.to !== square || !capture.captured) continue
    board.move(capture)
    const promotion = capture.promotion ? value[capture.promotion] - 1 : 0
    gain = Math.max(gain, value[capture.captured] + promotion - exchangeGain(board, square))
    board.undo()
  }
  return gain
}

export function classifyMove (move, result, previousRating) {
  const { played, other, scoreLoss, pointsLoss } = result.review
  if (result.checkmate) return 'mate'
  if (new Chess(move.before).moves().length === 1) return 'forced'
  const best = move.san === result.bestMove
  const loss = Math.max(0, Math.round(pointsLoss * 1000000) / 1000000)
  if (!best && other) {
    const after = new Chess(move.after)
    const reply = played.pv[1] && moveFromUci(after, played.pv[1])
    if (reply && after.isCheckmate()) {
      const alternative = new Chess(move.before)
      moveFromUci(alternative, other.pv[0])
      if (!alternative.moves().some(san => san.endsWith('#'))) return 'blunder'
    }
    if (reply && (reply.captured || reply.promotion)) {
      const immediateGain = (value[reply.captured] ?? 0) + (reply.promotion ? value[reply.promotion] - 1 : 0)
      const net = immediateGain - exchangeGain(after, reply.to) - (value[move.captured] ?? 0) - (move.promotion ? value[move.promotion] - 1 : 0)
      if (net > 0 && (loss >= .20 || (net >= 3 && scoreLoss >= 200))) return 'blunder'
    }
    if (['mistake', 'blunder'].includes(previousRating) && chances(other) >= .9 && chances(played) <= .55) return 'miss'
    if (played.kind === 'mate' && played.score < 0 && played.score >= -3 && other.kind === 'cp') return 'mistake'
    if (other.kind === 'mate' && other.score > 0 && other.score <= 3 && played.kind === 'cp') return loss >= .10 ? 'mistake' : 'inaccuracy'
  }
  if (loss >= .10) return 'mistake'
  if (loss >= .05) return 'inaccuracy'
  if (result.opening !== undefined) return 'opening'
  if (loss < .02 && chances(played) >= .5 && other && chances(other) < .95 && isSacrifice(move, played)) return 'brilliant'
  if (best && other && chances(played) - chances(other) >= .20) return 'great'
  if (best || loss === 0) return 'best'
  return loss < .02 ? 'excellent' : 'good'
}

export async function rateMove (engine, position, move, opening, draw = false, previousRating) {
  const { candidates } = await engine.analyse(position, { lines: 2, milliseconds: 1100 })
  const [best, alternative] = candidates
  const playedUci = uci(move)
  const after = new Chess(move.after)
  const terminal = draw || after.isGameOver()
  let played = candidates.find(line => line.pv[0] === playedUci)
  if (terminal) {
    played = after.isCheckmate()
      ? { kind: 'mate', score: 1, pv: [playedUci] }
      : { kind: 'cp', score: 0, likelihood: .5, pv: [playedUci] }
  }
  if (!played) {
    const forced = await engine.analyse(position, { searchMove: playedUci, depth: best?.depth, milliseconds: 1100 })
    played = forced.candidates[0]
  }
  if (!best || !played) throw new Error('Keine Stellungsbewertung verfügbar.')

  const loss = chances(best) - chances(played)
  // Expected points flatten near 0 and 1. Use the engine scores as a second
  // signal in those positions, without treating mate distances as centipawns.
  const scoreLoss = best.kind === 'cp' && played.kind === 'cp' ? best.score - played.score : 0
  const side = move.color === 'w' ? 1 : -1
  const evaluation = { kind: played.kind, score: played.score * side, cp: centipawns(played) * side }
  const bestMove = moveFromUci(new Chess(move.before), best.pv[0]).san
  const other = playedUci === best.pv[0] ? alternative : best
  const review = { played, other, scoreLoss, pointsLoss: loss }
  const result = { evaluation, bestMove, opening, checkmate: after.isCheckmate(), review }
  return { ...result, rating: classifyMove(move, result, previousRating) }
}
