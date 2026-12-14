export const sessionKey = 'zugraum.online.v1'

export function randomToken () {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function readStorage (key) {
  try { return JSON.parse(localStorage.getItem(key)) } catch { return null }
}

export function writeStorage (key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch { return false }
  return true
}

export function removeStorage (key) {
  try { localStorage.removeItem(key) } catch { /* Storage can be unavailable. */ }
}

export function inviteLink (id, invite) {
  return `${location.origin}/#join=${id}.${invite}`
}

export async function roomRequest (path, { token, data } = {}) {
  const headers = token ? { Authorization: 'Bearer ' + token } : {}
  if (data) headers['Content-Type'] = 'application/json'
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 9000)
  try {
    const response = await fetch('/api/rooms' + path, {
      method: data ? 'POST' : 'GET',
      headers,
      body: data ? JSON.stringify(data) : undefined,
      cache: 'no-store',
      signal: controller.signal,
    })
    const payload = await response.json()
    if (!response.ok) throw Object.assign(new Error(payload.error), { status: response.status })
    return payload
  } finally {
    clearTimeout(timeout)
  }
}

export function errorText (failure) {
  return failure.status ? failure.message : 'Keine Verbindung zu Zugraum. Versuch es erneut.'
}
