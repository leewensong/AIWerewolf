// ============================================================
// AI 狼人杀 · WebXR 沉浸版 —— Three.js 3D 牌桌场景
// 独立于 v1 的 DOM 牌桌：圆桌 + 环绕 3D 化身 + 中央发言月亮门 + 可射线交互坐席
// - 桌面：可拖拽环绕视角 / 滚轮缩放 / 点击 3D 座位选择候选人
// - WebXR（immersive-vr / local-floor）：头显 6DoF 视角 + 手柄射线选座 + 固定在场景坐标的全息操作台
// - 轻量数字人：把 RealFaceXG 轻量渲染画布逐帧映射到中央月亮门（无服务端帧流）
// ============================================================
import * as THREE from './vendor/three.module.min.js';

const FONT = '"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif';
const SERIF = '"Songti SC","STSong","Noto Serif SC",Georgia,serif';
const TC = new THREE.Vector3(0, 0, -3.0);       // 圆桌中心（XR 默认视角正前方 3 m）
const TABLE_R = 1.42;
const SEAT_R = 1.82;
const MED_Y = 1.42;
const CONSOLE_W = 1024;
const CONSOLE_H = 512;
const STAGE_W = 1024;
const STAGE_H = 448;
const SUB_PLANE_W = 3.8;
const SUB_PLANE_H = SUB_PLANE_W * STAGE_H / STAGE_W;
const SEAT_PORTRAIT_R = 0.305;
const SEAT_BACKING_R = 0.322;
const SEAT_RING_INNER = 0.305;
const SEAT_RING_OUTER = 0.324;
const SEAT_GLOW_INNER = 0.327;
const SEAT_GLOW_OUTER = 0.374;
const SEAT_BACKGLOW_SCALE = 0.74;
// 座位名牌：更紧凑的卡片 + 更靠近头像圆框 + 放大座号/姓名/身份文字（重新设计）
const SEAT_PLATE_W = 0.88;
const SEAT_PLATE_H = 0.286;
const SEAT_PLATE_Y = 0.935;       // 名牌中心高度：顶部 1.078m，距头像圆框下沿（1.115m）仅约 3.7cm
const SEAT_PLATE_CANVAS_W = 560;
const SEAT_PLATE_CANVAS_H = 182;
const SEAT_PLATE_FONT = { seat: 40, name: 48, badge: 24, detail: 28, job: 30 };
const STAGE_PORTRAIT_R = 0.585;
const STAGE_BACK_R = 0.605;
const STAGE_STEREO_R = 0.548;
const STAGE_FRAME_INNER = 0.587;
const STAGE_FRAME_OUTER = 0.613;
const ORB_SIZE = 512;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
// XR 沉浸模式视点：世界相对头显整体下移并前推，等价于视点相对牌桌「更高、更远」，
// 避免坐姿/普通站姿下被椅背与头像挡住视野。默认抬高 1.25 m（累计比初版高 0.8 m）、远离 0.9 m；
// 需要现场微调时可在 XR 页面 URL 加 ?xrlift=1.0&xrfar=1.2（lift 0–2.0，far 0–2.5，0 恢复原值）。
const XR_VIEW_QUERY = (() => { try { return new URLSearchParams(location.search); } catch (e) { return new URLSearchParams(''); } })();
const XR_EYE_LIFT = (() => {
  const v = parseFloat(XR_VIEW_QUERY.get('xrlift'));
  return Number.isFinite(v) ? clamp(v, 0, 2.0) : 1.25;
})();
const XR_VIEW_FAR = (() => {
  const v = parseFloat(XR_VIEW_QUERY.get('xrfar'));
  return Number.isFinite(v) ? clamp(v, 0, 2.5) : 0.9;
})();
const XR_LOCAL_FALLBACK_EYE = 1.6; // 退回 local 参考系时补偿的初始眼高
const xrWorldOffsetY = (floorMode) => (floorMode === 'local' ? -(XR_LOCAL_FALLBACK_EYE + XR_EYE_LIFT) : -XR_EYE_LIFT);
const xrWorldOffsetZ = () => -XR_VIEW_FAR;
// 固定世界坐标的 XR HUD：面板保持竖直且与默认视向（水平看向 -Z）平行，
// 位置固定在牌桌前方场景坐标，不随头显转动 / 位移，也不随 Grip 桌面旋转；
// 这样默认视角下呈端正矩形（无透视倾斜），转头/走动则会自然产生视差与透视。
const XR_UI_EYE_LOCAL = { x: 0, y: XR_LOCAL_FALLBACK_EYE + XR_EYE_LIFT, z: XR_VIEW_FAR };
function fixedPanelPose(pos, scale) {
  return { x: pos.x, y: pos.y, z: pos.z, rotX: 0, rotY: 0, scale };
}
const roundRect = (ctx, x, y, w, h, r) => {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
};
const makeCanvas = (w, h) => {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
};
const canvasTexture = (canvas, srgb = true) => {
  const t = new THREE.CanvasTexture(canvas);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.generateMipmaps = false;
  t.minFilter = THREE.LinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
};

function wrapLines(ctx, text, maxWidth, maxLines = 4) {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return [];
  const lines = [];
  let cur = '';
  for (const ch of [...raw]) {
    const probe = cur + ch;
    if (cur && ctx.measureText(probe).width > maxWidth) {
      lines.push(cur);
      cur = ch;
      if (lines.length === maxLines) break;
    } else {
      cur = probe;
    }
  }
  if (lines.length < maxLines && cur) lines.push(cur);
  else if (lines.length === maxLines && cur) {
    let last = lines[maxLines - 1];
    while (last && ctx.measureText(last + '…').width > maxWidth) last = last.slice(0, -1);
    lines[maxLines - 1] = last + '…';
  }
  return lines.slice(0, maxLines);
}

function wrapAllLines(ctx, text, maxWidth) {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return [];
  const lines = [];
  let cur = '';
  for (const ch of [...raw]) {
    const probe = cur + ch;
    if (cur && ctx.measureText(probe).width > maxWidth) { lines.push(cur); cur = ch; }
    else cur = probe;
  }
  if (cur) lines.push(cur);
  return lines;
}

function fitText(ctx, text, maxWidth) {
  let s = String(text ?? '');
  if (ctx.measureText(s).width <= maxWidth) return s;
  while (s.length > 1 && ctx.measureText(s + '…').width > maxWidth) s = s.slice(0, -1);
  return s + '…';
}

function glowTexture(color = '255,255,255') {
  const c = makeCanvas(256, 256);
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(128, 128, 2, 128, 128, 126);
  g.addColorStop(0, `rgba(${color},0.95)`);
  g.addColorStop(0.28, `rgba(${color},0.48)`);
  g.addColorStop(0.62, `rgba(${color},0.12)`);
  g.addColorStop(1, `rgba(${color},0)`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 256);
  return canvasTexture(c, false);
}

function buildSkyCanvas() {
  const c = makeCanvas(2048, 1024);
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, 1024);
  g.addColorStop(0, '#02040c');
  g.addColorStop(0.38, '#080d22');
  g.addColorStop(0.58, '#1a1b3a');
  g.addColorStop(0.72, '#281f3a');
  g.addColorStop(0.86, '#0c1020');
  g.addColorStop(1, '#03050c');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 2048, 1024);
  // 星空（固定种子，避免每次刷新变化）
  let seed = 20261230;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < 520; i++) {
    const x = rnd() * 2048, y = rnd() * 700, r = rnd() * 1.7 + 0.35;
    const a = 0.25 + rnd() * 0.7;
    ctx.fillStyle = rnd() > 0.82 ? `rgba(255,224,176,${a})` : `rgba(198,222,255,${a})`;
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  }
  // 薄雾
  for (let i = 0; i < 9; i++) {
    const x = rnd() * 2048, y = 520 + rnd() * 190, rx = 260 + rnd() * 300, ry = 38 + rnd() * 50;
    const mg = ctx.createRadialGradient(x, y, 0, x, y, rx);
    mg.addColorStop(0, 'rgba(96,120,190,0.10)');
    mg.addColorStop(1, 'rgba(96,120,190,0)');
    ctx.save(); ctx.translate(x, y); ctx.scale(1, ry / rx); ctx.translate(-x, -y);
    ctx.fillStyle = mg; ctx.beginPath(); ctx.arc(x, y, rx, 0, Math.PI * 2); ctx.fill(); ctx.restore();
  }
  // 血月：在默认视角的圆桌正后方（球面 UV 的 u≈0.5 附近）
  const mx = 1024, my = 300, mr = 118;
  const halo = ctx.createRadialGradient(mx, my, mr * 0.5, mx, my, mr * 3.4);
  halo.addColorStop(0, 'rgba(255,196,120,0.34)');
  halo.addColorStop(0.45, 'rgba(230,120,90,0.12)');
  halo.addColorStop(1, 'rgba(120,80,160,0)');
  ctx.fillStyle = halo; ctx.beginPath(); ctx.arc(mx, my, mr * 3.4, 0, Math.PI * 2); ctx.fill();
  const mg = ctx.createRadialGradient(mx - 38, my - 46, 8, mx, my, mr);
  mg.addColorStop(0, '#fff2d6');
  mg.addColorStop(0.4, '#f4c489');
  mg.addColorStop(0.78, '#d98d66');
  mg.addColorStop(1, '#9e5b52');
  ctx.fillStyle = mg; ctx.beginPath(); ctx.arc(mx, my, mr, 0, Math.PI * 2); ctx.fill();
  ctx.save(); ctx.beginPath(); ctx.arc(mx, my, mr, 0, Math.PI * 2); ctx.clip();
  ctx.fillStyle = 'rgba(150,86,62,0.22)';
  for (const [dx, dy, rr] of [[-42, -22, 24], [32, 18, 34], [-8, 48, 18], [48, -42, 15], [-62, 36, 12]]) {
    ctx.beginPath(); ctx.arc(mx + dx, my + dy, rr, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
  // 远山剪影
  ctx.fillStyle = '#050712';
  ctx.beginPath(); ctx.moveTo(0, 760);
  for (let x = 0; x <= 2048; x += 64) {
    const y = 700 + Math.sin(x * 0.007 + 1.3) * 34 + Math.sin(x * 0.019) * 16;
    ctx.lineTo(x, y);
  }
  ctx.lineTo(2048, 1024); ctx.lineTo(0, 1024); ctx.closePath(); ctx.fill();
  return c;
}

function buildRuneRingCanvas() {
  const c = makeCanvas(1024, 1024);
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, 1024, 1024);
  const cx = 512, cy = 512;
  ctx.save();
  ctx.translate(cx, cy);
  const ring = (r1, r2, color, w = 2) => {
    ctx.strokeStyle = color; ctx.lineWidth = w;
    ctx.beginPath(); ctx.arc(0, 0, r1, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath(); ctx.arc(0, 0, r2, 0, Math.PI * 2); ctx.stroke();
  };
  ctx.shadowColor = 'rgba(255,205,120,0.65)';
  ctx.shadowBlur = 12;
  ring(472, 430, 'rgba(255,204,118,0.62)', 3);
  ring(430, 392, 'rgba(110,168,232,0.38)', 2);
  // 罗盘刻度与菱形符文
  for (let i = 0; i < 72; i++) {
    const a = (i / 72) * Math.PI * 2;
    ctx.save(); ctx.rotate(a);
    ctx.strokeStyle = i % 9 === 0 ? 'rgba(255,214,138,0.75)' : 'rgba(180,200,235,0.28)';
    ctx.lineWidth = i % 9 === 0 ? 3 : 1.5;
    ctx.beginPath(); ctx.moveTo(0, -406); ctx.lineTo(0, i % 9 === 0 ? -456 : -434); ctx.stroke();
    ctx.restore();
  }
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2 + Math.PI / 12;
    ctx.save(); ctx.rotate(a); ctx.translate(0, -452);
    ctx.rotate(Math.PI / 4);
    ctx.strokeStyle = i % 3 === 0 ? 'rgba(255,220,150,0.8)' : 'rgba(120,180,235,0.55)';
    ctx.lineWidth = 2.5; ctx.strokeRect(-6, -6, 12, 12);
    if (i % 3 === 0) { ctx.fillStyle = 'rgba(255,214,138,0.55)'; ctx.fillRect(-3, -3, 6, 6); }
    ctx.restore();
  }
  // 内圈月相
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 - Math.PI / 2;
    const x = Math.cos(a) * 358, y = Math.sin(a) * 358;
    ctx.fillStyle = 'rgba(255,207,126,0.62)';
    ctx.beginPath(); ctx.arc(x, y, i % 2 ? 7 : 10, 0, Math.PI * 2); ctx.fill();
    if (i % 2 === 0) {
      ctx.fillStyle = 'rgba(8,12,24,0.92)';
      ctx.beginPath(); ctx.arc(x + 5, y - 2, 8, 0, Math.PI * 2); ctx.fill();
    }
  }
  ctx.restore();
  return c;
}

function drawTableCanvas() {
  const c = makeCanvas(1024, 1024);
  const ctx = c.getContext('2d');
  const cx = 512, cy = 512;
  const bg = ctx.createRadialGradient(cx, cy, 30, cx, cy, 512);
  bg.addColorStop(0, '#243156');
  bg.addColorStop(0.42, '#131b31');
  bg.addColorStop(0.8, '#0b0f1c');
  bg.addColorStop(1, '#070a12');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, 1024, 1024);
  // 外圈金环
  const ringStroke = (r, color, w, blur = 0) => {
    ctx.save(); ctx.strokeStyle = color; ctx.lineWidth = w;
    ctx.shadowColor = color; ctx.shadowBlur = blur;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke(); ctx.restore();
  };
  ringStroke(492, 'rgba(232,185,106,0.85)', 5, 18);
  ringStroke(470, 'rgba(110,168,232,0.36)', 2, 8);
  ringStroke(388, 'rgba(232,185,106,0.36)', 2.5, 8);
  ringStroke(300, 'rgba(110,168,232,0.3)', 2, 6);
  // 放射纹
  for (let i = 0; i < 36; i++) {
    const a = (i / 36) * Math.PI * 2;
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(a);
    ctx.strokeStyle = i % 3 === 0 ? 'rgba(232,185,106,0.25)' : 'rgba(160,185,230,0.12)';
    ctx.lineWidth = i % 3 === 0 ? 2 : 1;
    ctx.beginPath(); ctx.moveTo(0, -390); ctx.lineTo(0, -474); ctx.stroke();
    ctx.restore();
  }
  // 中央月亮与狼影
  const halo = ctx.createRadialGradient(cx, cy, 20, cx, cy, 280);
  halo.addColorStop(0, 'rgba(118,170,255,0.32)');
  halo.addColorStop(0.5, 'rgba(70,110,200,0.12)');
  halo.addColorStop(1, 'rgba(20,30,60,0)');
  ctx.fillStyle = halo; ctx.fillRect(cx - 290, cy - 290, 580, 580);
  ctx.save();
  ctx.translate(cx, cy);
  ctx.fillStyle = '#f8e4b4';
  ctx.shadowColor = 'rgba(255,220,150,0.75)'; ctx.shadowBlur = 28;
  ctx.beginPath(); ctx.arc(0, 0, 128, 0, Math.PI * 2); ctx.fill();
  ctx.globalCompositeOperation = 'destination-out';
  ctx.beginPath(); ctx.arc(58, -24, 112, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
  // 细小星点
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let i = 0; i < 70; i++) {
    const a = rnd() * Math.PI * 2, r = 140 + rnd() * 240;
    ctx.fillStyle = `rgba(255,236,200,${0.16 + rnd() * 0.4})`;
    ctx.beginPath(); ctx.arc(cx + Math.cos(a) * r, cy + Math.sin(a) * r, 1 + rnd() * 2, 0, Math.PI * 2); ctx.fill();
  }
  return c;
}

function buildConsoleLayout(model) {
  const buttons = (model.buttons || []).slice(0, 4).map((b) => ({ ...b }));
  const n = buttons.length;
  const layout = [];
  if (n) {
    const marginX = 34, gap = 14, top = 386, h = 92;
    const w = (CONSOLE_W - marginX * 2 - gap * (n - 1)) / n;
    buttons.forEach((b, i) => {
      layout.push({ ...b, x: marginX + i * (w + gap), y: top, w, h });
    });
  }
  return layout;
}

export function createXRScene({ canvas, onSeatPick, onConsoleAction } = {}) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.xr.enabled = true;
  renderer.xr.setReferenceSpaceType('local-floor');

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x03050c);
  scene.fog = new THREE.FogExp2(0x060914, 0.02);
  const camera = new THREE.PerspectiveCamera(52, 1, 0.05, 120);
  scene.add(camera);
  const worldRoot = new THREE.Group();
  scene.add(worldRoot);

  // ------------------------------ 桌面环绕相机 ------------------------------
  const orbit = { az: 0, pol: 1.0, dist: 6.7, target: new THREE.Vector3(0, 1.25, -3.0) };
  function updateOrbitCamera() {
    const sp = Math.sin(orbit.pol), cp = Math.cos(orbit.pol);
    camera.position.set(
      orbit.target.x + sp * Math.sin(orbit.az) * orbit.dist,
      orbit.target.y + cp * orbit.dist,
      orbit.target.z + sp * Math.cos(orbit.az) * orbit.dist,
    );
    camera.lookAt(orbit.target);
    camera.updateMatrixWorld();
  }
  updateOrbitCamera();

  // ------------------------------ 环境：天空 / 地面 / 符文 / 立柱 / 尘埃 ------------------------------
  const skyTex = canvasTexture(buildSkyCanvas());
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(52, 40, 24),
    new THREE.MeshBasicMaterial({ map: skyTex, side: THREE.BackSide, depthWrite: false, fog: false, toneMapped: false }),
  );
  sky.position.copy(TC);
  sky.rotation.y = Math.PI;
  sky.renderOrder = -10;
  worldRoot.add(sky);

  const floor = new THREE.Mesh(
    new THREE.CircleGeometry(18, 96),
    new THREE.MeshStandardMaterial({ color: 0x080c17, roughness: 0.78, metalness: 0.28 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(TC.x, 0, TC.z);
  floor.receiveShadow = true;
  worldRoot.add(floor);

  const runeTex = canvasTexture(buildRuneRingCanvas());
  const runeRing = new THREE.Mesh(
    new THREE.RingGeometry(2.1, 3.35, 96),
    new THREE.MeshBasicMaterial({ map: runeTex, transparent: true, opacity: 0.9, depthWrite: false, toneMapped: false, side: THREE.DoubleSide }),
  );
  runeRing.rotation.x = -Math.PI / 2;
  runeRing.position.set(TC.x, 0.012, TC.z);
  worldRoot.add(runeRing);

  const outerGlow = new THREE.Mesh(
    new THREE.RingGeometry(3.85, 3.9, 96),
    new THREE.MeshBasicMaterial({ color: 0x5f8bd8, transparent: true, opacity: 0.35, depthWrite: false, toneMapped: false, side: THREE.DoubleSide }),
  );
  outerGlow.rotation.x = -Math.PI / 2;
  outerGlow.position.set(TC.x, 0.01, TC.z);
  worldRoot.add(outerGlow);

  // 环绕石柱与灯火
  const glowTexWarm = glowTexture('255,196,120');
  const glowTexCool = glowTexture('120,188,255');
  const pillarOrbs = [];
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + Math.PI / 6;
    const r = 5.5;
    const x = TC.x + Math.sin(a) * r, z = TC.z + Math.cos(a) * r;
    const g = new THREE.Group();
    g.position.set(x, 0, z);
    const pillar = new THREE.Mesh(
      new THREE.CylinderGeometry(0.16, 0.24, 2.8, 10),
      new THREE.MeshStandardMaterial({ color: 0x161c30, roughness: 0.62, metalness: 0.45 }),
    );
    pillar.position.y = 1.4; pillar.castShadow = true;
    g.add(pillar);
    const cap = new THREE.Mesh(
      new THREE.CylinderGeometry(0.28, 0.2, 0.14, 12),
      new THREE.MeshStandardMaterial({ color: 0x6d5a36, roughness: 0.4, metalness: 0.75 }),
    );
    cap.position.y = 2.86; g.add(cap);
    const orb = new THREE.Mesh(
      new THREE.SphereGeometry(0.13, 16, 12),
      new THREE.MeshBasicMaterial({ color: i % 2 ? 0x9fd4ff : 0xffd08a, toneMapped: false }),
    );
    orb.position.y = 3.12; g.add(orb);
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({
      map: i % 2 ? glowTexCool : glowTexWarm, transparent: true, opacity: 0.75,
      depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
    }));
    sp.position.y = 3.12; sp.scale.setScalar(1.15); g.add(sp);
    pillarOrbs.push({ orb, sp, phase: i * 1.31 });
    worldRoot.add(g);
  }

  // 漂浮尘埃
  const DUST_N = 260;
  const dustPos = new Float32Array(DUST_N * 3);
  const dustBase = new Float32Array(DUST_N * 3);
  let dseed = 99;
  const drnd = () => { dseed = (dseed * 1664525 + 1013904223) >>> 0; return dseed / 4294967296; };
  for (let i = 0; i < DUST_N; i++) {
    const x = (drnd() - 0.5) * 13, y = 0.3 + drnd() * 5.0, z = TC.z + (drnd() - 0.5) * 12;
    dustBase[i * 3] = x; dustBase[i * 3 + 1] = y; dustBase[i * 3 + 2] = z;
    dustPos[i * 3] = x; dustPos[i * 3 + 1] = y; dustPos[i * 3 + 2] = z;
  }
  const dustGeo = new THREE.BufferGeometry();
  dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3));
  const dust = new THREE.Points(dustGeo, new THREE.PointsMaterial({
    color: 0xffdcab, size: 0.035, transparent: true, opacity: 0.55,
    depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true, toneMapped: false,
  }));
  worldRoot.add(dust);

  // ------------------------------ 灯光 ------------------------------
  scene.add(new THREE.HemisphereLight(0x91a9ff, 0x1a140d, 1.05));
  const spot = new THREE.SpotLight(0xffd9a8, 220, 16, Math.PI / 5.0, 0.55, 1.25);
  spot.position.set(0, 7.2, TC.z + 1.8);
  spot.target.position.set(TC.x, 0.8, TC.z);
  spot.castShadow = true;
  spot.shadow.mapSize.set(1024, 1024);
  spot.shadow.bias = -0.0006;
  worldRoot.add(spot); worldRoot.add(spot.target);
  const stageLight = new THREE.PointLight(0x6b9cff, 24, 8, 2);
  stageLight.position.set(TC.x, 2.2, TC.z + 0.3);
  worldRoot.add(stageLight);
  const frontLight = new THREE.PointLight(0xffb45c, 16, 11, 2);
  frontLight.position.set(0, 3.0, 1.8);
  worldRoot.add(frontLight);
  const sideLight = new THREE.PointLight(0x7c5cff, 14, 10, 2);
  sideLight.position.set(-4.0, 3.0, TC.z + 1.0);
  worldRoot.add(sideLight);

  // ------------------------------ 圆桌 ------------------------------
  const tableGroup = new THREE.Group();
  tableGroup.position.set(TC.x, 0, TC.z);
  worldRoot.add(tableGroup);
  const tableTopTex = canvasTexture(drawTableCanvas());
  const tableTopMat = new THREE.MeshStandardMaterial({
    map: tableTopTex, roughness: 0.46, metalness: 0.38,
    emissive: 0x1a2648, emissiveMap: tableTopTex, emissiveIntensity: 0.34,
  });
  const tableSideMat = new THREE.MeshStandardMaterial({ color: 0x11162a, roughness: 0.5, metalness: 0.55 });
  const tableTop = new THREE.Mesh(new THREE.CylinderGeometry(TABLE_R, TABLE_R * 0.98, 0.14, 96, 1, false), [tableSideMat, tableTopMat, tableSideMat]);
  tableTop.position.y = 0.75; tableTop.castShadow = true; tableTop.receiveShadow = true;
  tableGroup.add(tableTop);
  const rim = new THREE.Mesh(
    new THREE.TorusGeometry(TABLE_R + 0.015, 0.026, 12, 120),
    new THREE.MeshStandardMaterial({ color: 0xd4a85b, roughness: 0.34, metalness: 0.85, emissive: 0x8a5a16, emissiveIntensity: 0.28 }),
  );
  rim.rotation.x = Math.PI / 2; rim.position.y = 0.82; tableGroup.add(rim);
  const pedestal = new THREE.Mesh(
    new THREE.CylinderGeometry(0.52, 0.92, 0.68, 40),
    new THREE.MeshStandardMaterial({ color: 0x0d1222, roughness: 0.52, metalness: 0.6 }),
  );
  pedestal.position.y = 0.34; pedestal.castShadow = true; tableGroup.add(pedestal);
  const baseRing = new THREE.Mesh(
    new THREE.TorusGeometry(0.96, 0.035, 10, 64),
    new THREE.MeshStandardMaterial({ color: 0xb88a45, roughness: 0.4, metalness: 0.8 }),
  );
  baseRing.rotation.x = Math.PI / 2; baseRing.position.y = 0.04; tableGroup.add(baseRing);

  // ------------------------------ 座椅（不随视角旋转） ------------------------------
  const chairsLayer = new THREE.Group();
  worldRoot.add(chairsLayer);

  // ------------------------------ 化身层（广告牌朝向观察者） ------------------------------
  const seatsLayer = new THREE.Group();
  worldRoot.add(seatsLayer);
  const avatars = new Map();       // seat -> avatar record
  let seatHits = [];
  const charMap = {};              // char id -> meta character
  const portraitImgs = new Map();
  const portraitDiscs = new Map();
  const portraitTex = new Map();
  const placeholderTex = canvasTexture((() => {
    const c = makeCanvas(64, 64); const x = c.getContext('2d');
    x.fillStyle = '#1b2740'; x.fillRect(0, 0, 64, 64);
    x.fillStyle = '#e8b96a'; x.font = `bold 34px ${SERIF}`; x.textAlign = 'center'; x.textBaseline = 'middle';
    x.fillText('狼', 32, 34); return c;
  })());
  let layoutKey = '';
  let baseSeatScale = 1;
  let currentState = null;
  let currentUi = { candidates: [], pick: null, skipPicked: false, witchMode: 'none', witchPoison: null };
  let voteChips = new Map();
  let hoverSeat = null;
  let hoverButton = null;
  let stageView = { mode: 'idle', text: '选择角色后入座，天黑请闭眼。', tag: '', seatLabel: '', name: 'AI 狼人杀', char: null, round: 0, phase: '', hint: '' };

  // ------------------------------ 轻量左右眼立体 billboard 人像 ------------------------------
  // app.js 的 XR 轻量数字人池把每个角色的 256x256 抓帧画布与 448 深度图交给场景，
  // 场景用同一套 GLSL 按眼别水平重投影（与 RealFaceXG stereo.js 同向、同幅度 4/448）：
  // - XR 沉浸：左眼网格放 layer 1、右眼网格放 layer 2，Three WebXRManager 自动按
  //   cameraL(mask 0b011) / cameraR(mask 0b101) 分离，两眼各看各的视差图；
  // - ?xrpreview=1 桌面预览：只显示 layer 0 的左眼网格，便于无头显验收。
  const consolePreview = XR_VIEW_QUERY.has('xrpreview');
  const STEREO_BASE_AMOUNT = 4 / 448; // 与 RealFaceXG stereo.js 一致：满深度偏移约 4 px/448
  const STEREO_STRENGTH = (() => {
    const v = parseFloat(XR_VIEW_QUERY.get('xrstereo'));
    return Number.isFinite(v) ? clamp(v, 0, 2) : 1;
  })();
  const STEREO_AMOUNT = STEREO_BASE_AMOUNT * STEREO_STRENGTH;
  // 桌面 ?xrpreview=1 预览默认显示左眼；?xrstereoeye=right 可切右眼用于对比/验收双目视差
  const STEREO_PREVIEW_RIGHT = XR_VIEW_QUERY.get('xrstereoeye') === 'right';
  const stereoPortraits = new Map(); // char -> { colorCanvas, depthCanvas, colorTex, depthTex, hasDepth, version, frames }
  const stereoFallbackDepth = (() => {
    const tex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1, THREE.RGBAFormat);
    tex.minFilter = THREE.LinearFilter; tex.magFilter = THREE.LinearFilter; tex.needsUpdate = true;
    return tex;
  })();
  const STEREO_VERT = `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`;
  const STEREO_FRAG = `
    uniform sampler2D map;
    uniform sampler2D depthMap;
    uniform float useDepth;
    uniform float eye;
    uniform float amount;
    uniform float zoom;
    uniform vec2 center;
    uniform vec4 mapRect; // 图集内的角色格子 UV：xy=左下角，zw=宽高；非图集时为 (0,0,1,1)
    uniform float dim;
    varying vec2 vUv;
    void main() {
      vec2 uv = (vUv - 0.5) / zoom + center;
      vec2 cuv = clamp(uv, vec2(0.0), vec2(1.0));
      float z = 0.5;
      if (useDepth > 0.5) z = texture2D(depthMap, cuv).r;
      float d = clamp((z - 0.5) * 2.0, -1.0, 1.0);
      vec2 suv = clamp(uv + vec2(eye * amount * d, 0.0), vec2(0.0), vec2(1.0));
      vec2 muv = mapRect.xy + suv * mapRect.zw;
      vec3 col = texture2D(map, muv).rgb;
      // 圆形肖像边缘轻微暗角，避免灰色方图背景在圆盘边缘显得突兀
      float r = distance(vUv, vec2(0.5));
      float edge = smoothstep(0.505, 0.355, r);
      col *= mix(0.70, 1.0, edge) * dim;
      gl_FragColor = vec4(col, 1.0);
    }`;
  function makeStereoMaterial(eye) {
    return new THREE.ShaderMaterial({
      uniforms: {
        map: { value: placeholderTex },
        depthMap: { value: stereoFallbackDepth },
        useDepth: { value: 0 },
        eye: { value: eye < 0 ? -1 : 1 },
        amount: { value: STEREO_AMOUNT },
        zoom: { value: 1.0 },
        center: { value: new THREE.Vector2(0.5, 0.52) },
        mapRect: { value: new THREE.Vector4(0, 0, 1, 1) },
        dim: { value: 1.0 },
      },
      vertexShader: STEREO_VERT,
      fragmentShader: STEREO_FRAG,
      transparent: true,   // 透明队列绘制：压在半透明 backing 之上（否则会被后绘制的 backing 盖暗）
      depthWrite: false,
      toneMapped: false,
    });
  }
  function bindStereoMesh(mesh, rec) {
    if (!mesh) return;
    const u = mesh.material.uniforms;
    u.map.value = rec && rec.colorTex ? rec.colorTex : placeholderTex;
    u.depthMap.value = rec && rec.depthTex ? rec.depthTex : stereoFallbackDepth;
    u.useDepth.value = rec && rec.hasDepth ? 1 : 0;
    const r = rec && rec.mapRect ? rec.mapRect : [0, 0, 1, 1];
    u.mapRect.value.set(r[0], r[1], r[2], r[3]);
  }
  let stereoMode = 'off'; // off | preview | xr
  let stageStereoGroup = null, stageStereoLeft = null, stageStereoRight = null;
  // 图集共享：XR 轻量数字人池只维护 1 张 3x4 图集画布（每格 256x256），所有角色共用一张 CanvasTexture，
  // 每帧只上传 1 次；每个角色记录自己在图集里的 UV 矩形 mapRect。
  let stereoAtlasCanvas = null, stereoAtlasTex = null;
  function makeStereoCanvasTex(canvas) {
    const tex = new THREE.CanvasTexture(canvas);
    // 抓帧画布已是 sRGB 显示值；ShaderMaterial 自行输出到画布，按 NoColorSpace 原样采样避免二次变暗
    tex.colorSpace = THREE.NoColorSpace;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    return tex;
  }
  function setStereoPortrait(char, colorCanvas, depthCanvas, colorRect) {
    if (!char || !colorCanvas) return;
    const useAtlas = !!(colorRect && Number.isFinite(colorRect.x) && colorRect.w > 0 && colorRect.h > 0);
    let rec = stereoPortraits.get(char);
    let colorTex = null;
    if (useAtlas) {
      if (stereoAtlasCanvas !== colorCanvas) {
        stereoAtlasTex?.dispose?.();
        stereoAtlasTex = makeStereoCanvasTex(colorCanvas);
        stereoAtlasCanvas = colorCanvas;
        for (const r of stereoPortraits.values()) {
          if (r.colorTex && r.colorTex !== stereoAtlasTex && r.atlasShare) r.colorTex.dispose?.();
          r.colorCanvas = colorCanvas;
          r.colorTex = stereoAtlasTex;
          r.atlasShare = true;
        }
      }
      colorTex = stereoAtlasTex;
    } else if (!rec || rec.colorCanvas !== colorCanvas) {
      colorTex = makeStereoCanvasTex(colorCanvas);
    }
    let depthTex = rec ? rec.depthTex : stereoFallbackDepth;
    let hasDepth = rec ? rec.hasDepth : false;
    if (depthCanvas && (!rec || rec.depthCanvas !== depthCanvas)) {
      if (rec && rec.depthTex && rec.depthTex !== stereoFallbackDepth) rec.depthTex.dispose?.();
      depthTex = new THREE.CanvasTexture(depthCanvas);
      depthTex.colorSpace = THREE.NoColorSpace;
      depthTex.minFilter = THREE.LinearFilter;
      depthTex.magFilter = THREE.LinearFilter;
      depthTex.generateMipmaps = false;
      hasDepth = true;
    }
    let mapRect = [0, 0, 1, 1];
    if (useAtlas) {
      const W = colorCanvas.width || 1, H = colorCanvas.height || 1;
      mapRect = [colorRect.x / W, 1 - (colorRect.y + colorRect.h) / H, colorRect.w / W, colorRect.h / H];
    }
    if (!rec) {
      rec = {
        colorCanvas, depthCanvas: depthCanvas || null, colorTex, depthTex, hasDepth,
        version: 0, frames: 0, atlasShare: useAtlas, mapRect,
      };
      stereoPortraits.set(char, rec);
    } else {
      if (colorTex && rec.colorTex && colorTex !== rec.colorTex) {
        if (!rec.atlasShare) rec.colorTex.dispose?.();
      }
      if (colorTex) rec.colorTex = colorTex;
      rec.colorCanvas = colorCanvas;
      if (depthCanvas) { rec.depthCanvas = depthCanvas; rec.depthTex = depthTex; rec.hasDepth = hasDepth; }
      rec.atlasShare = useAtlas;
      rec.mapRect = mapRect;
    }
    rec.version += 1;
    applyStereoMode();
    drawStageOrb();
  }
  function markStereoDirty(char, frames) {
    const rec = stereoPortraits.get(char);
    if (!rec) return;
    rec.colorTex.needsUpdate = true;
    rec.version += 1;
    if (Number.isFinite(frames)) rec.frames = frames;
  }
  function applyStereoModeToAvatar(av) {
    if (!av || !av.stereoGroup) return;
    const rec = stereoPortraits.get(av.char);
    const on = stereoMode !== 'off' && !!rec; // 素材未就绪时先保留静态头像，就绪后无缝切立体人像
    av.stereoGroup.visible = on;
    av.medallion.visible = !on;
    // ?xrpreview=1 没有 XR 左右相机：把左眼网格放到 layer 0 供桌面相机预览；
    // 真正的 XR 会话里左眼 layer 1、右眼 layer 2，分别只被 cameraL / cameraR 渲染。
    const pvRight = stereoMode === 'preview' && STEREO_PREVIEW_RIGHT;
    av.stereoLeft.layers.set(stereoMode === 'xr' ? 1 : (pvRight ? 2 : 0));
    av.stereoRight.layers.set(stereoMode === 'xr' ? 2 : (pvRight ? 0 : 2));
    av.stereoLeft.visible = on && !pvRight;
    av.stereoRight.visible = stereoMode === 'xr' || pvRight;
    bindStereoMesh(av.stereoLeft, rec);
    bindStereoMesh(av.stereoRight, rec);
    const dim = av.flags && av.flags.dead ? 0.58 : 1.0;
    av.stereoLeft.material.uniforms.dim.value = dim;
    av.stereoRight.material.uniforms.dim.value = dim;
  }
  function syncStageStereo() {
    if (!stageStereoGroup) return;
    const rec = stageView.mode === 'speech' && stageView.char ? stereoPortraits.get(stageView.char) : null;
    const show = stereoMode !== 'off' && !!rec;
    stageStereoGroup.visible = show;
    if (!show) return;
    const pvRight = stereoMode === 'preview' && STEREO_PREVIEW_RIGHT;
    stageStereoLeft.layers.set(stereoMode === 'xr' ? 1 : (pvRight ? 2 : 0));
    stageStereoRight.layers.set(stereoMode === 'xr' ? 2 : (pvRight ? 0 : 2));
    stageStereoLeft.visible = !pvRight;
    stageStereoRight.visible = stereoMode === 'xr' || pvRight;
    bindStereoMesh(stageStereoLeft, rec);
    bindStereoMesh(stageStereoRight, rec);
  }
  function applyStereoMode() {
    const next = xrPresenting ? 'xr' : (consolePreview ? 'preview' : 'off');
    stereoMode = next;
    for (const av of avatars.values()) applyStereoModeToAvatar(av);
    syncStageStereo();
    if (typeof drawStageOrb === 'function') drawStageOrb();
  }

  // 椅背高度：原 0.86m（顶高 ~1.45m）在沉浸视角里容易挡住座位与桌面，降到 0.46m（顶高 ~1.07m）。
  const CHAIR_BACK_H = 0.46;
  const CHAIR_BACK_CENTER_Y = 0.84; // 坐垫顶 0.60 → 椅背 0.61..1.07
  const CHAIR_BACK_TOP = CHAIR_BACK_CENTER_Y + CHAIR_BACK_H / 2 + 0.03; // 含顶饰条
  function makeChair() {
    const g = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ color: 0x171d30, roughness: 0.62, metalness: 0.38 });
    const trim = new THREE.MeshStandardMaterial({ color: 0x8a6a38, roughness: 0.42, metalness: 0.72 });
    const seat = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.12, 0.58), mat);
    seat.position.y = 0.52; seat.castShadow = true; g.add(seat);
    const cushion = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.055, 0.48), new THREE.MeshStandardMaterial({ color: 0x3b2a3d, roughness: 0.88 }));
    cushion.position.y = 0.60; g.add(cushion);
    const back = new THREE.Mesh(new THREE.BoxGeometry(0.62, CHAIR_BACK_H, 0.1), mat);
    back.position.set(0, CHAIR_BACK_CENTER_Y, 0.3); back.rotation.x = -0.08; back.castShadow = true; g.add(back);
    const backTrim = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.055, 0.115), trim);
    backTrim.position.set(0, CHAIR_BACK_CENTER_Y + CHAIR_BACK_H / 2 + 0.007, 0.335); backTrim.rotation.x = -0.08; g.add(backTrim);
    for (const [lx, lz] of [[-0.25, -0.23], [0.25, -0.23], [-0.25, 0.23], [0.25, 0.23]]) {
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.03, 0.5, 8), mat);
      leg.position.set(lx, 0.25, lz); leg.castShadow = true; g.add(leg);
    }
    g.userData.backHeight = CHAIR_BACK_H;
    g.userData.backTop = CHAIR_BACK_TOP;
    return g;
  }

  function ensurePortrait(char) {
    if (!char || portraitImgs.has(char)) return;
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => {
      const c = makeCanvas(448, 448); const ctx = c.getContext('2d');
      ctx.clearRect(0, 0, 448, 448);
      ctx.save();
      ctx.beginPath(); ctx.arc(224, 224, 210, 0, Math.PI * 2); ctx.clip();
      const s = Math.max(448 / img.naturalWidth, 448 / img.naturalHeight);
      const dw = img.naturalWidth * s, dh = img.naturalHeight * s;
      ctx.drawImage(img, (448 - dw) / 2, (448 - dh) / 2 - 9, dw, dh);
      const vg = ctx.createRadialGradient(224, 196, 90, 224, 224, 220);
      vg.addColorStop(0.55, 'rgba(4,8,20,0)');
      vg.addColorStop(1, 'rgba(4,8,20,0.55)');
      ctx.fillStyle = vg; ctx.fillRect(0, 0, 448, 448);
      ctx.restore();
      ctx.lineWidth = 10; ctx.strokeStyle = 'rgba(255,226,170,0.55)';
      ctx.beginPath(); ctx.arc(224, 224, 208, 0, Math.PI * 2); ctx.stroke();
      portraitDiscs.set(char, c);
      portraitTex.set(char, canvasTexture(c));
      for (const av of avatars.values()) {
        if (av.char === char) {
          av.medallion.material.map = portraitTex.get(char);
          av.medallion.material.needsUpdate = true;
        }
      }
      if (stageView.char === char) drawStageOrb();
    };
    img.onerror = () => { console.warn('[xr] 头像加载失败', char); };
    img.src = new URL(`../assets/portraits/${char}.png`, import.meta.url).href;
    portraitImgs.set(char, img);
  }

  function drawNameplate(av, p, flags) {
    const c = av.plateCanvas, ctx = av.plateCtx;
    const W = c.width, H = c.height;
    ctx.clearRect(0, 0, W, H);
    let border = 'rgba(232,185,106,0.42)', bg1 = 'rgba(27,35,56,0.95)', bg2 = 'rgba(8,11,20,0.95)';
    if (flags.dead) { border = 'rgba(126,136,158,0.5)'; bg1 = 'rgba(22,25,36,0.92)'; bg2 = 'rgba(7,9,15,0.92)'; }
    if (flags.wolfMate) border = 'rgba(217,97,79,0.88)';
    if (flags.candidate) border = 'rgba(95,180,255,0.9)';
    if (flags.sheriff) border = 'rgba(255,214,138,0.96)';
    if (flags.human) border = 'rgba(232,185,106,0.9)';
    if (flags.selectable) border = 'rgba(102,224,255,0.96)';
    if (flags.speaking) border = 'rgba(255,213,130,1)';
    if (flags.hovered) border = 'rgba(255,255,255,0.96)';
    if (flags.picked) border = 'rgba(255,214,138,1)';

    // 卡片底：深蓝黑渐变 + 顶部微高光 + 外发光阴影，内嵌一条细金线提升质感
    const g = ctx.createLinearGradient(0, 6, 0, H - 6);
    g.addColorStop(0, bg1); g.addColorStop(1, bg2);
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.62)'; ctx.shadowBlur = 16; ctx.shadowOffsetY = 5;
    roundRect(ctx, 5, 6, W - 10, H - 12, 30); ctx.fillStyle = g; ctx.fill();
    ctx.restore();
    ctx.save();
    roundRect(ctx, 5, 6, W - 10, H - 12, 30); ctx.clip();
    const sheen = ctx.createLinearGradient(0, 6, 0, 66);
    sheen.addColorStop(0, 'rgba(255,255,255,0.10)'); sheen.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = sheen; ctx.fillRect(0, 6, W, 66);
    ctx.restore();
    roundRect(ctx, 5, 6, W - 10, H - 12, 30);
    ctx.lineWidth = flags.picked || flags.speaking || flags.selectable ? 4.5 : 3;
    ctx.strokeStyle = border; ctx.stroke();
    roundRect(ctx, 11, 12, W - 22, H - 24, 24);
    ctx.lineWidth = 1.4; ctx.strokeStyle = flags.dead ? 'rgba(210,216,230,0.10)' : 'rgba(255,226,170,0.13)'; ctx.stroke();
    if (flags.picked || flags.selectable) {
      ctx.save(); ctx.globalAlpha = flags.picked ? 0.24 : 0.14;
      roundRect(ctx, 5, 6, W - 10, H - 12, 30); ctx.fillStyle = flags.picked ? '#ffd88a' : '#66e0ff'; ctx.fill(); ctx.restore();
    }

    const cy = 54, badgeR = 34, badgeD = badgeR * 2;
    ctx.textBaseline = 'middle'; ctx.textAlign = 'left';

    // 第一行：大号金色座号徽章 + 大号姓名 + 状态徽标，整行按内容总宽水平居中
    const pillSpec = (text, bg, fg, size = SEAT_PLATE_FONT.badge) => {
      ctx.font = `700 ${size}px ${FONT}`;
      return { text, bg, fg, size, tw: Math.round(ctx.measureText(text).width + 22), th: 36 };
    };
    let row1Pills = [];
    if (flags.human) row1Pills.push(pillSpec('你', '#e8b96a', '#201606'));
    if (flags.sheriff) row1Pills.push(pillSpec('警长', '#f2c56b', '#2a1a04'));
    if (flags.wolfMate) row1Pills.push(pillSpec('狼队友', 'rgba(190,64,50,0.94)', '#ffe2db'));
    if (flags.candidate) row1Pills.push(pillSpec('上警', '#68b9f2', '#06233c'));
    if (flags.withdrawn) row1Pills.push(pillSpec('退水', '#8d98aa', '#141a24'));
    if (flags.dead) row1Pills.push(pillSpec('出局', 'rgba(86,94,112,0.92)', '#e5e8f0'));

    const nameTxt = String(p.name || '').slice(0, 4) || `${p.seat}号`;
    ctx.font = `700 ${SEAT_PLATE_FONT.name}px ${SERIF}`;
    const nameW = ctx.measureText(nameTxt).width;
    const gapAfterBadge = 13, gapBeforePills = 11, pillGap = 7;
    const row1Width = () => badgeD + gapAfterBadge + nameW
      + (row1Pills.length ? gapBeforePills + row1Pills.reduce((a, it) => a + it.tw, 0) + pillGap * (row1Pills.length - 1) : 0);
    while (row1Pills.length && row1Width() > W - 36) row1Pills.pop();
    const total1 = row1Width();
    let x1 = Math.max(20, Math.round((W - total1) / 2));
    const badgeCx = x1 + badgeR;
    // 座号徽章：金色渐变圆牌 + 高光描边 + 大号粗体数字
    ctx.save();
    ctx.shadowColor = flags.dead ? 'rgba(0,0,0,0.45)' : 'rgba(232,185,106,0.42)';
    ctx.shadowBlur = 10; ctx.shadowOffsetY = 2;
    const badgeGrad = ctx.createLinearGradient(0, cy - badgeR, 0, cy + badgeR);
    if (flags.dead) { badgeGrad.addColorStop(0, '#8d96a8'); badgeGrad.addColorStop(1, '#565d6e'); }
    else if (flags.human) { badgeGrad.addColorStop(0, '#ffe8b8'); badgeGrad.addColorStop(0.55, '#f0c675'); badgeGrad.addColorStop(1, '#c18d3a'); }
    else { badgeGrad.addColorStop(0, '#f8d99d'); badgeGrad.addColorStop(0.55, '#e8b96a'); badgeGrad.addColorStop(1, '#b78331'); }
    ctx.beginPath(); ctx.arc(badgeCx, cy, badgeR, 0, Math.PI * 2); ctx.fillStyle = badgeGrad; ctx.fill();
    ctx.restore();
    ctx.beginPath(); ctx.arc(badgeCx, cy, badgeR, 0, Math.PI * 2);
    ctx.lineWidth = 2.6; ctx.strokeStyle = flags.dead ? 'rgba(222,228,242,0.5)' : 'rgba(255,244,214,0.82)'; ctx.stroke();
    ctx.beginPath(); ctx.arc(badgeCx, cy, badgeR - 5, 0, Math.PI * 2);
    ctx.lineWidth = 1.2; ctx.strokeStyle = flags.dead ? 'rgba(20,24,34,0.35)' : 'rgba(74,46,8,0.32)'; ctx.stroke();
    ctx.fillStyle = flags.dead ? '#f1f3fa' : '#1a1103';
    ctx.font = `800 ${SEAT_PLATE_FONT.seat}px ${FONT}`; ctx.textAlign = 'center';
    ctx.fillText(String(p.seat), badgeCx, cy + 2);
    ctx.textAlign = 'left';
    // 姓名
    const nameX = x1 + badgeD + gapAfterBadge;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.55)'; ctx.shadowBlur = 4; ctx.shadowOffsetY = 1;
    ctx.font = `700 ${SEAT_PLATE_FONT.name}px ${SERIF}`;
    ctx.fillStyle = flags.dead ? '#9aa2b5' : (flags.speaking ? '#ffe2ad' : '#f9f4e8');
    ctx.fillText(nameTxt, nameX, cy + 1);
    ctx.restore();
    // 第一行徽标
    let px = nameX + nameW + gapBeforePills;
    for (const it of row1Pills) {
      roundRect(ctx, px, cy - it.th / 2, it.tw, it.th, it.th / 2);
      ctx.fillStyle = it.bg; ctx.fill();
      ctx.lineWidth = 1.2; ctx.strokeStyle = 'rgba(255,255,255,0.20)'; ctx.stroke();
      ctx.font = `700 ${it.size}px ${FONT}`; ctx.fillStyle = it.fg;
      ctx.fillText(it.text, px + 11, cy + 1);
      px += it.tw + pillGap;
    }

    // 第二行：身份 / 投票 / 操作状态徽标 + 职业，同样按内容总宽水平居中（不再缩在左侧）
    const y2 = 131, detailFont = SEAT_PLATE_FONT.detail, jobFont = SEAT_PLATE_FONT.job, row2Gap = 10;
    const rolePill = (text, bg, fg) => {
      ctx.font = `700 ${detailFont}px ${FONT}`;
      return { text, bg, fg, tw: Math.round(ctx.measureText(text).width + 32), th: 42 };
    };
    let row2 = [];
    if (p.role) {
      const camp = (p.role_camp === 'wolf' || p.role === 'wolf' || p.role === 'wolfking') ? 'wolf'
        : (p.role === 'villager' ? 'villager' : 'god');
      const roleTxt = p.idiot_revealed && p.role === 'idiot' ? '白痴·已翻牌' : (p.role_name || p.role);
      if (camp === 'wolf') row2.push(rolePill(roleTxt, 'rgba(217,97,79,0.38)', '#ffd0c7'));
      else if (camp === 'villager') row2.push(rolePill(roleTxt, 'rgba(99,194,162,0.28)', '#c3f4e4'));
      else row2.push(rolePill(roleTxt, 'rgba(232,185,106,0.30)', '#ffe7bd'));
    }
    if (voteChips.has(p.seat)) {
      const to = voteChips.get(p.seat);
      row2.push(rolePill(to ? `投票 → ${to}号` : '弃票', 'rgba(110,168,232,0.34)', '#dcecff'));
    }
    if (flags.selectable && !flags.picked) row2.push(rolePill('可选', 'rgba(102,224,255,0.28)', '#d2f8ff'));
    if (flags.picked) row2.push(rolePill('已选择', 'rgba(255,214,138,0.36)', '#fff2cf'));

    let job = (charMap[p.char] && charMap[p.char].job) || '';
    ctx.font = `500 ${jobFont}px ${FONT}`;
    let jobW = job ? ctx.measureText(job).width : 0;
    const row2Width = () => {
      let w = row2.reduce((a, it) => a + it.tw, 0);
      if (job) w += (row2.length ? row2Gap : 0) + jobW;
      else if (row2.length > 1) w += row2Gap * (row2.length - 1);
      return w;
    };
    const max2 = W - 34;
    while (job.length > 1 && row2Width() > max2) {
      job = job.slice(0, -1);
      ctx.font = `500 ${jobFont}px ${FONT}`;
      jobW = ctx.measureText(job).width;
    }
    if (row2Width() > max2) { job = ''; jobW = 0; while (row2.length > 1 && row2Width() > max2) row2.pop(); }
    const total2 = row2Width();
    let x2 = Math.max(17, Math.round((W - total2) / 2));
    for (const it of row2) {
      roundRect(ctx, x2, y2 - it.th / 2, it.tw, it.th, it.th / 2);
      ctx.fillStyle = it.bg; ctx.fill();
      ctx.lineWidth = 1.4; ctx.strokeStyle = 'rgba(255,255,255,0.16)'; ctx.stroke();
      ctx.font = `700 ${detailFont}px ${FONT}`; ctx.fillStyle = it.fg; ctx.textAlign = 'left';
      ctx.fillText(it.text, x2 + 16, y2 + 1);
      x2 += it.tw + row2Gap;
    }
    if (job) {
      ctx.font = `500 ${jobFont}px ${FONT}`;
      ctx.fillStyle = flags.dead ? 'rgba(154,162,181,0.62)' : 'rgba(206,217,238,0.94)';
      ctx.textAlign = 'left';
      ctx.fillText(job, x2, y2 + 1);
    }
    av.plateTex.needsUpdate = true;
  }

  function createSeatVisual(p, idx, state) {
    const seats = state.seats;
    const N = seats.length;
    const humanIdx = Math.max(0, seats.findIndex((s) => s.human));
    const step = (Math.PI * 2) / N;
    const humanBase = 0.72;         // 人类座位在右前方约 41°，不挡中央舞台
    const a = humanBase + (idx - humanIdx) * step;
    const pos = new THREE.Vector3(TC.x + Math.sin(a) * SEAT_R, 0, TC.z + Math.cos(a) * SEAT_R);
    const chair = makeChair();
    chair.position.set(TC.x + Math.sin(a) * (SEAT_R + 0.52), 0, TC.z + Math.cos(a) * (SEAT_R + 0.52));
    chair.rotation.y = a;  // 靠背（局部 +z）朝向圆桌外侧，落座面向桌心
    chairsLayer.add(chair);

    const group = new THREE.Group();
    group.position.copy(pos);
    seatsLayer.add(group);

    const backGlow = new THREE.Sprite(new THREE.SpriteMaterial({
      map: glowTexCool, color: 0x6ea8ff, transparent: true, opacity: 0.18,
      depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
    }));
    backGlow.position.set(0, MED_Y, -0.05); backGlow.scale.setScalar(SEAT_BACKGLOW_SCALE);
    group.add(backGlow);

    const backing = new THREE.Mesh(
      new THREE.CircleGeometry(SEAT_BACKING_R, 48),
      new THREE.MeshBasicMaterial({ color: 0x09101f, transparent: true, opacity: 0.92, toneMapped: false }),
    );
    backing.position.set(0, MED_Y, -0.015);
    group.add(backing);

    const medallion = new THREE.Mesh(
      new THREE.CircleGeometry(SEAT_PORTRAIT_R, 48),
      new THREE.MeshBasicMaterial({ map: portraitTex.get(p.char) || placeholderTex, transparent: true, toneMapped: false }),
    );
    medallion.position.set(0, MED_Y, 0);
    group.add(medallion);

    const stereoGroup = new THREE.Group();
    stereoGroup.position.set(0, MED_Y, 0.004);
    const stereoLeft = new THREE.Mesh(new THREE.CircleGeometry(SEAT_PORTRAIT_R, 48), makeStereoMaterial(-1));
    const stereoRight = new THREE.Mesh(new THREE.CircleGeometry(SEAT_PORTRAIT_R, 48), makeStereoMaterial(1));
    stereoLeft.renderOrder = 1; stereoRight.renderOrder = 1;
    stereoGroup.add(stereoLeft, stereoRight);
    stereoGroup.visible = false;
    group.add(stereoGroup);

    const baseRing = new THREE.Mesh(
      new THREE.RingGeometry(SEAT_RING_INNER, SEAT_RING_OUTER, 56),
      new THREE.MeshBasicMaterial({ color: 0x8a6d3a, transparent: true, opacity: 0.9, depthWrite: false, toneMapped: false }),
    );
    baseRing.position.set(0, MED_Y, 0.006);
    baseRing.renderOrder = 2;
    group.add(baseRing);

    const glowRing = new THREE.Mesh(
      new THREE.RingGeometry(SEAT_GLOW_INNER, SEAT_GLOW_OUTER, 56),
      new THREE.MeshBasicMaterial({
        color: 0x66e0ff, transparent: true, opacity: 0, depthWrite: false,
        blending: THREE.AdditiveBlending, toneMapped: false,
      }),
    );
    glowRing.position.set(0, MED_Y, 0.008);
    glowRing.renderOrder = 2;
    group.add(glowRing);

    const deadMark = new THREE.Group();
    for (const rot of [Math.PI / 4, -Math.PI / 4]) {
      const bar = new THREE.Mesh(
        new THREE.PlaneGeometry(0.62, 0.05),
        new THREE.MeshBasicMaterial({ color: 0xff7b6c, transparent: true, opacity: 0.9, depthWrite: false, toneMapped: false }),
      );
      bar.rotation.z = rot; bar.renderOrder = 3; deadMark.add(bar);
    }
    deadMark.position.set(0, MED_Y, 0.02); deadMark.visible = false; group.add(deadMark);

    const plateCanvas = makeCanvas(SEAT_PLATE_CANVAS_W, SEAT_PLATE_CANVAS_H);
    const plateCtx = plateCanvas.getContext('2d');
    const plateTex = canvasTexture(plateCanvas);
    const plate = new THREE.Mesh(
      new THREE.PlaneGeometry(SEAT_PLATE_W, SEAT_PLATE_H),
      new THREE.MeshBasicMaterial({ map: plateTex, transparent: true, depthWrite: false, toneMapped: false }),
    );
    plate.position.set(0, SEAT_PLATE_Y, 0.07);
    plate.renderOrder = 4;
    group.add(plate);

    const hitMat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false, colorWrite: false });
    const hit = new THREE.Mesh(new THREE.CircleGeometry(0.52, 24), hitMat);
    hit.position.set(0, 1.16, 0.04);
    hit.userData = { type: 'seat', seat: p.seat };
    group.add(hit);

    const av = {
      seat: p.seat, char: p.char, angle: a, group, chair, backGlow, backing, medallion, baseRing, glowRing, deadMark, plate,
      stereoGroup, stereoLeft, stereoRight,
      plateCanvas, plateCtx, plateTex, hit, flags: {}, sig: '', baseScale: 1, hovered: false,
    };
    drawNameplate(av, p, { human: p.human });
    applyStereoModeToAvatar(av);
    return av;
  }

  function seatCandidateInfo(head) {
    // 复刻 v1 的候选高亮规则
    const sh = (head.sheriff && head.sheriff._sets) || { active: false, cands: new Set(), withdrawn: new Set() };
    return sh;
  }

  function updateAvatarVisuals(resetHover = false) {
    if (!currentState) return;
    const sh = currentState.sheriff || {};
    const shActive = !!sh.enabled && sh.status === 'pending';
    const cands = new Set(shActive ? (sh.candidates || []) : []);
    const withdrawn = new Set(shActive ? (sh.withdrawn || []) : []);
    const human = currentState.human || {};
    const humanWolf = human.role === 'wolf' || human.role === 'wolfking';
    const mateSeats = new Set(humanWolf ? (human.teammates || []).map((m) => m.seat) : []);
    const ui = currentUi || {};
    const poisonMode = ui.type === 'witch' && ui.witchMode === 'poison';
    const candSet = new Set(ui.candidates || []);
    for (const p of currentState.seats) {
      const av = avatars.get(p.seat);
      if (!av) continue;
      const picked = poisonMode ? ui.witchPoison === p.seat : ui.pick === p.seat;
      const selectable = poisonMode ? candSet.has(p.seat) : (ui.type && ui.type !== 'speak' && candSet.has(p.seat));
      const speaking = stageView.activeSeat === p.seat && stageView.mode !== 'idle' && stageView.mode !== 'narrator' && stageView.mode !== 'need';
      const dead = !p.alive;
      const flags = {
        dead, human: !!p.human, sheriff: !!p.sheriff, candidate: cands.has(p.seat) && !withdrawn.has(p.seat),
        withdrawn: withdrawn.has(p.seat), wolfMate: mateSeats.has(p.seat) && !p.human,
        selectable, picked, speaking, hovered: hoverSeat === p.seat,
      };
      av.flags = flags;
      const roleKey = p.role ? `${p.role_name || p.role}:${p.role_camp || ''}:${!!p.idiot_revealed}` : '';
      const voteKey = voteChips.has(p.seat) ? String(voteChips.get(p.seat)) : '';
      const sig = JSON.stringify([
        p.name, p.alive, p.sheriff, p.role, roleKey, p.char, flags, voteKey,
      ]);
      if (sig !== av.sig) {
        av.sig = sig;
        drawNameplate(av, p, flags);
      }
      // 圆环 / 头像状态
      let ring = 0x7a6a4a, glowColor = 0x6ea8ff, glowBase = 0.06, ringOp = 0.65;
      if (flags.dead) { ring = 0x4c5464; glowBase = 0; ringOp = 0.5; }
      if (flags.human && !flags.dead) { ring = 0xc9a45e; ringOp = 0.85; glowBase = 0.14; glowColor = 0xffc66e; }
      if (flags.candidate && !flags.dead) { ring = 0x58b7ff; ringOp = 0.95; glowBase = 0.28; glowColor = 0x58b7ff; }
      if (flags.sheriff && !flags.dead) { ring = 0xf2c56b; ringOp = 0.95; glowBase = 0.24; glowColor = 0xffd27a; }
      if (flags.wolfMate && !flags.dead) { ring = 0xd9614f; ringOp = 0.9; glowBase = 0.2; glowColor = 0xff7e66; }
      if (flags.speaking) { ring = 0xffcf66; ringOp = 1; glowBase = 0.55; glowColor = 0xffcf66; }
      if (flags.selectable && !flags.picked) { ring = 0x66e0ff; ringOp = 1; glowBase = 0.38; glowColor = 0x66e0ff; }
      if (flags.hovered) { glowColor = 0xffffff; glowBase = Math.max(glowBase, 0.55); ringOp = 1; }
      if (flags.picked) { ring = 0xffd27a; ringOp = 1; glowBase = 0.72; glowColor = 0xffd27a; }
      av.baseRing.material.color.setHex(ring);
      av.baseRing.material.opacity = ringOp;
      av.glowRing.material.color.setHex(glowColor);
      av.glowBase = glowBase;
      av.backGlow.material.color.setHex(glowColor);
      av.backGlow.material.opacity = flags.dead ? 0.02 : clamp(glowBase * 0.75 + 0.06, 0.04, 0.55);
      av.deadMark.visible = dead;
      av.medallion.material.color.setHex(dead ? 0x6c7180 : 0xffffff);
      av.medallion.material.opacity = dead ? 0.62 : 1;
      av.medallion.material.transparent = dead;
      if (av.stereoLeft && av.stereoRight) {
        const sdim = dead ? 0.58 : 1.0;
        av.stereoLeft.material.uniforms.dim.value = sdim;
        av.stereoRight.material.uniforms.dim.value = sdim;
      }
      // 选中/发言放大（基础缩放已应用在 group 上）
      av.baseScale = baseSeatScale * (flags.picked ? 1.075 : flags.speaking ? 1.045 : 1);
      if (flags.speaking) av.group.position.y = 0.03; else av.group.position.y = 0;
    }
    if (resetHover) hoverSeat = null;
  }

  function rebuildSeats() {
    for (const av of avatars.values()) {
      seatsLayer.remove(av.group);
      chairsLayer.remove(av.chair);
      av.group.traverse((o) => {
        if (o.geometry) o.geometry.dispose();
        if (o.material) {
          const mats = Array.isArray(o.material) ? o.material : [o.material];
          for (const m of mats) { if (m.map && m.map !== glowTexCool && m.map !== placeholderTex) m.map.dispose?.(); m.dispose?.(); }
        }
      });
      av.chair.traverse((o) => {
        if (o.geometry) o.geometry.dispose();
        if (o.material) { const mats = Array.isArray(o.material) ? o.material : [o.material]; for (const m of mats) m.dispose?.(); }
      });
      av.plateTex.dispose();
    }
    avatars.clear();
    while (seatsLayer.children.length) seatsLayer.remove(seatsLayer.children[0]);
    while (chairsLayer.children.length) chairsLayer.remove(chairsLayer.children[0]);
    const seats = currentState.seats;
    baseSeatScale = seats.length >= 12 ? 0.84 : seats.length >= 10 ? 0.92 : 1;
    seats.forEach((p, idx) => {
      ensurePortrait(p.char);
      const av = createSeatVisual(p, idx, currentState);
      av.baseScale = baseSeatScale;
      avatars.set(p.seat, av);
    });
    seatHits = [...avatars.values()].map((av) => av.hit);
    layoutKey = seats.map((s) => `${s.seat}:${s.char}`).join('|');
    applyStereoMode();
  }

  // ------------------------------ 中央舞台：月亮门 + 字幕面板 ------------------------------
  const stageGroup = new THREE.Group();
  stageGroup.position.set(TC.x, 0, TC.z);
  worldRoot.add(stageGroup);

  const stageGlow = new THREE.Sprite(new THREE.SpriteMaterial({
    map: glowTexture('130,190,255'), color: 0x8fc4ff, transparent: true, opacity: 0.5,
    depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
  }));
  stageGlow.position.set(0, 1.98, -0.12);
  stageGlow.scale.setScalar(1.8);
  stageGroup.add(stageGlow);

  const orbBack = new THREE.Mesh(
    new THREE.CircleGeometry(STAGE_BACK_R, 64),
    new THREE.MeshBasicMaterial({ color: 0x070d1c, transparent: true, opacity: 0.86, toneMapped: false }),
  );
  orbBack.position.set(0, 1.98, -0.03);
  stageGroup.add(orbBack);

  const orbCanvas = makeCanvas(ORB_SIZE, ORB_SIZE);
  const orbCtx = orbCanvas.getContext('2d');
  const orbTex = canvasTexture(orbCanvas);
  const orbMesh = new THREE.Mesh(
    new THREE.CircleGeometry(STAGE_PORTRAIT_R, 64),
    new THREE.MeshBasicMaterial({ map: orbTex, toneMapped: false }),
  );
  orbMesh.position.set(0, 1.98, 0);
  stageGroup.add(orbMesh);

  stageStereoGroup = new THREE.Group();
  stageStereoGroup.position.set(0, 1.98, 0.006);
  stageStereoLeft = new THREE.Mesh(new THREE.CircleGeometry(STAGE_STEREO_R, 64), makeStereoMaterial(-1));
  stageStereoRight = new THREE.Mesh(new THREE.CircleGeometry(STAGE_STEREO_R, 64), makeStereoMaterial(1));
  stageStereoLeft.renderOrder = 3; stageStereoRight.renderOrder = 3;
  stageStereoGroup.add(stageStereoLeft, stageStereoRight);
  stageStereoGroup.visible = false;
  stageGroup.add(stageStereoGroup);

  const orbFrame = new THREE.Mesh(
    new THREE.RingGeometry(STAGE_FRAME_INNER, STAGE_FRAME_OUTER, 72),
    new THREE.MeshBasicMaterial({ color: 0xd9b06a, transparent: true, opacity: 0.9, depthWrite: false, toneMapped: false }),
  );
  orbFrame.position.set(0, 1.98, 0.008);
  stageGroup.add(orbFrame);

  const stageArcs = [];
  for (let i = 0; i < 3; i++) {
    const arc = new THREE.Mesh(
      new THREE.TorusGeometry(0.628 + i * 0.038, 0.008, 8, 96, Math.PI * (0.55 + i * 0.14)),
      new THREE.MeshBasicMaterial({
        color: i === 0 ? 0xffd480 : 0x77b8ff, transparent: true, opacity: 0.72 - i * 0.14,
        depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
      }),
    );
    arc.position.set(0, 1.98, 0.01 + i * 0.004);
    arc.rotation.z = i * 1.9;
    stageArcs.push(arc);
    stageGroup.add(arc);
  }

  const subtitleCanvas = makeCanvas(1024, STAGE_H);
  const subtitleCtx = subtitleCanvas.getContext('2d');
  const subtitleTex = canvasTexture(subtitleCanvas);
  const subtitleMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(SUB_PLANE_W, SUB_PLANE_H),
    new THREE.MeshBasicMaterial({ map: subtitleTex, transparent: true, depthWrite: false, toneMapped: false }),
  );
  subtitleMesh.position.set(0, 3.26, -0.06);
  subtitleMesh.rotation.x = 0.15;
  subtitleMesh.renderOrder = 5;
  stageGroup.add(subtitleMesh);

  let liteCanvas = null;
  let liteReadyChar = '';
  let liteFrames = 0;

  function drawStageEmblem(ctx, mode, tone = '') {
    ctx.clearRect(0, 0, ORB_SIZE, ORB_SIZE);
    const cx = ORB_SIZE / 2, cy = ORB_SIZE / 2;
    const seerMode = mode === 'seer_result';
    const seerWolf = seerMode && tone === 'wolf';
    const privateMode = mode === 'private_info';
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, 250, 0, Math.PI * 2); ctx.clip();
    const bg = ctx.createRadialGradient(cx, cy - 40, 20, cx, cy, 260);
    if (seerMode && seerWolf) { bg.addColorStop(0, '#5a1f1c'); bg.addColorStop(0.55, '#261521'); bg.addColorStop(1, '#0c0912'); }
    else if (seerMode) { bg.addColorStop(0, '#184a38'); bg.addColorStop(0.55, '#122b2b'); bg.addColorStop(1, '#07100f'); }
    else if (privateMode) { bg.addColorStop(0, '#332a55'); bg.addColorStop(0.55, '#181a35'); bg.addColorStop(1, '#080a16'); }
    else if (mode === 'narrator') { bg.addColorStop(0, '#3a2d1c'); bg.addColorStop(0.55, '#181b2f'); bg.addColorStop(1, '#080b15'); }
    else if (mode === 'wolf_chat' || mode === 'explode') { bg.addColorStop(0, '#4a1d1c'); bg.addColorStop(0.55, '#1c1426'); bg.addColorStop(1, '#090914'); }
    else { bg.addColorStop(0, '#1d2d52'); bg.addColorStop(0.55, '#111932'); bg.addColorStop(1, '#070b16'); }
    ctx.fillStyle = bg; ctx.fillRect(0, 0, ORB_SIZE, ORB_SIZE);
    // 星轨
    ctx.strokeStyle = seerMode ? (seerWolf ? 'rgba(255,150,135,0.24)' : 'rgba(130,245,190,0.22)') : 'rgba(180,210,255,0.16)'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(cx, cy, 200, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = seerMode ? (seerWolf ? 'rgba(255,170,155,0.45)' : 'rgba(160,255,210,0.4)') : 'rgba(232,185,106,0.22)'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(cx, cy, 176, 0.2, Math.PI * 1.55); ctx.stroke();
    ctx.restore();
    const emblem = mode === 'narrator' ? '法' : (mode === 'wolf_chat' ? '狼' : (mode === 'explode' ? '爆' : (seerMode ? '验' : (privateMode ? '秘' : '月'))));
    ctx.save();
    ctx.font = `800 ${seerMode ? 190 : 176}px ${SERIF}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.shadowColor = (mode === 'wolf_chat' || mode === 'explode' || seerWolf) ? 'rgba(255,120,100,0.8)'
      : seerMode ? 'rgba(120,245,185,0.8)' : privateMode ? 'rgba(185,150,255,0.8)' : 'rgba(255,214,150,0.75)';
    ctx.shadowBlur = seerMode ? 42 : 28;
    ctx.fillStyle = mode === 'narrator' ? '#f3d8a8'
      : (mode === 'wolf_chat' || mode === 'explode' || seerWolf) ? '#ffb4a8'
        : seerMode ? '#c6ffe1' : privateMode ? '#ded0ff' : '#dbe8ff';
    ctx.fillText(emblem, cx, cy + 4);
    ctx.restore();
    drawOrbRim(mode, tone);
  }

  function drawOrbRim(mode, tone = '') {
    const ctx = orbCtx;
    const cx = ORB_SIZE / 2, cy = ORB_SIZE / 2;
    const col = mode === 'seer_result' ? (tone === 'wolf' ? '#ff6b5e' : '#58e0a1')
      : mode === 'private_info' ? '#b89aff'
        : mode === 'narrator' ? '#e8b96a' : (mode === 'wolf_chat' || mode === 'explode') ? '#e06a58' : '#7cc4ff';
    ctx.save();
    ctx.strokeStyle = col; ctx.lineWidth = 12; ctx.shadowColor = col; ctx.shadowBlur = 18;
    ctx.beginPath(); ctx.arc(cx, cy, 247, 0, Math.PI * 2); ctx.stroke();
    ctx.restore();
    // 刻度
    ctx.save(); ctx.translate(cx, cy); ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.lineWidth = 2;
    for (let i = 0; i < 36; i++) {
      ctx.save(); ctx.rotate((i / 36) * Math.PI * 2);
      ctx.beginPath(); ctx.moveTo(0, -238); ctx.lineTo(0, i % 3 === 0 ? -220 : -230); ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
  }

  function drawStageOrb() {
    const mode = stageView.mode || 'idle';
    const ctx = orbCtx;
    const cx = ORB_SIZE / 2, cy = ORB_SIZE / 2;
    syncStageStereo();
    const useStereoStage = stereoMode !== 'off' && mode === 'speech' && stageView.char && stereoPortraits.has(stageView.char);
    if (useStereoStage) {
      // 立体人像由 stageStereoGroup（左右眼分层）覆盖在圆盘中央；这里只画背景与刻度环
      ctx.clearRect(0, 0, ORB_SIZE, ORB_SIZE);
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, 250, 0, Math.PI * 2); ctx.clip();
      const bg = ctx.createRadialGradient(cx, cy - 30, 20, cx, cy, 260);
      bg.addColorStop(0, '#24345d'); bg.addColorStop(1, '#070b15');
      ctx.fillStyle = bg; ctx.fillRect(0, 0, ORB_SIZE, ORB_SIZE);
      ctx.strokeStyle = 'rgba(180,210,255,0.14)'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(cx, cy, 232, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = 'rgba(232,185,106,0.18)'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(cx, cy, 214, 0.2, Math.PI * 1.55); ctx.stroke();
      ctx.restore();
      drawOrbRim(mode, stageView.tone || '');
      orbTex.needsUpdate = true;
      return;
    }
    const useLite = mode === 'speech' && liteCanvas && stageView.char && liteReadyChar === stageView.char && liteFrames > 0;
    const disc = stageView.char ? portraitDiscs.get(stageView.char) : null;
    if ((mode === 'speech' || mode === 'wolf_chat' || mode === 'explode') && (useLite || disc)) {
      ctx.clearRect(0, 0, ORB_SIZE, ORB_SIZE);
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, 250, 0, Math.PI * 2); ctx.clip();
      const bg = ctx.createRadialGradient(cx, cy - 30, 20, cx, cy, 260);
      bg.addColorStop(0, '#24345d'); bg.addColorStop(1, '#070b15');
      ctx.fillStyle = bg; ctx.fillRect(0, 0, ORB_SIZE, ORB_SIZE);
      if (useLite) {
        try {
          const s = Math.min(ORB_SIZE / liteCanvas.width, ORB_SIZE / liteCanvas.height);
          const dw = liteCanvas.width * s, dh = liteCanvas.height * s;
          ctx.drawImage(liteCanvas, (ORB_SIZE - dw) / 2, (ORB_SIZE - dh) / 2, dw, dh);
        } catch (e) { drawStageEmblem(ctx, mode); }
      } else {
        ctx.drawImage(disc, 0, 0, ORB_SIZE, ORB_SIZE);
      }
      const vg = ctx.createRadialGradient(cx, cy, 140, cx, cy, 250);
      vg.addColorStop(0, 'rgba(4,8,20,0)'); vg.addColorStop(1, 'rgba(4,8,20,0.42)');
      ctx.fillStyle = vg; ctx.fillRect(0, 0, ORB_SIZE, ORB_SIZE);
      ctx.restore();
      drawOrbRim(mode, stageView.tone || '');
    } else {
      drawStageEmblem(ctx, mode === 'idle' ? 'idle' : mode, stageView.tone || '');
    }
    orbTex.needsUpdate = true;
  }

  let subtitleCompact = false;
  let subtitleButtons = [];
  let hoverSubtitleButton = null;
  let lastDialogAction = null;
  let stageHistory = [];
  let stageHistoryBrowse = false;
  let stageHistoryIndex = -1;
  let stageHistoryUnseen = 0;
  let lastStageContentSig = '';
  const STAGE_HISTORY_MAX = 160;
  const stageContentSig = (v) => [v.mode || '', v.tone || '', v.seat ?? '', v.char || '', v.name || '', v.tag || '', v.seatLabel || '', v.text || ''].join('|');
  function dialogView() {
    if (stageHistoryBrowse && stageHistoryIndex >= 0 && stageHistory[stageHistoryIndex]) return stageHistory[stageHistoryIndex];
    return stageView;
  }
  function layoutSubtitleButtons() {
    const arr = [];
    if (stageHistory.length > 1 || stageHistoryBrowse) {
      const latest = stageHistory.length - 1;
      const shown = stageHistoryBrowse && stageHistoryIndex >= 0 ? stageHistoryIndex : latest;
      const y = STAGE_H - 62, h = 42, gap = 8;
      let x = STAGE_W - 34;
      const add = (id, label, w, disabled) => { x -= w; arr.push({ id, label, x, y, w, h, disabled: !!disabled }); x -= gap; };
      if (stageHistoryBrowse) add('dialog-latest', '回到最新', 132, false);
      add('dialog-next', '↓ 更新', 106, shown >= latest);
      add('dialog-prev', '↑ 更早', 106, shown <= 0);
      arr.reverse();
    }
    subtitleButtons = arr;
  }
  function subtitleButtonAt(uv) {
    if (!uv) return null;
    const px = uv.x * STAGE_W, py = (1 - uv.y) * STAGE_H;
    return subtitleButtons.find((b) => px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) || null;
  }
  function subtitleAction(id, source = 'scene') {
    const n = stageHistory.length;
    if (!n) return false;
    const cur = stageHistoryBrowse && stageHistoryIndex >= 0 ? stageHistoryIndex : n - 1;
    let changed = false;
    if (id === 'dialog-prev') {
      if (cur > 0) { stageHistoryIndex = cur - 1; stageHistoryBrowse = true; changed = true; }
    } else if (id === 'dialog-next') {
      if (cur < n - 1) {
        stageHistoryIndex = cur + 1;
        if (stageHistoryIndex >= n - 1) { stageHistoryBrowse = false; stageHistoryIndex = n - 1; stageHistoryUnseen = 0; }
        changed = true;
      }
    } else if (id === 'dialog-latest') {
      if (stageHistoryBrowse || stageHistoryIndex !== n - 1) { stageHistoryBrowse = false; stageHistoryIndex = n - 1; stageHistoryUnseen = 0; changed = true; }
    }
    if (changed) {
      lastDialogAction = { id, source, t: performance.now(), index: stageHistoryBrowse ? stageHistoryIndex : n - 1 };
      drawSubtitle();
    }
    return changed;
  }
  function clearStageHistory() {
    stageHistory = [];
    stageHistoryBrowse = false;
    stageHistoryIndex = -1;
    stageHistoryUnseen = 0;
    lastStageContentSig = '';
    hoverSubtitleButton = null;
    drawSubtitle();
  }
  function drawSubtitle() {
    const ctx = subtitleCtx, W = STAGE_W, H = STAGE_H;
    ctx.clearRect(0, 0, W, H);
    layoutSubtitleButtons();
    const compact = subtitleCompact;
    const browsing = stageHistoryBrowse && stageHistoryIndex >= 0 && !!stageHistory[stageHistoryIndex];
    const view = dialogView();
    const mode = view.mode || 'idle';
    const tone = view.tone || '';
    const seerResult = mode === 'seer_result';
    const seerWolf = seerResult && tone === 'wolf';
    const accent = seerResult ? (seerWolf ? '#ff6b5e' : '#58e0a1')
      : (mode === 'private_info' ? '#b89aff'
        : (mode === 'narrator' ? '#e8b96a'
          : (mode === 'wolf_chat' ? '#e06a58' : (mode === 'explode' ? '#ff7c6b' : (mode === 'speech' ? '#77b8ff' : 'rgba(160,174,202,0.55)')))));
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, 'rgba(11,16,30,0.95)'); g.addColorStop(1, 'rgba(5,8,16,0.94)');
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.55)'; ctx.shadowBlur = 22; ctx.shadowOffsetY = 6;
    roundRect(ctx, 8, 10, W - 16, H - 20, 36); ctx.fillStyle = g; ctx.fill();
    ctx.restore();
    roundRect(ctx, 8, 10, W - 16, H - 20, 36);
    ctx.lineWidth = 3; ctx.strokeStyle = accent; ctx.globalAlpha = 0.9; ctx.stroke(); ctx.globalAlpha = 1;
    // 顶部条
    const top = compact ? { font: 25, pillY: 24, pillH: 42, textY: 45, ruleY: 76 } : { font: 23, pillY: 24, pillH: 42, textY: 45, ruleY: 76 };
    const phaseTxt = seerResult
      ? [view.round ? `第 ${view.round} 轮` : '', '预言家查验 · 仅你可见'].filter(Boolean).join(' · ')
      : mode === 'private_info'
        ? [view.round ? `第 ${view.round} 轮` : '', '私密信息 · 仅你可见'].filter(Boolean).join(' · ')
        : ([view.round ? `第 ${view.round} 轮` : '', view.phase || ''].filter(Boolean).join(' · ') || 'AI 狼人杀 · WebXR 沉浸版');
    ctx.font = `700 ${top.font}px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    const pw = ctx.measureText(phaseTxt).width + 30;
    roundRect(ctx, 34, top.pillY, Math.min(pw, 560), top.pillH, top.pillH / 2); ctx.fillStyle = 'rgba(255,255,255,0.07)'; ctx.fill();
    ctx.fillStyle = '#f1d6a4'; ctx.fillText(phaseTxt, 49, top.textY);
    // 右侧发言者标签
    const who = [view.tag, [view.seatLabel, view.name].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
    if (who) {
      ctx.textAlign = 'right'; ctx.font = `700 ${compact ? top.font + 1 : 24}px ${FONT}`;
      ctx.fillStyle = browsing ? '#ffd88f' : accent;
      let wt = who;
      while (wt.length > 1 && ctx.measureText(wt).width > (compact ? 390 : 470)) wt = wt.slice(0, -1);
      ctx.fillText(wt, W - 38, top.textY);
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.10)'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(34, top.ruleY); ctx.lineTo(W - 34, top.ruleY); ctx.stroke();
    // 正文：优先完整展示（最多 200 字发言在 3–7 行内自适应字号，不截断）
    const text = view.text || '等待下一步…';
    const hasNav = stageHistory.length > 1 || browsing;
    const startY = 94;
    const bottomReserve = hasNav ? 76 : (view.hint ? 50 : 28);
    const maxBodyH = H - startY - bottomReserve;
    const sizes = seerResult
      ? (compact ? [44, 40, 34, 28, 24] : [54, 48, 44, 40, 36, 32, 28, 24])
      : (compact ? [40, 36, 32, 28, 24] : [40, 36, 32, 30, 28, 26, 24]);
    let fs = sizes[0], lineH = 48, lines = [];
    for (const size of sizes) {
      ctx.font = `${seerResult ? 800 : 600} ${size}px ${mode === 'narrator' ? SERIF : FONT}`;
      lines = wrapAllLines(ctx, text, W - 88);
      fs = size; lineH = Math.round(size * (compact ? 1.24 : (seerResult ? 1.26 : 1.3)));
      if (lines.length * lineH <= maxBodyH || size === sizes[sizes.length - 1]) break;
    }
    ctx.font = `${seerResult ? 800 : 600} ${fs}px ${mode === 'narrator' ? SERIF : FONT}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillStyle = seerResult ? (seerWolf ? '#ffd7d2' : '#d6ffe9')
      : mode === 'private_info' ? '#e6dcff'
        : mode === 'narrator' ? '#f6e6c6' : (mode === 'wolf_chat' || mode === 'explode' ? '#ffd0c8' : '#f2f5fb');
    const maxLines = Math.max(1, Math.floor(maxBodyH / lineH));
    const bodyLines = lines.length > maxLines ? lines.slice(0, maxLines) : lines;
    if (lines.length > maxLines && bodyLines.length) {
      let last = bodyLines[bodyLines.length - 1];
      while (last.length > 1 && ctx.measureText(last + '…').width > W - 88) last = last.slice(0, -1);
      bodyLines[bodyLines.length - 1] = last + '…';
    }
    const blockH = bodyLines.length * lineH;
    const bodyTop = startY + (seerResult ? Math.max(0, (maxBodyH - blockH) * 0.35) : 0);
    bodyLines.forEach((line, i) => ctx.fillText(line, 44, bodyTop + i * lineH + lineH * 0.5));
    if (hasNav) {
      const latest = stageHistory.length - 1;
      const shown = browsing ? stageHistoryIndex : latest;
      ctx.font = `600 20px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      let status = browsing ? `历史发言 ${shown + 1} / ${stageHistory.length}` : `最新发言 ${shown + 1} / ${stageHistory.length}`;
      if (browsing && stageHistoryUnseen > 0) status += ` · +${stageHistoryUnseen} 条新发言`;
      ctx.fillStyle = browsing ? '#ffd88f' : 'rgba(188,203,228,0.78)';
      ctx.fillText(fitText(ctx, status, 430), 40, H - 40);
      for (const b of subtitleButtons) {
        const hov = hoverSubtitleButton === b.id;
        roundRect(ctx, b.x, b.y, b.w, b.h, b.h / 2);
        ctx.fillStyle = b.disabled ? 'rgba(255,255,255,0.04)' : (hov ? 'rgba(232,185,106,0.32)' : 'rgba(255,255,255,0.09)');
        ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = b.disabled ? 'rgba(255,255,255,0.12)' : (hov ? '#ffe1ad' : 'rgba(232,185,106,0.55)'); ctx.stroke();
        ctx.font = `700 21px ${FONT}`; ctx.textAlign = 'center'; ctx.fillStyle = b.disabled ? 'rgba(160,174,202,0.4)' : '#f6e3bf';
        ctx.fillText(b.label, b.x + b.w / 2, b.y + b.h / 2 + 1);
      }
    } else if (view.hint) {
      ctx.font = `600 ${compact ? 25 : 21}px ${FONT}`; ctx.fillStyle = 'rgba(255,214,150,0.9)';
      let ht = `▸ ${view.hint}`;
      while (ht.length > 2 && ctx.measureText(ht).width > W - 80) ht = ht.slice(0, -2) + '…';
      ctx.fillText(ht, 44, compact ? H - 28 : H - 38);
    }
    subtitleTex.needsUpdate = true;
  }

  function setStage(patch = {}) {
    const keys = ['mode', 'tone', 'char', 'text', 'tag', 'name', 'seatLabel', 'round', 'phase', 'hint', 'seat', 'activeSeat'];
    const sig = () => keys.map((k) => stageView[k] ?? '').join('|');
    const before = sig();
    stageView = { ...stageView, ...patch };
    if (before === sig()) return;
    if (stageView.char) ensurePortrait(stageView.char);
    if (stageView.mode === 'speech' && stageView.char && stageView.char !== liteReadyChar) liteFrames = 0;
    // 记录「对话内容」历史（忽略 hint / activeSeat 等临时态），供 3D 对话框向上翻看以前发言
    const contentSig = stageContentSig(stageView);
    if (contentSig !== lastStageContentSig) {
      lastStageContentSig = contentSig;
      if (stageView.text && (stageView.mode || 'idle') !== 'idle') {
        stageHistory.push({
          mode: stageView.mode, tone: stageView.tone || '', seat: stageView.seat ?? null, activeSeat: stageView.activeSeat ?? null, char: stageView.char || null,
          name: stageView.name || '', seatLabel: stageView.seatLabel || '', tag: stageView.tag || '', text: stageView.text || '',
          round: stageView.round || 0, phase: stageView.phase || '', hint: '',
        });
        if (stageHistory.length > STAGE_HISTORY_MAX) stageHistory.shift();
        if (stageHistoryBrowse) stageHistoryUnseen = Math.min(99, stageHistoryUnseen + 1);
        else { stageHistoryIndex = stageHistory.length - 1; stageHistoryUnseen = 0; }
      }
    }
    drawStageOrb();
    drawSubtitle();
    if (currentState) updateAvatarVisuals();
  }

  // ------------------------------ HUD 根节点 + 全息操作台 ------------------------------
  // 桌面预览时 hudRoot 跟随相机（保持原预览体验）；进入 XR 后 hudRoot 只做与牌桌相同的世界偏移，
  // 不跟随头显旋转/移动，也不随 Grip 桌心旋转 → 操作台/结算板固定在场景坐标，不再贴着眼睛走。
  const hudRoot = new THREE.Group();
  hudRoot.name = 'hudRoot';
  scene.add(hudRoot);
  function updateHudRootTransform() {
    if (xrPresenting) {
      hudRoot.position.set(0, xrOffsetY, xrOffsetZ);
      hudRoot.quaternion.identity();
    } else {
      camera.updateWorldMatrix(true, false);
      hudRoot.position.copy(camera.position);
      hudRoot.quaternion.copy(camera.quaternion);
    }
    hudRoot.scale.setScalar(1);
    hudRoot.updateMatrixWorld(true);
  }

  const consoleCanvas = makeCanvas(CONSOLE_W, CONSOLE_H);
  const consoleCtx = consoleCanvas.getContext('2d');
  const consoleTex = canvasTexture(consoleCanvas);
  let consoleModel = { title: '沉浸式牌桌', subtitle: '用目光或手柄射线指向座位选择目标。', status: '', buttons: [], privateChecks: [] };
  let consoleButtons = [];
  const consoleGroup = new THREE.Group();
  consoleGroup.rotation.order = 'YXZ';
  // XR 固定锚点：悬浮在牌桌右前方（牌桌局部坐标），竖直面平行默认视向
  const CONSOLE_XR_FIXED = fixedPanelPose({ x: 0.42, y: 1.85, z: -0.75 }, 1.10);
  // 桌面预览用相机局部坐标：缩小并抬到视野内，避免被默认俯视环绕相机落到屏幕外
  const CONSOLE_HOME = { x: 0, y: -0.54, z: -1.06, rotX: -0.46, rotY: 0, scale: 1 };
  const CONSOLE_DESKTOP_PREVIEW = { x: 0, y: -0.10, z: -1.0, rotX: -0.46, rotY: 0, scale: 0.58 };
  function applyConsolePose(pose) {
    consoleGroup.position.set(pose.x, pose.y, pose.z);
    consoleGroup.rotation.set(pose.rotX || 0, pose.rotY || 0, 0);
    consoleGroup.scale.setScalar(pose.scale);
  }
  applyConsolePose(CONSOLE_HOME);
  const consoleMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(1.10, 0.55),
    new THREE.MeshBasicMaterial({ map: consoleTex, transparent: true, depthWrite: false, toneMapped: false }),
  );
  consoleMesh.renderOrder = 20;
  consoleGroup.add(consoleMesh);
  consoleGroup.visible = false;
  hudRoot.add(consoleGroup);
  if (consolePreview) { consoleGroup.visible = true; applyConsolePose(CONSOLE_DESKTOP_PREVIEW); }

  function drawConsole() {
    const ctx = consoleCtx, W = CONSOLE_W, H = CONSOLE_H;
    ctx.clearRect(0, 0, W, H);
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, 'rgba(16,23,42,0.95)'); g.addColorStop(1, 'rgba(7,11,22,0.95)');
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.6)'; ctx.shadowBlur = 24; ctx.shadowOffsetY = 6;
    roundRect(ctx, 6, 6, W - 12, H - 12, 38); ctx.fillStyle = g; ctx.fill();
    ctx.restore();
    roundRect(ctx, 6, 6, W - 12, H - 12, 38);
    ctx.lineWidth = 3.5; ctx.strokeStyle = 'rgba(232,185,106,0.72)'; ctx.stroke();
    // 标题
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.font = `700 36px ${SERIF}`; ctx.fillStyle = '#f6dca9';
    let title = String(consoleModel.title || '沉浸式牌桌');
    while (title.length > 2 && ctx.measureText(title).width > W - 80) title = title.slice(0, -2) + '…';
    ctx.fillText(title, 38, 62);
    // 副标题 / 说明
    ctx.font = `500 24px ${FONT}`; ctx.fillStyle = '#b8c3d9';
    const subLines = wrapLines(ctx, consoleModel.subtitle || '', W - 76, 2);
    subLines.forEach((line, i) => ctx.fillText(line, 38, 110 + i * 34));
    // 当前选择 / 状态条
    const status = String(consoleModel.status || '');
    if (status) {
      roundRect(ctx, 34, 190, W - 68, 58, 20); ctx.fillStyle = 'rgba(232,185,106,0.12)'; ctx.fill();
      ctx.strokeStyle = 'rgba(232,185,106,0.34)'; ctx.lineWidth = 2; ctx.stroke();
      ctx.font = `700 27px ${FONT}`; ctx.fillStyle = '#ffe2b0';
      let st = status;
      while (st.length > 2 && ctx.measureText(st).width > W - 112) st = st.slice(0, -2) + '…';
      ctx.fillText(st, 54, 220);
    }
    // 预言家查验档案（持久显示在控制台，随时可见；不依赖聊天记录翻页）
    const privateChecks = consoleModel.privateChecks || [];
    if (privateChecks.length) {
      roundRect(ctx, 34, 256, W - 68, 114, 20);
      ctx.fillStyle = 'rgba(255,214,140,0.075)'; ctx.fill();
      ctx.lineWidth = 2; ctx.strokeStyle = 'rgba(255,214,140,0.38)'; ctx.stroke();
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.font = `800 22px ${FONT}`; ctx.fillStyle = '#ffdd9e';
      ctx.fillText(`🔮 查验档案 (${privateChecks.length})`, 52, 282);
      // 胶囊：第 1 行从标题右侧开始，第 2 行占满整行；最多显示最新 6 条（超出以 +N 表示更早记录）
      const shown = privateChecks.slice(-6);
      const older = privateChecks.length - shown.length;
      let x = 244, row = 0, chipH = 36;
      const maxX = W - 46;
      ctx.font = `700 21px ${FONT}`;
      for (const c of shown) {
        const label = `第${c.round}晚 ${c.target}号 ${c.name} → ${c.wolf ? '狼人' : '好人'}`;
        const tw = ctx.measureText(label).width;
        const cw = tw + 34;
        if (x + cw > maxX + 1) { row += 1; x = 52; if (row > 1) break; }
        const cy = row === 0 ? 282 : 326;
        const isFresh = !!c.fresh;
        roundRect(ctx, x, cy - chipH / 2, cw, chipH, chipH / 2);
        ctx.fillStyle = c.wolf ? (isFresh ? 'rgba(255,104,88,0.34)' : 'rgba(224,80,66,0.20)') : (isFresh ? 'rgba(80,226,160,0.30)' : 'rgba(70,200,135,0.16)');
        ctx.fill();
        ctx.lineWidth = isFresh ? 3 : 1.8;
        ctx.strokeStyle = c.wolf ? (isFresh ? '#ffb2a6' : 'rgba(255,139,124,0.72)') : (isFresh ? '#b6ffda' : 'rgba(125,226,176,0.65)');
        ctx.stroke();
        ctx.fillStyle = c.wolf ? '#ffd7d2' : '#d6ffe9';
        ctx.fillText(label, x + 17, cy + 1);
        x += cw + 10;
      }
      if (older > 0) {
        ctx.font = `600 17px ${FONT}`; ctx.fillStyle = 'rgba(190,205,230,0.7)'; ctx.textAlign = 'right';
        ctx.fillText(`更早 ${older} 条已保留`, W - 48, 300);
      }
    }
    // 按钮布局
    consoleButtons = buildConsoleLayout(consoleModel);
    for (const b of consoleButtons) {
      const hov = hoverButton && hoverButton === b.id && !b.disabled;
      const kind = b.kind || 'secondary';
      let fill1 = 'rgba(28,37,62,0.95)', fill2 = 'rgba(18,25,44,0.95)', stroke = 'rgba(232,185,106,0.55)', fg = '#f4deb4';
      if (kind === 'primary') { fill1 = '#f6d492'; fill2 = '#d8a04a'; stroke = '#ffe9bf'; fg = '#201505'; }
      else if (kind === 'danger') { fill1 = '#9a3a2f'; fill2 = '#6b241d'; stroke = '#ff9c88'; fg = '#ffe5de'; }
      else if (kind === 'ghost') { fill1 = 'rgba(52,62,88,0.9)'; fill2 = 'rgba(30,38,60,0.9)'; stroke = 'rgba(180,198,232,0.5)'; fg = '#e1e8f6'; }
      ctx.save();
      ctx.globalAlpha = b.disabled ? 0.38 : 1;
      if (hov) { ctx.shadowColor = kind === 'primary' ? 'rgba(255,220,150,0.9)' : 'rgba(120,200,255,0.8)'; ctx.shadowBlur = 22; }
      const bgGrad = ctx.createLinearGradient(0, b.y, 0, b.y + b.h);
      bgGrad.addColorStop(0, fill1); bgGrad.addColorStop(1, fill2);
      roundRect(ctx, b.x, b.y, b.w, b.h, 28); ctx.fillStyle = bgGrad; ctx.fill();
      ctx.restore();
      roundRect(ctx, b.x, b.y, b.w, b.h, 28);
      ctx.lineWidth = hov ? 4.5 : 2.5; ctx.strokeStyle = hov ? '#ffffff' : stroke;
      ctx.globalAlpha = b.disabled ? 0.38 : 0.95; ctx.stroke(); ctx.globalAlpha = 1;
      ctx.font = `800 27px ${FONT}`; ctx.fillStyle = fg; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      let label = String(b.label || '');
      while (label.length > 2 && ctx.measureText(label).width > b.w - 28) label = label.slice(0, -2) + '…';
      ctx.fillText(label, b.x + b.w / 2, b.y + b.h / 2 + 1);
    }
    if (!consoleButtons.length) {
      ctx.font = `500 22px ${FONT}`; ctx.fillStyle = 'rgba(170,184,210,0.85)'; ctx.textAlign = 'center';
      ctx.fillText('扳机：指向 3D 座位 / 控制台操作 · 按住 Grip 左右拖动：绕桌心转动视角', W / 2, 444);
    }
    consoleTex.needsUpdate = true;
  }
  drawConsole();

  function setConsole(model = {}) {
    const next = {
      title: model.title || '沉浸式牌桌',
      subtitle: model.subtitle || '',
      status: model.status || '',
      buttons: (model.buttons || []).map((b) => ({ id: String(b.id), label: String(b.label || ''), kind: b.kind || 'secondary', disabled: !!b.disabled })),
      privateChecks: (model.privateChecks || []).slice(-12).map((c) => ({
        round: Number(c.round) || 0, target: Number(c.target) || 0, name: String(c.name || ''), wolf: !!c.wolf, fresh: !!c.fresh,
      })),
    };
    const nextSig = JSON.stringify(next);
    const changed = nextSig !== JSON.stringify(consoleModel);
    consoleModel = next;
    if (changed) {
      if (hoverButton && !consoleModel.buttons.some((b) => b.id === hoverButton && !b.disabled) && !endRegions.some((r) => r.id === hoverButton && !r.disabled)) hoverButton = null;
      drawConsole();
    }
  }

  // ------------------------------ 3D 结算 / 复盘 / 赛后评选面板（XR 固定场景坐标） ------------------------------
  const END_W = 1600, END_H = 960;
  const END_PLANE_W = 1.6, END_PLANE_H = 0.96;
  const endCanvas = makeCanvas(END_W, END_H);
  const endCtx = endCanvas.getContext('2d');
  const endTex = canvasTexture(endCanvas);
  let endModel = null;
  let endModelSig = '';
  let endDrawn = false;
  let endRegions = [];
  let endReviewPages = [];
  let endReviewPage = 0;
  const endGroup = new THREE.Group();
  endGroup.rotation.order = 'YXZ';
  // XR 固定锚点：牌桌正前方上方（结算/投票时居中显示，不跟随头显）
  const END_XR_FIXED = fixedPanelPose({ x: 0, y: 2.52, z: -1.48 }, 1.30);
  const END_HOME = { x: 0, y: 0.15, z: -1.55, rotX: -0.10, rotY: 0, scale: 0.82 };
  const END_DESKTOP_PREVIEW = { x: 0, y: 0.32, z: -1.55, rotX: 0, rotY: 0, scale: 0.85 };
  const CONSOLE_END_PREVIEW = { x: 0, y: -0.24, z: -0.95, rotX: -0.46, rotY: 0, scale: 0.48 };
  function applyEndPose(pose) {
    endGroup.position.set(pose.x, pose.y, pose.z);
    endGroup.rotation.set(pose.rotX || 0, pose.rotY || 0, 0);
    endGroup.scale.setScalar(pose.scale);
  }
  applyEndPose(END_XR_FIXED);
  const endMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(END_PLANE_W, END_PLANE_H),
    new THREE.MeshBasicMaterial({ map: endTex, transparent: true, depthWrite: false, toneMapped: false }),
  );
  endMesh.renderOrder = 18;
  endGroup.add(endMesh);
  endGroup.visible = false;
  hudRoot.add(endGroup);

  function drawEndPanel(ctx, x, y, w, h, opts = {}) {
    const fill = opts.fill || 'rgba(12,19,35,0.72)';
    const stroke = opts.stroke || 'rgba(232,185,106,0.24)';
    roundRect(ctx, x, y, w, h, opts.r ?? 24);
    ctx.fillStyle = fill; ctx.fill();
    ctx.lineWidth = opts.lw ?? 2; ctx.strokeStyle = stroke; ctx.stroke();
  }

  function endVipProgress(ctx, vip, x, y, w) {
    const voted = Math.max(0, Number(vip && vip.voted) || 0);
    const total = Number(vip && vip.total) || ((currentState && currentState.seats) ? currentState.seats.length : 0);
    ctx.save();
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.font = `700 21px ${FONT}`; ctx.fillStyle = '#ffe2b0';
    ctx.fillText(`实时进度：已有 ${voted} 个玩家投票${total ? ` / 共 ${total} 人` : ''}`, x + 24, y);
    const by = y + 32, bw = w - 48, bh = 12;
    roundRect(ctx, x + 24, by, bw, bh, 6); ctx.fillStyle = 'rgba(38,50,78,0.95)'; ctx.fill();
    ctx.lineWidth = 1.5; ctx.strokeStyle = 'rgba(180,198,232,0.25)'; ctx.stroke();
    if (total > 0) {
      const pct = Math.min(1, voted / total);
      if (pct > 0.01) {
        roundRect(ctx, x + 24, by, Math.max(12, bw * pct), bh, 6);
        const g = ctx.createLinearGradient(x + 24, 0, x + 24 + bw, 0);
        g.addColorStop(0, '#d8a04a'); g.addColorStop(1, '#ffe6b0');
        ctx.fillStyle = g; ctx.fill();
      }
    }
    ctx.restore();
  }

  function drawEndVipDone(ctx, m, x, y, w, h) {
    const vip = m.vip;
    const sgText = vip.scapegoat_text || '';
    const hasSg = !!(sgText || (vip.scapegoat_winners || []).length);
    const section = (title, text, tally, winners, accent, top, height, scapegoat) => {
      drawEndPanel(ctx, x + 16, top, w - 32, height, {
        fill: scapegoat ? 'rgba(54,31,30,0.58)' : 'rgba(22,36,58,0.72)',
        stroke: scapegoat ? 'rgba(255,160,130,0.28)' : 'rgba(232,185,106,0.28)',
        r: 20,
      });
      ctx.save();
      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.font = `800 23px ${FONT}`; ctx.fillStyle = accent;
      ctx.fillText(title, x + 34, top + 16);
      ctx.font = `700 21px ${FONT}`; ctx.fillStyle = '#f6e6c8';
      const tl = wrapLines(ctx, text || (scapegoat ? '本局未产生背锅侠' : ''), w - 68, 2);
      tl.forEach((ln, i) => ctx.fillText(ln, x + 34, top + 52 + i * 27));
      const totalVotes = Math.max(1, (vip.votes || []).length);
      const winSet = new Set(winners || []);
      const rows = [...(tally || [])].sort((a, b) => (b.votes || 0) - (a.votes || 0)).slice(0, 4);
      let ry = top + (tl.length ? 56 + tl.length * 27 : 58);
      for (const t of rows) {
        if (ry + 34 > top + height - 12) break;
        const win = winSet.has(t.seat);
        ctx.font = `700 19px ${FONT}`; ctx.fillStyle = win ? accent : '#c8d4e8';
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
        const nm = fitText(ctx, `${win ? (scapegoat ? '🍳 ' : '🏆 ') : ''}${t.seat}号 ${t.name || ''}`, 150);
        ctx.fillText(nm, x + 34, ry + 14);
        const tx = x + 194, tw = w - 194 - 68 - 50; // track
        roundRect(ctx, tx, ry + 7, tw, 13, 6); ctx.fillStyle = 'rgba(42,54,82,0.95)'; ctx.fill();
        const pct = Math.max(0.06, Math.min(1, (t.votes || 0) / totalVotes));
        roundRect(ctx, tx, ry + 7, Math.max(8, tw * pct), 13, 6);
        ctx.fillStyle = win ? accent : 'rgba(150,174,212,0.65)'; ctx.fill();
        ctx.textAlign = 'right'; ctx.font = `700 19px ${FONT}`; ctx.fillStyle = win ? accent : '#b9c8de';
        ctx.fillText(`${t.votes ?? 0} 票`, x + w - 34, ry + 14);
        ry += 35;
      }
      ctx.restore();
    };
    section('🏆 本局 VIP 评选结果', vip.text || '', vip.tally || [], vip.winners || [], '#ffe0a0', y + 68, 315, false);
    if (hasSg) section('🍳 本局背锅侠评选结果', sgText, vip.scapegoat_tally || [], vip.scapegoat_winners || [], '#ffb58c', y + 398, 315, true);
    else {
      drawEndPanel(ctx, x + 16, y + 398, w - 32, 120, { fill: 'rgba(40,30,38,0.5)', stroke: 'rgba(200,170,160,0.2)', r: 20 });
      ctx.save(); ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.font = `800 22px ${FONT}`; ctx.fillStyle = '#e6b8a4'; ctx.fillText('🍳 本局背锅侠', x + 34, y + 416);
      ctx.font = `500 21px ${FONT}`; ctx.fillStyle = '#b9c1d4'; ctx.fillText('本局未产生背锅侠。', x + 34, y + 456);
      ctx.restore();
    }
    ctx.save();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = `500 19px ${FONT}`; ctx.fillStyle = '#93a3bd';
    ctx.fillText('可用控制台「本局复盘」查看完整过程，或直接「再来一局」', x + w / 2, y + 686);
    ctx.restore();
  }

  function drawEndVipWaiting(ctx, m, vip, x, y, w, h) {
    drawEndPanel(ctx, x + 16, y + 72, w - 32, 186, { fill: 'rgba(26,36,58,0.82)', stroke: 'rgba(232,185,106,0.26)', r: 20 });
    ctx.save();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const cy = y + 112;
    ctx.lineWidth = 5; ctx.strokeStyle = 'rgba(232,185,106,0.28)';
    ctx.beginPath(); ctx.arc(x + w / 2, cy, 18, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = '#f6d492'; ctx.beginPath(); ctx.arc(x + w / 2, cy, 18, -0.6, 1.8); ctx.stroke();
    const msg = (m.vipBusy && !vip.human_voted)
      ? '正在提交你的两票……'
      : '你已投出两票，正在等待其他玩家投票……';
    ctx.font = `700 22px ${FONT}`; ctx.fillStyle = '#f5e2bb';
    ctx.fillText(msg, x + w / 2, y + 164);
    ctx.font = `500 19px ${FONT}`; ctx.fillStyle = '#a9b8d1';
    ctx.fillText('AI 玩家正在后台同步投票，结果揭晓后自动显示', x + w / 2, y + 204);
    ctx.restore();
    endVipProgress(ctx, vip, x, y + 286, w);
    ctx.save();
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.font = `500 20px ${FONT}`; ctx.fillStyle = '#93a3bd';
    wrapLines(ctx, '等待期间可以先点控制台「本局复盘」翻看夜晚与白天的完整记录，随时切回本页。', w - 64, 3)
      .forEach((ln, i) => ctx.fillText(ln, x + 32, y + 366 + i * 30));
    ctx.restore();
  }

  function drawEndVipPanel(ctx, m) {
    const x = 1052, y = 188, w = 512, h = 730;
    const vip = m.vip || null;
    ctx.save();
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.font = `800 27px ${FONT}`; ctx.fillStyle = '#ffe2b0';
    ctx.fillText('🏆 本局 VIP / 🍳 背锅侠', x + 24, y + 20);
    if (!vip) {
      ctx.font = `500 22px ${FONT}`; ctx.fillStyle = '#b7c4da';
      ctx.fillText('本局未开启赛后评选。', x + 24, y + 86);
      ctx.restore(); return;
    }
    if (vip.status === 'done') { drawEndVipDone(ctx, m, x, y, w, h); ctx.restore(); return; }
    if (m.humanVoted || m.vipBusy) { drawEndVipWaiting(ctx, m, vip, x, y, w, h); ctx.restore(); return; }

    const cands = vip.candidates || [];
    const step = m.vipStep || 'vip';
    const seatNameOf = (s) => {
      const p = (m.seats || []).find((q) => q.seat === s);
      return p ? p.name : '';
    };
    // 顶部两票摘要（可点击切换选票）
    const chipW = Math.floor((w - 48 - 10) / 2);
    const chip = (kind, px, py) => {
      const isVip = kind === 'vip';
      const active = step === kind;
      const val = isVip ? m.vipPick : m.scapegoatPick;
      const id = isVip ? 'end-pick-vip' : 'end-pick-sg';
      const hov = hoverButton === id;
      const accent = isVip ? '#8fe3c0' : '#ffb58c';
      roundRect(ctx, px, py, chipW, 64, 16);
      ctx.fillStyle = active ? (isVip ? 'rgba(44,96,82,0.72)' : 'rgba(92,50,38,0.7)') : 'rgba(20,29,50,0.82)'; ctx.fill();
      ctx.lineWidth = active || hov ? 3 : 1.6;
      ctx.strokeStyle = hov ? '#ffffff' : active ? accent : 'rgba(170,190,225,0.25)'; ctx.stroke();
      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.font = `700 17px ${FONT}`; ctx.fillStyle = accent;
      ctx.fillText(isVip ? '🏆 本局 VIP' : '🍳 本局背锅侠', px + 14, py + 9);
      ctx.font = `700 21px ${FONT}`; ctx.fillStyle = val != null ? '#f8ecd7' : '#8f9cb6';
      const txt = val != null ? `${val}号 ${seatNameOf(val)}` : '未选择';
      ctx.fillText(fitText(ctx, txt, chipW - 26), px + 14, py + 33);
      endRegions.push({ id, label: isVip ? '选 VIP' : '选锅侠', x: px, y: py, w: chipW, h: 64, disabled: false });
    };
    chip('vip', x + 24, y + 64);
    chip('scapegoat', x + 24 + chipW + 10, y + 64);

    const tip = step === 'vip' ? '选择本局 VIP：你认为这局谁玩得最好？（点击下方候选人）'
      : step === 'scapegoat' ? '选择本局背锅侠：谁玩得最差？（不能与 VIP 同一人）'
        : '两票已选好。提交后 AI 玩家会同步投票，结果自动揭晓。';
    ctx.font = `500 21px ${FONT}`; ctx.fillStyle = '#bccae0';
    wrapLines(ctx, tip, w - 48, 2).forEach((ln, i) => ctx.fillText(ln, x + 24, y + 142 + i * 28));

    if (step === 'ready') {
      const pickupChip = m.vipPick != null && m.scapegoatPick != null && m.vipPick !== m.scapegoatPick;
      const subId = 'end-submit-vip';
      const hov = hoverButton === subId;
      const bx = x + 20, by = y + 232, bw = w - 40, bh = 78;
      roundRect(ctx, bx, by, bw, bh, 22);
      const g = ctx.createLinearGradient(0, by, 0, by + bh);
      g.addColorStop(0, pickupChip ? '#f8d898' : '#566178'); g.addColorStop(1, pickupChip ? '#d8a04a' : '#3b4458');
      ctx.fillStyle = pickupChip ? g : '#3b4458'; ctx.fill();
      ctx.lineWidth = hov ? 4.5 : 2.5; ctx.strokeStyle = hov ? '#ffffff' : '#ffe9bf'; ctx.stroke();
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = `800 29px ${FONT}`; ctx.fillStyle = pickupChip ? '#201505' : '#9aa5b8';
      ctx.fillText('✓ 确认提交两票', bx + bw / 2, by + bh / 2 + 1);
      endRegions.push({ id: subId, label: '提交两票', x: bx, y: by, w: bw, h: bh, disabled: !pickupChip });
      // 改选按钮
      const aw = Math.floor((w - 40 - 12) / 2), ay = y + 330, ah = 58;
      [['vip', '改选 VIP'], ['scapegoat', '改选锅侠']].forEach(([kind, label], i) => {
        const ax = x + 20 + i * (aw + 12);
        const id = kind === 'vip' ? 'end-pick-vip' : 'end-pick-sg';
        const active = step === kind;
        const h2 = hoverButton === id;
        roundRect(ctx, ax, ay, aw, ah, 16);
        ctx.fillStyle = 'rgba(28,38,62,0.92)'; ctx.fill();
        ctx.lineWidth = h2 ? 3.5 : 2; ctx.strokeStyle = h2 ? '#ffffff' : 'rgba(232,185,106,0.5)'; ctx.stroke();
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.font = `700 22px ${FONT}`; ctx.fillStyle = '#f4deb4';
        ctx.fillText(label, ax + aw / 2, ay + ah / 2 + 1);
        endRegions.push({ id, label, x: ax, y: ay, w: aw, h: ah, disabled: false });
      });
      ctx.save();
      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.font = `500 20px ${FONT}`; ctx.fillStyle = '#aebdd5';
      wrapLines(ctx, '提示：提交后不可修改；若 AI 玩家已全部投票，结果会立即自动揭晓。', w - 64, 2)
        .forEach((ln, i) => ctx.fillText(ln, x + 32, y + 416 + i * 29));
      ctx.restore();
      endVipProgress(ctx, vip, x, y + 520, w);
      ctx.restore(); return;
    }

    // 候选人列表（VIP 或 背锅侠）
    const listY = y + 204, listBottom = y + 712;
    const n = Math.max(1, cands.length), gap = 4;
    const rowH = Math.min(48, Math.floor((listBottom - listY - (n - 1) * gap) / n));
    cands.forEach((c, i) => {
      const ry = listY + i * (rowH + gap);
      const rx = x + 18, rw = w - 36;
      const id = (step === 'vip' ? 'end-vip-' : 'end-sg-') + c.seat;
      const selected = (step === 'vip' ? m.vipPick : m.scapegoatPick) === c.seat;
      const disabled = step === 'scapegoat' && m.vipPick === c.seat;
      const hov = hoverButton === id && !disabled;
      ctx.save();
      if (disabled) ctx.globalAlpha = 0.46;
      roundRect(ctx, rx, ry, rw, rowH, 14);
      ctx.fillStyle = selected ? 'rgba(232,185,106,0.3)' : hov ? 'rgba(112,164,238,0.28)' : 'rgba(20,29,50,0.82)';
      ctx.fill();
      ctx.lineWidth = selected || hov ? 3 : 1.4;
      ctx.strokeStyle = selected ? '#ffd88f' : hov ? '#d6ebff' : 'rgba(170,190,225,0.24)';
      ctx.stroke();
      const cy = ry + rowH / 2;
      ctx.beginPath(); ctx.arc(rx + 27, cy, Math.min(14, rowH / 2 - 5), 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(8,13,25,0.9)'; ctx.fill();
      ctx.lineWidth = 2; ctx.strokeStyle = step === 'vip' ? '#8fe3c0' : '#ffb58c'; ctx.stroke();
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = `800 17px ${FONT}`; ctx.fillStyle = '#f2e3c4';
      ctx.fillText(String(c.seat), rx + 27, cy + 1);
      ctx.textAlign = 'left';
      ctx.font = `700 21px ${FONT}`; ctx.fillStyle = selected ? '#fff1d2' : '#e6edf9';
      ctx.fillText(fitText(ctx, `${c.seat}号 ${c.name || ''}`, rw - 230), rx + 50, cy + 1);
      ctx.textAlign = 'right'; ctx.font = `500 19px ${FONT}`;
      ctx.fillStyle = disabled ? '#ffcf9f' : '#a9b9d2';
      ctx.fillText(disabled ? '当前 VIP' : fitText(ctx, c.role_name || '', 132), rx + rw - 14, cy + 1);
      ctx.restore();
      endRegions.push({ id, label: `${c.seat}号 ${c.name || ''}`, x: rx, y: ry, w: rw, h: rowH, disabled });
    });
    ctx.restore();
  }

  function drawEndRolesBody(ctx, m) {
    drawEndPanel(ctx, 36, 188, 1000, 730);
    drawEndPanel(ctx, 1052, 188, 512, 730);
    const seats = m.seats || [];
    const n = Math.max(1, seats.length);
    const cols = n <= 6 ? 2 : 3;
    const rows = Math.ceil(n / cols);
    const pad = 18, gap = 12;
    const cw = Math.floor((1000 - pad * 2 - (cols - 1) * gap) / cols);
    const ch = Math.min(208, Math.floor((730 - pad * 2 - (rows - 1) * gap) / rows));
    const totalH = rows * ch + (rows - 1) * gap;
    const startX = 36 + pad, startY = 188 + (730 - totalH) / 2;
    const chars = m.chars || {};
    seats.forEach((p, i) => {
      const col = i % cols, row = Math.floor(i / cols);
      const x = startX + col * (cw + gap), y = startY + row * (ch + gap);
      const role = p.role || 'villager';
      const wolf = role === 'wolf' || role === 'wolfking';
      const god = !wolf && role !== 'villager';
      const accent = wolf ? '#ff9b8b' : god ? '#9fc4ff' : '#93e1bd';
      const bg = wolf ? 'rgba(92,30,36,0.62)' : god ? 'rgba(40,62,116,0.58)' : 'rgba(30,64,56,0.58)';
      ctx.save();
      if (!p.alive) ctx.globalAlpha = 0.72;
      roundRect(ctx, x, y, cw, ch, 22); ctx.fillStyle = bg; ctx.fill();
      ctx.lineWidth = p.human ? 4 : 1.8;
      ctx.strokeStyle = p.human ? 'rgba(255,220,150,0.95)' : 'rgba(180,198,232,0.28)'; ctx.stroke();
      const cx = x + 48, cy = y + 48;
      ctx.beginPath(); ctx.arc(cx, cy, 30, 0, Math.PI * 2); ctx.fillStyle = 'rgba(7,11,22,0.88)'; ctx.fill();
      ctx.lineWidth = 3; ctx.strokeStyle = accent; ctx.stroke();
      ctx.fillStyle = accent; ctx.font = `800 30px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(p.seat ?? i + 1), cx, cy + 1);
      const job = (chars[p.char] && chars[p.char].job) || '';
      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.font = `700 25px ${FONT}`; ctx.fillStyle = '#f7edda';
      const nameMax = cw - 94 - (p.human ? 48 : 8);
      ctx.fillText(fitText(ctx, String(p.name || ''), nameMax), x + 88, y + 22);
      if (p.human) {
        const bw = 42, bh = 25, bx = x + cw - 52, by = y + 22;
        roundRect(ctx, bx, by, bw, bh, 12); ctx.fillStyle = 'rgba(246,212,146,0.95)'; ctx.fill();
        ctx.font = `800 16px ${FONT}`; ctx.fillStyle = '#241606'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText('你', bx + bw / 2, by + bh / 2 + 1);
        ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      }
      ctx.font = `500 19px ${FONT}`; ctx.fillStyle = p.alive ? '#a9c6ba' : '#c9a3a0';
      const status = p.alive ? '存活' : '出局';
      ctx.fillText(fitText(ctx, `${status}${job ? ' · ' + job : ''}`, cw - 94), x + 88, y + 55);
      const py = y + ch - 56;
      roundRect(ctx, x + 18, py, cw - 36, 40, 16);
      ctx.fillStyle = wolf ? 'rgba(255,130,110,0.18)' : god ? 'rgba(120,170,255,0.18)' : 'rgba(100,220,170,0.16)'; ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = wolf ? 'rgba(255,150,130,0.5)' : god ? 'rgba(150,195,255,0.5)' : 'rgba(130,225,185,0.45)'; ctx.stroke();
      ctx.font = `800 25px ${SERIF}`; ctx.fillStyle = accent; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(fitText(ctx, p.role_name || role, cw - 64), x + cw / 2, py + 21);
      ctx.restore();
    });
    drawEndVipPanel(ctx, m);
  }

  function layoutEndReview(m) {
    endReviewPages = [];
    endReviewPage = 0;
    if (!m) return;
    const ctx = endCtx;
    const review = m.review || null;
    const flow = [];
    const addWrapped = (text, { font, color, indent = 0, bullet = '', maxWidth = 700 }) => {
      ctx.save();
      ctx.font = font;
      const full = String(bullet || '') + String(text ?? '').replace(/\s+/g, ' ').trim();
      if (!full) { ctx.restore(); return; }
      const lines = [];
      let cur = '';
      for (const ch of [...full]) {
        const probe = cur + ch;
        if (cur && ctx.measureText(probe).width > maxWidth - indent) { lines.push(cur); cur = ch; }
        else cur = probe;
      }
      if (cur) lines.push(cur);
      lines.forEach((ln, i) => flow.push({ text: ln, font, color, indent: indent + (i > 0 ? 20 : 0) }));
      ctx.restore();
    };
    const addHeading = (icon, title, color) => {
      if (flow.length) flow.push({ spacer: true });
      flow.push({ text: `${icon} ${title}`, font: `800 26px ${FONT}`, color, indent: 0 });
    };
    if (review && review.secrets && review.secrets.length) {
      addHeading('🔍', '夜晚隐藏信息速览', '#f6dca9');
      review.secrets.forEach((t) => addWrapped(t, { font: `500 21px ${FONT}`, color: '#e5def4', indent: 4, bullet: '• ' }));
    }
    for (const r of (review && review.rounds) || []) {
      for (const b of r.blocks || []) {
        const day = b.kind !== 'night';
        addHeading(day ? '☀️' : '🌙', b.title || (day ? '白天' : '夜晚'), day ? '#ffd39a' : '#a9c6ff');
        for (const it of b.items || []) {
          const tone = it.tone || '';
          const color = tone === 'good' ? '#9fe2b8' : tone === 'bad' ? '#ffb1a6' : tone === 'warn' ? '#ffd18f' : '#dbe5f6';
          addWrapped((it.text || ''), { font: `500 21px ${FONT}`, color, indent: 4, bullet: (it.icon ? it.icon + ' ' : '• ') });
        }
      }
    }
    const maxLines = 21;
    const pages = [];
    let cols = [[], []], ci = 0;
    for (const line of flow) {
      if (cols[ci].length >= maxLines) {
        ci += 1;
        if (ci >= 2) { pages.push(cols); cols = [[], []]; ci = 0; }
      }
      cols[ci].push(line);
    }
    if (cols[0].length) pages.push(cols);
    endReviewPages = pages.length ? pages : [[[{ text: '暂无复盘数据', font: `500 22px ${FONT}`, color: '#9aa8c0', indent: 0 }], []]];
    endReviewPage = clamp(Math.floor(Number(m.reviewPage) || 0), 0, endReviewPages.length - 1);
  }

  function drawEndReviewBody(ctx, m) {
    drawEndPanel(ctx, 36, 188, 1528, 730);
    const total = Math.max(1, endReviewPages.length);
    const page = clamp(endReviewPage, 0, total - 1);
    const cols = endReviewPages[page] || [[], []];
    const x0 = 64, x1 = 812, y0 = 222, lineH = 31;
    ctx.save();
    for (let ci = 0; ci < 2; ci++) {
      const cx = ci === 0 ? x0 : x1;
      let y = y0;
      for (const ln of cols[ci] || []) {
        if (ln.spacer) { y += 12; continue; }
        ctx.font = ln.font; ctx.fillStyle = ln.color;
        ctx.textAlign = 'left'; ctx.textBaseline = 'top';
        ctx.fillText(ln.text, cx + (ln.indent || 0), y);
        y += lineH;
      }
    }
    ctx.strokeStyle = 'rgba(232,185,106,0.16)'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(790, y0 - 8); ctx.lineTo(790, 882); ctx.stroke();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = `700 21px ${FONT}`; ctx.fillStyle = '#d9c59e';
    ctx.fillText(`第 ${page + 1} / ${total} 页`, 800, 900);
    ctx.restore();
  }

  function drawEndView() {
    const ctx = endCtx, W = END_W, H = END_H;
    ctx.clearRect(0, 0, W, H);
    endRegions = [];
    const m = endModel;
    if (!m) { endTex.needsUpdate = true; return; }
    const side = (m.winner && m.winner.side === 'good') ? 'good' : 'wolf';
    const accent = side === 'good' ? '#8fe3c0' : '#ff9b8b';
    // 主卡片
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.68)'; ctx.shadowBlur = 30; ctx.shadowOffsetY = 8;
    roundRect(ctx, 8, 8, W - 16, H - 16, 42);
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, 'rgba(15,22,41,0.975)'); g.addColorStop(1, 'rgba(6,10,20,0.975)');
    ctx.fillStyle = g; ctx.fill();
    ctx.restore();
    roundRect(ctx, 8, 8, W - 16, H - 16, 42);
    ctx.lineWidth = 3.5; ctx.strokeStyle = 'rgba(232,185,106,0.75)'; ctx.stroke();
    // 头部
    ctx.save();
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.font = `800 22px ${FONT}`; ctx.fillStyle = accent;
    ctx.fillText(side === 'good' ? 'GOOD VICTORY' : 'WEREWOLF VICTORY', 48, 30);
    ctx.font = `900 54px ${SERIF}`; ctx.fillStyle = '#f8e2b6';
    ctx.fillText(fitText(ctx, (m.winner && m.winner.text) || '游戏结束', 1010), 48, 58);
    ctx.font = `500 24px ${FONT}`; ctx.fillStyle = '#b9c6dc';
    wrapLines(ctx, (m.winner && m.winner.reason) || '', 1020, 1).forEach((ln) => ctx.fillText(ln, 48, 126));
    ctx.textAlign = 'right';
    ctx.font = `700 25px ${FONT}`; ctx.fillStyle = '#ffe8bd';
    const meTxt = m.humanSeat != null ? `你 · ${m.humanSeat}号 ${m.humanName || ''}` : '本局结算';
    ctx.fillText(fitText(ctx, meTxt, 340), W - 46, 52);
    ctx.font = `500 21px ${FONT}`; ctx.fillStyle = '#9fadc6';
    ctx.fillText(`本局 ${(m.seats || []).length} 人 · 第 ${m.round || 1} 轮`, W - 46, 90);
    const pill = m.page === 'review' ? '本局复盘' : '身份结算';
    const pw = 148, ph = 38, px = W - 46 - pw, py = 120;
    roundRect(ctx, px, py, pw, ph, 19); ctx.fillStyle = 'rgba(232,185,106,0.16)'; ctx.fill();
    ctx.lineWidth = 1.8; ctx.strokeStyle = 'rgba(232,185,106,0.55)'; ctx.stroke();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = `700 20px ${FONT}`; ctx.fillStyle = '#f4deb4';
    ctx.fillText(pill, px + pw / 2, py + ph / 2 + 1);
    ctx.restore();
    ctx.save();
    ctx.strokeStyle = 'rgba(232,185,106,0.22)'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(42, 174); ctx.lineTo(W - 42, 174); ctx.stroke();
    ctx.restore();
    // 主体
    if (m.page === 'review') drawEndReviewBody(ctx, m);
    else drawEndRolesBody(ctx, m);
    // 正在重开遮罩
    if (m.restarting) {
      ctx.save();
      ctx.fillStyle = 'rgba(4,7,15,0.8)'; roundRect(ctx, 8, 8, W - 16, H - 16, 42); ctx.fill();
      drawEndPanel(ctx, 400, 340, 800, 240, { fill: 'rgba(16,25,45,0.96)', stroke: 'rgba(232,185,106,0.7)', r: 30, lw: 3 });
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = `900 46px ${SERIF}`; ctx.fillStyle = '#f8e2b6';
      ctx.fillText('正在开始新一局…', W / 2, 438);
      ctx.font = `500 24px ${FONT}`; ctx.fillStyle = '#bfcbe0';
      ctx.fillText('保持 VR 沉浸模式，重新洗牌入座', W / 2, 506);
      ctx.restore();
    }
    endTex.needsUpdate = true;
  }

  function setEndView(model) {
    const next = model && model.visible ? model : null;
    const nextSig = next ? JSON.stringify(next) : '';
    const sigChanged = nextSig !== endModelSig;
    endModel = next;
    endModelSig = nextSig;
    if (sigChanged) layoutEndReview(next);
    const show = !!endModel && (xrPresenting || consolePreview);
    endGroup.visible = show;
    if (consolePreview && !xrPresenting) {
      applyConsolePose(endModel ? CONSOLE_END_PREVIEW : CONSOLE_DESKTOP_PREVIEW);
    }
    if (!show) {
      endDrawn = false;
      endRegions = [];
      if (hoverButton && endModelSig && !consoleModel.buttons.some((b) => b.id === hoverButton)) hoverButton = null;
      return;
    }
    applyEndPose(xrPresenting ? END_XR_FIXED : END_DESKTOP_PREVIEW);
    if (sigChanged || !endDrawn) {
      drawEndView();
      endDrawn = true;
    }
  }

  function getEndReviewInfo() {
    return { page: endReviewPages.length ? endReviewPage + 1 : 1, total: Math.max(1, endReviewPages.length) };
  }

  function endRegionAt(uv) {
    if (!uv) return null;
    const px = uv.x * END_W, py = (1 - uv.y) * END_H;
    return endRegions.find((r) => px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h) || null;
  }

  // ------------------------------ 交互：座位命中 / 控制台按钮 ------------------------------
  const raycaster = new THREE.Raycaster();
  const _v = new THREE.Vector3(), _v2 = new THREE.Vector3(), _v3 = new THREE.Vector3();
  const _m = new THREE.Matrix4();
  let currentHover = null;
  let lastControllerAction = null;

  function consoleButtonAt(uv) {
    if (!uv) return null;
    const px = uv.x * CONSOLE_W, py = (1 - uv.y) * CONSOLE_H;
    return consoleButtons.find((b) => px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) || null;
  }

  function hitTestRay(origin, dir) {
    raycaster.set(origin, dir);
    raycaster.far = 40;
    const objs = [...seatHits];
    if (consoleGroup.visible) objs.push(consoleMesh);
    if (endGroup.visible) objs.push(endMesh);
    if (subtitleMesh.visible) objs.push(subtitleMesh);
    const hits = raycaster.intersectObjects(objs, false);
    if (!hits.length) return null;
    for (const h of hits) {
      if (h.object === subtitleMesh) {
        const sb = subtitleButtonAt(h.uv);
        return sb
          ? { type: 'dialog-button', button: sb, id: sb.id, disabled: !!sb.disabled, distance: h.distance }
          : { type: 'dialog', distance: h.distance };
      }
      if (h.object === endMesh) {
        const region = endRegionAt(h.uv);
        return region
          ? { type: 'button', button: { id: region.id, label: region.label || '', disabled: !!region.disabled }, id: region.id, disabled: !!region.disabled, distance: h.distance }
          : { type: 'panel', distance: h.distance };
      }
      if (h.object === consoleMesh) {
        const btn = consoleButtonAt(h.uv);
        return btn
          ? { type: 'button', button: btn, id: btn.id, disabled: !!btn.disabled, distance: h.distance }
          : { type: 'console', distance: h.distance };
      }
      return { type: 'seat', seat: h.object.userData.seat, distance: h.distance };
    }
    return null;
  }

  function updateHoverState(hit) {
    currentHover = hit;
    const nextSeat = hit && hit.type === 'seat' ? hit.seat : null;
    const nextButton = hit && hit.type === 'button' && !hit.disabled ? hit.id : null;
    const nextDialog = hit && hit.type === 'dialog-button' && !hit.disabled ? hit.id : null;
    let changed = false;
    if (nextSeat !== hoverSeat) { hoverSeat = nextSeat; changed = true; }
    if (nextButton !== hoverButton) { hoverButton = nextButton; drawConsole(); if (endGroup.visible) drawEndView(); }
    if (nextDialog !== hoverSubtitleButton) { hoverSubtitleButton = nextDialog; drawSubtitle(); }
    if (changed && currentState) updateAvatarVisuals();
  }

  // 桌面指针：拖拽环绕 + 点击选座/点控制台
  let pointer = null;
  const dom = renderer.domElement;
  const onPointerDown = (e) => {
    if (renderer.xr.isPresenting) return;
    pointer = { id: e.pointerId, x: e.clientX, y: e.clientY, az: orbit.az, pol: orbit.pol, moved: false };
    try { dom.setPointerCapture(e.pointerId); } catch (err) {}
  };
  const onPointerMove = (e) => {
    if (renderer.xr.isPresenting) return;
    if (pointer && pointer.id === e.pointerId) {
      const dx = e.clientX - pointer.x, dy = e.clientY - pointer.y;
      if (!pointer.moved && Math.hypot(dx, dy) > 4) pointer.moved = true;
      if (pointer.moved) {
        orbit.az = pointer.az + dx * 0.0052;
        orbit.pol = clamp(pointer.pol - dy * 0.0042, 0.34, 1.43);
        updateOrbitCamera();
        dom.style.cursor = 'grabbing';
      }
    }
  };
  const onPointerUp = (e) => {
    if (renderer.xr.isPresenting) { pointer = null; return; }
    const p = pointer; pointer = null;
    try { dom.releasePointerCapture(e.pointerId); } catch (err) {}
    if (p && !p.moved) {
      const rect = dom.getBoundingClientRect();
      const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = -(((e.clientY - rect.top) / rect.height) * 2 - 1);
      raycaster.setFromCamera(new THREE.Vector2(nx, ny), camera);
      const hit = hitTestRay(raycaster.ray.origin, raycaster.ray.direction);
      if (hit && hit.type === 'seat') { onSeatPick?.(hit.seat, 'desktop'); }
      else if (hit && hit.type === 'button' && !hit.disabled) { onConsoleAction?.(hit.id, 'desktop'); }
      else if (hit && hit.type === 'dialog-button' && !hit.disabled) { subtitleAction(hit.id, 'desktop'); }
    }
    dom.style.cursor = 'grab';
  };
  const onPointerLeave = () => {
    if (pointer) return;
    if (hoverSeat != null || hoverButton != null) updateHoverState(null);
  };
  const onWheel = (e) => {
    if (renderer.xr.isPresenting) return;
    e.preventDefault();
    // 鼠标位于 3D 对话框上时：滚轮向上翻看更早发言，向下翻回更新发言（不触发相机缩放）
    if (stageHistory.length > 1) {
      const rect = dom.getBoundingClientRect();
      const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = -(((e.clientY - rect.top) / rect.height) * 2 - 1);
      raycaster.setFromCamera(new THREE.Vector2(nx, ny), camera);
      const hits = raycaster.intersectObject(subtitleMesh, false);
      if (hits.length) {
        if (e.deltaY < 0) subtitleAction('dialog-prev', 'wheel');
        else if (e.deltaY > 0) subtitleAction('dialog-next', 'wheel');
        return;
      }
    }
    orbit.dist = clamp(orbit.dist * (1 + e.deltaY * 0.001), 3.8, 11.5);
    updateOrbitCamera();
  };
  dom.style.touchAction = 'none';
  dom.style.cursor = 'grab';
  dom.addEventListener('pointerdown', onPointerDown);
  dom.addEventListener('pointermove', onPointerMove);
  dom.addEventListener('pointerup', onPointerUp);
  dom.addEventListener('pointercancel', () => { pointer = null; });
  dom.addEventListener('pointerleave', onPointerLeave);
  dom.addEventListener('wheel', onWheel, { passive: false });

  // ------------------------------ WebXR 手柄 ------------------------------
  const controllers = [];
  let xrSession = null;
  let xrPresenting = false;
  let xrSupported = false;
  let xrFloorMode = '';
  let xrError = '';
  const tmpMat = new THREE.Vector4();
  // 沉浸视角的桌面旋转（Grip 拖动）：绕圆桌中心 TC 的竖直轴旋转整个 worldRoot，
  // 同时反向补偿 worldRoot.position，使圆桌中心保持在玩家正前方（只转桌面/场景不绕人漂移）。
  const GRIP_YAW_PER_METER = 1.65; // 水平拖动 1m ≈ 94°，0.3m ≈ 28°
  const GRIP_DEADZONE = 0.003; // 3mm 累计死区，滤掉手柄跟踪微抖
  const TABLE_YAW_LIMIT = Math.PI; // ±180°
  let tableYaw = 0;
  let xrOffsetY = 0, xrOffsetZ = 0;
  const gripDrags = new Map(); // ctrl -> { x, z, acc, polled }
  const _gripPos = new THREE.Vector3();
  const _gripRight = new THREE.Vector3();
  const _gripCamQ = new THREE.Quaternion();
  function applyWorldTransform() {
    const c = Math.cos(tableYaw), s = Math.sin(tableYaw);
    // worldRoot.matrix = T(offset) * T(TC) * Ry(tableYaw) * T(-TC)
    worldRoot.rotation.y = tableYaw;
    worldRoot.position.set(
      TC.x - (TC.x * c + TC.z * s),
      xrOffsetY,
      TC.z - (-TC.x * s + TC.z * c) + xrOffsetZ,
    );
    xrWorldYApplied = xrOffsetY;
  }
  function startGripDrag(ctrl, polled, source) {
    if (!xrPresenting || gripDrags.has(ctrl)) return;
    ctrl.updateWorldMatrix(true, false);
    ctrl.getWorldPosition(_gripPos);
    if (source) ctrl.userData.inputSource = source;
    gripDrags.set(ctrl, { x: _gripPos.x, z: _gripPos.z, acc: 0, polled: !!polled });
    lastControllerAction = { type: 'grip', controller: ctrl.userData.index, t: performance.now() };
  }
  function endGripDrag(ctrl) {
    if (gripDrags.delete(ctrl)) {
      lastControllerAction = { type: 'gripend', controller: ctrl.userData.index, t: performance.now() };
    }
  }
  function updateGripRotation() {
    if (!gripDrags.size) return;
    // 手柄水平位移投影到头显朝向的「右」方向：向右拖 → 桌面绕桌心向右转，符合直觉
    camera.getWorldQuaternion(_gripCamQ);
    _gripRight.set(1, 0, 0).applyQuaternion(_gripCamQ);
    _gripRight.y = 0;
    if (_gripRight.lengthSq() < 1e-4) _gripRight.set(1, 0, 0);
    else _gripRight.normalize();
    let changed = false;
    for (const [ctrl, drag] of gripDrags) {
      if (!ctrl.visible) { gripDrags.delete(ctrl); continue; }
      ctrl.updateWorldMatrix(true, false);
      ctrl.getWorldPosition(_gripPos);
      const d = (_gripPos.x - drag.x) * _gripRight.x + (_gripPos.z - drag.z) * _gripRight.z;
      drag.x = _gripPos.x; drag.z = _gripPos.z;
      drag.acc += d;
      if (Math.abs(drag.acc) >= GRIP_DEADZONE) {
        const step = drag.acc * GRIP_YAW_PER_METER;
        drag.acc = 0;
        const next = clamp(tableYaw + step, -TABLE_YAW_LIMIT, TABLE_YAW_LIMIT);
        if (next !== tableYaw) { tableYaw = next; changed = true; }
      }
    }
    if (changed) applyWorldTransform();
  }

  function setControllerVisible(ctrl, on) {
    ctrl.visible = !!on;
    if (ctrl.userData.line) ctrl.userData.line.visible = !!on;
  }
  for (let i = 0; i < 2; i++) {
    const ctrl = renderer.xr.getController(i);
    ctrl.userData.index = i;
    const lineMat = new THREE.LineBasicMaterial({ color: 0x8ee8ff, transparent: true, opacity: 0.8, toneMapped: false });
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -6)]), lineMat);
    line.name = 'xr-ray';
    line.visible = false;
    ctrl.add(line);
    ctrl.userData.line = line;
    ctrl.visible = false;
    ctrl.addEventListener('connected', (e) => { if (e && e.data) ctrl.userData.inputSource = e.data; setControllerVisible(ctrl, xrPresenting); });
    ctrl.addEventListener('disconnected', () => { endGripDrag(ctrl); setControllerVisible(ctrl, false); });
    ctrl.addEventListener('selectstart', () => handleControllerSelect(ctrl));
    // Grip（squeeze）：按住并水平拖动手柄 → 绕桌心旋转桌面视角；start/end 事件为主，帧内轮询 gamepad.buttons[1] 兜底。
    ctrl.addEventListener('squeezestart', (e) => startGripDrag(ctrl, false, e && e.data));
    ctrl.addEventListener('squeezeend', () => endGripDrag(ctrl));
    scene.add(ctrl);
    controllers.push(ctrl);
  }

  function controllerRay(ctrl) {
    ctrl.updateWorldMatrix(true, false);
    _v.setFromMatrixPosition(ctrl.matrixWorld);
    _v2.set(0, 0, -1).transformDirection(ctrl.matrixWorld).normalize();
    return { origin: _v.clone(), dir: _v2.clone() };
  }

  function handleControllerSelect(ctrl) {
    if (!xrPresenting) return;
    const { origin, dir } = controllerRay(ctrl);
    const hit = hitTestRay(origin, dir);
    const now = performance.now();
    if (hit && hit.type === 'seat') {
      lastControllerAction = { type: 'seat', seat: hit.seat, controller: ctrl.userData.index, t: now };
      onSeatPick?.(hit.seat, 'xr');
    } else if (hit && hit.type === 'button' && !hit.disabled) {
      lastControllerAction = { type: 'button', id: hit.id, controller: ctrl.userData.index, t: now };
      onConsoleAction?.(hit.id, 'xr');
    } else if (hit && hit.type === 'dialog-button' && !hit.disabled) {
      lastControllerAction = { type: 'dialog-button', id: hit.id, controller: ctrl.userData.index, t: now };
      subtitleAction(hit.id, 'xr');
    } else {
      lastControllerAction = { type: hit ? hit.type : 'miss', controller: ctrl.userData.index, t: now };
    }
  }

  let hoverRefreshT = 0;
  function updateXRControllers(time) {
    if (!xrPresenting) return;
    // 兜底：部分头显浏览器不一定派发 squeezestart/squeezeend，直接读 xr-standard 手柄按钮 1（Grip）。
    for (const ctrl of controllers) {
      const src = ctrl.userData.inputSource;
      const gp = src && src.gamepad;
      const btn = gp && gp.buttons && gp.buttons[1];
      if (!btn) continue;
      const pressed = !!btn.pressed || (btn.value ?? 0) > 0.5;
      if (pressed && !gripDrags.has(ctrl)) startGripDrag(ctrl, true, src);
      else if (!pressed) { const d = gripDrags.get(ctrl); if (d && d.polled) endGripDrag(ctrl); }
    }
    let best = null;
    for (const ctrl of controllers) {
      if (!ctrl.visible) continue;
      const { origin, dir } = controllerRay(ctrl);
      const hit = hitTestRay(origin, dir);
      const line = ctrl.userData.line;
      if (hit) {
        line.material.color.setHex(hit.type === 'seat' ? 0xffd27a : 0x8ee8ff);
        line.material.opacity = 1;
        if (hit.type === 'seat' && !hit.t) hit.t = 0;
        if (!best || (hit.distance != null && hit.distance < best.distance)) best = hit;
      } else {
        line.material.color.setHex(0x6c86b8);
        line.material.opacity = 0.45;
      }
    }
    const sig = best ? JSON.stringify([best.type, best.seat ?? best.id ?? '', best.disabled ?? false]) : '';
    if (sig !== updateXRControllers.lastSig) {
      updateXRControllers.lastSig = sig;
      updateHoverState(best);
    }
  }

  // ------------------------------ 状态同步接口 ------------------------------
  function setMeta(meta) {
    const chars = (meta && meta.characters) || [];
    for (const c of chars) { charMap[c.id] = c; ensurePortrait(c.id); }
  }

  function setState(state) {
    currentState = state;
    if (!state || !state.seats) {
      if (layoutKey) {
        layoutKey = '';
        avatars.clear();
        seatHits = [];
        while (seatsLayer.children.length) seatsLayer.remove(seatsLayer.children[0]);
        while (chairsLayer.children.length) chairsLayer.remove(chairsLayer.children[0]);
      }
      return;
    }
    const key = state.seats.map((s) => `${s.seat}:${s.char}`).join('|');
    if (key !== layoutKey) rebuildSeats();
    updateAvatarVisuals();
  }

  function setInteraction({ ui, voteChips: votes } = {}) {
    if (ui) currentUi = ui;
    if (votes) voteChips = votes;
    updateAvatarVisuals();
  }

  function setVoteChips(votes) {
    voteChips = votes || new Map();
    updateAvatarVisuals();
  }

  // ------------------------------ 光照/粒子动画 + 主循环 ------------------------------
  let frames = 0, lastTime = 0, xrWorldYApplied = 0;
  const camWorld = new THREE.Vector3();
  const tmpWorld = new THREE.Vector3();

  function resize() {
    if (renderer.xr.isPresenting) return;
    const w = Math.max(1, dom.clientWidth || window.innerWidth);
    const h = Math.max(1, dom.clientHeight || window.innerHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (renderer.getPixelRatio() !== dpr) renderer.setPixelRatio(dpr);
    if (dom.width !== Math.round(w * dpr) || dom.height !== Math.round(h * dpr)) {
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
    // 窄屏适配：手机竖屏把字幕牌放到「身份卡/月亮门」下方、控制台上方，并改用大字版画布
    const compact = w <= 480;
    if (compact !== subtitleCompact) { subtitleCompact = compact; drawSubtitle(); }
    if (compact) {
      // 拉到月亮门前方，避免半透明字幕被圆盘遮挡
      subtitleMesh.scale.setScalar(0.66);
      subtitleMesh.position.set(0, 1.32, 0.82);
    } else if (w <= 920) {
      subtitleMesh.scale.setScalar(0.72);
      subtitleMesh.position.set(0.42, 3.28, -0.06);
    } else {
      subtitleMesh.scale.setScalar(1);
      subtitleMesh.position.set(0, 3.26, -0.06);
    }
  }
  window.addEventListener('resize', resize);
  resize();

  renderer.xr.addEventListener('sessionstart', () => {
    xrPresenting = true;
    updateHudRootTransform();
    applyConsolePose(CONSOLE_XR_FIXED);
    consoleGroup.visible = true;
    consoleMesh.visible = true;
    if (endModel) {
      endGroup.visible = true;
      applyEndPose(END_XR_FIXED);
      drawEndView();
      endDrawn = true;
    } else {
      endGroup.visible = false;
      endDrawn = false;
      endRegions = [];
    }
    for (const ctrl of controllers) setControllerVisible(ctrl, true);
    applyStereoMode();
    drawConsole();
  });
  renderer.xr.addEventListener('sessionend', () => {
    xrPresenting = false;
    xrSession = null;
    const endShow = !!endModel && consolePreview;
    consoleGroup.visible = consolePreview;
    applyConsolePose(consolePreview ? (endShow ? CONSOLE_END_PREVIEW : CONSOLE_DESKTOP_PREVIEW) : CONSOLE_HOME);
    endGroup.visible = endShow;
    if (endShow) {
      applyEndPose(END_DESKTOP_PREVIEW);
      drawEndView();
      endDrawn = true;
    } else {
      endDrawn = false;
      endRegions = [];
    }
    for (const ctrl of controllers) { setControllerVisible(ctrl, false); ctrl.removeFromParent(); scene.add(ctrl); }
    setControllerVisible(controllers[0], false); setControllerVisible(controllers[1], false);
    gripDrags.clear();
    tableYaw = 0;
    xrOffsetY = 0; xrOffsetZ = 0;
    applyWorldTransform();
    worldRoot.rotation.y = 0;
    worldRoot.position.set(0, 0, 0);
    xrWorldYApplied = 0;
    updateHudRootTransform();
    updateHoverState(null);
    applyStereoMode();
    resize();
    updateOrbitCamera();
  });

  let frameHook = null;
  renderer.setAnimationLoop((time, frame) => {
    const t = (time || 0) / 1000;
    const dt = Math.min(0.05, Math.max(0.001, t - lastTime || 0.016));
    lastTime = t;
    frames++;
    if (!renderer.xr.isPresenting) {
      resize();
      updateOrbitCamera();
    }
    // 圆桌符文缓转
    runeRing.rotation.z = t * 0.018;
    outerGlow.material.opacity = 0.24 + 0.12 * Math.sin(t * 1.2);
    // 尘埃缓慢上浮
    const posAttr = dustGeo.getAttribute('position');
    for (let i = 0; i < DUST_N; i++) {
      const b = i * 3;
      posAttr.array[b] = dustBase[b] + Math.sin(t * 0.22 + i * 1.7) * 0.28;
      posAttr.array[b + 1] = 0.25 + ((dustBase[b + 1] + t * (0.05 + (i % 5) * 0.018)) % 5.4);
      posAttr.array[b + 2] = dustBase[b + 2] + Math.cos(t * 0.18 + i * 1.1) * 0.22;
    }
    posAttr.needsUpdate = true;
    // 石柱灯火呼吸
    for (const po of pillarOrbs) {
      const s = 0.92 + 0.14 * Math.sin(t * 2.1 + po.phase);
      po.sp.scale.setScalar(1.15 * s);
      po.sp.material.opacity = 0.6 + 0.22 * Math.sin(t * 1.7 + po.phase);
      po.orb.scale.setScalar(0.92 + 0.1 * Math.sin(t * 1.9 + po.phase));
    }
    // 舞台光环
    const orbPulse = 0.5 + 0.5 * Math.sin(t * (stageView.mode === 'speech' ? 3.4 : 1.6));
    const seerMode = stageView.mode === 'seer_result';
    const seerWolf = seerMode && stageView.tone === 'wolf';
    const seerGood = seerMode && !seerWolf;
    stageGlow.material.color.setHex(seerWolf ? 0xff7a68 : seerGood ? 0x6fe3a8 : 0x8fc4ff);
    stageGlow.material.opacity = (seerMode ? 0.54 : stageView.mode === 'speech' ? 0.58 : stageView.mode === 'narrator' ? 0.46 : 0.34) + orbPulse * (seerMode ? 0.16 : 0.10);
    stageGlow.scale.setScalar((seerMode ? 1.92 : 1.72) + orbPulse * (stageView.mode === 'speech' ? 0.10 : seerMode ? 0.12 : 0.04));
    stageArcs.forEach((arc, i) => {
      arc.rotation.z = t * (i % 2 ? -0.25 : 0.34) * (i + 1) * 0.55 + i * 1.9;
      arc.material.opacity = (0.52 - i * 0.1) + 0.2 * Math.sin(t * 1.8 + i);
    });
    // Grip 拖动旋转桌面（先更新 worldRoot 变换，再做广告牌/控制器射线）
    if (xrPresenting) updateGripRotation();
    // 化身广告牌 + 呼吸
    camera.getWorldPosition(camWorld);
    // 圆桌/座位都在 worldRoot 下：Grip 旋转桌面时 worldRoot.rotation.y=tableYaw，
    // 广告牌需要面向相机的是「世界朝向」，因此本地 rotation.y 要减去父级的世界旋转角。
    const billboardParentYaw = worldRoot.rotation.y;
    for (const av of avatars.values()) {
      av.group.getWorldPosition(tmpWorld);
      av.group.rotation.y = Math.atan2(camWorld.x - tmpWorld.x, camWorld.z - tmpWorld.z) - billboardParentYaw;
      const f = av.flags || {};
      const pulse = 0.5 + 0.5 * Math.sin(t * (f.speaking ? 4.0 : 2.3) + av.seat);
      let op = av.glowBase ?? 0;
      if (f.selectable && !f.picked) op = 0.34 + 0.26 * pulse;
      if (f.hovered) op = Math.max(op, 0.65 + 0.15 * pulse);
      if (f.speaking) op = 0.42 + 0.28 * pulse;
      if (f.picked) op = 0.62 + 0.18 * pulse;
      av.glowRing.material.opacity = clamp(op, 0, 1);
      const gs = 1 + (f.picked ? 0.07 : f.speaking ? 0.045 + pulse * 0.025 : f.selectable ? pulse * 0.03 : f.hovered ? 0.05 : 0);
      av.glowRing.scale.setScalar(gs);
      const targetScale = av.baseScale * (f.hovered && !f.picked ? 1.03 : 1);
      const cur = av.group.scale.x || 1;
      const ns = cur + (targetScale - cur) * Math.min(1, dt * 12);
      av.group.scale.setScalar(ns);
      av.backGlow.material.opacity = f.dead ? 0.02 : clamp((av.glowBase || 0.06) * 0.8 + 0.07 + (f.speaking ? pulse * 0.12 : 0), 0.03, 0.6);
      if (f.speaking) av.group.position.y = 0.03 + pulse * 0.015;
    }
    stageGroup.getWorldPosition(tmpWorld);
    stageGroup.rotation.y = Math.atan2(camWorld.x - tmpWorld.x, camWorld.z - tmpWorld.z) - billboardParentYaw;
    // 桌面单实例轻量数字人逐帧贴到中央月亮门（仅台词播放中；XR/预览走立体网格纹理自动上传）
    if (stereoMode === 'off' && stageView.mode === 'speech' && liteCanvas && stageView.char && liteReadyChar === stageView.char && liteFrames > 0) {
      drawStageOrb();
    }
    // HUD 锚点：XR 下固定在场景坐标（只跟牌桌世界偏移），桌面/预览跟随相机
    updateHudRootTransform();
    if (xrPresenting) updateXRControllers(t);
    renderer.render(scene, camera);
    // 轻量数字人池的手动逐帧放在主场景提交之后：先保证当前 XR 帧（头显画面）按时提交，
    // 再在同一帧末尾更新各角色图集；桌面预览也在渲染后更新，下一帧自动上传新图集纹理。
    if (frameHook) { try { frameHook(typeof time === 'number' ? time : performance.now(), dt); } catch (e) { console.warn('[xr] frameHook', e); } }
  });

  // ------------------------------ XR 进入 / 退出 ------------------------------
  async function detectXRSupport() {
    try {
      xrSupported = !!(navigator.xr && await navigator.xr.isSessionSupported('immersive-vr'));
    } catch (e) { xrSupported = false; }
    return xrSupported;
  }

  function setXRWorldOffset(y, z) {
    xrOffsetY = y; xrOffsetZ = z;
    applyWorldTransform();
    updateHudRootTransform();
  }

  async function enterXR() {
    if (xrPresenting) return;
    tableYaw = 0;
    if (!navigator.xr) throw new Error('当前浏览器不支持 WebXR（请使用支持 WebXR 的浏览器，并通过 HTTPS 或 localhost 打开）');
    const supported = await detectXRSupport();
    if (!supported) throw new Error('未检测到可用的 VR 头显（请连接头显或在支持 WebXR 的浏览器中重试）');
    const opts = { optionalFeatures: ['local-floor', 'bounded-floor', 'hand-tracking'] };
    let session = null;
    let typeUsed = 'local-floor';
    setXRWorldOffset(0, 0);
    try {
      try { renderer.xr.setReferenceSpaceType('local-floor'); } catch (e) {}
      session = await navigator.xr.requestSession('immersive-vr', opts);
      setXRWorldOffset(xrWorldOffsetY('local-floor'), xrWorldOffsetZ());
      try { await renderer.xr.setSession(session); } catch (err) { setXRWorldOffset(0, 0); await session.end().catch(() => {}); throw err; }
    } catch (err1) {
      // 少数设备不支持 local-floor：退回 local，并把世界下移到站立眼高（同样叠加 XR_EYE_LIFT）
      try {
        renderer.xr.setReferenceSpaceType('local');
        session = await navigator.xr.requestSession('immersive-vr', opts);
        setXRWorldOffset(xrWorldOffsetY('local'), xrWorldOffsetZ());
        try { await renderer.xr.setSession(session); } catch (err2) { setXRWorldOffset(0, 0); await session.end().catch(() => {}); throw err2; }
        typeUsed = 'local(fallback)';
      } catch (err2) {
        xrError = String(err2 && err2.message ? err2.message : err2);
        throw new Error(xrError || '进入 WebXR 失败');
      }
    }
    xrSession = session;
    xrFloorMode = typeUsed;
    xrError = '';
    return { floor: typeUsed };
  }

  async function exitXR() {
    if (xrSession) { try { await xrSession.end(); } catch (e) {} }
  }

  // ------------------------------ 调试 / 测试钩子 ------------------------------
  function debugSubtitleRect() {
    subtitleMesh.updateWorldMatrix(true, false);
    const hw = SUB_PLANE_W / 2, hh = SUB_PLANE_H / 2;
    const w = dom.clientWidth || window.innerWidth, h = dom.clientHeight || window.innerHeight;
    const pts = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([x, y]) => {
      _v3.set(x, y, 0).applyMatrix4(subtitleMesh.matrixWorld).project(camera);
      return { x: (_v3.x * 0.5 + 0.5) * w, y: (-_v3.y * 0.5 + 0.5) * h };
    });
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
    return {
      compact: subtitleCompact,
      scale: subtitleMesh.scale.x,
      rect: { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) },
    };
  }

  function billboardFacing(group) {
    group.updateWorldMatrix(true, false);
    const gp = new THREE.Vector3();
    group.getWorldPosition(gp);
    const cp = new THREE.Vector3();
    camera.getWorldPosition(cp);
    const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(group.getWorldQuaternion(new THREE.Quaternion()));
    fwd.y = 0;
    const dx = cp.x - gp.x, dz = cp.z - gp.z;
    const len = Math.hypot(dx, dz) || 1e-6;
    const fl = Math.hypot(fwd.x, fwd.z) || 1e-6;
    return { worldYaw: Math.atan2(fwd.x, fwd.z), dot: (fwd.x * dx + fwd.z * dz) / (fl * len) };
  }

  function panelWorldInfo(g) {
    g.updateWorldMatrix(true, false);
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    g.getWorldPosition(p);
    g.getWorldQuaternion(q);
    return {
      x: +p.x.toFixed(3), y: +p.y.toFixed(3), z: +p.z.toFixed(3),
      qx: +q.x.toFixed(4), qy: +q.y.toFixed(4), qz: +q.z.toFixed(4), qw: +q.w.toFixed(4),
    };
  }

  function debugState() {
    const rect = dom.getBoundingClientRect();
    return {
      xrPresenting, xrSupported, xrFloorMode, xrError, hasNavigatorXR: !!navigator.xr,
      xrView: {
        eyeLift: +XR_EYE_LIFT.toFixed(3),
        viewFar: +XR_VIEW_FAR.toFixed(3),
        worldY: +worldRoot.position.y.toFixed(3),
        worldZ: +worldRoot.position.z.toFixed(3),
        floorMode: xrFloorMode,
        offsetLocalFloor: +xrWorldOffsetY('local-floor').toFixed(3),
        offsetLocalFallback: +xrWorldOffsetY('local').toFixed(3),
        offsetFar: +xrWorldOffsetZ().toFixed(3),
      },
      table: {
        yaw: +tableYaw.toFixed(4),
        deg: +(tableYaw * 180 / Math.PI).toFixed(1),
        worldRotY: +worldRoot.rotation.y.toFixed(4),
        worldX: +worldRoot.position.x.toFixed(3),
        worldY: +worldRoot.position.y.toFixed(3),
        worldZ: +worldRoot.position.z.toFixed(3),
        gripActive: [...gripDrags.keys()].map((c) => c.userData.index),
      },
      stereo: {
        mode: stereoMode,
        strength: +STEREO_STRENGTH.toFixed(2),
        amount: +STEREO_AMOUNT.toFixed(5),
        query: XR_VIEW_QUERY.get('xrstereo'),
        previewEye: STEREO_PREVIEW_RIGHT ? 'right' : 'left',
        atlas: !!(stereoAtlasCanvas && stereoAtlasTex),
        portraits: [...stereoPortraits.entries()].map(([char, rec]) => ({ char, hasDepth: !!rec.hasDepth, version: rec.version, frames: rec.frames })),
        seats: [...avatars.values()].map((av) => ({
          seat: av.seat, char: av.char, hasPortrait: stereoPortraits.has(av.char),
          groupVisible: !!av.stereoGroup?.visible, medallionVisible: !!av.medallion?.visible,
          leftVisible: !!av.stereoLeft?.visible, rightVisible: !!av.stereoRight?.visible,
          leftLayer: av.stereoLeft?.layers.mask ?? 0, rightLayer: av.stereoRight?.layers.mask ?? 0,
          leftEye: av.stereoLeft?.material.uniforms.eye.value ?? 0, rightEye: av.stereoRight?.material.uniforms.eye.value ?? 0,
          leftUseDepth: av.stereoLeft?.material.uniforms.useDepth.value ?? 0,
          hasMap: !!av.stereoLeft?.material.uniforms.map.value && av.stereoLeft.material.uniforms.map.value !== placeholderTex,
          mapIsRec: !!av.stereoLeft && av.stereoLeft.material.uniforms.map.value === (stereoPortraits.get(av.char)?.colorTex || null),
          dim: av.stereoLeft?.material.uniforms.dim.value ?? 0,
        })),
        stage: {
          visible: !!stageStereoGroup?.visible, char: stageView.char || null,
          leftLayer: stageStereoLeft?.layers.mask ?? 0, rightLayer: stageStereoRight?.layers.mask ?? 0,
          leftVisible: !!stageStereoLeft?.visible, rightVisible: !!stageStereoRight?.visible,
          frames: stageView.char && stereoPortraits.get(stageView.char) ? stereoPortraits.get(stageView.char).frames : 0,
          dim: stageStereoLeft?.material.uniforms.dim.value ?? 0,
          mapIsRec: !!stageStereoLeft && stageStereoLeft.material.uniforms.map.value === (stereoPortraits.get(stageView.char)?.colorTex || null),
        },
      },
      frames,
      subtitle: debugSubtitleRect(),
      dialog: (() => {
        const latest = stageHistory.length - 1;
        const idx = stageHistoryBrowse && stageHistoryIndex >= 0 ? stageHistoryIndex : latest;
        const dv = dialogView();
        return {
          historyCount: stageHistory.length, index: idx, browsing: stageHistoryBrowse, unseen: stageHistoryUnseen,
          mode: dv.mode || '', tone: dv.tone || '', name: dv.name || '', tag: dv.tag || '', seatLabel: dv.seatLabel || '', text: dv.text || '',
          buttons: subtitleButtons.map((b) => ({ id: b.id, label: b.label, disabled: b.disabled })),
          plane: { w: SUB_PLANE_W, h: +SUB_PLANE_H.toFixed(3), canvasW: STAGE_W, canvasH: STAGE_H },
          history: stageHistory.slice(-40).map((h) => ({ mode: h.mode || '', tone: h.tone || '', tag: h.tag || '', seatLabel: h.seatLabel || '', name: h.name || '', text: h.text || '' })),
          lastAction: lastDialogAction,
        };
      })(),
      avatarVisual: {
        seat: { portraitRadius: SEAT_PORTRAIT_R, backingRadius: SEAT_BACKING_R, ring: [SEAT_RING_INNER, SEAT_RING_OUTER], glowRing: [SEAT_GLOW_INNER, SEAT_GLOW_OUTER], backGlowScale: SEAT_BACKGLOW_SCALE },
        plate: {
          w: SEAT_PLATE_W, h: SEAT_PLATE_H, y: SEAT_PLATE_Y, top: +(SEAT_PLATE_Y + SEAT_PLATE_H / 2).toFixed(3),
          gapToPortrait: +((MED_Y - SEAT_PORTRAIT_R) - (SEAT_PLATE_Y + SEAT_PLATE_H / 2)).toFixed(3),
          canvasW: SEAT_PLATE_CANVAS_W, canvasH: SEAT_PLATE_CANVAS_H, font: { ...SEAT_PLATE_FONT },
        },
        stage: { portraitRadius: STAGE_PORTRAIT_R, backRadius: STAGE_BACK_R, frame: [STAGE_FRAME_INNER, STAGE_FRAME_OUTER], arcInner: 0.628, arcStep: 0.038 },
      },
      canvas: { w: rect.width, h: rect.height, bw: dom.width, bh: dom.height },
      orbit: { az: orbit.az, pol: orbit.pol, dist: orbit.dist },
      seatCount: avatars.size,
      chairs: chairsLayer.children.map((ch) => {
        const ang = Math.atan2(ch.position.x - TC.x, ch.position.z - TC.z);
        const backDir = new THREE.Vector3(0, 0, 1).applyQuaternion(ch.quaternion);
        const outward = new THREE.Vector3(Math.sin(ang), 0, Math.cos(ang));
        return { x: +ch.position.x.toFixed(3), z: +ch.position.z.toFixed(3), rotY: +ch.rotation.y.toFixed(3), backDotOut: +backDir.dot(outward).toFixed(3), backHeight: ch.userData.backHeight ?? null, backTop: ch.userData.backTop ?? null };
      }),
      seats: [...avatars.values()].map((av) => {
        const p = currentState ? currentState.seats.find((s) => s.seat === av.seat) : null;
        const face = billboardFacing(av.group);
        return { seat: av.seat, name: p ? p.name : '', char: av.char, human: !!(p && p.human), flags: { ...(av.flags || {}) }, x: av.group.position.x, z: av.group.position.z, localYaw: +av.group.rotation.y.toFixed(4), worldYaw: +face.worldYaw.toFixed(4), facingDot: +face.dot.toFixed(4) };
      }),
      stage: {
        mode: stageView.mode, seat: stageView.seat ?? null, char: stageView.char || null, text: stageView.text || '', tag: stageView.tag || '',
        localYaw: +stageGroup.rotation.y.toFixed(4), worldYaw: +billboardFacing(stageGroup).worldYaw.toFixed(4), facingDot: +billboardFacing(stageGroup).dot.toFixed(4),
        usingLite: !!((liteCanvas && liteReadyChar && stageView.char === liteReadyChar && liteFrames > 0)
          || (stereoMode !== 'off' && stageStereoGroup?.visible && stageView.mode === 'speech' && stageView.char && stereoPortraits.has(stageView.char))),
        liteReadyChar, liteFrames, liteMode: stereoMode === 'off' ? 'stage' : `stereo-${stereoMode}`,
      },
      console: { visible: consoleGroup.visible, hoverButton, buttons: consoleButtons.map((b) => ({ id: b.id, label: b.label, kind: b.kind, disabled: b.disabled })), title: consoleModel.title, status: consoleModel.status, privateChecks: (consoleModel.privateChecks || []).map((c) => ({ ...c })), anchor: xrPresenting ? 'world-fixed' : 'camera-preview', world: panelWorldInfo(consoleGroup) },
      end: { visible: endGroup.visible, page: endModel ? endModel.page : null, reviewPage: endReviewPages.length ? endReviewPage + 1 : 0, reviewPages: endReviewPages.length, regions: endRegions.map((r) => ({ id: r.id, label: r.label || '', disabled: !!r.disabled })), vipStep: endModel ? endModel.vipStep : null, vipPick: endModel ? endModel.vipPick : null, scapegoatPick: endModel ? endModel.scapegoatPick : null, restarting: !!(endModel && endModel.restarting), visiblePose: endGroup.visible ? (xrPresenting ? 'xr' : 'preview') : 'hidden', anchor: xrPresenting ? 'world-fixed' : 'camera-preview', world: panelWorldInfo(endGroup) },
      hoverSeat, hoverButton, currentHover: currentHover ? { type: currentHover.type, seat: currentHover.seat ?? null, id: currentHover.id ?? null } : null,
      lastControllerAction,
      lite: { hasCanvas: !!liteCanvas, readyChar: liteReadyChar, frames: liteFrames },
    };
  }

  function debugSeatScreen(seat) {
    const av = avatars.get(seat);
    if (!av) return null;
    av.group.getWorldPosition(_v3);
    _v3.y += 1.25;
    _v3.project(camera);
    const rect = dom.getBoundingClientRect();
    return {
      x: rect.left + (_v3.x * 0.5 + 0.5) * rect.width,
      y: rect.top + (-_v3.y * 0.5 + 0.5) * rect.height,
      inFront: _v3.z < 1 && _v3.z > -1,
    };
  }

  function debugConsoleScreen(id) {
    const b = consoleButtons.find((x) => x.id === id);
    if (!b) return null;
    const lx = (b.x + b.w / 2) / CONSOLE_W - 0.5;
    const ly = 0.5 - (b.y + b.h / 2) / CONSOLE_H;
    _v.set(lx * 1.10, ly * 0.55, 0.01);
    consoleMesh.updateWorldMatrix(true, false);
    consoleMesh.localToWorld(_v);
    _v.project(camera);
    const rect = dom.getBoundingClientRect();
    return { x: rect.left + (_v.x * 0.5 + 0.5) * rect.width, y: rect.top + (-_v.y * 0.5 + 0.5) * rect.height };
  }

  function debugDialogButtonScreen(id) {
    const b = subtitleButtons.find((x) => x.id === id);
    if (!b) return null;
    const lx = ((b.x + b.w / 2) / STAGE_W - 0.5) * SUB_PLANE_W;
    const ly = (0.5 - (b.y + b.h / 2) / STAGE_H) * SUB_PLANE_H;
    _v.set(lx, ly, 0.01);
    subtitleMesh.updateWorldMatrix(true, false);
    subtitleMesh.localToWorld(_v);
    _v.project(camera);
    const rect = dom.getBoundingClientRect();
    return { x: rect.left + (_v.x * 0.5 + 0.5) * rect.width, y: rect.top + (-_v.y * 0.5 + 0.5) * rect.height, inFront: _v.z < 1 && _v.z > -1 };
  }
  function debugDialogCenterScreen() {
    return panelCenterScreen(subtitleMesh);
  }

  function panelCenterScreen(mesh) {
    _v.set(0, 0, 0.01);
    mesh.updateWorldMatrix(true, false);
    mesh.localToWorld(_v);
    _v.project(camera);
    const rect = dom.getBoundingClientRect();
    return { x: rect.left + (_v.x * 0.5 + 0.5) * rect.width, y: rect.top + (-_v.y * 0.5 + 0.5) * rect.height, inFront: _v.z < 1 && _v.z > -1 };
  }

  function debugEndRegionScreen(id) {
    const r = endRegions.find((x) => x.id === id);
    if (!r || !endGroup.visible) return null;
    const lx = ((r.x + r.w / 2) / END_W - 0.5) * END_PLANE_W;
    const ly = (0.5 - (r.y + r.h / 2) / END_H) * END_PLANE_H;
    _v.set(lx, ly, 0.01);
    endMesh.updateWorldMatrix(true, false);
    endMesh.localToWorld(_v);
    _v.project(camera);
    const rect = dom.getBoundingClientRect();
    return {
      x: rect.left + (_v.x * 0.5 + 0.5) * rect.width,
      y: rect.top + (-_v.y * 0.5 + 0.5) * rect.height,
      inFront: _v.z < 1 && _v.z > -1,
    };
  }

  applyStereoMode();

  return {
    renderer, scene, camera, worldRoot,
    setMeta, setState, setInteraction, setVoteChips, setStage, clearStageHistory, setConsole, setEndView, getEndReviewInfo,
    setStereoPortrait, markStereoDirty,
    setFrameHook(fn) { frameHook = typeof fn === 'function' ? fn : null; },
    refreshStereo() { applyStereoMode(); },
    setLiteCanvas(canvas) {
      liteCanvas = canvas || null;
      if (!liteCanvas) { liteReadyChar = ''; liteFrames = 0; }
    },
    setLiteReady(char, n = 0) {
      if (char && n > 0) {
        const sameChar = liteReadyChar === char;
        liteReadyChar = char; liteFrames = n;
        if (!sameChar && stageView.char === char && stageView.mode === 'speech') drawStageOrb();
      } else { liteReadyChar = ''; liteFrames = 0; }
    },
    setConsolePreview(on) {
      if (xrPresenting) return;
      consoleGroup.visible = !!on || consolePreview;
      const endShow = !!endModel && consoleGroup.visible;
      endGroup.visible = endShow;
      applyConsolePose(consoleGroup.visible ? (endShow ? CONSOLE_END_PREVIEW : CONSOLE_DESKTOP_PREVIEW) : CONSOLE_HOME);
      if (endShow) {
        applyEndPose(END_DESKTOP_PREVIEW);
        drawEndView();
        endDrawn = true;
      } else {
        endDrawn = false;
        endRegions = [];
      }
      if (consoleGroup.visible) drawConsole();
    },
    detectXRSupport, enterXR, exitXR,
    setOrbit(az, pol, dist) {
      if (typeof az === 'number') orbit.az = az;
      if (typeof pol === 'number') orbit.pol = clamp(pol, 0.34, 1.43);
      if (typeof dist === 'number') orbit.dist = clamp(dist, 3.8, 11.5);
      updateOrbitCamera();
    },
    debugState, debugSeatScreen, debugConsoleScreen, debugEndRegionScreen, debugDialogButtonScreen, debugDialogCenterScreen, debugConsoleCenterScreen: () => panelCenterScreen(consoleMesh), debugEndCenterScreen: () => panelCenterScreen(endMesh),
    dispose() {
      window.removeEventListener('resize', resize);
      renderer.setAnimationLoop(null);
      dom.removeEventListener('pointerdown', onPointerDown);
      dom.removeEventListener('pointermove', onPointerMove);
      dom.removeEventListener('pointerup', onPointerUp);
      dom.removeEventListener('pointerleave', onPointerLeave);
      dom.removeEventListener('wheel', onWheel);
      renderer.dispose();
    },
  };
}