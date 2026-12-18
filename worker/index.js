import { Chess } from '../web/vendor/chess.js'
import { assets } from './assets.js'

const TOKEN = /^[0-9a-f]{32}$/
const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/
const ROOM_TTL = 7 * 24 * 60 * 60 * 1000
const REVIEW_GRACE = 9500
const GUEST_GRACE = 13000
const KEY_RATINGS = new Set(['blunder', 'great', 'brilliant'])
const RATINGS = new Set([...KEY_RATINGS, 'excellent', 'miss', 'forced', 'mate', 'opening', 'best', 'good', 'mistake', 'inaccuracy'])
const headers = {
  'X-Robots-Tag': 'noindex, nofollow',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}

function json (value, status = 200) {
  return Response.json(value, { status, headers: { ...headers, 'Cache-Control': 'no-store' } })
}

function error (message, status) {
  return json({ error: message }, status)
}

function token () {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function hash (value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

async function body (request, limit = 512) {
  const reader = request.body?.getReader()
  if (!reader) return null
  const decoder = new TextDecoder()
  let text = ''
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(text + decoder.decode())
      length += value.length
      if (length > limit) {
        await reader.cancel()
        return null
      }
      text += decoder.decode(value, { stream: true })
    }
  } catch {
    return null
  }
}

function loadRoom (db, id) {
  return db.prepare('SELECT * FROM rooms WHERE id = ? AND expires_at > ?').bind(id, Date.now()).first()
}

function snapshot (room, color) {
  return {
    id: room.id,
    color,
    ready: Boolean(room.guest_hash),
    revision: room.revision,
    moves: JSON.parse(room.moves),
    outcome: room.outcome ? JSON.parse(room.outcome) : null,
    reviews: JSON.parse(room.reviews),
    autoPause: Boolean(room.auto_pause),
    analysisWait: room.auto_pause && room.pending_since ? Math.max(0, room.pending_since + REVIEW_GRACE - Date.now()) : 0,
    guestWait: room.pending_since ? Math.max(0, room.pending_since + GUEST_GRACE - Date.now()) : 0,
    pause: room.pause_ply === null ? null : { ply: room.pause_ply, w: Boolean(room.white_ready), b: Boolean(room.black_ready) },
    undo: room.undo_color,
    rematch: { id: room.rematch_white && room.rematch_black ? room.rematch_id : null, own: Boolean(color === 'w' ? room.rematch_white : room.rematch_black), other: Boolean(color === 'w' ? room.rematch_black : room.rematch_white) },
  }
}

function moveText (move) {
  return move.from + move.to + (move.promotion || '')
}

function boardFromMoves (moves) {
  const game = new Chess()
  for (const move of moves) game.move(move)
  return game
}

function validLine (fen, line, expected) {
  if (!line || !['cp', 'mate'].includes(line.kind) || !Number.isInteger(line.score) ||
      Math.abs(line.score) > 20000 || !Array.isArray(line.pv) || !line.pv.length ||
      line.pv.length > 120 || (expected && line.pv[0] !== expected) ||
      (line.likelihood !== undefined && (!Number.isFinite(line.likelihood) || line.likelihood < 0 || line.likelihood > 1))) return null
  const game = new Chess(fen)
  let san
  try {
    for (const token of line.pv) {
      if (typeof token !== 'string' || !UCI.test(token) || game.isGameOver()) return null
      const move = game.move(token)
      if (moveText(move) !== token) return null
      san ??= move.san
    }
  } catch {
    return null
  }
  const summary = { kind: line.kind, score: line.score, pv: line.pv }
  if (line.likelihood !== undefined) summary.likelihood = line.likelihood
  return { summary, san }
}

function validateReview (moves, index, input) {
  if (!RATINGS.has(input?.rating)) return null
  const game = boardFromMoves(moves.slice(0, index))
  const before = game.fen()
  const played = validLine(before, input.review?.played, moves[index])
  const other = input.review?.other && validLine(before, input.review.other)
  if (!played || (input.review?.other && !other)) return null
  if (input.bestMove !== played.san && input.bestMove !== other?.san) return null
  const move = game.move(moves[index])
  const sign = move.color === 'w' ? 1 : -1
  const { kind, score } = played.summary
  const cp = kind === 'cp' ? score : Math.sign(score || -1) * (10000 - Math.abs(score) * 10)
  const { scoreLoss, pointsLoss } = input.review
  if (!Number.isFinite(scoreLoss) || Math.abs(scoreLoss) > 40000 ||
      !Number.isFinite(pointsLoss) || Math.abs(pointsLoss) > 1) return null
  return {
    rating: input.rating,
    evaluation: { kind, score: score * sign, cp: cp * sign },
    bestMove: input.bestMove,
    opening: typeof input.opening === 'string' ? input.opening.slice(0, 180) : undefined,
    checkmate: game.isCheckmate(),
    review: { played: played.summary, other: other?.summary, scoreLoss, pointsLoss },
  }
}

async function analysisAction (db, request, room, color, action) {
  const input = await body(request, action === 'review' ? 24000 : 512)
  const reviews = JSON.parse(room.reviews)
  const moves = JSON.parse(room.moves)
  const ply = reviews.length
  if (ply >= moves.length || input?.ply !== ply) return error('Für diesen Zug liegt bereits eine Bewertung vor.', 409)

  if (action === 'claim') {
    const now = Date.now()
    if (room.lease_until > now || (color === 'b' && room.pending_since + GUEST_GRACE > now)) {
      return error('Der Zug wird bereits analysiert.', 409)
    }
    const lease = token()
    const claimed = await db.prepare('UPDATE rooms SET lease_id = ?, lease_color = ?, lease_until = ? WHERE id = ? AND revision = ? AND lease_until <= ? AND expires_at > ?')
      .bind(lease, color, now + 25000, room.id, room.revision, now, now).run()
    if (claimed.meta.changes !== 1) return error('Der Zug wird bereits analysiert.', 409)
    return json({ lease, ply })
  }

  if (!TOKEN.test(input?.lease) || room.lease_id !== input.lease || room.lease_color !== color) {
    return error('Die Analyse wurde bereits übernommen.', 409)
  }
  const review = validateReview(moves, ply, input.result)
  if (!review) return error('Die Analyse enthält keine gültige Zugfolge.', 422)
  reviews.push(review)
  const finished = reviews.length === moves.length
  const pause = room.auto_pause && KEY_RATINGS.has(review.rating) && finished && !room.outcome ? ply : room.pause_ply
  const updated = await db.prepare('UPDATE rooms SET reviews = ?, pending_since = ?, pause_ply = ?, white_ready = 0, black_ready = 0, lease_id = NULL, lease_color = NULL, lease_until = 0, revision = revision + 1 WHERE id = ? AND revision = ? AND lease_id = ? AND expires_at > ?')
    .bind(JSON.stringify(reviews), finished ? 0 : room.pending_since, pause, room.id, room.revision, room.lease_id, Date.now()).run()
  if (updated.meta.changes !== 1) return error('Der Spielstand hat sich geändert. Die Analyse wird aktualisiert.', 409)
  return json(snapshot(await loadRoom(db, room.id), color))
}

async function controlAction (db, request, room, color, action) {
  const input = await body(request)
  if (action === 'settings') {
    if (color !== 'w') return error('Nur die Person, die eingeladen hat, kann die Analysepause ändern.', 403)
    if (typeof input?.autoPause !== 'boolean') return error('Ungültige Einstellung für die Analysepause.', 400)
    const enabled = Number(input.autoPause)
    await db.prepare(`UPDATE rooms SET auto_pause = ?,
      pause_ply = CASE WHEN ? = 0 THEN NULL ELSE pause_ply END,
      white_ready = 0, black_ready = 0, revision = revision + 1
      WHERE id = ? AND outcome IS NULL AND expires_at > ? AND auto_pause <> ?`)
      .bind(enabled, enabled, room.id, Date.now(), enabled).run()
    return json(snapshot(await loadRoom(db, room.id), color))
  }
  if (!Number.isSafeInteger(input?.revision) || !room.guest_hash || room.outcome) return error('Der Spielstand hat sich geändert.', 409)
  if (action === 'continue') {
    if (!Number.isSafeInteger(input.ply)) return error('Die Analysepause hat sich geändert.', 409)
    const white = color === 'w'
    const ready = white ? 'white_ready' : 'black_ready'
    const other = white ? 'black_ready' : 'white_ready'
    const changed = await db.prepare(`UPDATE rooms SET pause_ply = CASE WHEN ${other} = 1 THEN NULL ELSE pause_ply END,
      ${ready} = 1, revision = revision + 1 WHERE id = ? AND outcome IS NULL AND expires_at > ?
      AND pause_ply = ? AND ${ready} = 0 AND (revision = ? OR (revision = ? AND ${other} = 1))`)
      .bind(room.id, Date.now(), input.ply, input.revision, input.revision + 1).run()
    if (changed.meta.changes !== 1) return error('Die Analysepause hat sich geändert.', 409)
    return json(snapshot(await loadRoom(db, room.id), color))
  }
  if (input.revision !== room.revision) return error('Der Spielstand hat sich geändert.', 409)
  let statement
  if (action === 'undo' && room.undo_color && room.undo_color !== color) {
    const moves = JSON.parse(room.moves)
    moves.pop()
    const reviews = JSON.parse(room.reviews).slice(0, moves.length)
    statement = db.prepare('UPDATE rooms SET moves = ?, reviews = ?, pending_since = ?, pause_ply = NULL, white_ready = 0, black_ready = 0, undo_color = NULL, lease_id = NULL, lease_color = NULL, lease_until = 0, revision = revision + 1 WHERE id = ? AND revision = ?')
      .bind(JSON.stringify(moves), JSON.stringify(reviews), moves.length === reviews.length ? 0 : Date.now(), room.id, room.revision)
  } else {
    if (action === 'undo' && !JSON.parse(room.moves).length) return error('Es gibt noch keinen Zug zum Zurücknehmen.', 409)
    statement = db.prepare('UPDATE rooms SET undo_color = ?, revision = revision + 1 WHERE id = ? AND revision = ?')
      .bind(action === 'undo' ? color : null, room.id, room.revision)
  }
  const changed = await statement.run()
  if (changed.meta.changes !== 1) return error('Der Spielstand hat sich geändert.', 409)
  return json(snapshot(await loadRoom(db, room.id), color))
}

function chessResult (game) {
  if (game.isCheckmate()) return { kind: 'mate', winner: game.turn() === 'w' ? 'b' : 'w' }
  if (game.isStalemate()) return { kind: 'stalemate' }
  if (game.isInsufficientMaterial()) return { kind: 'material' }
  if (game.isThreefoldRepetition()) return { kind: 'repetition' }
  if (game.isDraw()) return { kind: 'fifty' }
  return null
}

async function createRoom (db, request) {
  const input = await body(request)
  if (!TOKEN.test(input?.playerToken)) return error('Spielerschlüssel fehlt.', 400)
  const id = token()
  const invite = token()
  await db.prepare('INSERT INTO rooms (id, host_hash, invite_hash, expires_at, auto_pause) VALUES (?, ?, ?, ?, 0)')
    .bind(id, await hash(input.playerToken), await hash(invite), Date.now() + ROOM_TTL).run()
  const room = await loadRoom(db, id)
  return json({ ...snapshot(room, 'w'), invite }, 201)
}

async function joinRoom (db, request, id) {
  const input = await body(request)
  if (!TOKEN.test(input?.playerToken) || !TOKEN.test(input?.invite)) return error('Ungültiger Einladungslink.', 400)
  const [playerHash, inviteHash] = await Promise.all([hash(input.playerToken), hash(input.invite)])
  await db.prepare('UPDATE rooms SET guest_hash = ?, revision = revision + 1 WHERE id = ? AND invite_hash = ? AND guest_hash IS NULL AND expires_at > ? AND host_hash <> ?')
    .bind(playerHash, id, inviteHash, Date.now(), playerHash).run()
  const room = await loadRoom(db, id)
  if (!room || inviteHash !== room.invite_hash) return error('Diese Einladung ist ungültig oder abgelaufen.', 404)
  if (room.host_hash === playerHash) return json(snapshot(room, 'w'))
  if (room.guest_hash !== playerHash) return error('Diese Einladung wurde bereits angenommen.', 409)
  return json(snapshot(room, 'b'))
}

async function gameAction (db, request, room, color, action) {
  const input = await body(request)
  if (!Number.isSafeInteger(input?.revision)) return error('Die Partie muss zuerst synchronisiert werden.', 400)
  if (room.revision !== input.revision || room.outcome || !room.guest_hash) {
    return error('Der Spielstand hat sich geändert. Das Brett wird aktualisiert.', 409)
  }
  const moves = JSON.parse(room.moves)
  let outcome
  if (action === 'resign') {
    outcome = { kind: 'resignation', winner: color === 'w' ? 'b' : 'w' }
  } else {
    if (room.auto_pause && (room.pause_ply !== null || (room.pending_since && room.pending_since + REVIEW_GRACE > Date.now()))) {
      return error('Die Partie wartet auf die Analyse oder eure Freigabe.', 409)
    }
    if (typeof input.move !== 'string' || !UCI.test(input.move)) return error('Ungültiges Zugformat.', 400)
    const game = boardFromMoves(moves)
    if (game.turn() !== color) return error('Dein Freund ist am Zug.', 409)
    try {
      const move = game.move(input.move)
      const expected = moveText(move)
      if (expected !== input.move) return error('Dieser Zug ist ungültig.', 422)
      moves.push(expected)
    } catch {
      return error('Dieser Zug ist ungültig.', 422)
    }
    outcome = chessResult(game)
  }
  const pending = action === 'move' ? (room.pending_since || Date.now()) : room.pending_since
  const result = await db.prepare('UPDATE rooms SET moves = ?, outcome = ?, pending_since = ?, undo_color = NULL, pause_ply = NULL, revision = revision + 1 WHERE id = ? AND revision = ? AND outcome IS NULL AND expires_at > ?')
    .bind(JSON.stringify(moves), outcome && JSON.stringify(outcome), pending, room.id, input.revision, Date.now()).run()
  if (result.meta.changes !== 1) return error('Der Spielstand hat sich geändert. Das Brett wird aktualisiert.', 409)
  return json(snapshot(await loadRoom(db, room.id), color))
}

async function lobbyAction (request, db, path) {
  const auth = request.headers.get('Authorization')?.match(/^Bearer ([0-9a-f]{32})$/)
  if (!auth || request.method !== 'POST') return error('Spielerschlüssel fehlt.', 401)
  const player = await hash(auth[1])
  const input = await body(request)
  const now = Date.now()
  const cutoff = now - 25000
  if (path === '/api/lobby') {
    const name = typeof input?.name === 'string' ? input.name.trim().slice(0, 24) : ''
    const activity = ['lobby', 'playing', 'training'].includes(input?.activity) ? input.activity : 'lobby'
    if (!name) return error('Bitte gib einen Spielernamen ein.', 400)
    await db.prepare('INSERT INTO lobby_players VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, activity=excluded.activity, seen=excluded.seen')
      .bind(player, name, activity, now).run()
    const players = await db.prepare('SELECT id,name,activity FROM lobby_players WHERE seen>? AND id<>? ORDER BY name LIMIT 100').bind(cutoff, player).all()
    const requests = await db.prepare(`SELECT r.id,r.status,r.sender,r.recipient,p.name AS senderName,q.name AS recipientName
      FROM match_requests r JOIN lobby_players p ON p.id=r.sender JOIN lobby_players q ON q.id=r.recipient
      WHERE r.expires_at>? AND (r.sender=? OR r.recipient=?) AND r.status IN ('pending','accepted','declined') ORDER BY r.expires_at DESC LIMIT 20`).bind(now, player, player).all()
    return json({ player, players: players.results, requests: requests.results })
  }
  if (path === '/api/lobby/challenge') {
    const target = input?.target
    if (typeof target !== 'string' || !/^[0-9a-f]{64}$/.test(target) || target === player) return error('Spieler ungültig.', 400)
    const changed = await db.prepare(`INSERT INTO match_requests (id,sender,recipient,expires_at)
      SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM lobby_players WHERE id IN (?,?) AND activity='lobby' AND seen>?)=2
      AND NOT EXISTS (SELECT 1 FROM match_requests WHERE expires_at>? AND status='pending' AND (sender IN (?,?) OR recipient IN (?,?)))`)
      .bind(token(), player, target, now+60000, player, target, cutoff, now, player, target, player, target).run()
    return changed.meta.changes ? json({ ok: true }) : error('Spieler ist gerade nicht verfügbar oder eine Anfrage läuft bereits.', 409)
  }
  if (!TOKEN.test(input?.id) || !['accept','decline','cancel'].includes(path.split('/').at(-1))) return error('Anfrage ungültig.', 400)
  const action = path.split('/').at(-1)
  const column = action === 'cancel' ? 'sender' : 'recipient'
  const status = action === 'accept' ? 'accepted' : 'declined'
  const changed = await db.prepare(`UPDATE match_requests SET status=?,expires_at=? WHERE id=? AND ${column}=? AND status='pending' AND expires_at>?`)
    .bind(status, now+60000, input.id, player, now).run()
  if (!changed.meta.changes) return error('Diese Anfrage ist abgelaufen.', 409)
  if (action === 'accept') {
    await db.prepare(`INSERT OR IGNORE INTO rooms (id,host_hash,guest_hash,invite_hash,expires_at,auto_pause)
      SELECT id,sender,recipient,?, ?,0 FROM match_requests WHERE id=? AND status='accepted'`)
      .bind(await hash(token()), now+ROOM_TTL, input.id).run()
    await db.prepare("UPDATE lobby_players SET activity='playing' WHERE id IN (SELECT sender FROM match_requests WHERE id=? UNION SELECT recipient FROM match_requests WHERE id=?)")
      .bind(input.id, input.id).run()
  }
  return json({ ok: true })
}

async function rematchAction (db, room, color) {
  if (!room.outcome || !room.guest_hash) return error('Die Partie läuft noch.', 409)
  const flag = color === 'w' ? 'rematch_white' : 'rematch_black'
  await db.prepare(`UPDATE rooms SET ${flag}=1, rematch_id=COALESCE(rematch_id,?), revision=revision+1 WHERE id=? AND ${flag}=0`)
    .bind(token(), room.id).run()
  const updated = await loadRoom(db, room.id)
  if (updated.rematch_white && updated.rematch_black) {
    await db.prepare('INSERT OR IGNORE INTO rooms (id,host_hash,guest_hash,invite_hash,expires_at,auto_pause) VALUES (?,?,?,?,?,?)')
      .bind(updated.rematch_id, updated.guest_hash, updated.host_hash, await hash(token()), Date.now()+ROOM_TTL, updated.auto_pause).run()
  }
  return json(snapshot(updated, color))
}

async function api (request, db, path) {
  if (path === '/api/lobby' || path.startsWith('/api/lobby/')) return lobbyAction(request, db, path)
  if (request.method === 'POST' && path === '/api/rooms') return createRoom(db, request)
  const match = path.match(/^\/api\/rooms\/([0-9a-f]{32})(?:\/(join|move|resign|claim|review|continue|undo|cancel-undo|settings|rematch))?$/)
  if (!match) return error('Dieser Spielraum existiert nicht.', 404)
  const [, id, action] = match
  if (action === 'join' && request.method === 'POST') return joinRoom(db, request, id)
  if (request.method !== (action ? 'POST' : 'GET')) return error('Aktion nicht verfügbar.', 405)
  const auth = request.headers.get('Authorization')?.match(/^Bearer ([0-9a-f]{32})$/)
  if (!auth) return error('Dein Spielerplatz konnte nicht bestätigt werden.', 401)
  const room = await loadRoom(db, id)
  if (!room) return error('Diese Partie ist abgelaufen oder existiert nicht.', 404)
  const key = await hash(auth[1])
  const color = key === room.host_hash ? 'w' : key === room.guest_hash ? 'b' : null
  if (!color) return error('Dieser Spielerplatz gehört dir nicht.', 403)
  if (action === 'rematch') return rematchAction(db, room, color)
  if (action === 'claim' || action === 'review') return analysisAction(db, request, room, color, action)
  if (['continue', 'undo', 'cancel-undo', 'settings'].includes(action)) return controlAction(db, request, room, color, action)
  return action ? gameAction(db, request, room, color, action) : json(snapshot(room, color))
}

export default {
  async fetch (request, env) {
    const path = new URL(request.url).pathname
    try {
      if (path.startsWith('/api/')) return await api(request, env.DB, path)
      if (env.LOCAL_ENGINE_ASSET && /^\/(?:play|training)\/vendor\/stockfish-19-single\.part[0-4]$/.test(path) && ['GET', 'HEAD'].includes(request.method)) {
        return env.LOCAL_ENGINE_ASSET(path.split('/').at(-1), request.method)
      }
      const asset = Object.hasOwn(assets, path) ? assets[path] : null
      if (!asset || !['GET', 'HEAD'].includes(request.method)) return new Response('Nicht gefunden', { status: 404, headers })
      const resource = asset.binary ? Uint8Array.from(atob(asset.binary), character => character.charCodeAt(0)) : asset.text
      return new Response(request.method === 'HEAD' ? null : resource, {
        headers: {
          ...headers,
          'Content-Type': asset.type,
          'Cache-Control': 'no-cache',
          'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' https://unpkg.com; worker-src 'self'; base-uri 'none'; frame-ancestors 'self' https://chatgpt.com; style-src 'self' 'unsafe-inline'",
        },
      })
    } catch (failure) {
      console.error(failure instanceof Error ? failure.message : 'Online-Partie fehlgeschlagen')
      return error('Der Spielraum ist gerade nicht erreichbar. Versuch es gleich erneut.', 503)
    }
  },
}
