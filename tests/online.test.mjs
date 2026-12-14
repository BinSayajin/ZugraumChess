import assert from 'node:assert/strict'
import test from 'node:test'
import worker from '../dist/server/index.js'
import { localDb } from '../scripts/local-db.mjs'

const host = '1'.repeat(32)
const guest = '2'.repeat(32)
const stranger = '3'.repeat(32)

function fixture () {
  const DB = localDb()
  const request = async (path, data, token) => {
    const headers = token ? { Authorization: 'Bearer ' + token } : {}
    const response = await worker.fetch(new Request('https://zugraum.test/api/rooms' + path, {
      method: data ? 'POST' : 'GET',
      headers,
      body: data ? JSON.stringify(data) : undefined,
    }), { DB })
    return { status: response.status, ...(await response.json()) }
  }
  return request
}

async function grade (request, path, state, move, san, rating = 'good', variation = [move]) {
  const ply = state.reviews.length
  const claim = await request(path + '/claim', { ply }, host)
  assert.equal(claim.status, 200, claim.error)
  const scored = await request(path + '/review', { ply, lease: claim.lease, result: {
    rating, bestMove: san, review: { played: { kind: 'cp', score: 12, pv: variation }, scoreLoss: 0, pointsLoss: 0 },
  } }, host)
  assert.equal(scored.status, 200, scored.error)
  return scored
}

test('one invite claims one guest slot and both players receive the same board', async () => {
  const request = fixture()
  const created = await request('', { playerToken: host })
  const { id, invite } = created
  assert.equal(created.status, 201)
  assert.equal(created.ready, false)
  assert.equal((await request('/' + id, null, stranger)).status, 403)
  assert.equal((await request('/' + id + '/move', { move: 'e2e4', revision: 0 }, host)).status, 409)

  const replies = await Promise.all([guest, stranger].map(playerToken => request('/' + id + '/join', { invite, playerToken })))
  assert.deepEqual(replies.map(result => result.status).sort(), [200, 409])
  const winningToken = replies[0].status === 200 ? guest : stranger
  const joined = await request('/' + id + '/join', { invite, playerToken: winningToken })
  assert.equal(joined.color, 'b')
  assert.equal((await request('/' + id + '/move', { move: 'e7e5', revision: 1 }, winningToken)).status, 409)
  assert.equal((await request('/' + id + '/move', { move: 'e2e5', revision: 1 }, host)).status, 422)

  const made = await request('/' + id + '/move', { move: 'e2e4', revision: 1 }, host)
  assert.equal(made.status, 200)
  assert.equal((await request('/' + id + '/move', { move: 'c7c5', revision: 1 }, winningToken)).status, 409)
  assert.deepEqual((await request('/' + id, null, winningToken)).moves, ['e2e4'])
  const scored = await grade(request, '/' + id, made, 'e2e4', 'e4')
  const answered = await request('/' + id + '/move', { move: 'c7c5', revision: scored.revision }, winningToken)
  assert.deepEqual(answered.moves, ['e2e4', 'c7c5'])
})

test('the server detects checkmate and rejects further moves', async () => {
  const request = fixture()
  const { id, invite } = await request('', { playerToken: host })
  let state = await request('/' + id + '/join', { invite, playerToken: guest })
  for (const [move, san, player] of [['f2f3', 'f3', host], ['e7e5', 'e5', guest], ['g2g4', 'g4', host], ['d8h4', 'Qh4#', guest]]) {
    state = await request('/' + id + '/move', { move, revision: state.revision }, player)
    assert.equal(state.status, 200)
    if (!state.outcome) state = await grade(request, '/' + id, state, move, san)
  }
  assert.deepEqual(state.outcome, { kind: 'mate', winner: 'b' })
  assert.equal((await request('/' + id + '/move', { move: 'a2a3', revision: state.revision }, host)).status, 409)
})

test('both seats see the same legal analysis and both release the pause', async () => {
  const request = fixture()
  const created = await request('', { playerToken: host })
  const path = '/' + created.id
  assert.equal(created.autoPause, false)
  const enabled = await request(path + '/settings', { autoPause: true }, host)
  assert.equal(enabled.autoPause, true)
  const joined = await request(path + '/join', { invite: created.invite, playerToken: guest })
  assert.equal(joined.autoPause, true)
  const played = await request(path + '/move', { move: 'e2e4', revision: joined.revision }, host)
  assert.equal((await request(path + '/claim', { ply: 0 }, guest)).status, 409)
  const rated = await grade(request, path, played, 'e2e4', 'e4', 'great', ['e2e4', 'c7c5', 'g1f3'])
  assert.deepEqual((await request(path, null, guest)).reviews, rated.reviews)
  assert.equal((await request(path + '/move', { move: 'c7c5', revision: rated.revision }, guest)).status, 409)
  const whiteReady = await request(path + '/continue', { revision: rated.revision, ply: 0 }, host)
  assert.deepEqual(whiteReady.pause, { ply: 0, w: true, b: false })
  const bothReady = await request(path + '/continue', { revision: rated.revision, ply: 0 }, guest)
  assert.equal(bothReady.pause, null)
  assert.equal((await request(path + '/move', { move: 'c7c5', revision: bothReady.revision }, guest)).status, 200)
})

test('disabling pauses releases both seats and reviews can catch up while they play', async () => {
  const request = fixture()
  const created = await request('', { playerToken: host })
  const path = '/' + created.id
  await request(path + '/settings', { autoPause: true }, host)
  const joined = await request(path + '/join', { invite: created.invite, playerToken: guest })
  assert.equal((await request(path + '/settings', { autoPause: false }, guest)).status, 403)
  const first = await request(path + '/move', { move: 'e2e4', revision: joined.revision }, host)
  const paused = await grade(request, path, first, 'e2e4', 'e4', 'great', ['e2e4', 'c7c5'])
  assert.equal(paused.pause.ply, 0)
  const resumed = await request(path + '/settings', { autoPause: false }, host)
  assert.equal(resumed.pause, null)
  assert.equal((await request(path, null, guest)).autoPause, false)
  const reply = await request(path + '/move', { move: 'c7c5', revision: resumed.revision }, guest)
  assert.equal(reply.analysisWait, 0)
  const third = await request(path + '/move', { move: 'g1f3', revision: reply.revision }, host)
  assert.equal(third.status, 200)
  const secondReview = await grade(request, path, third, 'c7c5', 'c5', 'blunder', ['c7c5', 'g1f3'])
  const caughtUp = await grade(request, path, secondReview, 'g1f3', 'Nf3', 'great', ['g1f3', 'd7d6'])
  assert.equal(caughtUp.pause, null)
  const guestState = await request(path, null, guest)
  assert.deepEqual(guestState.reviews, caughtUp.reviews)
  assert.deepEqual(guestState.reviews.map(entry => entry.rating), ['great', 'blunder', 'great'])
})

test('a joint undo removes the move, rating and analysis pause together', async () => {
  const request = fixture()
  const created = await request('', { playerToken: host })
  const path = '/' + created.id
  const joined = await request(path + '/join', { invite: created.invite, playerToken: guest })
  const played = await request(path + '/move', { move: 'e2e4', revision: joined.revision }, host)
  const rated = await grade(request, path, played, 'e2e4', 'e4', 'great')
  const asked = await request(path + '/undo', { revision: rated.revision }, host)
  assert.deepEqual(asked.moves, ['e2e4'])
  assert.equal(asked.undo, 'w')
  const accepted = await request(path + '/undo', { revision: asked.revision }, guest)
  assert.deepEqual(accepted.moves, [])
  assert.deepEqual(accepted.reviews, [])
  assert.equal(accepted.pause, null)
})
