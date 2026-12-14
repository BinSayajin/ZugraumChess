import { errorText, randomToken, readStorage, removeStorage, roomRequest, sessionKey, writeStorage } from './room-client.js'

const $ = id => document.getElementById(id)
const invitePattern = /^#join=([0-9a-f]{32})\.([0-9a-f]{32})$/
let busy = false

function feedback (text) {
  $('lobby-feedback').textContent = text
  $('lobby-feedback').hidden = !text
}

function renderLobby () {
  const invited = invitePattern.test(location.hash)
  $('lobby-heading').textContent = invited ? 'Einladung zur Schachpartie' : 'Schach mit Freunden'
  $('lobby-description').textContent = invited
    ? 'Tritt der Partie bei. Ihr seht dieselbe Live-Analyse und spielt auf euren eigenen Geräten.'
    : 'Erstelle einen Partielink für eine Person. Anschließend spielt ihr mit gemeinsamer Stockfish-Live-Analyse.'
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
