// Presence heartbeat for the RealFace status dashboard: online players,
// current stage/page and cumulative visible time for this browser tab session.
const KEY = 'werewolf.presence'
const BEAT_MS = 10000

function newId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(12))
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

function load() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY) || 'null')
    if (saved?.id) return { id: String(saved.id), onlineMs: Math.max(0, Number(saved.onlineMs) || 0) }
  } catch { /* private mode or broken storage */ }
  return { id: newId(), onlineMs: 0 }
}

export class Presence {
  constructor(initial = {}) {
    const saved = load()
    this.id = saved.id
    this.onlineMs = saved.onlineMs
    this.segmentStart = 0
    this.timer = 0
    this.meta = { name: '未选角', page: 'lobby', chapter: '选角大厅', ...initial }
    this.beat = this.beat.bind(this)
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        this.stop()
        this.leave()
      } else {
        this.resume()
      }
    })
    window.addEventListener('pagehide', () => {
      this.stop()
      this.leave()
    })
    window.addEventListener('pageshow', () => {
      if (!document.hidden) this.resume()
    })
    if (!document.hidden) this.resume()
  }

  save() {
    try { sessionStorage.setItem(KEY, JSON.stringify({ id: this.id, onlineMs: Math.round(this.onlineMs) })) } catch { /* ignore */ }
  }

  pause() {
    if (!this.segmentStart) return
    this.onlineMs += Math.max(0, performance.now() - this.segmentStart)
    this.segmentStart = 0
    this.save()
  }

  seconds(now = performance.now()) {
    const live = this.segmentStart ? Math.max(0, now - this.segmentStart) : 0
    return Math.floor((this.onlineMs + live) / 1000)
  }

  stop() {
    this.pause()
    clearInterval(this.timer)
    this.timer = 0
  }

  resume() {
    if (document.hidden) return
    if (!this.segmentStart) this.segmentStart = performance.now()
    if (!this.timer) this.timer = setInterval(this.beat, BEAT_MS)
    this.beat()
  }

  update(meta) {
    let changed = false
    for (const [key, value] of Object.entries(meta)) {
      if (value != null && this.meta[key] !== value) {
        this.meta[key] = value
        changed = true
      }
    }
    if (changed && !document.hidden) this.beat()
  }

  payload() {
    return {
      id: this.id,
      name: this.meta.name || '未选角',
      page: this.meta.page || 'lobby',
      chapter: this.meta.chapter || '选角大厅',
      online_seconds: this.seconds(),
    }
  }

  async beat() {
    if (document.hidden) return
    try {
      await fetch('../api/presence', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(this.payload()),
      })
    } catch { /* offline; the next heartbeat retries */ }
  }

  leave() {
    const body = JSON.stringify({ id: this.id })
    try {
      if (navigator.sendBeacon) {
        navigator.sendBeacon('../api/presence-leave', new Blob([body], { type: 'application/json' }))
      } else {
        fetch('../api/presence-leave', {
          method: 'POST', keepalive: true,
          headers: { 'Content-Type': 'application/json' }, body,
        }).catch(() => {})
      }
    } catch { /* ignore */ }
  }
}