// ============================================================
// v2 人物互动 + 内容表情（对齐 RealFaceXG 的 AvatarActions 动作格式）
//   · FACES：12 位角色在 448×448 人像里的双眼 / 脸部命中区（标定自 assets/portraits）
//   · imageNormFromClient：把屏幕坐标换算回人像归一化坐标（兼容手机端 object-fit: cover）
//   · bindFaceGestures：拖拽转头 / 点眼睛闭眼 / 点脸微笑 / 双击回正（鼠标 + 触摸）
//   · analyzeSpeech：发言文本 → mood / strength / expression + 分步手势计划
// ============================================================

export const FACE_TABLE = {
  akai:      { left: [.385, .325], right: [.575, .325], face: [.480, .370, .250, .250] },
  chenshi:   { left: [.365, .335], right: [.550, .335], face: [.460, .375, .250, .260] },
  guqing:    { left: [.438, .322], right: [.565, .322], face: [.500, .360, .235, .245] },
  haitang:   { left: [.410, .313], right: [.585, .313], face: [.500, .360, .245, .250] },
  laomu:     { left: [.375, .328], right: [.552, .328], face: [.462, .372, .245, .255] },
  laoqian:   { left: [.372, .313], right: [.555, .313], face: [.465, .360, .245, .255] },
  linzhixia: { left: [.413, .339], right: [.574, .344], face: [.495, .398, .235, .255] },
  shenwan:   { left: [.415, .342], right: [.585, .342], face: [.500, .398, .235, .250] },
  suhe:      { left: [.402, .482], right: [.565, .482], face: [.485, .520, .230, .230] },
  tangtang:  { left: [.408, .476], right: [.584, .476], face: [.492, .515, .235, .235] },
  xiaobei:   { left: [.395, .383], right: [.575, .383], face: [.485, .430, .235, .245] },
  zhouyu:    { left: [.398, .388], right: [.575, .388], face: [.486, .435, .235, .250] },
}
const DEFAULT_FACE = { left: [.39, .34], right: [.57, .34], face: [.48, .39, .24, .25] }

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
const inside = (x, y, [cx, cy, rx, ry]) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1

// 人像归一化坐标 (0–1) 下的点击命中：'left' | 'right' | 'face' | null。
// 头部有 yaw / pitch 姿态时，命中区跟随画面里的脸一起偏移、双眼间距略微压缩。
export function faceTarget(person, x, y, pose = {}) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  if (x < 0 || x > 1 || y < 0 || y > 1) return null
  const f = FACE_TABLE[person] || DEFAULT_FACE
  const yaw = clamp(Number(pose.yaw) || 0, -45, 45)
  const pitch = clamp(Number(pose.pitch) || 0, -15, 15)
  const sx = (yaw / 45) * 0.065
  const sy = -(pitch / 15) * 0.03
  const spacing = Math.abs(f.right[0] - f.left[0]) * (1 - Math.abs(yaw) / 45 * 0.22)
  const midX = (f.left[0] + f.right[0]) / 2 + sx
  const midY = (f.left[1] + f.right[1]) / 2 + sy
  const L = [midX - spacing / 2, midY]
  const R = [midX + spacing / 2, midY]
  const rx = Math.min(0.066, Math.max(0.040, spacing * 0.44))
  const ry = 0.056
  if (inside(x, y, [L[0], L[1], rx, ry])) return 'left'
  if (inside(x, y, [R[0], R[1], rx, ry])) return 'right'
  if (inside(x, y, [f.face[0] + sx, f.face[1] + sy, f.face[2], f.face[3]])) return 'face'
  return null
}

// 屏幕坐标 → 人像归一化坐标：按元素的 object-fit / object-position 反算显示区域，
// 使手机竖屏（全屏 cover 裁切）和桌面方图都能点中同一只眼睛。
export function imageNormFromClient(el, clientX, clientY) {
  if (!el || !el.getBoundingClientRect) return null
  const rect = el.getBoundingClientRect()
  if (!rect.width || !rect.height) return null
  const nw = el.naturalWidth || el.width || 448
  const nh = el.naturalHeight || el.height || 448
  let fit = 'fill', px = 0.5, py = 0.5
  try {
    const st = getComputedStyle(el)
    fit = st.objectFit || 'fill'
    const parts = String(st.objectPosition || '50% 50%').trim().split(/\s+/)
    px = clamp((parseFloat(parts[0]) || 0) / 100, 0, 1)
    py = clamp((parseFloat(parts[1] ?? parts[0]) || 0) / 100, 0, 1)
  } catch (e) {}
  let dw = rect.width, dh = rect.height
  if (fit === 'cover' || fit === 'contain') {
    const s = fit === 'cover'
      ? Math.max(rect.width / nw, rect.height / nh)
      : Math.min(rect.width / nw, rect.height / nh)
    dw = nw * s
    dh = nh * s
  }
  const ox = rect.left + (rect.width - dw) * px
  const oy = rect.top + (rect.height - dh) * py
  return { x: (clientX - ox) / dw, y: (clientY - oy) / dh, inside: clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom }
}

const INTERACTIVE_SEL = 'button, a, input, textarea, select, label, .face-caption, .face-transcript, .face-compose, .face-dock, .cast, .drawer, .overlay, .topbar, .face-gesture-hint'

// 绑定手势：返回 { reset() }。callbacks:
//   getPerson(), getPose() -> {yaw,pitch}, isEnabled(), setPose(yaw,pitch),
//   onHead()（拖拽中姿态变化，触发重绘）, onReset()（回正）, onTap(part)（点眼/点脸）。
//   canDrag()（默认 true）：返回 false 时拖拽不再转动头部（轻量版没有转头），但点眼/点脸/双击回正照常。
export function bindFaceGestures(root, {
  canvas, getPerson, getPose, isEnabled = () => true, canDrag = () => true, setPose, onHead, onReset, onTap,
}) {
  const TAP_SLOP = 8
  let drag = null
  let touching = false
  let lastTap = null

  const resetPose = () => {
    lastTap = null
    setPose(0, 0)
    onReset?.()
  }

  const blocked = (target) => {
    if (!target) return true
    if (target === root || target === canvas) return false
    if (target.closest && target.closest(INTERACTIVE_SEL)) return true
    return false
  }

  root.style.touchAction = root.style.touchAction || ''

  root.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button !== 0 || !isEnabled() || drag) return
    if (blocked(e.target)) return
    const norm = imageNormFromClient(canvas, e.clientX, e.clientY)
    drag = {
      id: e.pointerId, x: e.clientX, y: e.clientY, moved: false,
      startYaw: getPose().yaw, startPitch: getPose().pitch,
      inside: !!(norm && norm.inside),
    }
    try { root.setPointerCapture(e.pointerId); } catch (err) {}
    if (e.pointerType === 'mouse') e.preventDefault()
  })

  root.addEventListener('pointermove', (e) => {
    if (!drag || drag.id !== e.pointerId) return
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y
    if (!drag.moved && Math.hypot(dx, dy) < TAP_SLOP) return
    if (!drag.moved) {
      drag.moved = true
      if (!canDrag()) { drag.cancelled = true; return }
      root.classList.add('grabbing')
    }
    if (drag.cancelled) return
    const rect = canvas.getBoundingClientRect()
    const size = Math.max(1, Math.min(rect.width, rect.height))
    const yaw = clamp(Math.round(drag.startYaw + dx * 135 / size), -45, 45)
    const pitch = clamp(Math.round(drag.startPitch + dy * 75 / size), -15, 15)
    const cur = getPose()
    if (cur.yaw !== yaw || cur.pitch !== pitch) {
      setPose(yaw, pitch)
      onHead?.()
    }
    if (e.cancelable) e.preventDefault()
  })

  const end = (e) => {
    if (e?.pointerId !== undefined && drag && drag.id !== e.pointerId) return
    const gesture = drag
    drag = null
    root.classList.remove('grabbing')
    if (!gesture) return
    try { root.releasePointerCapture?.(gesture.id); } catch (err) {}
    if (gesture.moved || gesture.cancelled || e?.type !== 'pointerup') return
    if (!isEnabled()) return
    const now = performance.now()
    const part = gesture.inside ? faceTarget(getPerson(), imageNormFromClient(canvas, e.clientX, e.clientY)?.x, imageNormFromClient(canvas, e.clientX, e.clientY)?.y, getPose()) : null
    if (part) onTap?.(part)
    const keep = part === 'left' || part === 'right'
    const dbl = lastTap && (now - lastTap.time) < 360 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40
    if (dbl) {
      if (!lastTap.keep) resetPose()
      lastTap = null
    } else {
      lastTap = { time: now, keep, x: e.clientX, y: e.clientY }
    }
  }
  root.addEventListener('pointerup', end)
  root.addEventListener('pointercancel', end)
  root.addEventListener('lostpointercapture', (e) => { if (drag && drag.id === e.pointerId) { drag = null; root.classList.remove('grabbing') } })

  // iOS Safari / 某些 Android WebView 下阻止拖拽时页面滚动 / 回弹
  root.addEventListener('touchstart', () => { touching = true }, { passive: true })
  root.addEventListener('touchend', () => { touching = false }, { passive: true })
  root.addEventListener('touchcancel', () => { touching = false }, { passive: true })
  root.addEventListener('touchmove', (e) => { if (drag || touching) e.preventDefault() }, { passive: false })

  root.classList.add('turnable')
  return { resetPose }
}

// ------------------------------ 发言内容 → 情绪 / 表情 / 手势 ------------------------------
const CN_DIGIT = { 一: '1', 二: '2', 两: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9', 十: '10' }
export function cnToDigits(text) {
  return String(text || '').replace(/([一二两三四五六七八九十])(?=\s*号)/g, (m) => CN_DIGIT[m] || m)
}

// 关键词表（按 权重×命中次数 打分，分数最高者主导本次发言的情绪与手势）
const RULES = [
  { id: 'angry', weight: 1.05, mood: 'stern', strength: 0.95, expr: ['angry', 0.72], gesture: 'point',
    re: /(必须|一定要|坚决|绝对不能|太过分|荒谬|胡说|乱说|别乱|笑话|离谱|简直|凭什么|绝不能)/g },
  { id: 'surprise', weight: 1.12, mood: 'wow', strength: 0.8, expr: ['surprised', 0.8], gesture: 'surprise',
    re: /(什么\?|什么？|什么!|什么！|怎么可能|居然|竟然|没想到|意外|不会吧|真的假的|惊了|哇|莫名其妙|怎么会)/g },
  { id: 'accuse', weight: 1.0, mood: 'stern', strength: 0.92, expr: ['skeptical', 0.78], gesture: 'point',
    re: /(查杀|铁狼|是狼|狼人|悍跳|假预言家|冒充预言家|嫌疑|可疑|有问题|撒谎|心虚|漏洞|矛盾|站错边|行为不做好|不做好|像狼|狼面|票出|投出|放逐|归票|倒钩|冲锋|刀了|被刀|杀心|狼人阵营|狼人牌|狼面很大|狼牌)/g },
  { id: 'defend', weight: 0.96, mood: 'stern', strength: 0.78, expr: ['worried', 0.68], gesture: 'shake',
    re: /(我不是狼|不是狼人|我是好人|好人啊|我是平民|我是村民|我是无辜|冤枉|相信我|别投我|不要投我|别出我|不要出我|我没撒谎|没有撒谎|我发誓|可以验我|验我|真不是|被冤枉|我绝对是好人|我是真好人)/g },
  { id: 'sad', weight: 0.97, mood: 'stern', strength: 0.62, expr: ['sad', 0.72], gesture: 'bow',
    re: /(可惜|遗憾|抱歉|对不起|没办法|不甘心|难过|舍不得|先走一步|我先走了|一路走好|要输了|好人输了|输了)/g },
  { id: 'joy', weight: 0.9, mood: 'joy', strength: 0.82, expr: ['smile', 0.72], gesture: 'nod',
    re: /(哈哈|开心|高兴|太好了|稳了|稳赢|必赢|赢定|拿下|漂亮|精彩|佩服|厉害|感谢|谢谢|辛苦|不错|很好|同意|赞同|支持|认可)/g },
  { id: 'smirk', weight: 0.86, mood: 'joy', strength: 0.62, expr: ['smirk', 0.72], gesture: 'tilt',
    re: /(你放心吧|放心吧|放心交给我|放心好了|没问题|交给我|看我的|有把握|锁定|锁死|稳出|胜券在握|小意思)/g },
  { id: 'relief', weight: 0.92, mood: 'joy', strength: 0.66, expr: ['relieved', 0.72], gesture: 'nod',
    re: /(幸好|幸亏|还好|松了口气|虚惊一场|有惊无险)/g },
  { id: 'nervous', weight: 0.88, mood: 'wow', strength: 0.62, expr: ['worried', 0.75], gesture: 'lookaround',
    re: /(怎么办|完了|慌了|紧张|害怕|糟糕|要输|危险|不好办|压力好大)/g },
  { id: 'greet', weight: 0.95, mood: 'joy', strength: 0.5, expr: ['smile', 0.6], gesture: 'nod',
    re: /(大家好|初次见面|很高兴认识|多多指教|各位好|我是\s*[0-9一二三四五六七八九十]{1,2}\s*号|来啦|好呀)/g },
  { id: 'think', weight: 0.5, mood: 'calm', strength: 0.72, expr: null, gesture: 'tilt',
    re: /(让我想想|我想想|先想想|梳理一下|分析一下|说一下|我的想法|我觉得|首先|第一点|从目前)/g },
]

// 取文本里第一个被提到的座位（支持阿拉伯数字与中文数字），计算相对发言人的左右转头角
export function mentionYaw(text, seat, total = 9) {
  const t = cnToDigits(text)
  const m = t.match(/(\d{1,2})\s*号/)
  if (!m) return { seat: 0, yaw: 0 }
  const k = Number(m[1])
  const s = Number(seat)
  const n = Number(total) || 9
  if (!k || k < 1 || k > n || !s || k === s) return { seat: k || 0, yaw: 0 }
  let d = ((k - s) % n + n) % n
  if (d > n / 2) d -= n
  if (!d) return { seat: k, yaw: 0 }
  const mag = Math.abs(d) <= 2 ? 10 : 7
  return { seat: k, yaw: Math.sign(d) * mag }
}

function stepsFor(gesture, expr, yaw) {
  const E = expr ? { name: expr[0], intensity: expr[1] } : null
  const withExpr = E ? { expression: E } : {}
  switch (gesture) {
    case 'point': // 指认 / 强调：看向被指认的人，肯定地点头
      if (yaw) {
        return [
          { duration_ms: 880, ...withExpr, head: { yaw, pitch: -1 } },
          { duration_ms: 320, head: { yaw, pitch: -5 } },
          { duration_ms: 440, head: { yaw, pitch: 1 } },
          { duration_ms: 620, head: { yaw: 0, pitch: 0 } },
        ]
      }
      return [
        { duration_ms: 780, ...withExpr, head: { yaw: 0, pitch: 1 } },
        { duration_ms: 320, head: { pitch: -5 } },
        { duration_ms: 520, head: { pitch: 0 } },
      ]
    case 'shake': // 否认 / 辩解：摇头
      return [
        { duration_ms: 420, ...withExpr, head: { yaw: -6, pitch: -1 } },
        { duration_ms: 460, head: { yaw: 6, pitch: -1 } },
        { duration_ms: 460, head: { yaw: 0, pitch: 0 } },
      ]
    case 'nod': // 认同 / 打招呼 / 高兴
      return [
        { duration_ms: 460, ...withExpr, head: { yaw: yaw ? Math.round(yaw * 0.6) : 0, pitch: -5 } },
        { duration_ms: 420, head: { yaw: yaw ? Math.round(yaw * 0.6) : 0, pitch: 1 } },
        { duration_ms: 420, head: { yaw: 0, pitch: 0 } },
      ]
    case 'surprise': // 惊讶：微微后仰、睁大眼
      return [
        { duration_ms: 520, ...withExpr, head: { yaw: 0, pitch: 5 }, gaze: { yaw: 0, pitch: 4 }, eyelids: { both: 'wide_open' } },
        { duration_ms: 380, head: { pitch: 3 }, gaze: { yaw: 0, pitch: 2 } },
        { duration_ms: 620, head: { pitch: 0 }, gaze: { yaw: 0, pitch: 0 }, eyelids: { both: 'open' } },
      ]
    case 'tilt': // 坏笑 / 思考：歪头
      return [
        { duration_ms: 980, ...withExpr, head: { yaw: yaw || 6, pitch: 3 } },
        { duration_ms: 640, head: { yaw: 0, pitch: 0 } },
      ]
    case 'bow': // 遗憾 / 遗言：低头
      return [
        { duration_ms: 1100, ...withExpr, head: { yaw: 0, pitch: -7 }, gaze: { yaw: 0, pitch: -6 } },
        { duration_ms: 900, head: { pitch: -4 }, gaze: { yaw: 0, pitch: -4 } },
        { duration_ms: 700, head: { pitch: 0 }, gaze: { yaw: 0, pitch: 0 } },
      ]
    case 'lookaround': // 紧张：左右张望
      return [
        { duration_ms: 620, ...withExpr, head: { yaw: -8, pitch: 0 }, gaze: { yaw: -12, pitch: 0 } },
        { duration_ms: 700, head: { yaw: 8, pitch: 0 }, gaze: { yaw: 12, pitch: 0 } },
        { duration_ms: 520, head: { yaw: 0, pitch: 0 }, gaze: { yaw: 0, pitch: 0 } },
      ]
    default: // bob：自然轻点，同时看向被提到的人
      return [
        { duration_ms: 560, ...withExpr, head: { yaw, pitch: -3 } },
        { duration_ms: 480, head: { yaw, pitch: 0 } },
        { duration_ms: 560, head: { yaw: 0, pitch: 0 } },
      ]
  }
}

const LABELS = {
  angry: '严肃质问', surprise: '惊讶', accuse: '怀疑审视', defend: '委屈辩解', sad: '失落',
  joy: '开心', smirk: '自信坏笑', relief: '如释重负', nervous: '紧张', greet: '友善问候', think: '思考', calm: '平静',
  wolf_chat: '窃窃私语', hunter_shot: '猎人宣言', last_words: '遗言',
}

// 分析一条发言，返回 { mood, strength, expression, gesture, label, mentionSeat, yaw, plan:{hold:false,start:'now',steps} }
export function analyzeSpeech(ev, ctx = {}) {
  const text = String(ev?.text || '')
  const kind = ev?.kind || 'speech'
  const total = ctx.total || 9
  const seat = ev?.seat || 0
  const { seat: mSeat, yaw } = mentionYaw(text, seat, total)
  let best = null
  let bestScore = 0
  for (const rule of RULES) {
    const hits = (text.match(rule.re) || []).length
    if (!hits) continue
    const score = hits * rule.weight
    if (score > bestScore) { bestScore = score; best = rule }
  }
  let mood, strength, expr, gesture, id
  if (kind === 'wolf_chat') {
    id = 'wolf_chat'; mood = 'joy'; strength = 0.42; expr = ['smirk', 0.75]; gesture = 'tilt'
  } else if (kind === 'hunter_shot' && (!best || !['joy', 'sad', 'surprise'].includes(best.id))) {
    id = 'hunter_shot'; mood = 'stern'; strength = 0.94; expr = ['angry', 0.72]; gesture = 'point'
  } else if (best) {
    id = best.id; mood = best.mood; strength = best.strength; expr = best.expr; gesture = best.gesture
  } else if (kind === 'last_words') {
    id = 'last_words'; mood = 'stern'; strength = 0.64; expr = ['sad', 0.66]; gesture = 'bow'
  } else {
    id = 'calm'; mood = 'calm'; strength = 0.72; expr = null; gesture = 'bob'
  }
  // 极端长文/多个情绪词并存时，避免表情过满
  if (strength > 0.9 && text.length > 120) strength = 0.88
  const steps = stepsFor(gesture, expr, yaw)
  return {
    id, mood, strength, expression: expr, gesture, label: LABELS[id] || '平静',
    mentionSeat: mSeat, yaw,
    plan: { hold: false, start: 'now', steps },
  }
}