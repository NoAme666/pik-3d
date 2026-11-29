// ~100k extruded OSM footprints, bucketed into spatial tiles (frustum + shadow culling).
// Geometry per building:
//   - rectangular houses / small shophouses: walls + hipped roof with overhanging eaves, fascia, soffit
//   - everything else: walls + flat roof; most flat roofs get a parapet (outer + inner face + coping)
//   - towers: a rooftop plant room
// The shader then adds: clay-tile / corrugated-metal / concrete roofs with water tanks and AC units,
// facades per building type (houses with garages, shophouses with shopfronts and signboards, glass or
// balconied towers, ribbed industrial sheds), rain streaks and grime, interior-mapped rooms behind the
// windows (lit at night), sky reflections in the glass, and street light spilling up the walls.
import * as THREE from 'three';
import earcut from 'earcut';
import { NOISE } from '../glsl.js';
import { SITE_GLSL } from '../sitemap.js';

const TILE = 1900;
// kind: 0 house, 1 commercial, 2 high-rise, 3 industrial, 4 public, 5 shed
const WALLS = [
  ['#efe9dc', '#e9e0cd', '#f3f0e8', '#e3d8c4', '#ede3d4', '#e6e2da', '#ddd5c6'],
  ['#ece9e3', '#e3ded6', '#f2efe9', '#d9d6d0', '#e8dfd0'],
  ['#f1f1ee', '#dfe4e8', '#e7dcc8', '#d3dbe1', '#efe9df', '#d8dcdc'],
  ['#d3d7da', '#c9ced2', '#dedbd3', '#c3c9cd'],
  ['#efe7d5', '#e9e2d4', '#f1eee6'],
  ['#c4c6c6', '#babec1'],
];
// roofs: houses mostly terracotta / brown clay tile, some dark glazed tile and metal
const ROOFS = [
  ['#9c5238', '#a85e42', '#8e4a36', '#a66248', '#7a4a3e', '#5f5b58', '#ad7150', '#825746', '#514e4d', '#935238', '#6c6562', '#9d5e44', '#7a4233', '#b07a58', '#878380', '#6b4f43'],
  ['#c9c7c2', '#bdbbb6', '#cfccc5', '#a9b2ba', '#b9b0a4'],
  ['#c3c4c4', '#b6b9bb', '#cdcac3', '#aab0b5'],
  ['#a9b8c4', '#c3c7cb', '#b2bec8', '#b49a8e', '#aeb4b8', '#9caebc', '#bcbfc1', '#a8aba8'],
  ['#7d9c87', '#b5664b', '#c9c5bc', '#8fa6b6'],
  ['#b0b3b5', '#a5a9ac', '#bfbab2'],
];
const toLinear8 = (hex) => { const c = new THREE.Color(hex); return [Math.round(c.r * 255), Math.round(c.g * 255), Math.round(c.b * 255)]; };
const WALLS_L = WALLS.map((p) => p.map(toLinear8)), ROOFS_L = ROOFS.map((p) => p.map(toLinear8));

// surface part ids (attribute aP.x)
const WALL = 0, FLAT = 1, PITCH = 2, TRIM = 3, PLANT = 4;
// roof material (aP.y): 0 clay tile, 1 corrugated metal, 2 concrete
const TILE_M = 0, METAL = 1, CONCRETE = 2;

/** growable vertex store for one culling tile */
function makeTile() {
  const t = { v: 0, k: 0, cap: 0, icap: 0, box: new THREE.Box3() };
  const realloc = (A, old, n) => { const a = new A(n); if (old) a.set(old.subarray(0, Math.min(old.length, n))); return a; };
  t.ensure = (nv, ni) => {
    if (t.v + nv > t.cap) {
      const c = Math.max(t.v + nv, t.cap * 2, 8192);
      t.pos = realloc(Float32Array, t.pos, c * 3); t.nor = realloc(Int8Array, t.nor, c * 3); t.uv = realloc(Float32Array, t.uv, c * 2);
      t.col = realloc(Uint8Array, t.col, c * 3); t.ab = realloc(Uint8Array, t.ab, c * 4); t.ap = realloc(Uint8Array, t.ap, c * 2);
      t.cap = c;
    }
    if (t.k + ni > t.icap) { const c = Math.max(t.k + ni, t.icap * 2, 16384); t.idx = realloc(Uint32Array, t.idx, c); t.icap = c; }
  };
  return t;
}

export function buildBuildings(data, env, site) {
  const meta = data.get('bldMeta'), xy = data.get('bldXY'), Q = data.meta.buildingQuantum;
  const N = meta.length / 4, core = data.meta.core;
  const nx = Math.ceil((core.x1 - core.x0) / TILE) + 2, nz = Math.ceil((core.z1 - core.z0) / TILE) + 2;
  const tiles = new Array(nx * nz).fill(null);
  const P = [];   // footprint points of the current building [[x,z],...]
  const ab = [0, 0, 0, 0];
  let B = null, col = null, sz = 0;

  const vert = (x, y, z, nX, nY, nZ, u, w, part, rmat) => {
    const v = B.v++;
    B.pos[v * 3] = x; B.pos[v * 3 + 1] = y; B.pos[v * 3 + 2] = z;
    B.nor[v * 3] = Math.round(nX * 127); B.nor[v * 3 + 1] = Math.round(nY * 127); B.nor[v * 3 + 2] = Math.round(nZ * 127);
    B.uv[v * 2] = u; B.uv[v * 2 + 1] = w;
    B.col[v * 3] = col[0]; B.col[v * 3 + 1] = col[1]; B.col[v * 3 + 2] = col[2];
    B.ab[v * 4] = ab[0]; B.ab[v * 4 + 1] = ab[1]; B.ab[v * 4 + 2] = ab[2]; B.ab[v * 4 + 3] = ab[3];
    B.ap[v * 2] = part; B.ap[v * 2 + 1] = rmat + 4 * sz; // + footprint size class
    return v;
  };
  const tri = (a, b, c) => { B.idx[B.k++] = a; B.idx[B.k++] = b; B.idx[B.k++] = c; };
  /** triangle with its winding fixed to face the given direction */
  const triFacing = (a, b, c, dx, dy, dz) => {
    const p = B.pos, ux = p[b * 3] - p[a * 3], uy = p[b * 3 + 1] - p[a * 3 + 1], uz = p[b * 3 + 2] - p[a * 3 + 2];
    const vx = p[c * 3] - p[a * 3], vy = p[c * 3 + 1] - p[a * 3 + 1], vz = p[c * 3 + 2] - p[a * 3 + 2];
    const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx;
    if (fx * dx + fy * dy + fz * dz >= 0) tri(a, b, c); else tri(a, c, b);
  };
  /** vertical wall strip a->b from y0 to y1, outward normal (nX, nZ), u running from u0 */
  const wallQuad = (ax, az, bx, bz, y0, y1, nX, nZ, u0, len, part) => {
    const v0 = vert(ax, y0, az, nX, 0, nZ, u0, y0, part, 0), v1 = vert(bx, y0, bz, nX, 0, nZ, u0 + len, y0, part, 0);
    const v2 = vert(bx, y1, bz, nX, 0, nZ, u0 + len, y1, part, 0), v3 = vert(ax, y1, az, nX, 0, nZ, u0, y1, part, 0);
    triFacing(v0, v1, v2, nX, 0, nZ); triFacing(v0, v2, v3, nX, 0, nZ);
  };
  /** flat polygon at height y facing up/down; uv aligned with the first edge */
  const flatPoly = (pts, y, up, part, rmat, flatXY) => {
    const n = pts.length, ox = pts[0][0], oz = pts[0][1];
    let ex = pts[1][0] - ox, ez = pts[1][1] - oz; const el = Math.hypot(ex, ez) || 1; ex /= el; ez /= el;
    const base = B.v;
    for (const [x, z] of pts) vert(x, y, z, 0, up, 0, (x - ox) * ex + (z - oz) * ez, -(x - ox) * ez + (z - oz) * ex, part, rmat);
    const t = n === 3 ? [0, 1, 2] : earcut(flatXY || pts.flat());
    for (let q = 0; q < t.length; q += 3) triFacing(base + t[q], base + t[q + 1], base + t[q + 2], 0, up, 0);
  };

  /** a box projecting `out` metres from the wall segment a->b along its outward normal, from y0 to y1 */
  const boxEdge = (ax, az, bx, bz, nX, nZ, out, y0, y1) => {
    B.ensure(24, 36);
    const ox = nX * out, oz = nZ * out, dx = bx - ax, dz = bz - az, l = Math.hypot(dx, dz) || 1, tx = dx / l, tz = dz / l;
    wallQuad(ax + ox, az + oz, bx + ox, bz + oz, y0, y1, nX, nZ, 0, l, TRIM);
    wallQuad(ax, az, ax + ox, az + oz, y0, y1, -tx, -tz, 0, out, TRIM);
    wallQuad(bx, bz, bx + ox, bz + oz, y0, y1, tx, tz, 0, out, TRIM);
    for (const up of [1, -1]) {
      const yy = up > 0 ? y1 : y0;
      const a = vert(ax, yy, az, 0, up, 0, 0, 0, TRIM, 0), b = vert(bx, yy, bz, 0, up, 0, 0, 0, TRIM, 0);
      const c = vert(bx + ox, yy, bz + oz, 0, up, 0, 0, 0, TRIM, 0), d = vert(ax + ox, yy, az + oz, 0, up, 0, 0, 0, TRIM, 0);
      triFacing(a, b, c, 0, up, 0); triFacing(a, c, d, 0, up, 0);
    }
  };

  let o = 0;
  const flatXY = [];
  for (let i = 0; i < N; i++) {
    const n = meta[i * 4], hRaw = meta[i * 4 + 1] / 10, kind = meta[i * 4 + 2], seed = meta[i * 4 + 3];
    P.length = 0; flatXY.length = 0;
    let cx = 0, cz = 0;
    for (let j = 0; j < n; j++) { const x = xy[o + j * 2] * Q, z = xy[o + j * 2 + 1] * Q; P.push([x, z]); flatXY.push(x, z); cx += x; cz += z; }
    o += n * 2; cx /= n; cz /= n;
    const tx = Math.min(nx - 1, Math.max(0, Math.floor((P[0][0] - core.x0) / TILE) + 1)), tz = Math.min(nz - 1, Math.max(0, Math.floor((P[0][1] - core.z0) / TILE) + 1));
    B = tiles[tz * nx + tx] ??= makeTile();
    const r1 = ((seed * 2654435761) >>> 0) / 4294967296, r2 = ((seed * 1597334677 + 12345) >>> 0) / 4294967296;
    const shade = 0.92 + ((seed >> 8) & 255) / 255 * 0.12;
    const wallC = WALLS_L[kind][seed % WALLS_L[kind].length].map((c) => Math.min(255, Math.round(c * shade)));
    const roofC = ROOFS_L[kind][(seed >> 4) % ROOFS_L[kind].length].map((c) => Math.min(255, Math.round(c * shade)));

    // edge normals (outward) and lengths
    const en = [], el = [];
    for (let j = 0; j < n; j++) {
      const [ax, az] = P[j], [bx, bz] = P[(j + 1) % n];
      const dx = bx - ax, dz = bz - az, len = Math.hypot(dx, dz) || 1e-6;
      en.push([dz / len, -dx / len]); el.push(len);
    }
    let area = 0; for (let j = 0; j < n; j++) { const a = P[j], b = P[(j + 1) % n]; area += a[0] * b[1] - b[0] * a[1]; } area = Math.abs(area / 2);
    sz = area < 260 ? 0 : area < 2500 ? 1 : 2;
    // OSM footprints overlap a lot (building + building:part sharing a wall plane), which z-fights into
    // per-pixel noise. Pull every building's walls in by its own few centimetres so one always wins.
    {
      const inset = 0.005 + (((seed * 40503) >>> 0) % 256) / 255 * 0.085;
      const I = [];
      for (let j = 0; j < n; j++) {
        const a = en[(j + n - 1) % n], b = en[j];
        const k = inset / Math.max(0.35, 1 + a[0] * b[0] + a[1] * b[1]);
        I.push([P[j][0] - (a[0] + b[0]) * k, P[j][1] - (a[1] + b[1]) * k]);
      }
      for (let j = 0; j < n; j++) { P[j] = I[j]; flatXY[j * 2] = I[j][0]; flatXY[j * 2 + 1] = I[j][1]; }
    }

    // ---- choose the roof form
    // RP = the rectangle the hipped roof sits on: the footprint itself, or (houses with 5-8 corners:
    // L-shapes, porches, bay fronts) its oriented bounding box when the footprint nearly fills it.
    let hip = false, RP = P, ren = en, rel = el, rcx = cx, rcz = cz;
    if (hRaw < 24 && (kind === 0 || (kind === 1 && area < 700) || (kind === 4 && area < 900))) {
      if (n === 4) {
        hip = true;
        for (let j = 0; j < 4; j++) { const a = en[j], b = en[(j + 1) % 4]; if (Math.abs(a[0] * b[0] + a[1] * b[1]) > 0.33) hip = false; } // near-rectangular
      } else if (kind === 0 && n <= 8) {
        const bb = obb(P);
        if (bb && area / bb.area > 0.78 && bb.w > 4) {
          hip = true; RP = bb.pts; rcx = bb.cx; rcz = bb.cz; ren = []; rel = [];
          for (let j = 0; j < 4; j++) {
            const [ax, az] = RP[j], [bx, bz] = RP[(j + 1) % 4];
            const dx = bx - ax, dz = bz - az, len = Math.hypot(dx, dz) || 1e-6;
            let nX = dz / len, nZ = -dx / len;
            if (nX * ((ax + bx) / 2 - rcx) + nZ * ((az + bz) / 2 - rcz) < 0) { nX = -nX; nZ = -nZ; }
            ren.push([nX, nZ]); rel.push(len);
          }
        }
      }
      if (kind === 0 && r2 < 0.10) hip = false;           // some modern flat-roofed houses
      if (kind === 1 && r2 < 0.45) hip = false;           // many shophouse rows are flat-roofed
    }
    const rmat = kind === 3 || kind === 5 ? METAL : hip ? (r1 < 0.12 ? METAL : TILE_M) : CONCRETE;
    const parapet = !hip && (kind === 0 || kind === 1 || kind === 2 || kind === 4) && n <= 48 && hRaw > 4;

    // hipped roof dimensions
    let rise = 0, hw = hRaw + ((seed >> 3) & 31) * 0.004; // tiny height jitter: coplanar roofs of overlapping parts
    let ax_ = 0, az_ = 0, Lg = 0, W = 0;
    if (hip) {
      const l02 = (rel[0] + rel[2]) / 2, l13 = (rel[1] + rel[3]) / 2;
      const e = l02 >= l13 ? 0 : 1;
      // axis = average direction of the long edge pair
      const d0x = RP[e + 1][0] - RP[e][0], d0z = RP[e + 1][1] - RP[e][1], d2x = RP[e + 2][0] - RP[(e + 3) % 4][0], d2z = RP[e + 2][1] - RP[(e + 3) % 4][1];
      ax_ = d0x + d2x; az_ = d0z + d2z; const al = Math.hypot(ax_, az_) || 1; ax_ /= al; az_ /= al;
      Lg = Math.max(l02, l13); W = Math.min(l02, l13);
      const pitch = kind === 0 ? 0.50 + r2 * 0.18 : 0.42;   // tan of the roof pitch (~27-34 deg)
      rise = Math.min(4.5, (W / 2 + 0.6) * pitch);
      hw = Math.max(3.0, hRaw - rise * 0.55);
    }
    // tower variant, shared with the shader through the spare bits of the kind byte:
    // 0 ribbon windows, 1 punched windows + accent piers, 2 apartments with balconies, 3 curtain wall, 4 curtain wall with fins
    const tv = kind !== 2 ? 0 : r1 < 0.15 ? 0 : r1 < 0.33 ? 1 : r1 < 0.62 ? 2 : r1 < 0.82 ? 3 : 4;
    const s8 = seed & 255, k8 = kind * 51 + tv * 4, h8 = Math.min(255, Math.round(hw));
    ab[0] = s8; ab[1] = k8; ab[2] = h8; ab[3] = (seed >> 8) & 255;

    // worst-case vertex budget for this building
    B.ensure(n * 24 + 64, n * 36 + (n + 8) * 6 + 128);

    // ---- walls
    col = wallC;
    const top = parapet ? hw + 1.0 : hw;
    let u = 0;
    for (let j = 0; j < n; j++) {
      const [ax, az] = P[j], [bx, bz] = P[(j + 1) % n];
      wallQuad(ax, az, bx, bz, 0, top, en[j][0], en[j][1], u, el[j], WALL);
      u += el[j];
    }
    for (const [x, z] of P) { B.box.expandByPoint(_p.set(x, 0, z)); B.box.expandByPoint(_p.set(x, hw + rise + 1.2, z)); }

    // ---- modelled facade elements (real geometry: they cast and catch shadows)
    if (kind === 2) {
      const fH = 3.25, nF = Math.floor((hw - 1.5) / fH);
      col = wallC.map((c) => Math.min(255, Math.round(c * 1.04)));
      for (let j = 0; j < n; j++) if (el[j] >= 6) { const a = P[j], b = P[(j + 1) % n]; boxEdge(a[0], a[1], b[0], b[1], en[j][0], en[j][1], 2.4, 4.25, 4.55); } // entrance canopy
      if (tv === 2) {
        // apartments: a balcony slab and a glazed balustrade on every floor of every long face
        for (let j = 0; j < n; j++) {
          if (el[j] < 7) continue;
          const a = P[j], b = P[(j + 1) % n], nX = en[j][0], nZ = en[j][1];
          const a0 = a[0] + (b[0] - a[0]) * 0.10, a1 = a[1] + (b[1] - a[1]) * 0.10, b0 = a[0] + (b[0] - a[0]) * 0.90, b1 = a[1] + (b[1] - a[1]) * 0.90;
          for (let fl = 2; fl < nF; fl++) {
            const y0 = fl * fH;
            col = wallC; boxEdge(a0, a1, b0, b1, nX, nZ, 1.25, y0 - 0.02, y0 + 0.14);
            col = [128, 150, 166]; boxEdge(a0 + nX * 1.17, a1 + nZ * 1.17, b0 + nX * 1.17, b1 + nZ * 1.17, nX, nZ, 0.08, y0 + 0.14, y0 + 1.10);
          }
        }
      } else if (tv === 4) {
        // curtain wall with vertical aluminium fins
        col = [196, 200, 204];
        for (let j = 0; j < n; j++) {
          const a = P[j], b = P[(j + 1) % n], nX = en[j][0], nZ = en[j][1], cnt = Math.floor(el[j] / 3.1);
          const tx = (b[0] - a[0]) / el[j], tz = (b[1] - a[1]) / el[j], pad = (el[j] - cnt * 3.1) / 2;
          for (let q = 0; q <= cnt; q++) { const t = pad + q * 3.1, px = a[0] + tx * t, pz = a[1] + tz * t; boxEdge(px - tx * 0.07, pz - tz * 0.07, px + tx * 0.07, pz + tz * 0.07, nX, nZ, 0.55, 8, top); }
        }
      }
      if (tv >= 3 && hRaw > 40) {
        // open crown screen above the roof line
        col = wallC.map((c) => Math.round(c * 0.55));
        for (let j = 0; j < n; j++) { const a = P[j], b = P[(j + 1) % n]; boxEdge(a[0] - en[j][0] * 0.3, a[1] - en[j][1] * 0.3, b[0] - en[j][0] * 0.3, b[1] - en[j][1] * 0.3, en[j][0], en[j][1], 0.3, top, top + 3.6); }
        B.box.expandByPoint(_p.set(cx, top + 4, cz));
      }
    } else if (kind === 1 && hRaw >= 6) {
      // shophouse (ruko) rows: a canopy over the shopfronts; malls: a deep entrance canopy
      const mallB = sz === 2;
      col = mallB ? [222, 222, 220] : [208, 205, 198];
      for (let j = 0; j < n; j++) if (el[j] >= (mallB ? 8 : 4)) { const a = P[j], b = P[(j + 1) % n]; boxEdge(a[0], a[1], b[0], b[1], en[j][0], en[j][1], mallB ? 3.2 : 1.35, mallB ? 4.7 : 3.32, mallB ? 5.0 : 3.46); }
    }
    B.ensure(n * 24 + 64, n * 36 + (n + 8) * 6 + 128);   // the roof below still needs its budget

    if (hip) {
      // ---- hipped roof with 0.6 m eaves
      const ov = kind === 0 ? 0.6 : 0.8, ye = hw - 0.05;
      const E = [];
      for (let j = 0; j < 4; j++) {
        const a = ren[(j + 3) % 4], b = ren[j]; let ox = a[0] + b[0], oz = a[1] + b[1];
        const k = 1 / Math.max(0.5, 1 + a[0] * b[0] + a[1] * b[1]); ox *= k; oz *= k;
        E.push([RP[j][0] + ox * ov, RP[j][1] + oz * ov]);
      }
      const half = Math.max(0, (Lg - W) / 2), yr = ye + rise;
      const R = [[rcx - ax_ * half, rcz - az_ * half], [rcx + ax_ * half, rcz + az_ * half]];
      const side = (p) => ((p[0] - rcx) * ax_ + (p[1] - rcz) * az_ >= 0 ? 1 : 0);
      col = roofC;
      // pitched faces carry what the shader needs to find the hips and the ridge: aB.z = eave length,
      // aB.w = plan run from eave to ridge (u is centred on the eave)
      const abKeep2 = ab[2], abKeep3 = ab[3];
      ab[3] = Math.min(255, Math.round((W / 2 + ov) * 8));
      for (let j = 0; j < 4; j++) {
        const A = E[j], Bp = E[(j + 1) % 4];
        const ex = Bp[0] - A[0], ez = Bp[1] - A[1], elen = Math.hypot(ex, ez) || 1, ux = ex / elen, uz = ez / elen;
        const sa = side(A), sb = side(Bp);
        const pts = sa === sb ? [A, Bp, R[sa]] : [A, Bp, R[sb], R[sa]];
        // face normal from the eave edge and the ridge
        const rp = R[sb];
        const px = rp[0] - A[0], py = yr - ye, pz = rp[1] - A[1];
        let fnx = 0 * pz - ez * py, fny = ez * px - ex * pz, fnz = ex * py - 0 * px;
        if (fny < 0) { fnx = -fnx; fny = -fny; fnz = -fnz; }
        const fl = Math.hypot(fnx, fny, fnz) || 1; fnx /= fl; fny /= fl; fnz /= fl;
        // uv: u along the eave, v up the slope (metres)
        const base = B.v;
        ab[2] = Math.min(255, Math.round(elen * 3));
        pts.forEach((p, q) => {
          const y = q < 2 ? ye : yr;
          const du = (p[0] - A[0]) * ux + (p[1] - A[1]) * uz;
          const hx = p[0] - (A[0] + ux * du), hz = p[1] - (A[1] + uz * du);
          const run = Math.hypot(hx, hz), dv = Math.hypot(run, y - ye);
          vert(p[0], y, p[1], fnx, fny, fnz, du - elen / 2, dv, PITCH, rmat);
        });
        triFacing(base, base + 1, base + 2, fnx, fny, fnz);
        if (pts.length === 4) triFacing(base, base + 2, base + 3, fnx, fny, fnz);
      }
      ab[2] = abKeep2; ab[3] = abKeep3;
      // fascia board around the eaves and soffit underneath
      col = [232, 228, 220];
      let uu = 0;
      if (RP !== P) { // bounding-box roof: close the underside over the notches of the footprint
        const q0 = vert(RP[0][0], ye - 0.28, RP[0][1], 0, -1, 0, 0, 0, TRIM, 0), q1 = vert(RP[1][0], ye - 0.28, RP[1][1], 0, -1, 0, 0, 0, TRIM, 0);
        const q2 = vert(RP[2][0], ye - 0.28, RP[2][1], 0, -1, 0, 0, 0, TRIM, 0), q3 = vert(RP[3][0], ye - 0.28, RP[3][1], 0, -1, 0, 0, 0, TRIM, 0);
        triFacing(q0, q1, q2, 0, -1, 0); triFacing(q0, q2, q3, 0, -1, 0);
      }
      for (let j = 0; j < 4; j++) {
        const A = E[j], Bp = E[(j + 1) % 4], len = Math.hypot(Bp[0] - A[0], Bp[1] - A[1]);
        wallQuad(A[0], A[1], Bp[0], Bp[1], ye - 0.28, ye, ren[j][0], ren[j][1], uu, len, TRIM);
        uu += len;
        const s0 = vert(RP[j][0], ye - 0.28, RP[j][1], 0, -1, 0, 0, 0, TRIM, 0), s1 = vert(RP[(j + 1) % 4][0], ye - 0.28, RP[(j + 1) % 4][1], 0, -1, 0, 0, 0, TRIM, 0);
        const s2 = vert(Bp[0], ye - 0.28, Bp[1], 0, -1, 0, 0, 0, TRIM, 0), s3 = vert(A[0], ye - 0.28, A[1], 0, -1, 0, 0, 0, TRIM, 0);
        triFacing(s0, s1, s2, 0, -1, 0); triFacing(s0, s2, s3, 0, -1, 0);
      }
    } else {
      // ---- flat roof (+ parapet)
      col = roofC;
      flatPoly(P, hw, 1, FLAT, rmat, n > 4 ? flatXY : null);
      if (parapet) {
        col = wallC;
        const I = [];
        for (let j = 0; j < n; j++) {
          const a = en[(j + n - 1) % n], b = en[j];
          const k = 0.25 / Math.max(0.35, 1 + a[0] * b[0] + a[1] * b[1]);
          I.push([P[j][0] - (a[0] + b[0]) * k, P[j][1] - (a[1] + b[1]) * k]);
        }
        let uu = 0;
        for (let j = 0; j < n; j++) {
          const A = I[j], Bp = I[(j + 1) % n];
          wallQuad(A[0], A[1], Bp[0], Bp[1], hw, top, -en[j][0], -en[j][1], uu, el[j], WALL);
          uu += el[j];
          // coping
          const c0 = vert(P[j][0], top, P[j][1], 0, 1, 0, 0, top + 1, TRIM, 0), c1 = vert(P[(j + 1) % n][0], top, P[(j + 1) % n][1], 0, 1, 0, 0, top + 1, TRIM, 0);
          const c2 = vert(Bp[0], top, Bp[1], 0, 1, 0, 0, top + 1, TRIM, 0), c3 = vert(A[0], top, A[1], 0, 1, 0, 0, top + 1, TRIM, 0);
          triFacing(c0, c1, c2, 0, 1, 0); triFacing(c0, c2, c3, 0, 1, 0);
        }
      }
      // ---- plant room on towers
      if (kind === 2 && hRaw > 28) {
        const s = 0.3 + r1 * 0.12, hp = 4.2 + r2 * 2.5, y0 = hw;
        const M = P.map(([x, z]) => [cx + (x - cx) * s, cz + (z - cz) * s]);
        col = wallC.map((c) => Math.round(c * 0.92));
        let uu = 0;
        for (let j = 0; j < n; j++) {
          const len = el[j] * s;
          wallQuad(M[j][0], M[j][1], M[(j + 1) % n][0], M[(j + 1) % n][1], y0, y0 + hp, en[j][0], en[j][1], uu, len, PLANT);
          uu += len;
        }
        col = [170, 170, 168];
        flatPoly(M, y0 + hp, 1, FLAT, CONCRETE, n > 4 ? M.flat() : null);
        B.box.expandByPoint(_p.set(cx, y0 + hp, cz));
      }
    }
  }

  const material = makeMaterial(env, site);
  const group = new THREE.Group();
  let nVerts = 0;
  for (const T of tiles) {
    if (!T) continue;
    nVerts += T.v;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(T.pos.subarray(0, T.v * 3), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(T.nor.subarray(0, T.v * 3), 3, true));
    g.setAttribute('uv', new THREE.BufferAttribute(T.uv.subarray(0, T.v * 2), 2));
    g.setAttribute('color', new THREE.BufferAttribute(T.col.subarray(0, T.v * 3), 3, true));
    g.setAttribute('aB', new THREE.BufferAttribute(T.ab.subarray(0, T.v * 4), 4, true));
    g.setAttribute('aP', new THREE.BufferAttribute(T.ap.subarray(0, T.v * 2), 2, false));
    g.setIndex(new THREE.BufferAttribute(T.idx.subarray(0, T.k), 1));
    T.box.expandByScalar(4); g.boundingBox = T.box; g.boundingSphere = T.box.getBoundingSphere(new THREE.Sphere());
    const m = new THREE.Mesh(g, material);
    m.castShadow = m.receiveShadow = true; m.matrixAutoUpdate = false;
    group.add(m);
  }
  group.userData.count = N;
  group.userData.vertices = nVerts;
  return group;
}
const _p = new THREE.Vector3();

/** minimum-area oriented bounding box of a footprint, corners in ring order */
function obb(P) {
  let best = null;
  for (let j = 0; j < P.length; j++) {
    const a = P[j], b = P[(j + 1) % P.length];
    let dx = b[0] - a[0], dz = b[1] - a[1]; const l = Math.hypot(dx, dz); if (l < 0.5) continue; dx /= l; dz /= l;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const p of P) { const u = p[0] * dx + p[1] * dz, v = -p[0] * dz + p[1] * dx; u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best.area) best = { area, dx, dz, u0, u1, v0, v1 };
  }
  if (!best) return null;
  const { dx, dz, u0, u1, v0, v1 } = best, c = (u, v) => [u * dx - v * dz, u * dz + v * dx];
  const [cx, cz] = c((u0 + u1) / 2, (v0 + v1) / 2);
  return { area: best.area, w: Math.min(u1 - u0, v1 - v0), cx, cz, pts: [c(u0, v0), c(u1, v0), c(u1, v1), c(u0, v1)] };
}

// ------------------------------------------------------------------ shader
const BLD_COLOR = /* glsl */ `
  float part = floor(vP.x + 0.5), szc = floor((vP.y + 0.5) / 4.0), rmat = floor(vP.y + 0.5) - szc * 4.0;
  float bigRoof = step(1.5, szc);
  float isWall = 1.0 - step(0.5, part), isFlat = step(0.5, part) * step(part, 1.5), isPitch = step(1.5, part) * step(part, 2.5);
  float isTrim = step(2.5, part) * step(part, 3.5), isPlant = step(3.5, part);
  // round the per-building constants: interpolation jitters them by an ulp, which the hashes amplify into noise
  float seed = floor(vB.x * 255.0 + 0.5), kind = floor(vB.y * 5.0 + 0.5), bh = floor(vB.z * 255.0 + 0.5), seed2 = floor(vB.w * 255.0 + 0.5);
  float house = step(kind, 0.5), shop = step(0.5, kind) * step(kind, 1.5), tower = step(1.5, kind) * step(kind, 2.5);
  float ind = step(2.5, kind) * step(kind, 3.5), pub = step(3.5, kind) * step(kind, 4.5), shed = step(4.5, kind);
  float style = hash12(vec2(seed, seed2 + 3.0));
  float tvar = floor((vB.y * 255.0 - kind * 51.0) / 4.0 + 0.5);   // tower variant chosen by the geometry builder
  float glassT = tower * step(2.5, tvar);
  // per-building glass tint (blue / green / silver / bronze coated glass) and accent colour
  float tintR = fract(seed * 0.618 + seed2 * 0.137);
  vec3 tintC = tintR < 0.34 ? vec3(0.50, 0.70, 0.95) : tintR < 0.6 ? vec3(0.55, 0.82, 0.80) : tintR < 0.8 ? vec3(0.80, 0.86, 0.95) : vec3(0.92, 0.74, 0.50);
  vec3 accentC = tintR < 0.25 ? vec3(0.36, 0.17, 0.11) : tintR < 0.5 ? vec3(0.13, 0.14, 0.16) : tintR < 0.75 ? vec3(0.42, 0.35, 0.27) : vec3(0.10, 0.18, 0.27);
  vec3 base = diffuseColor.rgb;
  vec3 col = base;
  vec3 N = normalize(vWN);
  vec3 Vd = normalize(vWPos - cameraPosition);
  vec4 site = siteAt(vWPos.xz);
  float y = vWall.y;

  // ================= walls
  float bay = house > 0.5 ? 3.1 : shop > 0.5 ? 4.2 : glassT > 0.5 ? 1.55 : tower > 0.5 ? 3.4 : ind > 0.5 ? 6.0 : 3.6;
  float floorH = shop > 0.5 ? 3.7 : ind > 0.5 ? 4.5 : 3.25;
  vec2 cell = vec2(vWall.x / bay + seed * 0.37, y / floorH);
  vec2 cid = floor(cell), cf = fract(cell), fwc = fwidth(cell);
  float fwMax = max(fwc.x, fwc.y);
  float lodW = 1.0 - smoothstep(0.22, 0.8, fwMax);     // window cells resolved
  float lodI = 1.0 - smoothstep(0.022, 0.065, fwMax);  // fine trim resolved
  float lodR = 1.0 - smoothstep(0.05, 0.15, fwMax);    // rooms behind the glass resolved
  float cellR = hash12(cid + seed * 1.7);
  float ground = 1.0 - step(1.0, cid.y);
  vec2 w0 = vec2(0.22, 0.30), w1 = vec2(0.78, 0.80);
  float ribbon = tower * step(tvar, 0.5);
  if (glassT > 0.5) { w0 = vec2(0.03, 0.27); w1 = vec2(0.97, 0.98); }      // vision glass above a spandrel panel
  else if (ribbon > 0.5) { w0 = vec2(-0.05, 0.30); w1 = vec2(1.05, 0.80); } // continuous ribbon windows
  else if (tower > 0.5) { w0 = vec2(0.10, 0.16); w1 = vec2(0.90, 0.84); }
  else if (shop > 0.5) { w0 = vec2(0.12, 0.26); w1 = vec2(0.88, 0.80); }
  else if (pub > 0.5) { w0 = vec2(0.16, 0.28); w1 = vec2(0.84, 0.78); }
  else if (ind > 0.5) { w0 = vec2(0.08, 0.66); w1 = vec2(0.92, 0.86); }
  // ground floors: shopfronts on shophouses, garage or door + window on houses
  float shopFront = shop * ground;
  float garage = house * ground * step(cellR, 0.38);
  if (shopFront > 0.5) { w0 = vec2(0.03, 0.03); w1 = vec2(0.97, 0.74); }
  if (garage > 0.5) { w0 = vec2(0.10, 0.0); w1 = vec2(0.90, 0.70); }
  if (house * ground > 0.5 && garage < 0.5 && cellR < 0.62) { w0 = vec2(0.30, 0.0); w1 = vec2(0.62, 0.72); } // front door
  float below = step(y, bh - 0.8) * isWall;
  // malls / big-box retail: blank cladding above a glazed ground floor, with one glass band
  float mall = shop * bigRoof;
  // mall facades are cut into ~26 m segments: full-height glazed atria, billboards, plain cladding
  float segX = vWall.x / 26.0, segR = hash12(vec2(floor(segX), seed + 21.0)), segF = fract(segX);
  float atr = mall * step(segR, 0.22) * step(0.12, segF) * step(segF, 0.88) * step(y, bh - 1.6);
  if (atr > 0.5) { w0 = vec2(0.02, 0.03); w1 = vec2(0.98, 0.97); }
  float cw = max(glassT, atr);   // curtain-wall glazing
  // concrete towers: solid accent piers, a windowless crown, a glazed lobby
  float towerPier = tower * step(0.5, tvar) * step(tvar, 1.5) * step(hash12(vec2(cid.x, seed + 5.0)), 0.16) * (1.0 - ground);
  float towerTop = tower * step(bh - floorH * 1.15, y);
  if (tower * ground > 0.5) { w0 = vec2(0.03, 0.03); w1 = vec2(0.97, 0.80); }
  float blank = house * step(0.74, cellR) * (1.0 - ground) + ind * step(0.4, cellR) + shed + mall * (1.0 - atr) * (1.0 - ground) * (1.0 - step(0.5, cid.y) * step(cid.y, 1.5));
  blank = min(1.0, blank + towerPier + towerTop);
  float hasWin = below * (1.0 - blank) * (isWall);
  vec2 aa = fwc * 0.8 + 1e-4;
  float win = smoothstep(w0.x - aa.x, w0.x + aa.x, cf.x) * smoothstep(w1.x + aa.x, w1.x - aa.x, cf.x)
            * smoothstep(w0.y - aa.y, w0.y + aa.y, cf.y) * smoothstep(w1.y + aa.y, w1.y - aa.y, cf.y);
  float winArea = (w1.x - w0.x) * (w1.y - w0.y);
  float opening = mix(winArea, win, lodW) * hasWin;
  float doorM = garage + house * ground * step(cellR, 0.62) * (1.0 - garage) * step(cf.x, 0.62); // solid doors, not glass
  float glassM = opening * (1.0 - clamp(garage + house * ground * (1.0 - garage) * step(cellR, 0.62), 0.0, 1.0));
  // window frame / sill
  vec2 fr0 = w0 - vec2(0.03, 0.04), fr1 = w1 + vec2(0.03, 0.02);
  float frame = smoothstep(fr0.x - aa.x, fr0.x + aa.x, cf.x) * smoothstep(fr1.x + aa.x, fr1.x - aa.x, cf.x)
              * smoothstep(fr0.y - aa.y, fr0.y + aa.y, cf.y) * smoothstep(fr1.y + aa.y, fr1.y - aa.y, cf.y) - win;
  frame = max(frame, 0.0) * hasWin * lodW * (1.0 - cw) * (1.0 - shopFront);
  // glazing bars: a centre mullion and a transom in ordinary windows
  vec2 wq = (cf - w0) / (w1 - w0);
  vec2 barW = vec2(0.035 / bay, 0.035 / floorH) / (w1 - w0);
  float bars = max(1.0 - smoothstep(barW.x, barW.x + aa.x * 2.0, abs(wq.x - 0.5)), 1.0 - smoothstep(barW.y, barW.y + aa.y * 2.0, abs(wq.y - 0.68)));
  bars *= lodI * (1.0 - cw) * (1.0 - shopFront) * (1.0 - ind) * (1.0 - ribbon) * (1.0 - tower * ground);
  glassM *= 1.0 - bars;

  vec3 wc = base;
  // large-scale paint fade and grime
  wc *= 0.93 + 0.1 * vnoise(vec2(vWall.x * 0.08, y * 0.05) + seed);
  // rain streaks under the roof line and below windows
  float streak = smoothstep(0.52, 0.9, vnoise(vec2(vWall.x * 1.3 + seed, y * 0.045)));
  wc *= 1.0 - 0.16 * streak * smoothstep(bh - 14.0, bh, y) * lodW;
  float underWin = step(w0.x, cf.x) * step(cf.x, w1.x) * smoothstep(w0.y, w0.y - 0.35, cf.y) * hasWin * (1.0 - ground);
  wc *= 1.0 - 0.10 * underWin * lodI * smoothstep(0.3, 0.8, vnoise(vec2(vWall.x * 3.0, y * 0.4)));
  // plinth and street-level dirt
  wc *= mix(0.72, 1.0, smoothstep(0.0, 0.5, y)) * mix(0.86, 1.0, smoothstep(0.4, 2.5, y));
  // curtain-wall towers: what is not vision glass is a tinted spandrel panel, not paint
  wc = mix(wc, tintC * 0.11 + 0.015, glassT * below);
  // concrete towers: accent piers, a crown band, darker stone on the podium floors
  wc = mix(wc, accentC * (0.9 + 0.2 * vnoise(vec2(vWall.x * 0.3, y * 0.05))), towerPier * below * 0.9);
  wc = mix(wc, mix(wc * 0.82, accentC, 0.55), towerTop * (1.0 - glassT) * isWall * step(y, bh));
  wc *= 1.0 - 0.20 * tower * (1.0 - glassT) * step(cid.y, 2.5) * isWall;
  // mall cladding changes tone from bay to bay
  wc *= 1.0 - mall * (1.0 - ground) * 0.17 * step(0.55, hash12(vec2(floor(vWall.x / 13.0), seed + 2.0)));
  // floor slab lines (towers, shophouses, public)
  float slab = (1.0 - smoothstep(0.0, 0.07 + fwc.y, cf.y)) * (tower + shop + pub) * (1.0 - glassT) * below;
  wc = mix(wc, wc * 1.08 + 0.02, slab * lodW);
  // mall cladding panels
  vec2 pnl = abs(fract(vec2(vWall.x / 2.4, y / 1.2)) - 0.5);
  wc *= 1.0 - mall * (1.0 - ground) * 0.08 * lodI * step(0.46, max(pnl.x, pnl.y));
  // corrugated cladding on sheds and industrial walls
  wc *= 1.0 - (ind + shed) * 0.07 * lodI * (0.5 + 0.5 * sin(vWall.x * 6.2832 / 0.25));
  // tower styles: glass curtain wall with mullions / residential with balconies
  float mull = cw * (1.0 - smoothstep(0.0, 0.04 + aa.x, min(cf.x, 1.0 - cf.x)));
  mull = max(mull, atr * lodI * (1.0 - smoothstep(0.0, 0.012 + aa.x, abs(fract(cf.x * 3.0) - 0.5) - 0.48)));
  float balcony = tower * step(1.5, tvar) * step(tvar, 2.5) * below;   // slabs and balustrades are real geometry
  float balSlab = 0.0, balRail = 0.0;
  wc *= 1.0 - 0.20 * balcony * (1.0 - blank) * smoothstep(0.70, 0.98, cf.y) * lodW;   // shade under the slab above
  // billboards on mall segments
  float bbH = min(7.0, bh - floorH * 1.25 - 2.0);
  float bb = mall * isWall * step(0.22, segR) * step(segR, 0.52) * step(0.2, segF) * step(segF, 0.8) * step(floorH * 1.25, y) * step(y, floorH * 1.25 + bbH) * step(2.5, bbH);
  float bbR = fract(segR * 13.7);
  vec3 bbC = bbR < 0.2 ? vec3(0.55, 0.05, 0.05) : bbR < 0.4 ? vec3(0.04, 0.14, 0.40) : bbR < 0.6 ? vec3(0.80, 0.55, 0.05) : bbR < 0.8 ? vec3(0.05, 0.05, 0.06) : vec3(0.75, 0.75, 0.72);
  bbC = mix(bbC, vec3(0.90, 0.88, 0.84) - bbC * 0.5, 0.85 * smoothstep(0.50, 0.56, vnoise(vec2(vWall.x * 0.33, y * 0.45) + segR * 40.0)));
  // signboards over shopfronts (fascia band above the ground floor)
  float signY = shop * isWall * step(floorH * 0.80, y) * step(y, floorH * 1.05);
  float sr = hash12(vec2(floor(vWall.x / 5.8), seed));
  vec3 signC = sr < 0.25 ? vec3(0.62, 0.05, 0.04) : sr < 0.45 ? vec3(0.85, 0.62, 0.05) : sr < 0.6 ? vec3(0.04, 0.16, 0.45) : sr < 0.75 ? vec3(0.80, 0.80, 0.78) : sr < 0.88 ? vec3(0.06, 0.32, 0.12) : vec3(0.05, 0.05, 0.06);
  float signText = step(0.5, vnoise(vec2(vWall.x * 2.2, y * 3.0) + sr * 30.0)) * step(0.2, fract(vWall.x / 5.8)) * step(fract(vWall.x / 5.8), 0.8);
  signC = mix(signC, vec3(0.9, 0.88, 0.82) - signC * 0.6, signText * lodI * step(floorH * 0.85, y) * step(y, floorH * 1.0));
  // parapet coping line
  float coping = step(bh + 0.75, y) * isWall;

  // ---- interior mapping behind the glass
  vec3 room = vec3(0.0); float roomLight = 0.0;
  float rr = hash12(cid * 2.17 + seed * 1.3);
  if (lodR > 0.0 && glassM > 0.001) {
    vec3 T = vec3(-N.z, 0.0, N.x);
    vec3 d = vec3(dot(Vd, T), Vd.y, -dot(Vd, N));
    d = sign(d + 1e-6) * max(abs(d), vec3(1e-4));
    vec3 dim = vec3(bay, floorH, bay * (1.0 + rr * 0.6));
    vec3 o3 = vec3(cf.x * bay, cf.y * floorH, 0.0);
    vec3 tv = (step(0.0, d) * dim - o3) / d;
    float tm = min(min(tv.x, tv.y), tv.z);
    vec3 hp = o3 + d * tm;
    vec3 wallP = mix(vec3(0.75, 0.70, 0.62), vec3(0.62, 0.68, 0.70), step(0.6, rr)) * (0.8 + 0.3 * fract(rr * 7.3));
    vec3 floorP = mix(vec3(0.36, 0.24, 0.15), vec3(0.62, 0.60, 0.56), step(0.5, fract(rr * 3.1)));
    vec3 ceilP = vec3(0.86, 0.85, 0.82);
    room = tm == tv.y ? (d.y > 0.0 ? ceilP : floorP) : tm == tv.x ? wallP * 0.82 : wallP;
    // furniture silhouettes against the back wall
    float furn = step(tv.z - 1e-3, tm) * step(hp.y, floorH * (0.25 + 0.2 * fract(rr * 5.7))) * step(abs(hp.x / bay - 0.3 - 0.4 * fract(rr * 9.1)), 0.22);
    room = mix(room, vec3(0.16, 0.13, 0.11), furn);
    float art = step(tv.z - 1e-3, tm) * step(abs(hp.y / floorH - 0.6), 0.1) * step(abs(hp.x / bay - 0.5), 0.12) * step(0.5, fract(rr * 13.0));
    room = mix(room, vec3(0.5, 0.35, 0.25), art);
    room *= mix(1.0, 0.42, clamp(hp.z / dim.z, 0.0, 1.0));
    roomLight = mix(0.40, 1.0, smoothstep(0.0, floorH, hp.y)); // light falls off towards the floor
    // a ceiling fitting: hot spot on the ceiling, visible when looking up into the room
    float lampD = length(hp.xz - vec2(bay * 0.5, dim.z * 0.45));
    roomLight += step(tv.y - 1e-3, tm) * step(0.0, d.y) * 2.5 * (1.0 - smoothstep(0.15, 0.55, lampD));
    // curtains / blinds drawn in some rooms
    float curtain = step(0.62, fract(rr * 17.0)) * step(cf.y, w0.y + (w1.y - w0.y) * (0.35 + 0.6 * fract(rr * 23.0)));
    room = mix(room, mix(vec3(0.85, 0.78, 0.62), vec3(0.55, 0.62, 0.70), step(0.5, fract(rr * 29.0))), curtain * (1.0 - cw * 0.6));
  }
  float roomAvg = 0.42;
  room = mix(vec3(roomAvg * 0.75), room, lodR);

  vec3 glassTint = mix(vec3(0.020, 0.030, 0.040), tintC * 0.07, cw);
  vec3 glassCol = glassTint + room * 0.26;
  // houses: string course between storeys, downpipes, wall-mounted AC condensers under the windows
  float strC = house * below * step(0.5, cid.y) * (1.0 - smoothstep(0.0, 0.045 + fwc.y, cf.y));
  wc = mix(wc, wc * 1.09 + 0.02, strC * lodW);
  wc *= 1.0 - 0.10 * house * below * step(0.5, cid.y) * lodI * smoothstep(0.16, 0.045, cf.y) * step(0.045, cf.y);
  float pipe = (house + shop) * step(hash12(vec2(cid.x, seed + 9.0)), 0.3) * (1.0 - smoothstep(0.035, 0.05 + fwc.x * bay, abs(cf.x * bay - 0.09))) * isWall * step(y, bh);
  wc = mix(wc, wc * 0.78, pipe * lodI);
  vec2 acq = vec2(cf.x * bay - 0.52, cf.y * floorH - 0.50);
  float acOn = (house + shop + tower * (1.0 - glassT)) * step(0.5, cid.y) * step(hash12(cid * 1.31 + seed * 0.9), 0.36) * below * (1.0 - blank) * lodI;
  float acBox = acOn * step(abs(acq.x), 0.40) * step(abs(acq.y), 0.28);
  float acShadow = acOn * step(abs(acq.x - 0.05), 0.40) * step(abs(acq.y + 0.16), 0.28);
  float acFan = acBox * (1.0 - smoothstep(0.19, 0.22, length(acq - vec2(0.10, 0.0))));
  wc = mix(wc, wc * 0.70, acShadow * 0.8);
  wc = mix(wc, vec3(0.74, 0.74, 0.72) * (0.9 + 0.1 * step(0.5, fract(acq.y * 14.0))), acBox);
  wc = mix(wc, vec3(0.12, 0.12, 0.13), acFan);
  wc = mix(wc, wc * 1.15 + 0.03, frame);                  // light window frames
  wc = mix(wc, mix(base * 1.15 + 0.03, vec3(0.10, 0.10, 0.11), step(0.6, style)), bars * opening);
  wc = mix(wc, vec3(0.55, 0.56, 0.57) * (0.85 + 0.15 * step(0.5, fract(cf.y * 14.0))), garage * opening); // roller door ribs
  wc = mix(wc, vec3(0.32, 0.22, 0.14), doorM * opening * (1.0 - garage));   // timber door
  wc = mix(wc, glassCol, glassM);
  wc = mix(wc, vec3(0.06, 0.07, 0.08), mull * 0.85);
  wc = mix(wc, base * 1.1 + 0.03, balSlab * lodW);
  wc = mix(wc, wc * 0.55 + vec3(0.02, 0.03, 0.035), balRail * lodW * 0.6);
  wc = mix(wc, signC, signY);
  wc = mix(wc, bbC, bb);
  wc = mix(wc, base * 1.12 + 0.02, coping);

  // ================= roofs
  vec2 ru = vWall;
  float rf = length(fwidth(ru));
  float rlodF = 1.0 - smoothstep(0.04, 0.16, rf);   // tiles
  float rlodM = 1.0 - smoothstep(0.3, 1.4, rf);     // roof furniture
  vec3 rc = base;
  // fired clay under a tropical sun is a muted orange-brown, not signal orange
  if (rmat < 0.5) rc = mix(vec3(dot(rc, vec3(0.3, 0.55, 0.15))), rc, 0.74) * 0.80;
  // clay tiles: courses up the slope, S-profile across, per-tile colour jitter, weathering at the eaves
  float course = fract(ru.y / 0.33);
  float tileX = ru.x / 0.27 + step(0.5, fract(ru.y / 0.66)) * 0.5;
  float tid = hash12(vec2(floor(tileX), floor(ru.y / 0.33)) + seed);
  vec3 tileC = rc * (0.86 + 0.24 * tid) * mix(0.70, 1.0, smoothstep(0.0, 0.35, course)) * (0.90 + 0.10 * sin(fract(tileX) * 6.2832));
  float moss = smoothstep(0.55, 0.85, vnoise(vec2(ru.x * 0.6, ru.y * 0.25) + seed)) * smoothstep(3.0, 0.0, ru.y);
  tileC = mix(tileC, rc * vec3(0.55, 0.55, 0.48), moss * 0.45);
  // mid range: tiles unresolved, keep a soft course banding, patchy fading and dark weathering
  vec3 tileFar = rc * (0.90 + 0.10 * vnoise(ru * vec2(0.35, 0.9) + seed)) * (1.0 - 0.18 * smoothstep(0.55, 0.9, vnoise(ru * vec2(0.5, 0.12) + seed * 1.3)));
  tileFar *= 0.95 + 0.07 * sin(ru.y * 6.2832 / 0.33) * (1.0 - smoothstep(0.16, 0.4, rf));
  // corrugated metal: ribs down the slope / along the roof
  float rib = 0.5 + 0.5 * sin(ru.x * 6.2832 / 0.2);
  vec3 metalC = rc * (0.88 + 0.12 * rib * rlodF) * (0.92 + 0.12 * vnoise(ru * vec2(0.05, 0.5) + seed));
  metalC *= 1.0 - 0.12 * smoothstep(0.6, 0.9, vnoise(ru * 0.15 + seed)) ; // rust / dirt patches
  float seam = 0.0;
  // concrete flat roof: waterproofing patches, ponding stains, joints
  vec3 concC = rc * (0.88 + 0.16 * vnoise(ru * 0.35 + seed)) * (1.0 - 0.12 * smoothstep(0.55, 0.8, vnoise(ru * 0.09 + seed * 3.0)));
  vec2 jt = abs(fract(ru / 6.0) - 0.5) * 6.0;
  concC *= 1.0 - 0.10 * rlodF * (1.0 - smoothstep(0.0, 0.05 + rf, min(jt.x, jt.y)));
  // big roofs are grey membrane, not white paint; malls get glazed skylight strips
  concC *= (tower > 0.5 || szc > 1.5 ? 0.70 : szc > 0.5 ? 0.86 : 1.0) * (0.92 + 0.16 * bigRoof * vnoise(ru * 0.02 + seed));
  // rooftop furniture on concrete roofs. Small / medium roofs: a water tank (orange or blue), AC
  // condensers and the odd solar heater, sized in metres. Large roofs: rows of big HVAC units.
  float gs = mix(4.5, 11.0, bigRoof);
  vec2 gc = ru / gs; vec2 gi = floor(gc), gf = (fract(gc) - 0.5) * gs;   // gf in metres from the cell centre
  float gr = hash12(gi + seed * 0.71);
  vec2 sh = vec2(0.35, -0.28);
  float pT = mix(0.10, 0.0, bigRoof), pA = mix(0.22, 0.30, bigRoof), pS = mix(0.26, 0.30, bigRoof);
  float tank = step(gr, pT) * (1.0 - smoothstep(0.62, 0.66 + rf, length(gf)));
  float tankSh = step(gr, pT) * (1.0 - smoothstep(0.62, 0.9, length(gf - sh)));
  vec3 tankC = fract(gr * 37.0) < 0.65 ? vec3(0.72, 0.28, 0.05) : vec3(0.07, 0.20, 0.50);
  tankC *= 0.72 + 0.38 * smoothstep(0.6, -0.4, dot(gf, vec2(0.7, -0.7)));
  vec2 acHalf = mix(vec2(0.45, 0.32), vec2(2.4, 1.3), bigRoof);
  float acIn = step(pT, gr) * step(gr, pA);
  float acu = acIn * step(abs(gf.x), acHalf.x) * step(abs(gf.y), acHalf.y);
  float acuSh = acIn * step(abs(gf.x - sh.x), acHalf.x + 0.1) * step(abs(gf.y - sh.y), acHalf.y + 0.1);
  vec2 fq = mix(gf - vec2(0.15, 0.0), vec2(mod(gf.x + 2.4, 1.6) - 0.8, gf.y), bigRoof);
  float fan = acu * (1.0 - smoothstep(mix(0.17, 0.5, bigRoof), mix(0.21, 0.56, bigRoof), length(fq)));
  float solar = step(pA, gr) * step(gr, pS) * (1.0 - bigRoof) * step(abs(gf.x), 1.0) * step(abs(gf.y), 0.55);
  vec3 furn = concC;
  furn = mix(furn, furn * 0.55, max(tankSh, acuSh) * 0.8);
  furn = mix(furn, vec3(0.70, 0.70, 0.68), acu);
  furn = mix(furn, vec3(0.10, 0.10, 0.11), fan);
  furn = mix(furn, vec3(0.04, 0.07, 0.14) + 0.05 * step(0.5, fract(gf.x * 3.0)), solar);
  furn = mix(furn, tankC, tank);
  float furnK = rlodM * (house + shop + pub + tower * 0.6) * (1.0 - isPlant);
  concC = mix(concC, furn, furnK);
  float sklRow = floor(ru.y / 38.0);
  float skl = mall * step(0.4, hash12(vec2(sklRow, seed + 7.0))) * step(abs(fract(ru.y / 38.0) - 0.5), 0.07) * step(0.35, vnoise(vec2(ru.x / 50.0, sklRow * 7.0) + seed));
  vec3 sklC = vec3(0.09, 0.15, 0.21) * (0.75 + 0.45 * step(0.08, fract(ru.x / 1.8)) * rlodF);
  concC = mix(concC, sklC, skl * (1.0 - smoothstep(2.0, 8.0, rf)) * isFlat);
  // metal flat roofs get translucent skylight strips
  float sky = step(0.5, hash12(vec2(floor(ru.x / 7.0), seed))) * step(abs(fract(ru.x / 7.0) - 0.5), 0.07) * (ind + shed);
  metalC = mix(metalC, vec3(0.62, 0.66, 0.68), sky * rlodM * 0.8);
  // dirt washing down the slope
  tileC *= 1.0 - 0.14 * smoothstep(0.45, 0.85, vnoise(vec2(ru.x * 1.7, ru.y * 0.12) + seed * 2.3));
  vec3 roofCol = rmat < 0.5 ? mix(tileFar, tileC, rlodF) : rmat < 1.5 ? metalC : concC;
  // pitched roofs: ridge and hip cappings, a shadowed eave course
  if (isPitch > 0.5) {
    float eLen = bh / 3.0, runMax = seed2 / 8.0, cosT = clamp(N.y, 0.3, 1.0);
    float run = ru.y * cosT;
    float hipD = (eLen * 0.5 - abs(ru.x) - run) * 0.7071;
    float ridgeD = (runMax - run) / cosT;
    float capD = min(hipD, ridgeD);
    float cap = 1.0 - smoothstep(0.14 - rf, 0.14 + rf + 0.01, capD);
    float capSh = (1.0 - smoothstep(0.14, 0.36, capD)) * (1.0 - cap);
    float capLod = 1.0 - smoothstep(0.25, 1.1, rf);
    float capSeg = 0.80 + 0.20 * smoothstep(0.0, 0.3, fract((hipD < ridgeD ? ru.y * 1.25 : ru.x) / 0.38));
    vec3 capC = (rmat < 0.5 ? rc * 0.90 : rc * 1.06) * mix(0.93, capSeg, rlodF);
    roofCol = mix(roofCol, roofCol * 0.70, capSh * capLod * step(rmat, 0.5));
    roofCol = mix(roofCol, capC, cap * capLod);
    roofCol *= 1.0 - 0.28 * (1.0 - smoothstep(0.0, 0.12 + rf, ru.y)) * capLod;
  }
  roofCol *= 1.0 - 0.10 * smoothstep(0.6, 0.9, vnoise(ru * 0.04 + seed)); // large-scale weathering

  // ================= plant rooms: louvres
  vec3 pc = base * (1.0 - 0.15 * step(0.5, fract(y / 0.25)) * step(fract(vWall.x / 3.0), 0.6) * lodI);

  col = wc * isWall + roofCol * (isFlat + isPitch) + base * isTrim + pc * isPlant;
  diffuseColor.rgb = col;
`;

const BLD_EMISSIVE = /* glsl */ `
  // ---- glass: sky reflection by day
  float fres = 0.04 + 0.96 * pow(1.0 - max(dot(-Vd, N), 0.0), 5.0);
  vec3 Rv = reflect(Vd, N);
  float panelJ = hash12(cid * 3.1 + seed) - 0.5;   // curtain-wall panels are never quite coplanar
  Rv.y += panelJ * 0.09 * cw;
  vec3 skyR = mix(uSkyHor, uSkyTop, pow(clamp(Rv.y, 0.0, 1.0), 0.5));
  // below the reflected horizon the glass mirrors the neighbourhood, not the sky
  float skyline = smoothstep(-0.02, 0.07, Rv.y - 0.10 * vnoise(vec2((Rv.x * 5.0 + Rv.z * 7.0) + seed, cid.y * 0.3)));
  skyR = mix(uSkyHor * mix(vec3(0.20, 0.21, 0.20), vec3(0.42, 0.44, 0.45), cw), skyR, skyline);
  skyR *= 0.90 + 0.22 * skyline * vnoise(vec2(Rv.x * 4.0 + Rv.z * 3.0, Rv.y * 6.0));   // clouds
  float reflM = glassM + glassT * below * (1.0 - glassM) * 0.7;                      // spandrels mirror too
  vec3 reflC = skyR * mix(vec3(1.0), tintC, cw) * (mix(0.05, 0.32, cw) + 0.6 * fres) * (1.0 + 0.5 * panelJ * cw);
  totalEmissiveRadiance += reflC * mix(0.6, 1.0, cw) * reflM * isWall * (1.0 - uNight * 0.92);
  if (uNight > 0.001) {
    float litFrac = clamp(mix(mix(0.34, 0.52, shop), 0.48, tower) * mix(1.0, 0.65, step(3.5, kind)) * uLitScale, 0.0, 0.95);
    // towers: fewer rooms lit, and whole floors tend to be lit or dark together
    float lit = step(fract(rr * 3.7 + cellR * 0.3), litFrac * mix(1.0, 0.30 + 1.0 * hash12(vec2(cid.y, seed + 13.0)), tower));
    vec3 warm = mix(vec3(1.0, 0.70, 0.40), vec3(1.0, 0.86, 0.66), fract(rr * 5.0));
    vec3 lcol = mix(warm, vec3(0.78, 0.88, 1.0), step(0.80, fract(rr * 11.0)) * mix(0.35, 1.0, max(tower, shop)));
    float inten = 0.55 + 1.5 * fract(rr * 19.0) * fract(rr * 19.0);
    vec3 eNear = room * roomLight * lcol * lit * inten * 1.25;
    vec3 eFar = lcol * litFrac * (0.35 + 0.4 * lodW) * 0.55;
    vec3 eWin = mix(eFar * winArea, eNear * glassM, lodR) * hasWin;
    eWin = mix(eWin, lcol * lit * inten * 0.62 * win * hasWin, lodW * (1.0 - lodR) * (1.0 - shopFront) );
    // shopfronts: bright display windows (some shuttered), glowing signboards
    float shut = step(0.7, hash12(vec2(floor(vWall.x / 5.8), seed + 4.0)));
    vec3 eShop = shopFront * glassM * (1.0 - shut) * vec3(1.0, 0.80, 0.58) * (0.25 + room * 1.1) * uLitScale;
    vec3 eSign = signY * signC * (1.3 + 0.8 * signText) * step(0.3, sr) + bb * bbC * 1.4;
    // crown lighting on tall towers
    float cr = fract(seed * 0.618);
    vec3 crown = mix(vec3(0.45, 0.85, 1.0), mix(vec3(1.0, 0.78, 0.45), vec3(1.0), step(0.75, cr)), step(0.45, cr));
    vec3 eCrown = crown * isWall * tower * step(55.0, bh) * smoothstep(bh + 0.2, bh + 0.8, y) * 2.4;
    // street light washing the lower walls, a little sky glow on roofs
    vec3 lampC = vec3(1.0, 0.70, 0.42);
    // (y is only a height on walls; elsewhere it is a roof coordinate and exp() of it can overflow to NaN)
    vec3 eSpill = isWall > 0.5 ? diffuseColor.rgb * lampC * (site.g * 2.2 + site.g * site.g * 2.5) * exp(-clamp(y, 0.0, 200.0) / 9.0) : vec3(0.0);
    vec3 eRoof = diffuseColor.rgb * vec3(0.9, 0.7, 0.5) * site.g * 0.25 * (isFlat + isPitch);
    totalEmissiveRadiance += (eWin * mix(1.35, 0.85, tower) + eShop + eSign + eCrown * 0.4 * step(0.5, cr) + eSpill + eRoof) * uNight;
  }
`;

function makeMaterial(env, site) {
  const U = env.uniforms;
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.86, metalness: 0.0 });
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, site.uniforms, { uNight: U.uNight, uLitScale: U.uLitScale, uTime: U.uTime, uSkyTop: U.uSkyTop, uSkyHor: U.uSkyHor });
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aB; attribute vec2 aP; varying vec2 vWall; varying vec4 vB; varying vec2 vP; varying vec3 vWPos; varying vec3 vWN;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWall = uv; vB = aB; vP = aP; vWN = normal; vWPos = (modelMatrix * vec4(position, 1.0)).xyz;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec2 vWall; varying vec4 vB; varying vec2 vP; varying vec3 vWPos; varying vec3 vWN;
        uniform float uNight, uLitScale, uTime; uniform vec3 uSkyTop, uSkyHor;\n${NOISE}\n${SITE_GLSL}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${BLD_COLOR}`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(mix(roughnessFactor, 0.55, (isPitch + isFlat) * step(0.5, rmat) * step(rmat, 1.5)), 0.12, glassM);')
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${BLD_EMISSIVE}`);
  };
  return mat;
}
