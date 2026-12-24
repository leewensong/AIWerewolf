// 待机注视 / 眨眼 / 点头回应控制器（源自 RealFaceXG public/voice/attention.js）。
// 角度单位：度，屏幕右 / 上为正；固定注视点 300 mm，瞳距假设 63 mm。
// 在 v2 中由 face 模块驱动：说话/我的回合时保持专注（轻微摆动 + 眨眼 + 视线不飘），
// 长时间无动静才逐渐放松、偶尔看向别处；ASR 返回文字时用 nudge() 做一次轻点头回应。
const nearAngle = Math.atan2(63 / 2, 300) * 180 / Math.PI
const idleDelay = 15000
const mix = (a, b, u) => a + (b - a) * u
function ease(t) {
  const x = Math.max(0, Math.min(1, t))
  return x * x * (3 - 2 * x)
}

// Vary the timing and direction by interval, independent of frame rate.
function noise(i) {
  const x = Math.sin(i * 73.73 + 1.5) * 43758.5453
  return x - Math.floor(x)
}

export class Attention {
  constructor(now = performance.now(), seed = Math.random() * 1000) {
    this.seed = seed
    this.reset(now)
  }

  reset(now) {
    this.start = now
    this.lastSpeech = now
    this.waiting = this.playing = false
    this.synthesizing = -1
    this.mic = false
    this.from = null
    this.onset = now
  }

  get vergence() { return nearAngle }

  // 开始一段关注（AI 发言 / 轮到我发言）：先平滑转向镜头，再保持专注的小幅摆动。
  beginSpeech(now = performance.now()) {
    if (now - this.lastSpeech > 1500 || !this.from) this.attend(now, false)
    this.waiting = false
    this.playing = true
    this.lastSpeech = now
  }

  // 发言 / 回合结束：从专注态平滑衰减回自然待机。
  endSpeech(now = performance.now()) {
    this.lastSpeech = now
    this.playing = false
    this.waiting = false
    this.synthesizing = -1
  }

  // 轻点头回应（例如语音识别返回文字）。
  nudge(now = performance.now()) {
    if (now - this.lastSpeech > 1500 || !this.from) this.attend(now, false)
    this.lastSpeech = now
  }

  event(m, now = performance.now()) {
    switch (m.type) {
      case 'reset_ok': return this.reset(now)
      case 'connection':
        if (m.state !== 'online') {
          this.mic = false
          if (this.waiting || this.playing) this.lastSpeech = now
          this.waiting = this.playing = false
          this.synthesizing = -1
        }
        return
      case 'mic': this.mic = m.state === 'on'; return
      case 'level':
        if (!this.mic || !m.speaking) return
        break
      case 'duck':
        if (!this.mic) return
        break
      case 'asr_state': case 'asr_final': case 'user': case 'llm_start': case 'tts_start':
        if (m.type === 'tts_start') this.synthesizing = m.idx
        if (!this.waiting && !this.playing) this.attend(now)
        this.waiting = m.type !== 'asr_final' || !!m.text
        this.lastSpeech = now
        return
      case 'tts_end':
        if (m.idx === this.synthesizing) this.synthesizing = -1
        return
      case 'playing':
        this.playing = m.active
        this.lastSpeech = now
        return
      case 'interrupt': case 'error': case 'done':
        if (this.waiting || this.playing) this.lastSpeech = now
        this.waiting = false
        this.synthesizing = -1
        if (m.type === 'interrupt') this.playing = false
        return
      default: return
    }
    this.attend(now)
  }

  attend(now, extend = true) {
    if (now - this.lastSpeech > 1500 || !this.from) {
      this.from = this.sample(now)
      this.onset = now
    }
    if (extend) this.lastSpeech = now
  }

  sample(now) {
    const elapsed = Math.max(0, now - this.start)
    const t = elapsed * .001
    const quiet = this.waiting || this.playing ? 0 : Math.max(0, now - this.lastSpeech - idleDelay)
    const relax = ease(quiet / 16000)
    let focus = 1 - ease(quiet / 3600)

    const b = Math.floor(elapsed / 4000)
    const dt = elapsed % 4000 - 1150 - 1600 * noise(this.seed + b)
    const blink = ease(dt / 90) - ease((dt - 130) / 145)

    // Only look away after prolonged inactivity. Eyes precede the turn and
    // return first. Longer silences allow both longer and wider excursions.
    const window = Math.max(0, quiet - 3600)
    const i = this.seed + Math.floor(window / 5700) * 5
    const at = window % 5700 - 250 - 1400 * noise(i + 1)
    const hold = 650 + 950 * relax + 550 * noise(i + 2)
    const x = (noise(i) < .5 ? -1 : 1) * (4 + 9 * relax + 4 * noise(i + 3))
    const y = (noise(i + 4) - .65) * (3 + 5 * relax)
    const gaze = ease(at / 185) - ease((at - hold) / 230)
    const turn = ease((at - 135) / 740) - ease((at - hold - 120) / 970)
    let lookX = x * gaze
    let lookY = y * gaze
    const sway = .68 + 1.25 * relax
    let yaw = sway * (.72 * Math.sin(t * 1.23) + .45 * Math.sin(t * .69)) + x * turn * .38
    let pitch = sway * (.47 * Math.sin(t * 1.68) + .28 * Math.sin(t * .93)) + y * turn * .42

    if (this.from) {
      const age = now - this.onset
      const eyes = ease(age / 160)
      const head = ease((age - 65) / 485)
      lookX = mix(this.from.lookX, lookX, eyes)
      lookY = mix(this.from.lookY, lookY, eyes)
      focus = mix(this.from.focus, focus, eyes)
      yaw = mix(this.from.yaw, yaw, head)
      pitch = mix(this.from.pitch, pitch, head)
      // A small acknowledgement, once per utterance, not once per VAD packet.
      pitch -= 1.25 * (ease((age - 520) / 300) - ease((age - 820) / 440))
    }
    return {yaw, pitch, lookX, lookY, vergence:focus * nearAngle, blink, focus}
  }
}