// Road network. Ground-level roads are flat ribbons (coplanar layer, no depth write); bridges and
// flyovers are real 3D decks lifted to their OSM layer, with parapets, a slab edge and piers.
// The surface shader draws pavements, kerbs, lane / edge / centre lines, zebra crossings, asphalt
// wear, patches and wheel tracks up close, plus moving traffic; at night street-light pools,
// head/tail lights and runway lighting. Street lamps are real poles (day) and glowing heads (night).
import * as THREE from 'three';
import { NOISE } from '../glsl.js';
import { buildRibbons, lineStarts } from './ribbons.js';
import { ORDER } from './ground.js';

const DAY = { 0: '#7d7f82', 1: '#74767a', 2: '#45484d', 3: '#484b50', 4: '#4c4f54', 5: '#56585c', 6: '#727272', 7: '#b3aa98', 20: '#47494e', 21: '#5f6166' };
// paint order: minor first, motorways last
const PRIORITY = { 21: 0, 20: 1, 6: 2, 7: 3, 5: 4, 4: 5, 3: 6, 2: 7, 1: 8, 0: 9 };
const WALK = { 2: 2.6, 3: 2.4, 4: 2.0, 5: 1.4 }; // pavement per side (m); motorways / service roads have none
const isBridge = (flags) => (flags & 1) && !(flags & 8);

const LAMP = { spacing: (cls) => (cls <= 2 ? 34 : cls <= 4 ? 38 : 44), height: (cls) => (cls <= 2 ? 10 : cls <= 4 ? 8.5 : 6.5) };

const ROAD_COLOR = /* glsl */ `
  float along = vRoad.x, side = vRoad.y, cls = vRoad.z;
  float oneway = step(1.5, vRoad.w), rnd = fract(vRoad.w);
  float halfW = vExt.x, walk = vExt.y, total = vExt.z;
  float sM = side * halfW, aM = abs(sM);
  float carH = halfW - walk;
  float fwS = fwidth(sM) + 1e-4, fwA = fwidth(along) + 1e-4, fwM = max(fwS, fwA);
  float isRoad = step(cls, 9.5), isRunway = step(19.5, cls) * step(cls, 20.5), isTaxi = step(20.5, cls);
  float motor = step(cls, 1.5), major = step(cls, 2.5), mid = step(2.5, cls) * step(cls, 4.5), minor = step(4.5, cls) * step(cls, 5.5);
  float lodF = 1.0 - smoothstep(0.25, 1.2, fwM);   // paint lines, cracks
  float lodM = 1.0 - smoothstep(1.0, 5.0, fwM);    // lanes, patches
  vec2 rp = vec2(along, sM);

  // ---- carriageway surface: asphalt (concrete slabs with joints on the toll roads)
  vec3 asph = diffuseColor.rgb;
  asph *= 0.92 + 0.16 * mix(0.5, vnoise(rp * vec2(0.08, 0.35) + rnd * 50.0), lodM);
  asph *= 0.94 + 0.10 * mix(0.5, vnoise(rp * 1.7 + rnd * 9.0), lodF);
  vec2 pc = vec2(along / 6.0, sM / 2.2); float pr = hash12(floor(pc) + rnd * 31.0);
  asph *= mix(1.0, mix(0.82, 1.12, hash12(floor(pc) + 7.0)), step(0.955, pr) * lodM * isRoad);   // repairs
  asph *= 1.0 - motor * 0.18 * lodF * smoothstep(2.42 - fwA, 2.5, abs(fract(along / 5.0) - 0.5) * 5.0); // slab joints
  // lanes
  float laneW = 3.3;
  float nS = max(1.0, floor(carH / laneW + 0.35));            // lanes per direction (two-way)
  float nL = max(1.0, floor(2.0 * carH / laneW + 0.35));      // lanes total (one-way)
  float lwS = carH / nS, lwL = 2.0 * carH / nL;
  float xL = mix(aM, sM + carH, oneway);                       // lateral coordinate from centre / left edge
  float lw = mix(lwS, lwL, oneway);
  float within = fract(xL / lw) * lw;
  // dark wheel tracks and oil drip line in each lane
  float tracks = exp(-pow((within - lw * 0.27) / 0.35, 2.0)) + exp(-pow((within - lw * 0.73) / 0.35, 2.0));
  float drip = exp(-pow((within - lw * 0.5) / 0.30, 2.0));
  // wheel paths polished lighter, oil drip line darker in the middle of each lane
  asph *= 1.0 + (tracks * 0.10 - drip * 0.12) * lodM * (major + mid + minor * 0.5) * (1.0 - motor * 0.5);
  // hairline cracks
  float cn = vnoise(rp * vec2(0.22, 0.8) + rnd * 20.0);
  float crack = aaLine(cn - 0.5, 0.015, fwidth(cn) * 0.8) * step(0.55, vnoise(rp * 0.05 + 3.0)) * (1.0 - motor);
  asph *= 1.0 - 0.18 * crack * lodF;

  // ---- markings
  float dash = step(fract(along / 8.0 + rnd), 0.4);
  float centreDouble = aaLine(aM - 0.18, 0.12, fwS);
  float centreDash = aaLine(aM, 0.12, fwS) * dash;
  float centre = (1.0 - oneway) * step(cls, 5.5) * mix(centreDash * step(2.5, cls), centreDouble, major) * step(2.8, carH * 2.0);
  float laneLine = aaLine(within - lw * step(lw * 0.5, within), 0.12, fwS) * dash * step(lw * 0.6, xL) * step(xL, mix(carH, 2.0 * carH, oneway) - lw * 0.6);
  float edgeLine = aaLine(aM - (carH - 0.35), 0.15, fwS) * step(cls, 4.5);
  // zebra crossings + stop line at way ends (OSM splits arterials at junctions)
  float endD = min(along, total - along);
  float zebraZone = step(2.0, endD) * step(endD, 6.0) * step(1.5, cls) * step(cls, 5.5) * step(45.0, total);
  float zebra = zebraZone * step(0.5, fract(sM / 1.1)) * step(aM, carH - 0.4);
  float stopL = aaLine(endD - 7.0, 0.4, fwA) * step(1.5, cls) * step(cls, 5.5) * step(45.0, total) * step(aM, carH - 0.3);
  float paint = clamp(centre + laneLine * step(cls, 4.5) + edgeLine + zebra + stopL, 0.0, 1.0) * isRoad * step(aM, carH);
  float worn = 0.65 + 0.35 * vnoise(rp * vec2(0.7, 3.0) + 2.0);
  asph = mix(asph, vec3(0.78, 0.78, 0.76) * worn, paint * lodF);
  asph = mix(asph, asph * 0.5 + vec3(0.30) * 0.5, paint * (1.0 - lodF) * 0.15);
  float rwy = isRunway * (aaLine(aM, 0.9 / max(halfW, 1.0) * halfW, fwS) * step(fract(along / 60.0), 0.5) + aaLine(aM - (halfW - 1.5), 1.0, fwS));
  asph = mix(asph, vec3(0.80), rwy * mix(0.3, 0.9, lodF));

  // ---- pavement, kerb and gutter
  float onWalk = smoothstep(carH - fwS, carH + fwS, aM) * step(0.05, walk) * isRoad;
  vec2 tile = abs(fract(vec2(along, aM) / 0.6) - 0.5) * 0.6;
  vec3 pv = S(vec3(0.66, 0.64, 0.60)) * (0.9 + 0.14 * mix(0.5, vnoise(rp * 2.3 + rnd * 3.0), lodF));
  pv *= 1.0 - 0.12 * lodF * (1.0 - smoothstep(0.0, 0.03 + fwM, min(tile.x, tile.y)));
  pv = mix(pv, S(vec3(0.50, 0.48, 0.45)), smoothstep(0.55, 0.75, vnoise(rp * vec2(0.15, 0.6) + 5.0)) * 0.35); // grime
  float kerb = aaLine(aM - (carH + 0.12), 0.24, fwS) * step(0.05, walk);
  pv = mix(pv, S(vec3(0.80, 0.79, 0.76)), kerb * mix(0.5, 1.0, lodF));
  float gutter = smoothstep(carH - 0.6, carH - 0.05, aM) * (1.0 - onWalk) * step(0.05, walk);
  asph *= 1.0 - 0.18 * gutter * lodM;
  vec3 surf = mix(asph, pv, onWalk);

  // ---- traffic
  float density = (motor * 0.55 + major * 0.25 + mid * 0.26 + minor * 0.06) * uTraffic * isRoad;
  float speed = motor * 26.0 + (major - motor) * 17.0 + mid * 12.0 + minor * 6.5;
  const float spacing = 26.0;
  float laneSide = mix(step(0.0, side), 1.0, oneway);
  float dirS = mix(laneSide * 2.0 - 1.0, 1.0, oneway);
  float laneId = floor(xL / lw);
  float cpos = (along * dirS - uTime * speed * (0.85 + 0.3 * hash12(vec2(laneId, rnd)))) / spacing + rnd * 61.0 + laneSide * 0.43 + laneId * 0.37;
  float cidx = floor(cpos), cfr = fract(cpos), fwC = fwA / spacing;
  float has = step(hash12(vec2(cidx, rnd * 113.0 + laneSide * 7.0 + laneId * 3.0)), density) * (1.0 - onWalk) * step(lw * 0.5, mix(carH, 2.0 * carH, oneway) - laneId * lw);
  float pr2 = hash12(vec2(cidx * 3.1, rnd * 17.0 + laneId));
  float truck = step(0.9, pr2) * (motor + major);
  float carLen = mix(4.6, 11.0, truck) / spacing;
  float carHalfW = mix(0.9, 1.25, truck);
  float lat = abs(within - lw * 0.5);
  float body = smoothstep(0.0, fwC, cfr) * (1.0 - smoothstep(carLen, carLen + fwC, cfr)) * (1.0 - smoothstep(carHalfW - fwS, carHalfW + fwS, lat)) * has;
  float carLod = 1.0 - smoothstep(0.08, 0.40, fwC);
  vec3 paintC = mix(vec3(0.82), mix(vec3(0.05), vec3(0.45, 0.06, 0.05), step(0.80, pr2)), step(0.45, pr2));
  paintC = mix(paintC, vec3(0.62, 0.62, 0.60), truck);
  // windscreen / roof split up close
  float rel = mix(cfr / carLen, 1.0 - cfr / carLen, step(0.0, dirS));
  float glass = step(0.22, rel) * step(rel, 0.36) * (1.0 - truck) * lodF;
  paintC = mix(paintC, vec3(0.03, 0.04, 0.05), glass * 0.9);
  surf = mix(surf, paintC, body * carLod);
  diffuseColor.rgb = surf;
`;

const ROAD_EMISSIVE = /* glsl */ `
  if (uNight > 0.001) {
    // street-light pools centred on the lamp heads at the kerb (same placement as the lamp sprites)
    float lampSpacing = cls < 2.5 ? 34.0 : cls < 4.5 ? 38.0 : 44.0;
    float kk = floor(along / lampSpacing + rnd);
    float lp = (along / lampSpacing + rnd - kk - 0.5) * lampSpacing;
    float lampSide = cls < 4.5 ? sign(sM + 1e-3) : (mod(kk, 2.0) < 0.5 ? 1.0 : -1.0);
    float dl = sM - lampSide * (carH + 0.4);
    float pool = exp(-(lp * lp + dl * dl * 0.7) / 70.0);
    float lampLod = 1.0 - smoothstep(4.0, 15.0, fwA);
    float lampI = major + mid * 0.75 + minor * 0.5 + step(5.5, cls) * 0.12;
    vec3 lampC = mix(vec3(1.0, 0.74, 0.48), vec3(1.0, 0.60, 0.30), major);
    vec3 e = lampC * lampI * isRoad * diffuseColor.rgb * mix(0.42, pool * 3.4 + 0.12, lampLod);
    // head / tail lights
    float head = smoothstep(carLen - fwC - 0.01, carLen, cfr) * exp(-max(cfr - carLen, 0.0) * spacing / 6.5);
    float tail = max(1.0 - smoothstep(0.0, 0.05 + fwC, cfr), smoothstep(0.955, 1.0, cfr) * 0.5);
    float wide = 1.0 - smoothstep(carHalfW - 0.2, carHalfW + 0.3, lat);
    e += has * wide * carLod * (vec3(1.0, 0.94, 0.82) * head * 0.9 * (1.0 - smoothstep(0.4, 1.0, lat / carHalfW)) + vec3(1.0, 0.05, 0.02) * tail * 1.4);
    e += density * (1.0 - onWalk) * (1.0 - carLod) * vec3(1.0, 0.55, 0.32) * 0.16;
    // runway edge + centre lights, blue taxiway edges
    float dotLod = 1.0 - smoothstep(6.0, 22.0, fwA);
    float bead = smoothstep(0.42, 0.1, abs(fract(along / 60.0) - 0.5) * 60.0 / 6.0);
    float edge = smoothstep(halfW - 2.0, halfW - 1.0, aM);
    e += isRunway * (edge * vec3(1.0, 0.95, 0.85) * 1.6 + (1.0 - smoothstep(0.4, 0.9, aM)) * vec3(1.0, 0.9, 0.7) * 0.9) * mix(0.16, bead, dotLod);
    e += isTaxi * edge * vec3(0.15, 0.4, 1.0) * mix(0.2, bead, dotLod) * 1.3;
    totalEmissiveRadiance += e * uNight;
  }
`;

function roadMaterial(env, { depthWrite }) {
  const U = env.uniforms;
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0, depthWrite });
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, { uNight: U.uNight, uTime: U.uTime, uTraffic: U.uTraffic });
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aRoad; attribute vec3 aExt; varying vec4 vRoad; varying vec3 vExt;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvRoad = aRoad; vExt = aExt;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec4 vRoad; varying vec3 vExt; uniform float uNight, uTime, uTraffic;\n${NOISE}
        vec3 S(vec3 c){ return c * c; }
        float aaLine(float x, float w, float fw){ return 1.0 - smoothstep(w * 0.5 - fw, w * 0.5 + fw, abs(x)); }`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${ROAD_COLOR}`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(0.82, 0.95, onWalk);')
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${ROAD_EMISSIVE}`);
  };
  return mat;
}

function ribbonGeometry(rib, DAYLUT) {
  const nv = rib.xz.length / 2;
  const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), col = new Float32Array(nv * 3);
  for (let i = 0; i < nv; i++) {
    pos[i * 3] = rib.xz[i * 2]; pos[i * 3 + 1] = rib.y ? rib.y[i] : 0; pos[i * 3 + 2] = rib.xz[i * 2 + 1]; nor[i * 3 + 1] = 1;
    const c = DAYLUT[rib.attr[i * 4 + 2]]; col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('aRoad', new THREE.BufferAttribute(rib.attr, 4));
  g.setAttribute('aExt', new THREE.BufferAttribute(rib.ext, 3));
  g.setIndex(new THREE.BufferAttribute(rib.index, 1));
  return g;
}

/** deck height profile of every bridge line (keeps height where bridge segments join) */
function bridgeProfiles(meta, xy) {
  const n = meta.length / 4, starts = lineStarts(meta);
  const key = (x, z) => `${Math.round(x * 2)},${Math.round(z * 2)}`;
  const ends = new Map();
  const info = new Map();
  for (let i = 0; i < n; i++) {
    const cls = meta[i * 4], np = meta[i * 4 + 1], flags = meta[i * 4 + 3];
    if (!(cls <= 7) || !isBridge(flags) || np < 2) continue;
    const s = starts[i] * 2;
    let total = 0; for (let j = 0; j < np - 1; j++) total += Math.hypot(xy[s + j * 2 + 2] - xy[s + j * 2], xy[s + j * 2 + 3] - xy[s + j * 2 + 1]);
    const layer = Math.max(1, (flags >> 4) & 3);
    // canal crossings in the estates are short, low humps; arterials / long spans are flyovers
    const fly = cls <= 2 || total > 140;
    const H = fly ? 6.8 * layer : total > 45 ? 3.2 : 1.6;
    const ka = key(xy[s], xy[s + 1]), kb = key(xy[s + (np - 1) * 2], xy[s + (np - 1) * 2 + 1]);
    info.set(i, { H, fly, total, ka, kb });
    ends.set(ka, (ends.get(ka) || 0) + 1); ends.set(kb, (ends.get(kb) || 0) + 1);
  }
  for (const b of info.values()) { b.keepA = b.fly && ends.get(b.ka) > 1; b.keepB = b.fly && ends.get(b.kb) > 1; }
  const height = (i, along, total) => {
    const b = info.get(i); if (!b) return 0;
    if (!b.fly) return 0.25 + (b.H - 0.25) * Math.pow(Math.sin(Math.PI * THREE.MathUtils.clamp(along / total, 0, 1)), 0.6);
    const ramp = Math.min(total * 0.4, b.H * 11);
    const ka = b.keepA ? 1 : THREE.MathUtils.smoothstep(along, 0, ramp), kb = b.keepB ? 1 : THREE.MathUtils.smoothstep(total - along, 0, ramp);
    return 0.25 + (b.H - 0.25) * Math.min(ka, kb);
  };
  return { info, height };
}

export function buildRoads(data, env) {
  const lines = { meta: data.get('lineMeta'), xy: data.get('lineXY') };
  const DAYLUT = {}; for (const k in DAY) DAYLUT[k] = new THREE.Color(DAY[k]);
  const opts = {
    priority: (cls, flags) => PRIORITY[cls] + (flags & 8 ? -20 : 0),
    width: (cls, flags, w) => (flags & 8 ? Math.max(w * 2.2, 26) : w),
    walk: (cls, flags) => (flags & 8 ? 0 : WALK[cls] || 0) * (isBridge(flags) ? 0.6 : 1),
  };
  const group = new THREE.Group();

  // ---- ground-level network (flat layer)
  const rib = buildRibbons(lines, (cls, flags) => (cls <= 7 || cls === 20 || cls === 21) && !isBridge(flags), opts);
  const flatMesh = new THREE.Mesh(ribbonGeometry(rib, DAYLUT), roadMaterial(env, { depthWrite: false }));
  flatMesh.renderOrder = ORDER.roads; flatMesh.frustumCulled = false; flatMesh.receiveShadow = true; flatMesh.matrixAutoUpdate = false;
  group.add(flatMesh);

  // ---- bridges and flyovers (3D)
  const prof = bridgeProfiles(lines.meta, lines.xy);
  const brib = buildRibbons(lines, (cls, flags) => cls <= 7 && isBridge(flags), { ...opts, height: prof.height });
  const deck = new THREE.Mesh(ribbonGeometry(brib, DAYLUT), roadMaterial(env, { depthWrite: true }));
  deck.castShadow = deck.receiveShadow = true; deck.matrixAutoUpdate = false; deck.frustumCulled = false;
  group.add(deck);
  group.add(bridgeStructure(brib, prof, lines));

  // ---- street lamps
  group.add(buildLamps(lines, opts, prof, env));

  group.userData = { flatMeshes: [flatMesh, deck] };
  return group;
}

/** parapets + slab edge along each deck side, slab underside, and piers under flyovers */
function bridgeStructure(brib, prof, lines) {
  const nv = brib.xz.length / 2;
  const P = [], N = [], I = [];
  // emit a quad whose winding faces n
  const quad = (a, b, c, d, n) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx;
    if (fx * n[0] + fy * n[1] + fz * n[2] < 0) { const t = b; b = d; d = t; }
    const o = P.length / 3; P.push(...a, ...b, ...c, ...d); for (let q = 0; q < 4; q++) N.push(...n); I.push(o, o + 1, o + 2, o, o + 2, o + 3);
  };
  // vertices come in (left, right) pairs per polyline point; consecutive pairs of the same line form a segment
  const pierM = [];
  const along = (v) => brib.attr[v * 4];
  for (let v = 0; v + 3 < nv; v += 2) {
    if (along(v + 2) <= along(v)) continue; // next line starts
    for (const [s0, s1, out] of [[v, v + 2, 1], [v + 1, v + 3, -1]]) {
      const ax = brib.xz[s0 * 2], az = brib.xz[s0 * 2 + 1], bx = brib.xz[s1 * 2], bz = brib.xz[s1 * 2 + 1];
      const ay = brib.y[s0], by = brib.y[s1];
      let nx = bz - az, nz = -(bx - ax); const l = Math.hypot(nx, nz) || 1; nx /= l; nz /= l;
      // make the normal point away from the deck centre
      const cx = (brib.xz[(v) * 2] + brib.xz[(v + 1) * 2]) / 2, cz = (brib.xz[(v) * 2 + 1] + brib.xz[(v + 1) * 2 + 1]) / 2;
      if ((ax - cx) * nx + (az - cz) * nz < 0) { nx = -nx; nz = -nz; }
      const th = Math.min(1.3, ay * 0.6 + 0.2), tb = Math.min(1.3, by * 0.6 + 0.2), rail = 1.05;
      // outer face (slab edge + parapet), inner parapet face, parapet top
      const w = 0.3, ix = -nx * w, iz = -nz * w;
      if (out > 0) quad([ax, ay - th, az], [bx, by - tb, bz], [bx, by + rail, bz], [ax, ay + rail, az], [nx, 0, nz]);
      else quad([bx, by - tb, bz], [ax, ay - th, az], [ax, ay + rail, az], [bx, by + rail, bz], [nx, 0, nz]);
      if (out > 0) quad([bx + ix, by, bz + iz], [ax + ix, ay, az + iz], [ax + ix, ay + rail, az + iz], [bx + ix, by + rail, bz + iz], [-nx, 0, -nz]);
      else quad([ax + ix, ay, az + iz], [bx + ix, by, bz + iz], [bx + ix, by + rail, bz + iz], [ax + ix, ay + rail, az + iz], [-nx, 0, -nz]);
      quad([ax, ay + rail, az], [bx, by + rail, bz], [bx + ix, by + rail, bz + iz], [ax + ix, ay + rail, az + iz], [0, 1, 0]);
    }
    // underside
    const L0 = v, R0 = v + 1, L1 = v + 2, R1 = v + 3, Y = (k) => brib.y[k] - Math.min(1.3, brib.y[k] * 0.6 + 0.2);
    quad([brib.xz[L0 * 2], Y(L0), brib.xz[L0 * 2 + 1]], [brib.xz[R0 * 2], Y(R0), brib.xz[R0 * 2 + 1]], [brib.xz[R1 * 2], Y(R1), brib.xz[R1 * 2 + 1]], [brib.xz[L1 * 2], Y(L1), brib.xz[L1 * 2 + 1]], [0, -1, 0]);
    // piers every ~32 m under decks higher than 3 m
    const a0 = along(v), a1 = along(v + 2);
    for (let a = Math.ceil(a0 / 32) * 32; a < a1; a += 32) {
      const t = (a - a0) / (a1 - a0);
      const y = brib.y[v] + (brib.y[v + 2] - brib.y[v]) * t;
      if (y < 3.2) continue;
      const mx = ((brib.xz[L0 * 2] + brib.xz[R0 * 2]) * (1 - t) + (brib.xz[L1 * 2] + brib.xz[R1 * 2]) * t) / 2;
      const mz = ((brib.xz[L0 * 2 + 1] + brib.xz[R0 * 2 + 1]) * (1 - t) + (brib.xz[L1 * 2 + 1] + brib.xz[R1 * 2 + 1]) * t) / 2;
      const wdt = Math.hypot(brib.xz[L0 * 2] - brib.xz[R0 * 2], brib.xz[L0 * 2 + 1] - brib.xz[R0 * 2 + 1]);
      const ang = Math.atan2(brib.xz[L1 * 2 + 1] - brib.xz[L0 * 2 + 1], brib.xz[L1 * 2] - brib.xz[L0 * 2]);
      pierM.push([mx, mz, y - 1.3, wdt, ang]);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  g.setIndex(I);
  const concrete = new THREE.MeshStandardMaterial({ color: '#a9a7a1', roughness: 0.9 });
  const group = new THREE.Group();
  const shell = new THREE.Mesh(g, concrete);
  shell.castShadow = shell.receiveShadow = true; shell.matrixAutoUpdate = false; shell.frustumCulled = false;
  group.add(shell);
  // piers: a column with a hammerhead cap
  const col = new THREE.CylinderGeometry(0.9, 1.0, 1, 10).translate(0, 0.5, 0);
  const piers = new THREE.InstancedMesh(col, concrete, pierM.length);
  const caps = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1.1, 1).translate(0, -0.55, 0), concrete, pierM.length);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
  pierM.forEach(([x, z, h, w, a], k) => {
    q.setFromAxisAngle(up, -a);
    piers.setMatrixAt(k, m.compose(new THREE.Vector3(x, 0, z), q, new THREE.Vector3(w > 14 ? 1.4 : 1, h, w > 14 ? 1.4 : 1)));
    caps.setMatrixAt(k, m.compose(new THREE.Vector3(x, h, z), q, new THREE.Vector3(1.6, 1, w * 0.85)));
  });
  for (const im of [piers, caps]) { im.castShadow = im.receiveShadow = true; im.computeBoundingSphere(); group.add(im); }
  return group;
}

/** lamp poles (daytime detail) and lamp heads (night glow), spaced exactly like the shader pools */
function buildLamps(lines, opts, prof, env) {
  const { meta, xy } = lines, n = meta.length / 4, starts = lineStarts(meta);
  const heads = [], poles = [];
  for (let i = 0; i < n; i++) {
    const cls = meta[i * 4], np = meta[i * 4 + 1], flags = meta[i * 4 + 3];
    if (cls > 5 || (flags & 8) || np < 2) continue;
    const width = opts.width(cls, flags, meta[i * 4 + 2] / 10), walk = opts.walk(cls, flags), carH = width / 2;
    const rnd = ((Math.imul(i + 1, 2654435761) >>> 0) / 4294967296) * 0.999;
    const sp = LAMP.spacing(cls), H = LAMP.height(cls), s = starts[i] * 2;
    let total = 0; for (let j = 0; j < np - 1; j++) total += Math.hypot(xy[s + j * 2 + 2] - xy[s + j * 2], xy[s + j * 2 + 3] - xy[s + j * 2 + 1]);
    const bridge = isBridge(flags);
    let a0 = 0;
    for (let j = 0; j < np - 1; j++) {
      const ax = xy[s + j * 2], az = xy[s + j * 2 + 1], dx = xy[s + j * 2 + 2] - ax, dz = xy[s + j * 2 + 3] - az, L = Math.hypot(dx, dz) || 1e-6;
      const ux = dx / L, uz = dz / L, nx = uz, nz = -ux; // left of travel
      for (let k = Math.ceil(a0 / sp + rnd - 0.5); (k + 0.5 - rnd) * sp < a0 + L; k++) {
        const a = (k + 0.5 - rnd) * sp; if (a < a0) continue;
        const t = a - a0, x = ax + ux * t, z = az + uz * t;
        const base = bridge ? prof.height(i, a, total) : 0;
        const sides = cls <= 4 ? [1, -1] : [k % 2 === 0 ? 1 : -1];
        for (const sd of sides) {
          const off = carH + (walk > 0 ? 0.4 : 0.6);
          const px = x + nx * sd * off, pz = z + nz * sd * off;
          // the arm reaches 1.6 m over the carriageway
          heads.push(px - nx * sd * 1.6, base + H, pz - nz * sd * 1.6, cls <= 2 ? 1 : cls <= 4 ? 0.8 : 0.6);
          if (cls <= 5) poles.push(px, base, pz, H, Math.atan2(-nz * sd, -nx * sd));
        }
      }
      a0 += L;
    }
  }
  const group = new THREE.Group();
  // poles: slim mast (scaled to height) + outreach arm with luminaire (unscaled, at the top)
  const mast = new THREE.CylinderGeometry(0.07, 0.11, 1, 5).translate(0, 0.5, 0);
  const top = mergeGeos([new THREE.BoxGeometry(1.7, 0.08, 0.1).translate(0.85, 0, 0), new THREE.BoxGeometry(0.6, 0.12, 0.28).translate(1.55, -0.02, 0)]);
  const steel = new THREE.MeshStandardMaterial({ color: '#7c8086', roughness: 0.55, metalness: 0.4 });
  const np = poles.length / 5;
  const pm = new THREE.InstancedMesh(mast, steel, np), am = new THREE.InstancedMesh(top, steel, np);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0), v = new THREE.Vector3(), sc = new THREE.Vector3();
  for (let k = 0; k < np; k++) {
    const o = k * 5, H = poles[o + 3];
    q.setFromAxisAngle(up, -poles[o + 4]);
    pm.setMatrixAt(k, m.compose(v.set(poles[o], poles[o + 1], poles[o + 2]), q, sc.set(1, H, 1)));
    am.setMatrixAt(k, m.compose(v.set(poles[o], poles[o + 1] + H, poles[o + 2]), q, sc.set(1, 1, 1)));
  }
  for (const im of [pm, am]) { im.castShadow = true; im.computeBoundingSphere(); group.add(im); }

  // heads: additive point sprites, night only
  const hg = new THREE.BufferGeometry();
  const hp = new Float32Array(heads.length / 4 * 3), hs = new Float32Array(heads.length / 4);
  for (let k = 0; k < heads.length / 4; k++) { hp.set([heads[k * 4], heads[k * 4 + 1], heads[k * 4 + 2]], k * 3); hs[k] = heads[k * 4 + 3]; }
  hg.setAttribute('position', new THREE.BufferAttribute(hp, 3));
  hg.setAttribute('aI', new THREE.BufferAttribute(hs, 1));
  const U = env.uniforms;
  const hm = new THREE.ShaderMaterial({
    uniforms: { uNight: U.uNight, uScale: { value: 1 } },
    vertexShader: /* glsl */ `attribute float aI; uniform float uNight; varying float vA;
      void main(){ vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv;
        float d = -mv.z; float px = 2.6 * projectionMatrix[1][1] * 450.0 / d;   // ~2.6 m glow at 900 px tall
        gl_PointSize = clamp(px, 0.0, 24.0); vA = aI * uNight * smoothstep(1.6, 5.0, px); }`,
    fragmentShader: /* glsl */ `varying float vA;
      void main(){ vec2 c = gl_PointCoord - 0.5; float r = length(c) * 2.0; if (vA < 0.002 || r > 1.0) discard;
        float core = exp(-r * r * 18.0), halo = exp(-r * r * 3.5) * 0.35;
        gl_FragColor = vec4(vec3(1.0, 0.80, 0.55) * (core * 2.2 + halo * 0.6) * vA, 1.0); }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  });
  const pts = new THREE.Points(hg, hm);
  pts.frustumCulled = false; pts.renderOrder = 20;
  group.add(pts);
  group.userData.count = heads.length / 4;
  return group;
}

function mergeGeos(geos) {
  let nv = 0, ni = 0; for (const g of geos) { const gg = g.index ? g : g; nv += gg.attributes.position.count; ni += gg.index.count; }
  const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), idx = new Uint32Array(ni);
  let vo = 0, io = 0;
  for (const g of geos) {
    pos.set(g.attributes.position.array, vo * 3); nor.set(g.attributes.normal.array, vo * 3);
    for (let i = 0; i < g.index.count; i++) idx[io + i] = g.index.array[i] + vo;
    vo += g.attributes.position.count; io += g.index.count;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3)); out.setAttribute('normal', new THREE.BufferAttribute(nor, 3)); out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}
