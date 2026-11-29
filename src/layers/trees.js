// Vegetation (instanced, tiled for culling):
//   - canopy trees scattered over mangrove / forest / park / golf polygons
//   - yard trees in the open ground between houses (site-map occupancy mask: never inside houses or roads)
//   - coconut / royal palms lining the arterials and their medians - the signature PIK streetscape
import * as THREE from 'three';
import { lineStarts } from './ribbons.js';

const SPEC = {
  mangrove: { per: 150, r: [4.5, 7.5], colors: ['#2c6040', '#35704a', '#285a3c', '#3f7a4c'] },
  forest: { per: 170, r: [4.5, 8], colors: ['#3a733f', '#468349', '#336a36', '#538e47'] },
  grass: { per: 2400, r: [3.5, 6], colors: ['#4a8c47', '#5a9a50', '#417f41'] },
  golf: { per: 1500, r: [4, 7], colors: ['#3b7f42', '#4f934d', '#468846'] },
};
const MAX = 90000, TILE = 2400;
const rng = (a) => () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

// ------------------------------------------------------------------ templates
function canopyGeometry() {
  // lumpy crown: icosphere with deterministic vertex jitter, sitting on a short trunk
  const crown = new THREE.IcosahedronGeometry(1, 1);
  const p = crown.attributes.position, r = rng(7);
  const seen = new Map();
  for (let i = 0; i < p.count; i++) {
    const k = `${p.getX(i).toFixed(3)},${p.getY(i).toFixed(3)},${p.getZ(i).toFixed(3)}`;
    if (!seen.has(k)) seen.set(k, 0.82 + r() * 0.3);
    const s = seen.get(k); p.setXYZ(i, p.getX(i) * s, p.getY(i) * s * 0.8, p.getZ(i) * s);
  }
  crown.computeVertexNormals();
  return crown;
}
function palmCrownGeometry() {
  // 9 arching fronds, each a tapered strip bending down from the crown
  const P = [], I = [];
  const fronds = 9, segs = 5, len = 4.2;
  for (let f = 0; f < fronds; f++) {
    const a = (f / fronds) * Math.PI * 2 + (f % 2) * 0.2, ca = Math.cos(a), sa = Math.sin(a);
    const lift = 0.55 - (f % 3) * 0.22;
    const base = P.length / 3;
    for (let s = 0; s <= segs; s++) {
      const t = s / segs, d = t * len;
      const y = lift * d - 0.55 * d * d / len * 1.4;
      const w = 0.55 * Math.sin(Math.PI * Math.min(1, t * 1.15 + 0.08)) + 0.04;
      const px = -sa * w, pz = ca * w;
      P.push(ca * d + px, y, sa * d + pz, ca * d - px, y - 0.08, sa * d - pz);
      if (s < segs) { const v = base + s * 2; I.push(v, v + 1, v + 2, v + 1, v + 3, v + 2); }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setIndex(I); g.computeVertexNormals();
  // bias normals upward so the double-sided fronds light like foliage, not paper
  const n = g.attributes.normal;
  for (let i = 0; i < n.count; i++) { const x = n.getX(i), y = Math.abs(n.getY(i)) + 0.6, z = n.getZ(i), l = Math.hypot(x, y, z); n.setXYZ(i, x / l, y / l, z / l); }
  return g;
}

// ------------------------------------------------------------------ build
export function buildTrees(data, site) {
  const rand = rng(20261129);
  const core = data.meta.core;
  const group = new THREE.Group();
  const crowns = new Map(); // tile -> [x, y, z, sx, sy, sz, rot, r, g, b]
  const palms = new Map();  // tile -> [x, z, h, lean, rot, r, g, b]
  const push = (map, x, z, arr) => { const k = Math.floor(x / TILE) + ',' + Math.floor(z / TILE); let b = map.get(k); if (!b) map.set(k, (b = [])); b.push(...arr); };
  const col = new THREE.Color();
  const inCore = (x, z, pad = 500) => x > core.x0 - pad && x < core.x1 + pad && z > core.z0 - pad && z < core.z1 + pad;
  const free = (x, z) => !site?.mask || site.maskAt(x, z) === 4;

  // ---- area canopy
  let expected = 0; const classes = [];
  for (const cls in SPEC) {
    const xy = data.get(`area_${cls}_xy`), idx = data.get(`area_${cls}_idx`);
    let area = 0;
    for (let i = 0; i < idx.length; i += 3) {
      const a = idx[i] * 2, b = idx[i + 1] * 2, c = idx[i + 2] * 2;
      area += Math.abs((xy[b] - xy[a]) * (xy[c + 1] - xy[a + 1]) - (xy[c] - xy[a]) * (xy[b + 1] - xy[a + 1])) / 2;
    }
    classes.push({ cls, xy, idx, area }); expected += area / SPEC[cls].per;
  }
  const thin = Math.min(1, MAX / Math.max(1, expected));
  let nCanopy = 0;
  for (const { cls, xy, idx } of classes) {
    const sp = SPEC[cls], palette = sp.colors.map((h) => new THREE.Color(h));
    for (let i = 0; i < idx.length; i += 3) {
      const a = idx[i] * 2, b = idx[i + 1] * 2, c = idx[i + 2] * 2;
      const ax = xy[a], az = xy[a + 1], bx = xy[b], bz = xy[b + 1], cx = xy[c], cz = xy[c + 1];
      const area = Math.abs((bx - ax) * (cz - az) - (cx - ax) * (bz - az)) / 2;
      let n = (area / sp.per) * thin; n = Math.floor(n) + (rand() < n % 1 ? 1 : 0);
      for (let k = 0; k < n; k++) {
        let u = rand(), v = rand(); if (u + v > 1) { u = 1 - u; v = 1 - v; }
        const x = ax + (bx - ax) * u + (cx - ax) * v, z = az + (bz - az) * u + (cz - az) * v;
        if (!inCore(x, z)) continue;
        if (site?.mask && (site.maskAt(x, z) & 3)) continue; // not on buildings / paths
        const r = sp.r[0] + rand() * (sp.r[1] - sp.r[0]), hy = 0.8 + rand() * 0.55;
        col.copy(palette[Math.floor(rand() * palette.length)]).multiplyScalar(0.85 + rand() * 0.3);
        push(crowns, x, z, [x, r * hy * 0.62 + (cls === 'mangrove' ? 0 : r * 0.35), z, r, r * hy, r, rand() * 6.28, col.r, col.g, col.b]);
        nCanopy++;
      }
    }
  }

  // ---- yard trees between houses
  let nYard = 0;
  if (site?.mask) {
    const yardPal = ['#3f7d3c', '#4b8a45', '#5b9450', '#356f37', '#6a9a4f'].map((h) => new THREE.Color(h));
    const near = (x, z) => (site.maskAt(x + 6, z) | site.maskAt(x - 6, z) | site.maskAt(x, z + 6) | site.maskAt(x, z - 6)) & 1;
    for (let s = 0; s < 900000 && nYard < 42000; s++) {
      const x = core.x0 + rand() * (core.x1 - core.x0), z = core.z0 + rand() * (core.z1 - core.z0);
      if (!free(x, z) || !near(x, z)) continue;
      if (!free(x + 2.5, z) || !free(x - 2.5, z) || !free(x, z + 2.5) || !free(x, z - 2.5)) continue;
      const r = 2.2 + rand() * 2.4, hy = 0.85 + rand() * 0.4;
      col.copy(yardPal[Math.floor(rand() * yardPal.length)]).multiplyScalar(0.85 + rand() * 0.3);
      push(crowns, x, z, [x, r * hy * 0.62 + r * 0.55, z, r, r * hy, r, rand() * 6.28, col.r, col.g, col.b]);
      nYard++;
    }
  }

  // ---- palms along arterials (both kerbs) and in medians of divided roads
  let nPalm = 0;
  {
    const meta = data.get('lineMeta'), xy = data.get('lineXY'), starts = lineStarts(meta);
    const palmPal = ['#4f7f36', '#5a8a3a', '#46752f', '#628f40'].map((h) => new THREE.Color(h));
    for (let i = 0; i < meta.length / 4; i++) {
      const cls = meta[i * 4], np = meta[i * 4 + 1], flags = meta[i * 4 + 3];
      if (cls < 1 || cls > 4 || (flags & 8) || (flags & 1) || np < 2) continue;
      const half = meta[i * 4 + 2] / 20, oneway = flags & 4;
      const walk = { 2: 2.6, 3: 2.4, 4: 2.0 }[cls] || 1.5;
      const spacing = cls <= 2 ? 11 : 14;
      const sides = oneway ? [[-1, half + 2.2], [1, half + walk * 0.55]] : [[1, half + walk * 0.55], [-1, half + walk * 0.55]];
      const s = starts[i] * 2;
      let carry = rand() * spacing;
      for (let j = 0; j < np - 1; j++) {
        const ax = xy[s + j * 2], az = xy[s + j * 2 + 1], dx = xy[s + j * 2 + 2] - ax, dz = xy[s + j * 2 + 3] - az, L = Math.hypot(dx, dz) || 1e-6;
        const ux = dx / L, uz = dz / L, nx = uz, nz = -ux;
        for (let t = carry; t < L; t += spacing) {
          for (const [sd, off] of sides) {
            const x = ax + ux * t + nx * sd * off, z = az + uz * t + nz * sd * off;
            if (!inCore(x, z, 0)) continue;
            if (site?.mask && (site.maskAt(x, z) & 1)) continue;
            const h = 7 + rand() * 5;
            col.copy(palmPal[Math.floor(rand() * palmPal.length)]).multiplyScalar(0.85 + rand() * 0.3);
            push(palms, x, z, [x, z, h, (rand() - 0.5) * 0.12, rand() * 6.28, col.r, col.g, col.b]);
            nPalm++;
          }
        }
        carry = (carry - L) % spacing; if (carry < 0) carry += spacing;
      }
    }
  }

  // ---- meshes
  const crownGeo = canopyGeometry();
  const trunkGeo = new THREE.CylinderGeometry(0.16, 0.26, 1, 5).translate(0, 0.5, 0);
  const leafMat = new THREE.MeshStandardMaterial({ flatShading: true, roughness: 0.92, metalness: 0 });
  const barkMat = new THREE.MeshStandardMaterial({ color: '#6b5846', roughness: 0.95 });
  const palmTrunk = new THREE.CylinderGeometry(0.17, 0.24, 1, 6).translate(0, 0.5, 0);
  const palmCrown = palmCrownGeometry();
  const frondMat = new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0, side: THREE.DoubleSide });
  const palmBark = new THREE.MeshStandardMaterial({ color: '#8a7a66', roughness: 0.95 });

  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0), e = new THREE.Euler();
  const finish = (im) => { im.instanceMatrix.needsUpdate = true; if (im.instanceColor) im.instanceColor.needsUpdate = true; im.computeBoundingSphere(); im.castShadow = im.receiveShadow = true; im.matrixAutoUpdate = false; group.add(im); };
  for (const b of crowns.values()) {
    const n = b.length / 10;
    const cm = new THREE.InstancedMesh(crownGeo, leafMat, n), tm = new THREE.InstancedMesh(trunkGeo, barkMat, n);
    for (let i = 0; i < n; i++) {
      const o = i * 10;
      q.setFromAxisAngle(up, b[o + 6]);
      cm.setMatrixAt(i, m4.compose(p.set(b[o], b[o + 1], b[o + 2]), q, s.set(b[o + 3], b[o + 4], b[o + 5])));
      cm.setColorAt(i, col.setRGB(b[o + 7], b[o + 8], b[o + 9]));
      const th = Math.max(0.5, b[o + 1] - b[o + 4] * 0.5);
      tm.setMatrixAt(i, m4.compose(p.set(b[o], 0, b[o + 2]), q, s.set(b[o + 3] * 0.22, th, b[o + 3] * 0.22)));
    }
    finish(cm); finish(tm);
  }
  for (const b of palms.values()) {
    const n = b.length / 8;
    const cm = new THREE.InstancedMesh(palmCrown, frondMat, n), tm = new THREE.InstancedMesh(palmTrunk, palmBark, n);
    for (let i = 0; i < n; i++) {
      const o = i * 8, h = b[o + 2], lean = b[o + 3];
      e.set(lean, b[o + 4], lean * 0.6); q.setFromEuler(e);
      tm.setMatrixAt(i, m4.compose(p.set(b[o], 0, b[o + 1]), q, s.set(1, h, 1)));
      // crown sits at the top of the (leaning) trunk
      const top = new THREE.Vector3(0, h, 0).applyQuaternion(q);
      q.setFromAxisAngle(up, b[o + 4]);
      const k = 0.85 + (h - 7) / 5 * 0.3;
      cm.setMatrixAt(i, m4.compose(p.set(b[o] + top.x, top.y, b[o + 1] + top.z), q, s.set(k, k, k)));
      cm.setColorAt(i, col.setRGB(b[o + 5], b[o + 6], b[o + 7]));
    }
    finish(cm); finish(tm);
  }
  group.userData.count = nCanopy + nYard + nPalm;
  group.userData.breakdown = { canopy: nCanopy, yard: nYard, palms: nPalm };
  return group;
}
