// Low-poly canopy scattered over mangrove / forest / park / golf polygons (instanced, tiled for culling).
import * as THREE from 'three';

const SPEC = {
  mangrove: { per: 150, r: [4.5, 7.5], colors: ['#2f6e45', '#3a7d4c', '#2a6240', '#468a52'] },
  forest: { per: 170, r: [4.5, 8], colors: ['#3d7f43', '#4d9150', '#357238', '#5a9c4c'] },
  grass: { per: 2400, r: [3.5, 6], colors: ['#4f9a4c', '#62a855', '#458a45'] },
  golf: { per: 1500, r: [4, 7], colors: ['#3f8a45', '#56a052', '#4a9449'] },
};
const MAX = 90000, TILE = 2400;
const rng = (a) => () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

export function buildTrees(data) {
  const rand = rng(20261129);
  const core = data.meta.core;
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
  const buckets = new Map(); const col = new THREE.Color();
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
        if (x < core.x0 - 500 || x > core.x1 + 500 || z < core.z0 - 500 || z > core.z1 + 500) continue;
        const key = Math.floor(x / TILE) + ',' + Math.floor(z / TILE);
        let bkt = buckets.get(key); if (!bkt) buckets.set(key, (bkt = []));
        const r = sp.r[0] + rand() * (sp.r[1] - sp.r[0]);
        col.copy(palette[Math.floor(rand() * palette.length)]).multiplyScalar(0.85 + rand() * 0.3);
        bkt.push(x, z, r, 0.8 + rand() * 0.55, rand() * 6.28, col.r, col.g, col.b);
      }
    }
  }
  const geo = new THREE.IcosahedronGeometry(1, 0);
  const mat = new THREE.MeshStandardMaterial({ flatShading: true, roughness: 0.95, metalness: 0 });
  const group = new THREE.Group(); const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
  let total = 0;
  for (const bkt of buckets.values()) {
    const n = bkt.length / 8; total += n;
    const mesh = new THREE.InstancedMesh(geo, mat, n);
    for (let i = 0; i < n; i++) {
      const o = i * 8, r = bkt[o + 2], hy = bkt[o + 3];
      p.set(bkt[o], r * hy * 0.62, bkt[o + 1]); s.set(r, r * hy, r); q.setFromAxisAngle(up, bkt[o + 4]);
      mesh.setMatrixAt(i, m4.compose(p, q, s));
      mesh.setColorAt(i, col.setRGB(bkt[o + 5], bkt[o + 6], bkt[o + 7]));
    }
    mesh.instanceMatrix.needsUpdate = true; mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingSphere(); mesh.computeBoundingBox();
    mesh.castShadow = true; mesh.receiveShadow = true; mesh.matrixAutoUpdate = false;
    group.add(mesh);
  }
  group.userData.count = total;
  return group;
}
