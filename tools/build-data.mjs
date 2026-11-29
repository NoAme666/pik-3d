// Turn raw Overpass JSON (raw/*.json) into the compact binary scene used by the viewer:
//   public/data/scene.json  (metadata + buffer table + POIs)
//   public/data/scene.bin   (typed-array sections)
// Usage: node tools/build-data.mjs
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import earcut from 'earcut';
import { CORE, WIDE } from './fetch-osm.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RAW = path.join(ROOT, 'raw');
const OUT = path.join(ROOT, 'public', 'data');

// ---------------------------------------------------------------- projection
const LON0 = (CORE[1] + CORE[3]) / 2;
const LAT0 = (CORE[0] + CORE[2]) / 2;
const D2R = Math.PI / 180;
const KX = Math.cos(LAT0 * D2R) * D2R * 6378137;
const KZ = D2R * 6378137;
// world: +X east, +Z south, metres
const px = (lon) => (lon - LON0) * KX;
const pz = (lat) => -(lat - LAT0) * KZ;
const CORE_M = { x0: px(CORE[1]), x1: px(CORE[3]), z0: pz(CORE[2]), z1: pz(CORE[0]) };

const load = async (name) => {
  try { return JSON.parse(await readFile(path.join(RAW, `${name}.json`), 'utf8')).elements; }
  catch { console.warn(`! raw/${name}.json missing - layer skipped (run: npm run data:fetch)`); return []; }
};
const hash = (n) => { let x = (Number(n) ^ 0x9e3779b9) >>> 0; x = Math.imul(x ^ (x >>> 16), 0x85ebca6b); x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35); return ((x ^ (x >>> 16)) >>> 0) / 4294967296; };

// ---------------------------------------------------------------- geometry helpers
const ringArea = (r) => { let a = 0; for (let i = 0, n = r.length; i < n; i++) { const p = r[i], q = r[(i + 1) % n]; a += p[0] * q[1] - q[0] * p[1]; } return a / 2; };
const geomToRing = (g) => {
  const r = [];
  for (const p of g) { if (!p) continue; const x = px(p.lon), z = pz(p.lat); const l = r[r.length - 1]; if (!l || Math.abs(l[0] - x) > 0.02 || Math.abs(l[1] - z) > 0.02) r.push([x, z]); }
  return r;
};
const closeRing = (r) => { if (r.length > 1) { const a = r[0], b = r[r.length - 1]; if (Math.abs(a[0] - b[0]) < 0.05 && Math.abs(a[1] - b[1]) < 0.05) r.pop(); } return r; };
const isClosedGeom = (g) => g.length > 3 && g[0].lat === g[g.length - 1].lat && g[0].lon === g[g.length - 1].lon;

function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]]; const t2 = tol * tol;
  while (stack.length) {
    const [a, b] = stack.pop(); const ax = pts[a][0], ay = pts[a][1], bx = pts[b][0], by = pts[b][1];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy; let best = -1, bd = t2;
    for (let i = a + 1; i < b; i++) {
      let t = len2 ? ((pts[i][0] - ax) * dx + (pts[i][1] - ay) * dy) / len2 : 0; t = Math.max(0, Math.min(1, t));
      const ex = pts[i][0] - ax - t * dx, ey = pts[i][1] - ay - t * dy, d = ex * ex + ey * ey;
      if (d > bd) { bd = d; best = i; }
    }
    if (best >= 0) { keep[best] = 1; stack.push([a, best], [best, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}
const pointInRing = (p, r) => { let c = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const a = r[i], b = r[j]; if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) c = !c; } return c; };

// Join multipolygon member ways into closed rings (lon/lat geometry objects).
function assembleRings(members, role) {
  const segs = members.filter((m) => m.type === 'way' && m.geometry && (m.role === role || (role === 'outer' && !m.role))).map((m) => m.geometry.filter(Boolean));
  const key = (p) => `${p.lat},${p.lon}`; const rings = []; const used = new Array(segs.length).fill(false);
  for (let i = 0; i < segs.length; i++) {
    if (used[i] || segs[i].length < 2) continue; used[i] = true; let ring = segs[i].slice();
    for (let guard = 0; guard < 10000; guard++) {
      if (key(ring[0]) === key(ring[ring.length - 1]) && ring.length > 3) break;
      const tail = key(ring[ring.length - 1]); let found = false;
      for (let j = 0; j < segs.length; j++) {
        if (used[j] || segs[j].length < 2) continue;
        if (key(segs[j][0]) === tail) { ring = ring.concat(segs[j].slice(1)); used[j] = true; found = true; break; }
        if (key(segs[j][segs[j].length - 1]) === tail) { ring = ring.concat(segs[j].slice(0, -1).reverse()); used[j] = true; found = true; break; }
      }
      if (!found) break;
    }
    if (ring.length > 3) rings.push(ring);
  }
  return rings;
}

// ---------------------------------------------------------------- mesh accumulators (flat, triangulated)
const AREA_CLASSES = ['land', 'residential', 'commercial', 'industrial', 'construction', 'farmland', 'airport', 'apron', 'grass', 'golf', 'golfgreen', 'forest', 'mangrove', 'sand', 'pond', 'water', 'pier'];
const meshes = Object.fromEntries(AREA_CLASSES.map((c) => [c, { xy: [], idx: [], polys: 0 }]));
function addPolygon(cls, outer, holes = [], tol = 0.4) {
  const m = meshes[cls]; if (!m) return;
  outer = closeRing(simplify(outer, tol)); if (outer.length < 3 || Math.abs(ringArea(outer)) < 4) return;
  const flat = [], holeIdx = [];
  for (const p of outer) flat.push(p[0], p[1]);
  for (let h of holes) { h = closeRing(simplify(h, tol)); if (h.length < 3) continue; holeIdx.push(flat.length / 2); for (const p of h) flat.push(p[0], p[1]); }
  const tri = earcut(flat, holeIdx.length ? holeIdx : undefined, 2); if (!tri.length) return;
  const base = m.xy.length / 2;
  for (const v of flat) m.xy.push(v);
  for (const t of tri) m.idx.push(base + t);
  m.polys++;
}

// ---------------------------------------------------------------- lines (roads / waterways / runways / piers)
const LINE = { motorway: 0, trunk: 1, primary: 2, secondary: 3, tertiary: 4, residential: 5, service: 6, pedestrian: 7, river: 10, canal: 11, stream: 12, runway: 20, taxiway: 21, pier: 30 };
const lineMeta = [], lineXY = [];
function addLine(cls, pts, width, flags = 0) {
  pts = simplify(pts, 0.3); if (pts.length < 2) return;
  for (let o = 0; o < pts.length - 1; o += 65000) {
    const part = pts.slice(o, o + 65001);
    lineMeta.push(cls, part.length, Math.min(65535, Math.round(width * 10)), flags);
    for (const p of part) lineXY.push(p[0], p[1]);
  }
}

// ================================================================ 1. coastline -> land polygons
async function buildLand() {
  const ways = (await load('coast')).filter((e) => e.type === 'way' && e.geometry && e.nodes);
  const byStart = new Map(), byEnd = new Map();
  for (const w of ways) { byStart.set(w.nodes[0], w); byEnd.set(w.nodes[w.nodes.length - 1], w); }
  const used = new Set(), chains = [];
  for (const w of ways) {
    if (used.has(w.id)) continue; used.add(w.id);
    let pts = w.geometry.map((g) => [g.lon, g.lat]); let first = w.nodes[0], last = w.nodes[w.nodes.length - 1];
    while (first !== last) { const n = byStart.get(last); if (!n || used.has(n.id)) break; used.add(n.id); pts = pts.concat(n.geometry.slice(1).map((g) => [g.lon, g.lat])); last = n.nodes[n.nodes.length - 1]; }
    while (first !== last) { const n = byEnd.get(first); if (!n || used.has(n.id)) break; used.add(n.id); pts = n.geometry.slice(0, -1).map((g) => [g.lon, g.lat]).concat(pts); first = n.nodes[0]; }
    chains.push({ pts, closed: first === last });
  }
  const [S, W, N, E] = WIDE, Wd = E - W, Ht = N - S, P = 2 * (Wd + Ht);
  const inside = (p) => p[0] >= W && p[0] <= E && p[1] >= S && p[1] <= N;
  // perimeter parameter, counter-clockwise from the SW corner
  const param = (p) => {
    const dS = Math.abs(p[1] - S), dE = Math.abs(p[0] - E), dN = Math.abs(p[1] - N), dW = Math.abs(p[0] - W), m = Math.min(dS, dE, dN, dW);
    if (m === dS) return p[0] - W; if (m === dE) return Wd + (p[1] - S); if (m === dN) return Wd + Ht + (E - p[0]); return 2 * Wd + Ht + (N - p[1]);
  };
  const cross = (a, b) => { // intersection of segment a(inside/outside)->b with the rect border, closest to the outside point
    let t0 = 0, t1 = 1; const dx = b[0] - a[0], dy = b[1] - a[1];
    const clip = (p, q) => { if (p === 0) return q >= 0; const r = q / p; if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; } return true; };
    if (clip(-dx, a[0] - W) && clip(dx, E - a[0]) && clip(-dy, a[1] - S) && clip(dy, N - a[1])) return [[a[0] + t0 * dx, a[1] + t0 * dy], [a[0] + t1 * dx, a[1] + t1 * dy], t0, t1];
    return null;
  };
  const islands = [], pieces = [];
  for (const c of chains) {
    let pts = c.pts;
    if (c.closed) {
      if (pts.every(inside)) { islands.push(pts.slice(0, -1)); continue; }
      const k = pts.findIndex((p) => !inside(p)); pts = pts.slice(k, -1).concat(pts.slice(0, k + 1)); // rotate so we start outside
    }
    let cur = null;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i], pin = inside(p);
      if (i === 0) { if (pin) cur = { pts: [p], open: true }; continue; }
      const q = pts[i - 1], qin = inside(q);
      if (qin && pin) { cur.pts.push(p); }
      else if (qin && !pin) { const x = cross(q, p); cur.pts.push(x ? x[1] : q); if (!cur.open) pieces.push(cur); cur = null; }
      else if (!qin && pin) { const x = cross(q, p); cur = { pts: [x ? x[0] : p, p] }; }
      else { const x = cross(q, p); if (x && x[3] - x[2] > 1e-9) pieces.push({ pts: [x[0], x[1]] }); }
    }
    // chains that start or end inside the rect are data gaps: ignore them
  }
  for (const pc of pieces) { pc.tS = param(pc.pts[0]); pc.tE = param(pc.pts[pc.pts.length - 1]); }
  const corners = [[0, [W, S]], [Wd, [E, S]], [Wd + Ht, [E, N]], [2 * Wd + Ht, [W, N]]];
  const rings = [];
  for (const start of pieces) {
    if (start.done) continue;
    const ring = []; let cur = start;
    for (let guard = 0; guard < 1000; guard++) {
      cur.done = true; for (const p of cur.pts) ring.push(p);
      let best = null, bd = Infinity;
      for (const c of pieces) { let d = c.tS - cur.tE; if (d <= 0) d += P; if ((c === start || !c.done) && d < bd) { bd = d; best = c; } }
      if (!best) break;
      for (const [ct, cp] of corners) { let d = ct - cur.tE; if (d < 0) d += P; if (d < bd) ring.push({ d, cp }); }
      // corners were pushed tagged with their distance; sort the trailing run
      let k = ring.length; while (k > 0 && ring[k - 1].cp) k--;
      const tail = ring.splice(k).sort((a, b) => a.d - b.d).map((o) => o.cp); for (const cp of tail) ring.push(cp);
      if (best === start) break; cur = best;
    }
    rings.push(ring);
  }
  let nv = 0;
  for (const r of rings.concat(islands)) {
    const m = r.map((p) => [px(p[0]), pz(p[1])]);
    // keep detail near the core, relax far away
    const cx = m.reduce((s, p) => s + p[0], 0) / m.length, cz = m.reduce((s, p) => s + p[1], 0) / m.length;
    const far = Math.hypot(cx, cz) > 14000 && m.length < 4000;
    const before = meshes.land.xy.length; addPolygon('land', m, [], far ? 6 : 1.2); nv += (meshes.land.xy.length - before) / 2;
  }
  console.log(`land: ${chains.length} chains -> ${rings.length} mainland rings + ${islands.length} islands, ${nv} verts`);
}

// ================================================================ 2. areas / waterways / aeroways
const WATERWAY_W = { river: 22, canal: 11, stream: 5, drain: 3.5, ditch: 2.5 };
function classifyArea(t) {
  if (t.golf) { if (/green|fairway|tee/.test(t.golf)) return 'golfgreen'; if (t.golf === 'bunker') return 'sand'; if (/water/.test(t.golf)) return 'water'; if (t.golf === 'rough') return 'golf'; return null; }
  if (t.natural === 'water' || t.landuse === 'reservoir' || t.landuse === 'basin') return /fish|pond|aquaculture/.test(t.water || '') ? 'pond' : 'water';
  if (t.landuse === 'aquaculture' || t.landuse === 'salt_pond') return 'pond';
  if (t.waterway && /riverbank|dock|boatyard/.test(t.waterway)) return 'water';
  if (t.natural === 'wetland') return 'mangrove';
  if (t.natural === 'wood' || t.landuse === 'forest') return 'forest';
  if (t.natural === 'beach' || t.natural === 'sand') return 'sand';
  if (t.leisure === 'golf_course') return 'golf';
  if (t.natural === 'scrub' || t.natural === 'grassland' || /^(park|garden|pitch)$/.test(t.leisure || '') || /^(grass|meadow|village_green|recreation_ground|cemetery)$/.test(t.landuse || '')) return 'grass';
  if (t.aeroway === 'apron' || t.aeroway === 'runway' || t.aeroway === 'taxiway' || t.aeroway === 'helipad') return 'apron';
  if (t.aeroway === 'aerodrome') return 'airport';
  if (t.man_made && /pier|breakwater|groyne|bridge/.test(t.man_made)) return 'pier';
  switch (t.landuse) {
    case 'residential': return 'residential';
    case 'commercial': case 'retail': return 'commercial';
    case 'industrial': case 'port': case 'railway': case 'depot': case 'military': return 'industrial';
    case 'construction': case 'brownfield': case 'greenfield': case 'landfill': return 'construction';
    case 'farmland': case 'farmyard': case 'orchard': case 'plantation': case 'allotments': return 'farmland';
  }
  return null;
}
async function buildAreas() {
  const els = (await load('areas')).concat((await load('water_wide')).map((e) => ({ ...e, wide: true })));
  const seen = new Set(); let nLines = 0;
  for (const e of els) {
    const k = e.type + e.id; if (seen.has(k)) continue; seen.add(k);
    const t = e.tags || {};
    if (e.type === 'way') {
      if (!e.geometry) continue;
      const closed = isClosedGeom(e.geometry);
      if (t.waterway && WATERWAY_W[t.waterway] && !(closed && t.natural === 'water')) {
        if (t.tunnel) continue;
        const w = parseFloat(t.width) || WATERWAY_W[t.waterway];
        addLine(t.waterway === 'river' ? LINE.river : t.waterway === 'canal' ? LINE.canal : LINE.stream, geomToRing(e.geometry), Math.min(w, 60)); nLines++; continue;
      }
      if (t.aeroway === 'runway' && !closed) { addLine(LINE.runway, geomToRing(e.geometry), parseFloat(t.width) || 50); continue; }
      if (t.aeroway === 'taxiway' && !closed) { addLine(LINE.taxiway, geomToRing(e.geometry), parseFloat(t.width) || 22); continue; }
      if (t.man_made && /pier|breakwater|groyne/.test(t.man_made) && !closed) { addLine(LINE.pier, geomToRing(e.geometry), parseFloat(t.width) || (t.man_made === 'pier' ? 4 : 6)); continue; }
      if (!closed) continue;
      const cls = classifyArea(t); if (cls) addPolygon(cls, geomToRing(e.geometry));
    } else if (e.type === 'relation' && e.members) {
      const cls = classifyArea(t); if (!cls) continue;
      const outers = assembleRings(e.members, 'outer').map(geomToRing), inners = assembleRings(e.members, 'inner').map(geomToRing);
      for (const o of outers) addPolygon(cls, o, inners.filter((h) => h.length && pointInRing(h[0], o)));
    }
  }
  console.log('areas:', AREA_CLASSES.map((c) => `${c}=${meshes[c].polys}`).join(' '), `| waterway lines=${nLines}`);
}

// ================================================================ 3. roads
const ROAD = {
  motorway: [LINE.motorway, 11.5], motorway_link: [LINE.motorway, 7], trunk: [LINE.trunk, 10.5], trunk_link: [LINE.trunk, 7],
  primary: [LINE.primary, 10], primary_link: [LINE.primary, 6.5], secondary: [LINE.secondary, 9], secondary_link: [LINE.secondary, 6],
  tertiary: [LINE.tertiary, 7.5], tertiary_link: [LINE.tertiary, 5.5], residential: [LINE.residential, 5.5], unclassified: [LINE.residential, 5.5],
  living_street: [LINE.residential, 4.5], service: [LINE.service, 3.6], pedestrian: [LINE.pedestrian, 4.5],
};
async function buildRoads() {
  let n = 0, nw = 0; const stats = {};
  const widthOf = (t, base) => { const l = parseInt(t.lanes); return l > 0 && l < 9 ? Math.max(base * 0.7, l * 3.4 + 1) : base; };
  for (const e of await load('roads')) {
    const t = e.tags || {}, d = ROAD[t.highway]; if (!d || !e.geometry) continue;
    if (t.tunnel === 'yes' || t.area === 'yes' || /parking_aisle|driveway/.test(t.service || '')) continue;
    const bridge = t.bridge && t.bridge !== 'no';
    // bits 4-5: OSM layer of bridges (0-3), used to lift decks to their real level
    const layer = bridge ? Math.min(3, Math.max(0, parseInt(t.layer) || 1)) : 0;
    const flags = (bridge ? 1 : 0) | (t.oneway === 'yes' || t.highway === 'motorway' ? 4 : 0) | (layer << 4);
    addLine(d[0], geomToRing(e.geometry), widthOf(t, d[1]), flags); n++; stats[t.highway] = (stats[t.highway] || 0) + 1;
  }
  // arterial network beyond the detailed core (drawn faintly, gives the night view its horizon)
  const inCore = (p) => p[0] > CORE_M.x0 && p[0] < CORE_M.x1 && p[1] > CORE_M.z0 && p[1] < CORE_M.z1;
  for (const e of await load('roads_wide')) {
    const t = e.tags || {}, d = ROAD[t.highway]; if (!d || !e.geometry || t.tunnel === 'yes') continue;
    const pts = geomToRing(e.geometry); let run = [];
    const flush = () => { if (run.length > 1) { addLine(d[0], simplify(run, 2), widthOf(t, d[1]), 8 | (t.oneway === 'yes' || t.highway === 'motorway' ? 4 : 0)); nw++; } run = []; };
    for (const p of pts) { if (inCore(p)) flush(); else run.push(p); }
    flush();
  }
  console.log(`roads: ${n} core`, JSON.stringify(stats), `| ${nw} wide segments`);
}

// ================================================================ 4. buildings
const Q = 0.25; // metres per Int16 unit
const bMeta = [], bXY = []; const named = [];
function heightOf(t, area, r, r2) {
  const h = parseFloat(t.height); if (h > 2 && h < 400) return h;
  const lv = parseFloat(t['building:levels']); if (lv > 0 && lv < 100) return lv * 3.3 + 1.2;
  const b = t.building;
  if (b === 'apartments') return area > 400 ? (18 + r * 22) * 3.2 : 12 + r * 8;
  if (b === 'hotel') return area > 500 ? (9 + r * 14) * 3.4 : 14 + r * 4;
  if (b === 'office') return area > 500 ? (7 + r * 16) * 3.6 : 13 + r * 5;
  if (b === 'commercial' || b === 'retail' || b === 'supermarket') return area > 5000 ? 18 + r * 10 : 10 + r * 5;
  if (b === 'industrial' || b === 'warehouse' || b === 'hangar') return 8 + r * 5;
  if (/^(house|residential|detached|terrace|semidetached_house|bungalow|dormitory)$/.test(b)) return 6 + r * 3.5 + (r2 > 0.85 ? 3 : 0);
  if (/^(roof|shed|garage|garages|kiosk|carport|hut|greenhouse|cabin)$/.test(b)) return 3.2 + r;
  if (/^(school|university|college|hospital|public|government|civic|kindergarten|train_station|transportation|terminal)$/.test(b)) return 12 + r * 8;
  if (/^(mosque|church|temple|religious|cathedral|chapel|pagoda)$/.test(b)) return 10 + r * 7;
  if (area < 120) return 5 + r * 4; if (area < 500) return 7 + r * 5; if (area < 2500) return 9 + r * 7; return 10 + r * 8;
}
function kindOf(t, h, area) {
  const b = t.building;
  if (h >= 36) return 2;
  if (b === 'yes' && !t.amenity && !t.shop && !t.office) return area > 1400 ? 3 : area > 420 ? 1 : 0; // untagged: big sheds / shop-house rows / houses
  if (/^(roof|shed|garage|garages|kiosk|carport|hut|greenhouse|cabin)$/.test(b)) return 5;
  if (/^(industrial|warehouse|hangar)$/.test(b)) return 3;
  if (/^(commercial|retail|supermarket|office|hotel)$/.test(b) || t.shop || t.office) return 1;
  if (/^(school|university|college|hospital|public|government|civic|kindergarten|mosque|church|temple|religious|cathedral|chapel|pagoda|train_station|transportation|terminal)$/.test(b) || t.amenity) return 4;
  return 0;
}
function addBuilding(id, t, geom) {
  let r = closeRing(simplify(closeRing(geomToRing(geom)).concat([]), 0.15));
  if (r.length < 3) return; if (r.length > 600) r = closeRing(simplify(r, 1));
  let a = ringArea(r); if (Math.abs(a) < 9) return; if (a < 0) { r.reverse(); a = -a; }
  const q = []; for (const p of r) { const x = Math.round(p[0] / Q), z = Math.round(p[1] / Q); if (Math.abs(x) > 32760 || Math.abs(z) > 32760) return; const l = q[q.length - 1]; if (!l || l[0] !== x || l[1] !== z) q.push([x, z]); }
  if (q.length > 1 && q[0][0] === q[q.length - 1][0] && q[0][1] === q[q.length - 1][1]) q.pop();
  if (q.length < 3) return;
  const h = heightOf(t, a, hash(id), hash(id * 7 + 13)), kind = kindOf(t, h, a);
  bMeta.push(q.length, Math.min(65535, Math.round(h * 10)), kind, Math.floor(hash(id * 31 + 7) * 65536));
  for (const p of q) bXY.push(p[0], p[1]);
  if (t.name && (h > 30 || a > 3000)) { const cx = r.reduce((s, p) => s + p[0], 0) / r.length, cz = r.reduce((s, p) => s + p[1], 0) / r.length; named.push({ name: t.name, x: Math.round(cx), z: Math.round(cz), h: Math.round(h), area: Math.round(a), building: t.building }); }
}
async function buildBuildings() {
  const hist = [0, 0, 0, 0, 0, 0];
  for (const e of await load('buildings')) {
    const t = e.tags || {}; if (t.building === 'no' || t.location === 'underground') continue;
    const before = bMeta.length;
    if (e.type === 'way' && e.geometry) addBuilding(e.id, t, e.geometry);
    else if (e.type === 'relation' && e.members) for (const [i, ring] of assembleRings(e.members, 'outer').entries()) addBuilding(e.id * 16 + i, t, ring);
    for (let i = before; i < bMeta.length; i += 4) hist[bMeta[i + 2]]++;
  }
  console.log(`buildings: ${bMeta.length / 4}, verts ${bXY.length / 2}, kinds [house,commercial,highrise,industrial,public,shed] = ${hist.join(',')}`);
}

// ================================================================ 5. POIs
async function buildPois() {
  const out = [];
  for (const e of await load('pois')) {
    const t = e.tags || {}; const lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon; if (lat == null || !t.name) continue;
    const kind = t.shop || t.tourism || t.amenity || t.leisure || t.place || t.aeroway || t.building || t.landuse;
    out.push({ name: t.name, kind, lon: +lon.toFixed(6), lat: +lat.toFixed(6), x: Math.round(px(lon)), z: Math.round(pz(lat)) });
  }
  return out;
}

// ================================================================ write
await mkdir(OUT, { recursive: true });
await buildLand(); await buildAreas(); await buildRoads(); await buildBuildings();
const pois = await buildPois();

const sections = []; let offset = 0; const buffers = {};
function section(name, typed) {
  const pad = (8 - (offset % 8)) % 8; if (pad) { sections.push(Buffer.alloc(pad)); offset += pad; }
  buffers[name] = { offset, length: typed.length, type: typed.constructor.name };
  sections.push(Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength)); offset += typed.byteLength;
}
section('bldMeta', Uint16Array.from(bMeta)); section('bldXY', Int16Array.from(bXY));
section('lineMeta', Uint16Array.from(lineMeta)); section('lineXY', Float32Array.from(lineXY));
for (const c of AREA_CLASSES) { section(`area_${c}_xy`, Float32Array.from(meshes[c].xy)); section(`area_${c}_idx`, Uint32Array.from(meshes[c].idx)); }
await writeFile(path.join(OUT, 'scene.bin'), Buffer.concat(sections));
await writeFile(path.join(OUT, 'scene.json'), JSON.stringify({
  origin: { lon: LON0, lat: LAT0, kx: KX, kz: KZ }, core: { bbox: CORE, ...CORE_M }, wide: { bbox: WIDE, x0: px(WIDE[1]), x1: px(WIDE[3]), z0: pz(WIDE[2]), z1: pz(WIDE[0]) },
  buildingQuantum: Q, areaClasses: AREA_CLASSES, lineClasses: LINE, buffers,
  attribution: '© OpenStreetMap contributors (ODbL)',
}));
await writeFile(path.join(RAW, 'pois-index.json'), JSON.stringify({ pois, named }, null, 0));
console.log(`scene.bin ${(offset / 1e6).toFixed(1)} MB | pois ${pois.length}, named buildings ${named.length}`);
