import * as THREE from 'three';
import { MapControls } from 'three/addons/controls/MapControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { loadScene } from './data.js';
import { Environment } from './environment.js';
import { buildGround } from './layers/ground.js';
import { buildBuildings } from './layers/buildings.js';
import { buildRoads } from './layers/roads.js';
import { buildTrees } from './layers/trees.js';
import { LANDMARKS, VIEWS } from './landmarks.js';
import { createSite, bakeSite } from './sitemap.js';

const $ = (id) => document.getElementById(id);
const DEG = Math.PI / 180;
const params = new URLSearchParams(location.search);
// yield so the loading text can paint (timeout fallback: rAF is throttled in background tabs)
const nextFrame = () => new Promise((r) => { requestAnimationFrame(() => setTimeout(r, 0)); setTimeout(r, 120); });
const stage = async (text, pct) => { $('ldStage').textContent = text; $('ldBar').style.width = pct + '%'; await nextFrame(); };

// ------------------------------------------------------------------ renderer
const canvas = $('scene');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, +params.get('dpr') || 1.75));
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.shadowMap.autoUpdate = false;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(40, innerWidth / innerHeight, 10, 170000);
const env = new Environment(scene, renderer);

const size = renderer.getDrawingBufferSize(new THREE.Vector2());
const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(size.x, size.y, { type: THREE.HalfFloatType, samples: 4 }));
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(new THREE.Vector2(size.x, size.y), 0.2, 0.55, 1.0);
composer.addPass(bloom);
composer.addPass(new OutputPass());
// final display-space grade: a touch of saturation + contrast, and dithering against banding in the night sky
const grade = new ShaderPass({
  uniforms: { tDiffuse: { value: null }, uSat: { value: 1.14 }, uContrast: { value: 1.05 } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: `uniform sampler2D tDiffuse; uniform float uSat, uContrast; varying vec2 vUv;
    void main(){ vec3 c = texture2D(tDiffuse, vUv).rgb; float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      c = mix(vec3(l), c, uSat); c = (c - 0.5) * uContrast + 0.5;
      float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
      gl_FragColor = vec4(clamp(c + (n - 0.5) / 255.0, 0.0, 1.0), 1.0); }`,
});
composer.addPass(grade);

const labelRenderer = new CSS2DRenderer({ element: $('labels') });
labelRenderer.setSize(innerWidth, innerHeight);

const controls = new MapControls(camera, canvas);
Object.assign(controls, { enableDamping: true, dampingFactor: 0.085, minDistance: 140, maxDistance: 30000, maxPolarAngle: 84 * DEG, zoomToCursor: true, rotateSpeed: 0.55, autoRotateSpeed: 0.35 });

// ------------------------------------------------------------------ state
const layers = {};
let data;
let fly = null; // active camera tween
let timeTween = null;
let mode = { live: false, cycle: false, orbit: false };

// ------------------------------------------------------------------ camera helpers
function poseOf(v) {
  const [x, z] = data.lonLatToWorld(v.lon, v.lat);
  return { target: new THREE.Vector3(x, 0, z), r: v.range, theta: -v.heading * DEG, phi: (90 - v.pitch) * DEG };
}
function currentPose() {
  const s = new THREE.Spherical().setFromVector3(camera.position.clone().sub(controls.target));
  return { target: controls.target.clone(), r: s.radius, theta: s.theta, phi: s.phi };
}
function applyPose(p) {
  camera.position.setFromSphericalCoords(p.r, p.phi, p.theta).add(p.target);
  controls.target.copy(p.target);
  camera.lookAt(p.target);
}
/** view = { lon, lat, range, heading, pitch } — any omitted field keeps its current value */
function flyTo(view, duration = 2.6) {
  const from = currentPose();
  const cur = { range: from.r, heading: -from.theta / DEG, pitch: 90 - from.phi / DEG, ...(() => { const [lon, lat] = data.worldToLonLat(from.target.x, from.target.z); return { lon, lat }; })() };
  const to = poseOf({ ...cur, ...view });
  to.theta = from.theta + ((((to.theta - from.theta) % (2 * Math.PI)) + 3 * Math.PI) % (2 * Math.PI)) - Math.PI;
  if (duration <= 0) { applyPose(to); controls.update(); return; }
  // rise a little on long hops so the move reads as one gesture
  const hop = Math.min(1, from.target.distanceTo(to.target) / 6000);
  fly = { from, to, t: 0, duration, hop };
}
function stepFly(dt) {
  if (!fly) return;
  fly.t = Math.min(1, fly.t + dt / fly.duration);
  const k = fly.t < 0.5 ? 4 * fly.t ** 3 : 1 - (-2 * fly.t + 2) ** 3 / 2;
  const { from, to } = fly;
  const r = Math.exp(THREE.MathUtils.lerp(Math.log(from.r), Math.log(to.r), k)) * (1 + 0.35 * fly.hop * Math.sin(Math.PI * k));
  applyPose({ target: from.target.clone().lerp(to.target, k), r, theta: THREE.MathUtils.lerp(from.theta, to.theta, k), phi: THREE.MathUtils.lerp(from.phi, to.phi, k) });
  if (fly.t >= 1) fly = null;
}
for (const ev of ['pointerdown', 'wheel']) canvas.addEventListener(ev, () => { fly = null; setActiveView(null); }, { passive: true });

// ------------------------------------------------------------------ time of day
const phaseName = (hour, e) => (e > 0.32 ? '白天' : e > 0.05 ? (hour < 12 ? '清晨' : '傍晚') : e > -0.16 ? (hour < 12 ? '黎明' : '黄昏') : '夜晚');
function setTime(hour, { animate = false } = {}) {
  if (animate) {
    let d = ((((hour - env.hour) % 24) + 36) % 24) - 12; // shortest way round the clock
    timeTween = { from: env.hour, d, t: 0, duration: 1.2 + Math.abs(d) * 0.28 };
    return;
  }
  env.setTime(hour);
  const h = Math.floor(env.hour), m = Math.floor((env.hour - h) * 60);
  $('sceneTime').textContent = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  $('scenePhase').textContent = phaseName(env.hour, env.elevation);
  $('timeSlider').value = env.hour;
  bloom.strength = THREE.MathUtils.lerp(0.08, 0.42, env.night);
  bloom.threshold = THREE.MathUtils.lerp(1.3, 0.72, env.night);
  bloom.radius = THREE.MathUtils.lerp(0.4, 0.62, env.night);
}
const wibHour = () => ((Date.now() / 3600000 + 7) % 24);
function setMode(name, on) {
  mode[name] = on;
  if (name === 'live' && on) { mode.cycle = false; timeTween = null; setTime(wibHour(), { animate: true }); }
  if (name === 'cycle' && on) { mode.live = false; timeTween = null; }
  controls.autoRotate = mode.orbit;
  for (const b of document.querySelectorAll('#timeChips [data-mode]')) b.classList.toggle('on', !!mode[b.dataset.mode]);
}

// ------------------------------------------------------------------ labels & markers
const labelItems = [];
function makeLabel({ name, sub, tier = 2, lon, lat, color, marker = false }) {
  const el = document.createElement('div');
  el.className = `lm t${tier}${marker ? ' marker' : ''}`;
  if (color) el.style.setProperty('--mk', color);
  const card = document.createElement('div'); card.className = 'lm-card';
  const n = document.createElement('span'); n.className = 'lm-name'; n.textContent = name; card.append(n);
  if (sub) { const s = document.createElement('span'); s.className = 'lm-sub'; s.textContent = sub; card.append(s); }
  const stem = document.createElement('i'); stem.className = 'lm-stem';
  const dot = document.createElement('i'); dot.className = 'lm-dot';
  el.append(card, stem, dot);
  const obj = new CSS2DObject(el);
  obj.center.set(0.5, 1);
  const [x, z] = data.lonLatToWorld(lon, lat);
  obj.position.set(x, 0, z);
  layers.labels.add(obj);
  const item = { obj, el, tier: marker ? 0 : tier, w: Math.max(name.length, (sub || '').length * 0.8) * (tier === 1 ? 11 : 8) + 34, h: (sub ? 46 : 32) + (tier === 1 ? 84 : tier === 3 ? 30 : 50) };
  labelItems.push(item);
  return item;
}
const _v = new THREE.Vector3();
let _hud = null;
function hudRects() {
  if (!_hud) _hud = [...document.querySelectorAll('.hud')].filter((el) => !document.body.classList.contains('clean') || el.classList.contains('brand')).map((el) => { const r = el.getBoundingClientRect(); return { x0: r.left - 8, x1: r.right + 8, y0: r.top - 8, y1: r.bottom + 8 }; }).filter((r) => r.x1 > r.x0 + 16);
  return _hud.slice();
}
addEventListener('resize', () => { _hud = null; });
const TIER_RANGE = [Infinity, Infinity, 12500, 5200];
function updateLabels() {
  if (!layers.labels?.visible) return;
  // HUD panels count as occupied space so labels never slide underneath them
  const placed = hudRects();
  const cand = [];
  for (const it of labelItems) {
    const d = camera.position.distanceTo(it.obj.position);
    _v.copy(it.obj.position).project(camera);
    const ok = d < TIER_RANGE[it.tier] && _v.z < 1 && Math.abs(_v.x) < 1.1 && Math.abs(_v.y) < 1.1;
    if (!ok) { it.el.classList.add('hide'); continue; }
    it.sx = (_v.x * 0.5 + 0.5) * innerWidth; it.sy = (-_v.y * 0.5 + 0.5) * innerHeight; it.d = d;
    cand.push(it);
  }
  cand.sort((a, b) => a.tier - b.tier || a.d - b.d);
  for (const it of cand) {
    const r = { x0: it.sx - it.w / 2, x1: it.sx + it.w / 2, y0: it.sy - it.h, y1: it.sy - it.h + (it.h > 80 ? 46 : 34) };
    const hit = placed.some((p) => r.x0 < p.x1 && r.x1 > p.x0 && r.y0 < p.y1 && r.y1 > p.y0);
    it.el.classList.toggle('hide', hit);
    if (!hit) placed.push(r);
  }
}
/** Business-layer hook: drop a pulsing marker with a label. Returns { remove() }. */
function addMarker(lon, lat, { label = '', sub = '', color = '#ffbe73' } = {}) {
  const item = makeLabel({ name: label, sub, tier: 2, lon, lat, color, marker: true });
  return { object: item.obj, remove() { layers.labels.remove(item.obj); item.el.remove(); labelItems.splice(labelItems.indexOf(item), 1); } };
}

// ------------------------------------------------------------------ HUD
function setActiveView(id) { for (const b of document.querySelectorAll('#views button')) b.classList.toggle('on', b.dataset.id === id); }
function buildHud() {
  for (const v of VIEWS) {
    const b = document.createElement('button'); b.dataset.id = v.id;
    b.innerHTML = `<span>${v.label}</span><small>${v.en}</small>`;
    b.onclick = () => { flyTo(v); setActiveView(v.id); };
    $('views').append(b);
  }
  const LAYER_UI = [['buildings', '建筑'], ['roads', '道路车流'], ['trees', '植被'], ['labels', '地标标注'], ['shadows', '阴影']];
  for (const [key, text] of LAYER_UI) {
    const l = document.createElement('label'); l.innerHTML = `<span>${text}</span><input type="checkbox" checked />`;
    l.querySelector('input').onchange = (e) => {
      if (key === 'shadows') { env.sun.castShadow = e.target.checked; renderer.shadowMap.needsUpdate = true; }
      else { layers[key].visible = e.target.checked; renderer.shadowMap.needsUpdate = true; if (key === 'labels') $('labels').style.display = e.target.checked ? '' : 'none'; }
    };
    $('layers').append(l);
  }
  $('timeSlider').oninput = (e) => { setMode('live', false); setMode('cycle', false); timeTween = null; setTime(+e.target.value); };
  for (const b of document.querySelectorAll('#timeChips button')) {
    b.onclick = () => {
      if (b.dataset.mode) setMode(b.dataset.mode, !mode[b.dataset.mode]);
      else { setMode('live', false); setMode('cycle', false); setTime(+b.dataset.t, { animate: true }); }
    };
  }
  $('compass').onclick = () => flyTo({ heading: 0 }, 1.2);
  const fmtT = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const fmtD = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' });
  const tick = () => { const now = new Date(); $('wibTime').textContent = fmtT.format(now); $('wibDate').textContent = fmtD.format(now); };
  tick(); setInterval(tick, 1000);

  const ray = new THREE.Raycaster(), ground = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), hit = new THREE.Vector3(), ndc = new THREE.Vector2();
  canvas.addEventListener('pointermove', (e) => {
    ndc.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    if (ray.ray.intersectPlane(ground, hit)) {
      const [lon, lat] = data.worldToLonLat(hit.x, hit.z);
      $('coords').textContent = `${Math.abs(lat).toFixed(5)}°${lat < 0 ? 'S' : 'N'}  ${lon.toFixed(5)}°E`;
    }
  });
  addEventListener('keydown', (e) => { if (e.key === 'h' || e.key === 'H') { document.body.classList.toggle('clean'); _hud = null; } });
  if (params.has('clean')) document.body.classList.add('clean');
}

// ------------------------------------------------------------------ boot
async function boot() {
  await stage('正在加载场景数据…', 4);
  data = await loadScene((p) => { $('ldBar').style.width = 4 + p * 30 + '%'; });
  const site = createSite(data);
  await stage('生成陆地与海域…', 38);
  scene.add((layers.ground = buildGround(data, env, site)));
  await stage('生成道路网络…', 50);
  scene.add((layers.roads = buildRoads(data, env, site)));
  await stage('生成建筑群…', 60);
  scene.add((layers.buildings = buildBuildings(data, env, site)));
  await stage('烘焙场地贴图…', 78);
  bakeSite(renderer, site, {
    land: [layers.ground.userData.land], water: layers.ground.userData.water,
    roads: layers.roads.userData.flatMeshes, buildings: layers.buildings.children,
  });
  await stage('种植红树林与绿化…', 84);
  scene.add((layers.trees = buildTrees(data, site)));
  await stage('布置地标与灯光…', 92);
  scene.add((layers.labels = new THREE.Group()));
  for (const lm of LANDMARKS) makeLabel(lm);
  buildHud();
  $('stats').textContent = `${layers.buildings.userData.count.toLocaleString()} 栋建筑 · ${(data.get('lineMeta').length / 4).toLocaleString()} 段道路/水系 · ${layers.trees.userData.count.toLocaleString()} 株植被`;

  const startView = VIEWS.find((v) => v.id === params.get('view')) || VIEWS[0];
  applyPose(poseOf({ ...startView, range: startView.range * (params.has('view') ? 1 : 1.35), heading: startView.heading - (params.has('view') ? 0 : 14) }));
  controls.update();
  setTime(params.has('t') ? +params.get('t') : 16.6);
  if (params.get('mode')) setMode(params.get('mode'), true);
  await stage('编译着色器…', 97);
  env.update(0, camera, controls.target, camera.position.distanceTo(controls.target));
  composer.render();
  await stage('就绪', 100);
  $('loading').classList.add('done');
  if (!params.has('view')) { flyTo(startView, 4.5); setActiveView(startView.id); }

  window.PIK = { THREE, scene, camera, controls, renderer, env, layers, data, site, flyTo, setTime, setMode, addMarker, views: VIEWS, lonLatToWorld: data.lonLatToWorld, worldToLonLat: data.worldToLonLat };
  renderer.setAnimationLoop(frame);
}

// ------------------------------------------------------------------ frame loop
const clock = new THREE.Clock();
let fpsT = 0, fpsN = 0, lastLive = 0;
function frame() {
  const dt = Math.min(clock.getDelta(), 0.1), t = clock.elapsedTime;
  if (timeTween) {
    timeTween.t = Math.min(1, timeTween.t + dt / timeTween.duration);
    const k = timeTween.t * timeTween.t * (3 - 2 * timeTween.t);
    setTime(timeTween.from + timeTween.d * k);
    if (timeTween.t >= 1) timeTween = null;
  } else if (mode.cycle) setTime(env.hour + (dt * 24) / 150);
  else if (mode.live && t - lastLive > 5) { lastLive = t; setTime(wibHour()); }

  if (fly) stepFly(dt); else controls.update(dt);
  // keep the focus point on the modelled area
  const c = data.meta.core, tg = controls.target;
  const cx = THREE.MathUtils.clamp(tg.x, c.x0 - 2500, c.x1 + 2500), cz = THREE.MathUtils.clamp(tg.z, c.z0 - 2500, c.z1 + 2500);
  if (cx !== tg.x || cz !== tg.z || tg.y !== 0) { camera.position.x += cx - tg.x; camera.position.z += cz - tg.z; camera.position.y -= tg.y; tg.set(cx, 0, cz); }
  if (camera.position.y < 25) camera.position.y = 25;
  const range = camera.position.distanceTo(tg);
  const near = THREE.MathUtils.clamp(range * 0.012, 3, 80);
  if (Math.abs(near - camera.near) / camera.near > 0.15) { camera.near = near; camera.updateProjectionMatrix(); }

  env.update(t, camera, tg, range);
  composer.render(dt);
  updateLabels();
  labelRenderer.render(scene, camera);
  $('compass').firstElementChild.style.transform = `rotate(${controls.getAzimuthalAngle() / DEG}deg)`;

  fpsN++; fpsT += dt;
  if (fpsT > 0.6) { $('fps').textContent = `${Math.round(fpsN / fpsT)} fps`; fpsN = fpsT = 0; }
}

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight); composer.setSize(innerWidth, innerHeight); labelRenderer.setSize(innerWidth, innerHeight);
});

boot().catch((err) => {
  console.error(err);
  $('loading').classList.add('error');
  $('ldStage').textContent = '加载失败：' + err.message;
});
