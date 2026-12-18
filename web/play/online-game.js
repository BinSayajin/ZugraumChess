import { errorText, inviteLink, readStorage, removeStorage, roomRequest, sessionKey, writeStorage } from '../room-client.js'

export function connectOnline (notify) {
  const session = readStorage(sessionKey)
  if (!session?.id || !session.playerToken) {
    location.replace('/')
    return null
  }
  const base = '/' + session.id
  const credentials = { token: session.playerToken }
  let reading = false
  const remote = {
    session,
    state: null,
    connected: false,
    failed: '',
    onUpdate: notify,
    async refresh () {
      if (reading || document.hidden) return
      reading = true
      try {
        this.adopt(await roomRequest(base, credentials))
      } catch (failure) {
        this.connected = false
        this.failed = errorText(failure)
        if ([401, 403, 404].includes(failure.status)) {
          removeStorage(sessionKey)
          clearInterval(timer)
        }
        this.onUpdate(false)
      } finally {
        reading = false
      }
    },
    adopt (next) {
      if (this.state && next.revision < this.state.revision) return
      const changed = !this.state || this.state.revision !== next.revision
      this.connected = true
      this.failed = ''
      this.state = next
      this.onUpdate(changed)
      if (next.rematch?.id && !this.switching) {
        this.switching = true
        roomRequest('/' + next.rematch.id, credentials).then(room => {
          if (writeStorage(sessionKey, { id: room.id, color: room.color, playerToken: session.playerToken })) location.reload()
        }).catch(() => { this.switching = false })
      }
    },
    async play (action, data = {}) {
      const initial = this.state
      if (action === 'continue') data = { ply: initial.pause?.ply }
      const send = revision => roomRequest(`${base}/${action}`, { ...credentials, data: { ...data, revision } })
      try {
        this.adopt(await send(initial.revision))
      } catch (failure) {
        if (failure.status === 409 && action === 'move') {
          this.adopt(await roomRequest(base, credentials))
          const current = this.state
          if (current.revision !== initial.revision && !current.pause && !current.analysisWait && !current.outcome &&
              current.moves.length === initial.moves.length && current.moves.every((move, index) => move === initial.moves[index])) {
            this.adopt(await send(current.revision))
            return
          }
        } else {
          await this.refresh()
        }
        throw failure
      }
    },
    claim (ply) {
      return roomRequest(`${base}/claim`, { token: session.playerToken, data: { ply } })
    },
    async publish (claim, result) {
      const send = () => roomRequest(`${base}/review`, { ...credentials, data: { ...claim, result } })
      try {
        this.adopt(await send())
      } catch (failure) {
        if (failure.status !== 409) throw failure
        this.adopt(await send())
      }
    },
  }
  const timer = setInterval(() => remote.refresh(), 950)
  document.addEventListener('visibilitychange', () => remote.refresh())
  window.addEventListener('online', () => remote.refresh())
  window.addEventListener('offline', () => {
    remote.connected = false
    remote.failed = 'Verbindung unterbrochen. Zugraum verbindet sich erneut.'
    remote.onUpdate(false)
  })

  const field = document.getElementById('friend-link')
  if (session.invite) field.value = inviteLink(session.id, session.invite)
  const feedback = document.getElementById('friend-share-status')
  const qrToggle = document.getElementById('friend-qr-toggle')
  const canvas = document.getElementById('friend-qr')
  qrToggle.addEventListener('click', async () => {
    if (!canvas.hidden) {
      canvas.hidden = true
      qrToggle.setAttribute('aria-pressed', 'false')
      return
    }
    qrToggle.disabled = true
    try {
      if (!canvas.dataset.drawn) {
        const { qrcode } = await import('../vendor/qrcode-generator.mjs')
        const qr = qrcode(0, 'M')
        qr.addData(field.value)
        qr.make()
        const cell = 6
        const margin = 4 * cell
        canvas.width = canvas.height = qr.getModuleCount() * cell + 2 * margin
        const context = canvas.getContext('2d')
        context.fillStyle = '#fff'
        context.fillRect(0, 0, canvas.width, canvas.height)
        context.translate(margin, margin)
        qr.renderTo2dContext(context, cell)
        canvas.dataset.drawn = 'true'
      }
      canvas.hidden = false
      qrToggle.setAttribute('aria-pressed', 'true')
      feedback.textContent = ''
    } catch {
      feedback.textContent = 'Der QR-Code konnte nicht angezeigt werden. Du kannst den Link kopieren.'
    } finally {
      qrToggle.disabled = false
    }
  })
  document.getElementById('friend-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(field.value)
      feedback.textContent = 'Einladungslink kopiert.'
    } catch {
      field.select()
      feedback.textContent = 'Link markiert. Du kannst ihn jetzt kopieren.'
    }
  })
  const share = document.getElementById('friend-share')
  share.hidden = typeof navigator.share !== 'function'
  share.addEventListener('click', async () => {
    try {
      await navigator.share({ title: 'Schach mit mir auf Zugraum', url: field.value })
    } catch (failure) {
      if (failure.name !== 'AbortError') feedback.textContent = 'Kopiere den Einladungslink, um ihn zu teilen.'
    }
  })
  return remote
}

export { errorText }
