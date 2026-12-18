import { errorText, randomToken, readStorage, removeStorage, roomRequest, sessionKey, writeStorage } from './room-client.js'
import { lobbyRequest, profile, rename } from './presence.js'

const $ = id => document.getElementById(id)
const invitePattern = /^#join=([0-9a-f]{32})\.([0-9a-f]{32})$/
let busy = false

function feedback (text) {
  $('lobby-feedback').textContent = text
  $('lobby-feedback').hidden = !text
}

function renderLobby () {
  const invited = invitePattern.test(location.hash)
  $('lobby-heading').textContent = invited ? 'Einladung zur Schachpartie' : 'Schach spielen'
  $('lobby-description').textContent = invited
    ? 'Tritt der Partie bei. Ihr seht dieselbe Live-Analyse und spielt auf euren eigenen Geräten.'
    : 'Wähle einen aktiven Spieler oder lade einen Freund per Link ein.'
  $('online-lobby').hidden = invited
  $('create-room').hidden = invited
  $('resume-room').hidden = invited || !readStorage(sessionKey)
  $('join-room').hidden = !invited
}

function openRoom (credentials) {
  if (!writeStorage(sessionKey, credentials)) {
    feedback('Dein Browser muss das Speichern deines Spielerplatzes erlauben.')
    return
  }
  location.assign('/play/')
}

async function action (button, run) {
  if (busy) return
  busy = true
  button.disabled = true
  feedback('')
  try { await run() } catch (failure) { feedback(errorText(failure)) } finally {
    busy = false
    button.disabled = false
  }
}

$('create-room').addEventListener('click', () => action($('create-room'), async () => {
  const playerToken = randomToken()
  const room = await roomRequest('', { data: { playerToken } })
  openRoom({ id: room.id, color: room.color, invite: room.invite, playerToken })
}))

$('resume-room').addEventListener('click', () => action($('resume-room'), async () => {
  const saved = readStorage(sessionKey)
  if (!saved) return
  try {
    const room = await roomRequest('/' + saved.id, { token: saved.playerToken })
    openRoom({ ...saved, color: room.color })
  } catch (failure) {
    if ([401, 403, 404].includes(failure.status)) {
      removeStorage(sessionKey)
      renderLobby()
    }
    throw failure
  }
}))

$('join-room').addEventListener('click', () => action($('join-room'), async () => {
  const [, id, invite] = location.hash.match(invitePattern) || []
  if (!id) return
  const saved = readStorage(sessionKey)
  if (saved?.id === id) return openRoom(saved)
  const retryKey = 'zugraum.join.' + id
  const playerToken = readStorage(retryKey) || randomToken()
  if (!writeStorage(retryKey, playerToken)) {
    feedback('Dein Browser muss das Speichern deines Spielerplatzes erlauben.')
    return
  }
  const room = await roomRequest('/' + id + '/join', { data: { invite, playerToken } })
  openRoom({ id, playerToken, color: room.color })
  removeStorage(retryKey)
}))

window.addEventListener('hashchange', renderLobby)
renderLobby()

$('player-name').value = profile.name
$('player-name').addEventListener('change', () => {
  rename($('player-name').value)
  $('player-name').value = profile.name
  tick()
})
let polling = false
let lobbyData = null
let signature = ''
function button (label, run, disabled = false) {
  const el = document.createElement('button')
  el.className = 'secondary'
  el.type = 'button'
  el.textContent = label
  el.disabled = disabled
  el.addEventListener('click', () => action(el, async () => { await run(); await tick() }))
  return el
}
function renderPlayers (data) {
  const next = JSON.stringify(data)
  if (next === signature) return
  signature = next
  const pending = data.requests.find(r => r.status === 'pending')
  $('online-count').textContent = (data.players.length + 1) + ' online'
  const list = $('online-players')
  list.replaceChildren()
  if (!data.players.length) list.append(Object.assign(document.createElement('li'), { textContent: 'Noch keine weiteren Spieler online.' }))
  for (const player of data.players) {
    const row = document.createElement('li')
    const detail = document.createElement('div')
    detail.append(Object.assign(document.createElement('strong'), { textContent: player.name }),
      Object.assign(document.createElement('small'), { textContent: { lobby: 'Verfügbar', playing: 'In einer Partie', training: 'Im Training' }[player.activity] }))
    row.append(detail, button('Einladen', () => lobbyRequest('/challenge', { target: player.id }), !!pending || player.activity !== 'lobby'))
    list.append(row)
  }
  const requests = $('match-requests')
  requests.replaceChildren()
  if (pending) {
    const incoming = pending.recipient === data.player
    requests.append(Object.assign(document.createElement('p'), { textContent: incoming ? pending.senderName + ' möchte gegen dich spielen.' : 'Anfrage an ' + pending.recipientName + ' gesendet.' }))
    if (incoming) requests.append(button('Annehmen', () => lobbyRequest('/accept', { id: pending.id })), button('Ablehnen', () => lobbyRequest('/decline', { id: pending.id })))
    else requests.append(button('Abbrechen', () => lobbyRequest('/cancel', { id: pending.id })))
  }
}
async function tick () {
  if (polling || document.hidden || invitePattern.test(location.hash)) return
  polling = true
  try {
    lobbyData = await lobbyRequest('', { name: profile.name, activity: 'lobby' })
    const accepted = lobbyData.requests.find(r => r.status === 'accepted' && !readStorage('zugraum.match.' + r.id))
    if (accepted) {
      try {
        const room = await roomRequest('/' + accepted.id, { token: profile.token })
        writeStorage('zugraum.match.' + accepted.id, true)
        openRoom({ id: room.id, color: room.color, playerToken: profile.token })
        return
      } catch { /* Wait for the accepted room to become available. */ }
    }
    renderPlayers(lobbyData)
  } catch (failure) { feedback(errorText(failure)) } finally { polling = false }
}
setInterval(tick, 2000)
tick()
