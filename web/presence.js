import { randomToken, readStorage, writeStorage } from './room-client.js'

const key = 'zugraum.presence.v1'
export const profile = readStorage(key) || { token: randomToken(), name: 'Spieler ' + randomToken().slice(0, 4).toUpperCase() }
writeStorage(key, profile)
export function rename (name) {
  profile.name = name.trim().slice(0, 24) || profile.name
  writeStorage(key, profile)
}
export async function lobbyRequest (action = '', data = {}) {
  const response = await fetch('/api/lobby' + action, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + profile.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(8000),
    cache: 'no-store',
  })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error)
  return result
}
export function presence (activity) {
  const tick = () => lobbyRequest('', { name: profile.name, activity }).catch(() => {})
  tick()
  setInterval(tick, 8000)
}
