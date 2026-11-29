// ~100k extruded OSM footprints, bucketed into spatial tiles (frustum + shadow culling),
// with procedural facades: glazing by day, lit windows / shopfronts / tower crowns by night.
import * as THREE from 'three';
import earcut from 'earcut';
import { NOISE } from '../glsl.js';

const TILE = 1900;
// kind: 0 house, 1 commercial, 2 high-rise, 3 industrial, 4 public, 5 shed
const WALLS = [
  ['#f1ebdf', '#ece3d2', '#f4f1ea', '#e6dccb', '#efe6da'],
  ['#ece9e3', '#e3ded6', '#f2efe9', '#d9d6d0', '#e8dfd0'],
  ['#f3f3f1', '#dfe6ec', '#e7dcc8', '#cfd9e2', '#f0ebe2', '#d6dde0'],
  ['#d7dadc', '#cfd3d6', '#e0ddd6', '#c9cdd0'],
  ['#efe7d5', '#e9e2d4', '#f1eee6'],
  ['#c9c9c6', '#bfc2c4'],
];
const ROOFS = [
  ['#b9623f', '#c57750', '#a55540', '#bd7253', '#8f5a49', '#aaa59c', '#c8845c', '#96695c', '#b5afa6', '#8c8780', '#c9c0b0', '#a3978a', '#7e6f66', '#d0c8ba', '#b08a70', '#9a9da0'],
  ['#c9c7c2', '#bdbbb6', '#d4d1ca', '#a9b2ba', '#b9b0a4'],
  ['#c5c6c8', '#b4b8bc', '#d0cdc6', '#a8aeb4'],
  ['#9fb1c0', '#c3c7cb', '#aab7c2', '#b99a8e', '#aeb4b8', '#93a6b6', '#b9bcbf', '#a5a8a6'],
  ['#7da08a', '#b9694c', '#c9c5bc', '#8fa7b8'],
  ['#b5b7b9', '#a7abae', '#c2beb6'],
];
const toLinear8 = (hex) => { const c = new THREE.Color(hex); return [Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255)]; };
const WALLS_L = WALLS.map((p) => p.map(toLinear8)), ROOFS_L = ROOFS.map((p) => p.map(toLinear8));

export function buildBuildings(data, env) {
  const meta = data.get('bldMeta'), xy = data.get('bldXY'), Q = data.meta.buildingQuantum;
  const N = meta.length / 4, core = data.meta.core;
  const nx = Math.ceil((core.x1 - core.x0) / TILE) + 2, nz = Math.ceil((core.z1 - core.z0) / TILE) + 2;
  const T = nx * nz;
  const tileOf = new Uint16Array(N), tv = new Uint32Array(T), ti = new Uint32Array(T);
  let o = 0;
  for (let i = 0; i < N; i++) {
    const n = meta[i * 4];
    const tx = Math.min(nx - 1, Math.max(0, Math.floor((xy[o] * Q - core.x0) / TILE) + 1)), tz = Math.min(nz - 1, Math.max(0, Math.floor((xy[o + 1] * Q - core.z0) / TILE) + 1));
    const t = (tileOf[i] = tz * nx + tx);
    tv[t] += n * 5; ti[t] += n * 6 + (n - 2) * 3; o += n * 2;
  }
  const tiles = [];
  for (let t = 0; t < T; t++) {
    tiles.push(tv[t] ? { pos: new Float32Array(tv[t] * 3), nor: new Int8Array(tv[t] * 3), uv: new Float32Array(tv[t] * 2), col: new Uint8Array(tv[t] * 3), ab: new Uint8Array(tv[t] * 4), idx: new Uint32Array(ti[t]), v: 0, k: 0, box: new THREE.Box3() } : null);
  }
  const flat = [];
  o = 0;
  for (let i = 0; i < N; i++) {
    const n = meta[i * 4], h = meta[i * 4 + 1] / 10, kind = meta[i * 4 + 2], seed = meta[i * 4 + 3];
    const B = tiles[tileOf[i]];
    const shade = 0.9 + ((seed >> 8) & 255) / 255 * 0.14;
    const wall = WALLS_L[kind][seed % WALLS_L[kind].length].map((c) => Math.min(255, c * shade)), roof = ROOFS_L[kind][(seed >> 4) % ROOFS_L[kind].length].map((c) => Math.min(255, c * shade));
    const s8 = seed & 255, k8 = Math.round((kind / 5) * 255), h8 = Math.min(255, Math.round(h));
    let u = 0;
    // walls: 4 vertices per edge (hard normals, running u along the perimeter)
    for (let j = 0; j < n; j++) {
      const ax = xy[o + j * 2] * Q, az = xy[o + j * 2 + 1] * Q, j2 = (j + 1) % n, bx = xy[o + j2 * 2] * Q, bz = xy[o + j2 * 2 + 1] * Q;
      const dx = bx - ax, dz = bz - az, len = Math.hypot(dx, dz) || 1e-6;
      const nxn = Math.round((dz / len) * 127), nzn = Math.round((-dx / len) * 127);
      const v = B.v;
      B.pos.set([ax, 0, az, bx, 0, bz, bx, h, bz, ax, h, az], v * 3);
      B.uv.set([u, 0, u + len, 0, u + len, h, u, h], v * 2);
      for (let q = 0; q < 4; q++) {
        B.nor[(v + q) * 3] = nxn; B.nor[(v + q) * 3 + 2] = nzn;
        B.col[(v + q) * 3] = wall[0]; B.col[(v + q) * 3 + 1] = wall[1]; B.col[(v + q) * 3 + 2] = wall[2];
        B.ab[(v + q) * 4] = s8; B.ab[(v + q) * 4 + 1] = k8; B.ab[(v + q) * 4 + 2] = h8; B.ab[(v + q) * 4 + 3] = (seed >> 8) & 255;
      }
      B.idx.set([v, v + 2, v + 1, v, v + 3, v + 2], B.k); B.k += 6; B.v += 4; u += len;
    }
    // roof
    const r0 = B.v;
    flat.length = n * 2;
    for (let j = 0; j < n; j++) {
      const x = xy[o + j * 2] * Q, z = xy[o + j * 2 + 1] * Q, v = B.v++;
      flat[j * 2] = x; flat[j * 2 + 1] = z;
      B.pos[v * 3] = x; B.pos[v * 3 + 1] = h; B.pos[v * 3 + 2] = z;
      B.uv[v * 2] = x; B.uv[v * 2 + 1] = z;
      B.nor[v * 3 + 1] = 127;
      B.col[v * 3] = roof[0]; B.col[v * 3 + 1] = roof[1]; B.col[v * 3 + 2] = roof[2];
      B.ab[v * 4] = s8; B.ab[v * 4 + 1] = k8; B.ab[v * 4 + 2] = h8; B.ab[v * 4 + 3] = (seed >> 8) & 255;
    }
    const tri = n === 3 ? [0, 1, 2] : earcut(flat);
    for (let q = 0; q < tri.length; q += 3) {
      const a = tri[q], b = tri[q + 1], c = tri[q + 2];
      const ny = (flat[b * 2 + 1] - flat[a * 2 + 1]) * (flat[c * 2] - flat[a * 2]) - (flat[b * 2] - flat[a * 2]) * (flat[c * 2 + 1] - flat[a * 2 + 1]);
      if (ny >= 0) B.idx.set([r0 + a, r0 + b, r0 + c], B.k); else B.idx.set([r0 + a, r0 + c, r0 + b], B.k);
      B.k += 3;
    }
    for (let j = 0; j < n; j++) { B.box.expandByPoint(_p.set(flat[j * 2], 0, flat[j * 2 + 1])); B.box.expandByPoint(_p.set(flat[j * 2], h, flat[j * 2 + 1])); }
    o += n * 2;
  }

  const material = makeMaterial(env);
  const group = new THREE.Group();
  for (const B of tiles) {
    if (!B) continue;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(B.pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(B.nor, 3, true));
    g.setAttribute('uv', new THREE.BufferAttribute(B.uv, 2));
    g.setAttribute('color', new THREE.BufferAttribute(B.col, 3, true));
    g.setAttribute('aB', new THREE.BufferAttribute(B.ab, 4, true));
    g.setIndex(new THREE.BufferAttribute(B.k === B.idx.length ? B.idx : B.idx.subarray(0, B.k), 1));
    g.boundingBox = B.box; g.boundingSphere = B.box.getBoundingSphere(new THREE.Sphere());
    const m = new THREE.Mesh(g, material);
    m.castShadow = m.receiveShadow = true; m.matrixAutoUpdate = false;
    group.add(m);
  }
  group.userData.count = N;
  return group;
}
const _p = new THREE.Vector3();

function makeMaterial(env) {
  const U = env.uniforms;
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.86, metalness: 0.0 });
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, { uNight: U.uNight, uLitScale: U.uLitScale, uTime: U.uTime });
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aB; varying vec2 vWall; varying vec4 vB; varying float vNy;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWall = uv; vB = aB; vNy = normal.y;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec2 vWall; varying vec4 vB; varying float vNy; uniform float uNight, uLitScale, uTime;\n${NOISE}`)
      .replace('#include <color_fragment>', /* glsl */ `#include <color_fragment>
        float isWall = step(abs(vNy), 0.5);
        float seed = vB.x * 255.0, kind = floor(vB.y * 5.0 + 0.5), bh = vB.z * 255.0;
        float tower = step(1.5, kind) * step(kind, 2.5), shop = step(0.5, kind) * step(kind, 1.5), shed = step(2.5, kind) * step(kind, 3.5);
        float bay = mix(mix(2.9, 4.4, shop), 3.3, tower), floorH = mix(3.3, 3.5, tower);
        vec2 cell = vec2(vWall.x / bay + seed * 0.37, vWall.y / floorH);
        vec2 cid = floor(cell), cf = fract(cell), fw = fwidth(cell);
        float lod = 1.0 - smoothstep(0.3, 1.0, max(fw.x, fw.y));
        vec2 w0 = mix(vec2(0.22, 0.30), vec2(0.07, 0.16), tower), w1 = mix(vec2(0.78, 0.80), vec2(0.93, 0.86), tower);
        vec2 aa = fw * 0.7 + 1e-4;
        float win = smoothstep(w0.x - aa.x, w0.x + aa.x, cf.x) * smoothstep(w1.x + aa.x, w1.x - aa.x, cf.x)
                  * smoothstep(w0.y - aa.y, w0.y + aa.y, cf.y) * smoothstep(w1.y + aa.y, w1.y - aa.y, cf.y);
        float hasWin = isWall * step(kind, 4.5) * step(vWall.y, bh - 1.3) * mix(1.0, step(0.72, hash12(cid + seed)), shed);
        float winArea = (w1.x - w0.x) * (w1.y - w0.y) * hasWin * mix(1.0, 0.28, shed);
        float winVis = mix(winArea, win * hasWin, lod);
        float wr = hash12(cid * 1.31 + seed * 3.7);
        vec3 glass = mix(vec3(0.045, 0.075, 0.11), vec3(0.11, 0.18, 0.25), wr);
        diffuseColor.rgb = mix(diffuseColor.rgb, glass, winVis * mix(0.82, 0.9, tower));
        // contact shading towards the street, soft floor banding on towers
        diffuseColor.rgb *= mix(1.0, mix(0.66, 1.0, smoothstep(0.0, 10.0, vWall.y)), isWall);
        diffuseColor.rgb *= 1.0 - (1.0 - isWall) * 0.10 * vnoise(vWall * 0.35 + seed);`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.22, winVis * lod);')
      .replace('#include <emissivemap_fragment>', /* glsl */ `#include <emissivemap_fragment>
        if (uNight > 0.001) {
          float r2 = hash12(cid * 2.17 + seed * 1.3);
          float litFrac = clamp(mix(mix(0.36, 0.55, shop), 0.5, tower) * mix(1.0, 0.7, step(3.5, kind)) * uLitScale, 0.0, 0.95);
          float lit = step(wr, litFrac);
          vec3 warm = mix(vec3(1.0, 0.66, 0.32), vec3(1.0, 0.84, 0.60), r2);
          vec3 wcol = mix(warm, vec3(0.70, 0.86, 1.0), step(0.80, r2) * mix(0.35, 1.0, max(tower, shop)));
          vec3 eWin = mix(vec3(1.0, 0.80, 0.56) * winArea * litFrac * 0.95, wcol * win * hasWin * lit * (0.35 + 1.9 * r2 * r2), lod);
          // shopfront band at street level
          float sr = hash12(vec2(floor(vWall.x / 7.0), seed));
          vec3 signC = mix(vec3(1.0, 0.80, 0.55), 0.55 + 0.45 * cos(6.2832 * (sr + vec3(0.0, 0.33, 0.67))), step(0.6, sr) * 0.7);
          vec3 eShop = signC * shop * isWall * smoothstep(4.4, 3.4, vWall.y) * smoothstep(0.2, 1.0, vWall.y) * (0.5 + 0.9 * sr);
          // crown line on tall towers
          float cr = fract(seed * 0.618);
          vec3 crown = mix(vec3(0.45, 0.85, 1.0), mix(vec3(1.0, 0.78, 0.45), vec3(1.0, 1.0, 1.0), step(0.75, cr)), step(0.45, cr));
          vec3 eCrown = crown * isWall * tower * step(55.0, bh) * smoothstep(bh - 2.4, bh - 1.4, vWall.y) * 2.6;
          totalEmissiveRadiance += vec3(1.0, 0.68, 0.40) * (1.0 - isWall) * 0.010 * uNight * step(kind, 2.5);
          totalEmissiveRadiance += (eWin * mix(1.7, 0.85, tower) + eShop * 0.9 + eCrown * 0.7) * uNight;
        }`);
  };
  return mat;
}
