const releaseMs = 160
const idleMs = 120000
const recenterMs = 4000
const poseFadeMs = 350
const ease = value => value * value * (3 - 2 * value)
const hasPose = pose => !!pose && Object.keys(pose).some(key => key !== 'duration_ms')

function overlay(pose, step) {
  const merged = {...pose, ...step}
  if (step.head) merged.head = {...pose?.head, ...step.head}
  if (step.eyelids && !step.eyelids.both) merged.eyelids = {...pose?.eyelids, ...step.eyelids}
  return merged
}

// The immediate queue uses performance.now(). Speech plans start at the first
// scheduled PCM buffer of their sentence and use its suspendable audio clock.
export class AvatarActions {
  immediate = []
  speech = []
  pending = new Map()
  pose = null
  fade = null
  weight = 1
  lastActivity = 0
  manualHead = null

  clear(reset = false, now = performance.now()) {
    if (!reset) this.commit(now, true)
    this.immediate.length = this.speech.length = 0
    this.pending.clear()
    this.fade = null
    if (reset) {
      if (this.pose?.head || this.manualHead) this.onHead?.({yaw:0, pitch:0})
      this.pose = null
      this.manualHead = null
      this.weight = 1
    }
  }

  manual(channel, now, angles) {
    this.clear(false, now)
    this.lastActivity = now
    this.weight = 1
    if (channel === 'head') this.manualHead = angles
    let changed = false
    if (this.pose) {
      if (channel in this.pose) {
        delete this.pose[channel]
        changed = true
      }
      if (!hasPose(this.pose)) this.pose = null
    }
    return changed
  }

  // Direct portrait taps share the held-pose layer with model actions, so
  // speech frames, head drags, reset and idle recovery keep their behavior.
  toggle(part, now = performance.now()) {
    const before = this.held(now)
    const pose = {...this.pose, duration_ms:this.pose?.duration_ms ?? 1000}
    if (part === 'left' || part === 'right') {
      const eyelids = {...pose.eyelids}
      if (eyelids.both) {
        for (const side of ['left', 'right']) if (eyelids[side] === undefined) eyelids[side] = eyelids.both
        delete eyelids.both
      }
      if (eyelids[part] === 'closed') delete eyelids[part]
      else eyelids[part] = 'closed'
      if (Object.keys(eyelids).length) pose.eyelids = eyelids
      else delete pose.eyelids
    } else if (part === 'face') {
      if (pose.expression?.name === 'smile') delete pose.expression
      else pose.expression = {name:'smile', intensity:1}
    } else return false
    // Fade from what is on screen now to the new pose. A quick re-tap keeps a
    // single fading layer so the two-layer frame contract still holds.
    const from = before.length > 1
      ? (this.pose ? [{step:this.pose, weight:1}] : [])
      : before
    this.fade = {from, start:now}
    this.lastActivity = now
    this.weight = 1
    this.pose = hasPose(pose) ? pose : null
    return true
  }

  // Layers for the held pose while a tap transition fades between poses.
  held(now) {
    const fade = this.fade
    if (!fade) return this.pose && this.weight > 0 ? [{step:this.pose, weight:this.weight}] : []
    const t = ease(Math.min(1, Math.max(0, (now - fade.start) / poseFadeMs)))
    if (t >= 1) {
      this.fade = null
      return this.pose && this.weight > 0 ? [{step:this.pose, weight:this.weight}] : []
    }
    const layers = []
    for (const layer of fade.from) {
      const weight = layer.weight * (1 - t)
      if (weight > 1e-4) layers.push({step:layer.step, weight})
    }
    if (this.pose) {
      const weight = t * this.weight
      if (weight > 1e-4) layers.push({step:this.pose, weight})
    }
    return layers
  }

  // A new turn may arrive before the first frame. Keep started poses, but
  // never commit a queued step or one whose speech has not yet started.
  commit(now, interrupted = false) {
    for (const queue of [this.immediate, this.speech]) {
      for (const plan of queue) {
        if (!plan.hold) continue
        const current = plan.clock ? plan.clock.currentTime * 1000 : now
        const step = plan.steps.at(-1)
        const fade = interrupted ? 0 : Math.min(releaseMs, step.duration_ms * .27)
        if (current < plan.end - step.duration_ms + fade) continue
        plan.hold = false
        const fixed = {...step}
        if (step.eyelids) {
          fixed.eyelids = Object.fromEntries(Object.entries(step.eyelids).filter(([, state]) => state !== 'blink'))
          if (!Object.keys(fixed.eyelids).length) delete fixed.eyelids
        }
        if (Object.keys(fixed).length === 1) continue
        this.pose = overlay(this.pose, fixed)
        if (fixed.head) this.onHead?.({...this.manualHead, ...this.pose.head})
      }
    }
  }

  // Advance on the real clock only. Lip frames sample a short time ahead.
  advance(now, attention) {
    this.commit(now)
    if (attention?.waiting || attention?.playing) this.lastActivity = now
    this.lastActivity = Math.max(this.lastActivity, attention?.lastSpeech ?? 0)
    const idle = now - this.lastActivity - idleMs
    if (this.pose || this.manualHead) {
      const prev = this.weight
      this.weight = 1 - ease(Math.min(1, Math.max(0, idle / recenterMs)))
      if (this.weight !== prev && (this.manualHead || this.pose?.head)) {
        const {yaw = 0, pitch = 0} = {...this.manualHead, ...this.pose?.head}
        this.onHead?.({yaw:yaw * this.weight, pitch:pitch * this.weight})
      }
      if (this.weight === 0) {
        this.pose = null
        this.manualHead = null
        this.fade = null
      }
    } else if (idle <= 0) this.weight = 1
  }

  add(plan, sentence, now) {
    if (!plan?.steps?.length || !['silent', 'now', 'with_speech'].includes(plan.start)) return
    this.compact(now)
    this.lastActivity = now
    if (plan.start !== 'with_speech') this.enqueue(this.immediate, plan, now)
    else {
      const group = this.pending.get(sentence) ?? []
      group.push(plan)
      this.pending.set(sentence, group)
    }
  }

  enqueue(queue, {steps, hold}, now, clock = null) {
    const previous = queue.at(-1)
    const start = previous ? Math.max(now, previous.end + releaseMs) : now
    const duration = steps.reduce((sum, step) => sum + step.duration_ms, 0)
    queue.push({steps, hold, start, end:start + duration, clock})
  }

  sentence(index, clock, when) {
    for (const plan of this.pending.get(index) ?? []) this.enqueue(this.speech, plan, when, clock)
    this.pending.delete(index)
  }

  finish(now) {
    for (const group of this.pending.values()) {
      for (const plan of group) this.enqueue(this.immediate, plan, now)
    }
    this.pending.clear()
  }

  compact(now) {
    this.immediate = this.immediate.filter(plan => now < plan.end + releaseMs)
    this.speech = this.speech.filter(plan => plan.clock.currentTime * 1000 < plan.end + releaseMs)
  }

  active(now, audioAt) {
    for (const queue of [this.immediate, this.speech]) {
      const current = plan => plan.clock ? audioAt ?? plan.clock.currentTime * 1000 : now
      const started = queue.findLast(plan => current(plan) >= plan.start)
      if (started && current(started) < started.end + releaseMs) return [started, current(started)]
    }
    return null
  }

  sample(now, audioAt, paused = false) {
    const layers = paused ? [] : this.transient(now, audioAt) ?? []
    if (layers.length) {
      // Transient model motion takes over the two frame slots; settle any tap fade.
      this.fade = null
      if (!this.pose) return layers
      for (const layer of layers) layer.step = overlay(this.pose, layer.step)
      // During fade-in/out, fill the unused weight with the held pose.
      if (layers.length < 2) {
        const weight = (1 - (layers[0]?.weight ?? 0)) * this.weight
        if (weight > 0) layers.unshift({step:this.pose, elapsed_ms:this.pose.duration_ms, weight})
      }
      return layers
    }
    const held = this.held(now)
    if (!held.length) return undefined
    for (const layer of held) layer.elapsed_ms = layer.step.duration_ms
    return held
  }

  transient(now, audioAt) {
    const active = this.active(now, audioAt)
    if (!active) return
    const [plan, current] = active
    let remaining = current - plan.start
    let previous
    for (const step of plan.steps) {
      if (remaining < step.duration_ms) {
        const fade = Math.min(releaseMs, step.duration_ms * .27)
        const amount = ease(Math.min(1, remaining / fade))
        const layers = []
        if (previous && amount < 1) layers.push({step:previous, elapsed_ms:previous.duration_ms, weight:1 - amount})
        if (amount > 0) layers.push({step, elapsed_ms:remaining, weight:amount})
        return layers.length ? layers : undefined
      }
      remaining -= step.duration_ms
      previous = step
    }
    return [{step:previous, elapsed_ms:previous.duration_ms, weight:1 - ease(remaining / releaseMs)}]
  }
}

const moods = {happy:'joy', angry:'stern', surprised:'wow', sad:'stern', gentle:'joy', nervous:'wow', urgent:'stern'}
const weights = {sad:.42, gentle:.38, nervous:.45, urgent:.7}

// Keep a few previews in flight so network latency does not serialize the
// stream. A newer response still draws after the pose has moved on: dropping
// every response invalidated during a drag left the head frozen mid-turn.
export function idlePreview(ctx, settings, isPlaying, onError, onDraw, maxInFlight = 3, stream = false) {
  const MAX = maxInFlight
  let pending = 0, seq = 0, shown = 0, queued = false, failed = false
  let ws = null, connecting = false
  const inflight = new Map()

  async function accept(id, params, actionEpoch, image) {
    failed = false
    if (isPlaying()) return
    const current = settings()
    if (params.person !== current.person || params.background !== current.background || id <= shown || (params.action && actionEpoch !== current.actionEpoch)) return
    shown = id
    ctx.drawImage(image, 0, 0)
    if (params.revision === current.revision) onDraw?.(image, params)
  }

  async function request() {
    queued = false
    const {revision, actionEpoch, ...params} = settings()
    const id = ++seq
    pending++
    const image = new Image()
    image.src = 'preview?' + new URLSearchParams(params)
    try {
      await image.decode()
      await accept(id, {...params, revision}, actionEpoch, image)
    } catch {
      if (!isPlaying() && !failed) {
        failed = true
        onError('人像加载失败，请检查 Studio 服务。')
      }
    } finally {
      pending--
      pump()
    }
  }

  function requestStream() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    queued = false
    const {revision, actionEpoch, ...params} = settings()
    const id = ++seq
    pending++
    inflight.set(id, {params:{...params, revision}, actionEpoch})
    ws.send(JSON.stringify({...params, _seq:id}))
  }

  function connect() {
    if (ws || connecting) return
    connecting = true
    ws = new WebSocket(new URL('preview-ws', location.href).href.replace(/^http/, 'ws'))
    ws.binaryType = 'arraybuffer'
    ws.onopen = () => { connecting = false; pump() }
    ws.onclose = () => { connecting = false; ws = null }
    ws.onerror = () => {}
    ws.onmessage = async event => {
      if (typeof event.data === 'string') {
        try {
          const error = JSON.parse(event.data).error
          if (error) onError(error)
        } catch {}
        return
      }
      let image
      try {
        const buffer = event.data instanceof ArrayBuffer ? event.data : await event.data.arrayBuffer()
        if (buffer.byteLength < 5) return
        const id = new DataView(buffer).getUint32(0, true)
        const item = inflight.get(id)
        inflight.delete(id)
        if (!item) return
        image = await createImageBitmap(new Blob([buffer.slice(4)], {type:'image/jpeg'}))
        await accept(id, item.params, item.actionEpoch, image)
      } catch {
        if (!isPlaying() && !failed) {
          failed = true
          onError('人像加载失败，请检查 Studio 服务。')
        }
      } finally {
        pending = Math.max(0, pending - 1)
        pump()
      }
    }
  }

  function pump() {
    if (isPlaying()) return
    if (stream) {
      if (!ws) connect()
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      while (queued && pending < MAX) requestStream()
      return
    }
    while (queued && pending < MAX) request()
  }

  return function preview() {
    if (isPlaying()) return
    queued = true
    pump()
  }
}

// At most two frames rendering and four including decoded bitmaps. Skip expired
// requests when a busy GPU falls behind, keeping audio as the master clock.
export function portrait(canvas, caption, settings, report, onActionState, canRender = () => true, onFirstPreview) {
  const ctx = canvas.getContext('2d')
  // Debug override: ?fps=120 raises the clock above the server-advertised
  // target so the render pipeline can be pushed to its actual frame ceiling.
  const q = Number(new URLSearchParams(globalThis.location?.search ?? '').get('fps'))
  const override = Number.isFinite(q) && q >= 1 ? Math.min(120, Math.round(q)) : 0
  const fpsBadge = override ? document.getElementById('fps') : null
  let fps = override || 25
  // 待机动画（注视/眨眼/说话阅读）的预览帧率上限，与 TTS 口型帧率分开。
  let idleFps = 25
  function setIdleFps(rate) {
    const n = Number(rate)
    if (Number.isFinite(n)) idleFps = Math.max(4, Math.min(30, Math.round(n)))
  }
  function setFrameRate(rate) {
    if (turn?.active) throw Error('Cannot change the frame clock during a reply')
    fps = override || ([25, 30, 40, 60].includes(Number(rate)) ? Number(rate) : 25)
    canvas.dataset.targetFps = String(fps)
    if (fpsBadge) {
      fpsBadge.textContent = `目标 ${fps} fps`
      fpsBadge.hidden = false
    }
  }
  let turn, attention, held = false, nextPreview = 0
  const actions = new AvatarActions()
  let actionEpoch = 0, acting = false
  const playing = () => turn?.active && !held
  // Only cache attentive, silent frames. Keep the last decoded images so
  // waiting for speech needs neither LivePortrait nor JPEG decoding.
  const recent = []
  let index = 0, step = -1
  const replaying = () => attention && !actions.pose && !actions.fade && (attention.waiting || held) && recent.length > 0 &&
    (held || !actions.active(performance.now()))
  function replay() {
    ctx.drawImage(recent[index], 0, 0)
    if (recent.length < 2) return
    if (index === 0) step = 1
    if (index === recent.length - 1) step = -1
    index += step
  }

  let revision = 0, previewShown = 0, previewWindow = 0
  const renderPreview = idlePreview(ctx, () => {
    const {gaze, mood = 'calm', ...base} = settings()
    const params = {...base, gaze:gaze === 'auto' ? 'head' : gaze, mood}
    const action = actions.sample(performance.now(), undefined, held)
    if (action) params.action = JSON.stringify(action)
    // The controls mirror a held turn. Fade toward the center, not back to
    // the same angle in the sliders or to an automatic sideways glance.
    if (actions.weight < 1) {
      for (const key of ['yaw', 'pitch']) {
        if (actions.pose?.head?.[key] != null) params[key] = 0
      }
    }
    if (!attention) return {...params, revision, actionEpoch}
    const {yaw, pitch, ...eyes} = attention.sample(performance.now())
    const headX = yaw * actions.weight, headY = pitch * actions.weight
    eyes.lookX *= actions.weight
    eyes.lookY *= actions.weight
    if (gaze === 'head') {
      eyes.focus = eyes.vergence = 0
      eyes.lookX = headX
      eyes.lookY = headY
    }
    return {...params, headX, headY, ...eyes, revision, actionEpoch}
  }, () => !canRender() || playing() || replaying(), message => {
    nextPreview = performance.now() + 2000
    report(message)
  }, (image, params) => {
    if (fpsBadge) {
      const nowMs = performance.now()
      previewShown++
      if (!previewWindow) previewWindow = nowMs
      if (nowMs - previewWindow >= 1000) {
        const rate = previewShown * 1000 / (nowMs - previewWindow)
        fpsBadge.textContent = `预览 ${rate.toFixed(1)} fps · 上限 ${fps}`
        fpsBadge.hidden = false
        previewShown = 0
        previewWindow = nowMs
      }
    }
    // A background tab can finish decoding before the user ever sees it.
    if (onFirstPreview) {
      if (document.hidden) document.addEventListener('visibilitychange', preview, {once:true})
      else {
        onFirstPreview()
        onFirstPreview = null
      }
    }
    if (!attention || params.action || (settings().gaze !== 'head' && params.focus !== 1)) return
    if (recent.length === 30) recent.shift()
    index = recent.push(image) - 1
  }, override ? 12 : 3, !!override)

  // Called for a manual pose change or a new identity, never by the frame clock.
  function preview() {
    revision++
    recent.length = 0
    renderPreview()
  }

  function manual(channel) {
    if (channel === 'reset') {
      actionEpoch++
      actions.clear(true)
    } else {
      const {yaw, pitch} = settings()
      // Dragging the head changes only yaw/pitch. Keep in-flight action frames
      // valid so continuous movement is not dropped while waiting for the next render.
      if (actions.manual(channel, performance.now(), {yaw, pitch})) actionEpoch++
    }
    preview()
  }

  // Called by a face tap. A held eyelid/smile pose survives speech turns; bump
  // the epoch so older in-flight action previews cannot flash the previous face.
  function tap(part) {
    if (!actions.toggle(part)) return false
    actionEpoch++
    revision++
    recent.length = 0
    nextPreview = 0
    if (!playing()) renderPreview()
    return true
  }

  function animate(controller, onHead) {
    attention = controller
    actions.onHead = onHead
    function frame(now) {
      const wasMoving = actions.weight > 0 && actions.weight < 1
      const fading = !!actions.fade
      actions.advance(now, attention)
      updateActionState(now)
      if (canRender() && !document.hidden && !playing() && now + 0.25 >= nextPreview &&
          (attention || acting || actions.pose || fading || wasMoving || actions.weight < 1 && actions.manualHead)) {
        // Advance the original clock, skipping missed slots after a long RAF gap.
        // Idle preview is capped below the chat clock so a resting page does not
        // keep the single portrait worker hot; ?fps= override tests the real ceiling.
        const previewFps = override ? fps : Math.min(fps, idleFps)
        const period = 1000 / previewFps
        if (!nextPreview) nextPreview = now
        nextPreview += period * (1 + Math.floor((now + 0.25 - nextPreview) / period))
        if (replaying()) replay()
        else renderPreview()
      }
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  }

  function updateActionState(now) {
    const active = !held && !!actions.active(now)
    if (active === acting) return
    acting = active
    if (!active && !playing() && !replaying()) renderPreview()
    onActionState?.(active)
  }

  function act(plan, sentence) {
    const now = performance.now()
    if (plan.hold) recent.length = 0
    actions.add(plan, sentence, now)
    updateActionState(now)
    nextPreview = 0
  }

  function finishActions() {
    const now = performance.now()
    actions.finish(now)
    updateActionState(now)
    nextPreview = 0
  }

  function clearActions(reset = false) {
    actionEpoch++
    actions.clear(reset)
    updateActionState(performance.now())
    nextPreview = 0
  }

  function hold(active) {
    held = active
    if (active) {
      caption.hidden = true
      nextPreview = 0
    }
  }

  function idle() {
    caption.hidden = true
    if (!turn?.active) return
    turn.active = false
    for (const frame of turn.frames) frame.image.close()
    turn.frames.length = 0
    if (attention) nextPreview = 0
    else preview()
  }

  function stop() {
    idle()
    turn?.ws.close()
    turn = null
  }

  function pump(s) {
    if (!s.active || s.ws.readyState !== WebSocket.OPEN) return
    const now = Math.floor(s.position * fps)
    // Predict the PCM position when a response will be decoded. Never request
    // beyond received audio or let a busy renderer build a stale-frame queue.
    const ready = s.audio.currentTime + s.latency / 1000
    const partAtReady = s.parts.findLast(part => part.when <= ready)
    const predicted = partAtReady ? Math.round((partAtReady.offset + ready - partAtReady.when) * fps) : now
    // Keep enough requests in flight to cover proxy/WebSocket round trips and
    // GPU contention with TTS. Frames are still drawn at their audio timestamp,
    // so lookahead does not add lip-sync delay; the audio duration bounds it.
    const horizon = Math.max(4, Math.ceil(0.24 * fps))
    const last = Math.ceil((s.duration - 1e-6) * fps) - 1
    s.next = Math.max(s.next, now, Math.min(predicted, now + horizon, last))
    while (s.pending < 4 && s.frames.length + s.pending < 10 && s.next <= now + horizon) {
      const time = s.next / fps
      if (time + 1e-6 >= s.duration) break
      // 句子可携带内容分析得到的 mood / strength（缺省时回退 RealFaceXG 的 emotion 映射）
      const line = s.sentences.findLast(line => line.offset <= time)
      const {strength: baseStrength, ...pose} = settings()
      if (pose.gaze === 'auto') {
        pose.gaze = 'camera'
        pose.vergence = attention.vergence
      }
      const mood = line?.mood ?? moods[line?.emotion] ?? 'calm'
      const strength = line?.strength ?? baseStrength * (weights[line?.emotion] ?? 1)
      const part = s.parts.findLast(part => part.offset <= time + 1e-6)
      const audioAt = (part.when + time - part.offset) * 1000
      const action = actions.sample(performance.now() + Math.max(0, audioAt - s.audio.currentTime * 1000), audioAt)
      s.ws.send(JSON.stringify({...pose, strength, mood, time,
        ...(action && {action, action_strength:strength})}))
      s.sent.set(s.next, performance.now())
      s.pending++
      s.next++
    }
  }

  function start(audio) {
    stop()
    if (!canRender()) return
    const ws = new WebSocket(new URL('chat-frames', location.href).href.replace(/^http/, 'ws'))
    const s = turn = {ws, audio, sent:new Map(), latency:0, parts:[], out:[], sentences:[], frames:[], pending:0, position:0, next:0, last:-1, stats:{drawn:0, shown:0, window:0}}
    ws.binaryType = 'arraybuffer'
    ws.onopen = () => {
      if (turn !== s) return
      for (const part of s.out) ws.send(part)
      s.out.length = 0
      pump(s)
    }
    ws.onclose = () => {
      if (turn !== s) return
      report('人像连接中断，语音继续播放。下轮将重新连接。')
      stop()
    }
    ws.onmessage = async ({data}) => {
      if (turn !== s) return
      if (typeof data === 'string') {
        report(JSON.parse(data).error)
        stop()
        return
      }
      const time = new DataView(data).getFloat32(0, true)
      try {
        const image = await createImageBitmap(new Blob([data.slice(4)], {type:'image/jpeg'}))
        if (turn !== s || !s.active || time <= s.last) image.close()
        else {
          s.frames.push({time, image})
          s.frames.sort((a,b) => a.time - b.time)
        }
      } catch {
        if (turn === s) report('人像帧解码失败。')
      } finally {
        const key = Math.round(time * fps)
        const sentAt = s.sent.get(key)
        if (sentAt !== undefined) {
          s.sent.delete(key)
          const elapsed = Math.min(160, performance.now() - sentAt)
          s.latency = s.latency ? 0.8 * s.latency + 0.2 * elapsed : elapsed
        }
        s.pending--
        if (turn === s) pump(s)
      }
    }
  }

  function append(samples, offset, info, when) {
    const s = turn
    if (!s) return
    const send = part => s.ws.readyState === WebSocket.OPEN ? s.ws.send(part) : s.out.push(part)
    if (s.sentences.at(-1)?.idx !== info.idx) {
      s.sentences.push({...info, offset})
      send(JSON.stringify({sentence:info.text}))
      actions.sentence(info.idx, s.audio, when * 1000)
    }
    s.parts.push({offset, when})
    send(Int16Array.from(samples, x => Math.round(x * 32768)))
    s.duration = offset + samples.length / 24000
    if (!s.active) {
      s.active = true
      s.position = offset
      s.next = Math.ceil(offset * fps - 1e-6)
    }
    pump(s)
  }

  function tick(seconds, idx) {
    const s = turn
    if (!s?.active || held) return
    s.position = seconds
    const frameTime = Math.floor(seconds * fps) / fps
    while (s.parts.length > 1 && s.parts[1].offset <= frameTime) s.parts.shift()
    if (caption.hidden || idx !== s.current) {
      s.current = idx
      caption.textContent = s.sentences.find(line => line.idx === idx)?.text ?? ''
      caption.hidden = false
    }
    let frame
    while (s.frames.length && s.frames[0].time <= seconds + .008) {
      frame?.image.close()
      frame = s.frames.shift()
    }
    if (frame) {
      s.last = frame.time
      ctx.drawImage(frame.image, 0, 0)
      frame.image.close()
      canvas.dataset.time = s.last.toFixed(2)
      if (fpsBadge) {
        const stats = s.stats, nowMs = performance.now()
        stats.drawn++
        if (!stats.window) stats.window = nowMs
        if (nowMs - stats.window >= 1000) {
          const rate = (stats.drawn - stats.shown) * 1000 / (nowMs - stats.window)
          fpsBadge.textContent = `显示 ${rate.toFixed(1)} fps · 上限 ${fps}`
          fpsBadge.hidden = false
          stats.shown = stats.drawn
          stats.window = nowMs
        }
      }
    }
    pump(s)
  }

  return {preRoll:.16, setFrameRate, setIdleFps, preview, manual, tap, animate, hold, start, append, tick, idle, stop, act, finishActions, clearActions, get actions(){ return actions }}
}
