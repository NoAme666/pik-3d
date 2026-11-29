// Polyline -> flat ribbon mesh (roads, waterways, runways, piers).
// lines = { meta: Uint16Array[cls, nPts, width_dm, flags]*, xy: Float32Array[x, z]* }

/** make every triangle face +Y (in place) */
export function fixWindingUp(xz, index) {
  for (let i = 0; i < index.length; i += 3) {
    const a = index[i] * 2, b = index[i + 1] * 2, c = index[i + 2] * 2;
    const ny = (xz[b + 1] - xz[a + 1]) * (xz[c] - xz[a]) - (xz[b] - xz[a]) * (xz[c + 1] - xz[a + 1]);
    if (ny < 0) { const t = index[i + 1]; index[i + 1] = index[i + 2]; index[i + 2] = t; }
  }
  return index;
}

/** start offset (in points) of every line */
export function lineStarts(meta) {
  const n = meta.length / 4, starts = new Uint32Array(n);
  for (let i = 0, o = 0; i < n; i++) { starts[i] = o; o += meta[i * 4 + 1]; }
  return starts;
}

/**
 * @param filter (cls, flags) => boolean
 * @param opts.priority (cls, flags) => number  draw order, low first
 * @param opts.width (cls, flags, width) => number  carriageway width
 * @param opts.walk (cls, flags) => number  pavement width added on each side (default 0)
 * @param opts.height (line, along, total, flags) => number  deck height (optional)
 * @returns { xz, index, attr, ext, y, lines }
 *   attr = [along(m), side(-1..1, +1 = left of travel), cls, rand + 2*oneway] per vertex
 *   ext  = [half width incl. pavement (m), pavement width (m), line length (m)] per vertex
 *   y    = deck height per vertex (only with opts.height)
 *   lines = selected line indices in output order
 */
export function buildRibbons(lines, filter, opts = {}) {
  const { meta, xy } = lines;
  const n = meta.length / 4;
  const starts = lineStarts(meta);
  let nv = 0, ni = 0;
  const sel = [];
  for (let i = 0; i < n; i++) {
    const np = meta[i * 4 + 1];
    if (np > 1 && filter(meta[i * 4], meta[i * 4 + 3])) { sel.push(i); nv += np * 2; ni += (np - 1) * 6; }
  }
  if (opts.priority) {
    const pr = (i) => opts.priority(meta[i * 4], meta[i * 4 + 3]);
    sel.sort((a, b) => pr(a) - pr(b) || a - b);
  }
  const xz = new Float32Array(nv * 2), attr = new Float32Array(nv * 4), ext = new Float32Array(nv * 3), index = new Uint32Array(ni);
  const ys = opts.height ? new Float32Array(nv) : null;
  let v = 0, k = 0;
  for (const i of sel) {
    const cls = meta[i * 4], np = meta[i * 4 + 1], flags = meta[i * 4 + 3];
    let width = meta[i * 4 + 2] / 10;
    if (opts.width) width = opts.width(cls, flags, width);
    const walk = opts.walk ? opts.walk(cls, flags) : 0;
    const half = width / 2 + walk, s = starts[i] * 2;
    const rnd = ((Math.imul(i + 1, 2654435761) >>> 0) / 4294967296) * 0.999 + (flags & 4 ? 2 : 0);
    let total = 0;
    for (let j = 0; j < np - 1; j++) total += Math.hypot(xy[s + j * 2 + 2] - xy[s + j * 2], xy[s + j * 2 + 3] - xy[s + j * 2 + 1]);
    let along = 0, pdx = 0, pdz = 0;
    for (let j = 0; j < np; j++) {
      const x = xy[s + j * 2], z = xy[s + j * 2 + 1];
      let ndx = 0, ndz = 0, seg = 0;
      if (j < np - 1) { ndx = xy[s + j * 2 + 2] - x; ndz = xy[s + j * 2 + 3] - z; seg = Math.hypot(ndx, ndz) || 1e-6; ndx /= seg; ndz /= seg; }
      else { ndx = pdx; ndz = pdz; }
      if (j === 0) { pdx = ndx; pdz = ndz; }
      let tx = pdx + ndx, tz = pdz + ndz; const tl = Math.hypot(tx, tz);
      if (tl < 1e-4) { tx = ndx; tz = ndz; } else { tx /= tl; tz /= tl; }
      // left-of-travel normal (map view, north up); mitre-limited
      const nx = tz, nz = -tx;
      const m = 1 / Math.max(0.45, nx * ndz - nz * ndx);
      const ox = nx * half * m, oz = nz * half * m;
      xz[v * 2] = x + ox; xz[v * 2 + 1] = z + oz; xz[v * 2 + 2] = x - ox; xz[v * 2 + 3] = z - oz;
      attr.set([along, 1, cls, rnd, along, -1, cls, rnd], v * 4);
      ext.set([half, walk, total, half, walk, total], v * 3);
      if (ys) ys[v] = ys[v + 1] = opts.height(i, along, total, flags);
      if (j < np - 1) { index.set([v, v + 1, v + 2, v + 1, v + 3, v + 2], k); k += 6; }
      v += 2; along += seg; pdx = ndx; pdz = ndz;
    }
  }
  fixWindingUp(xz, index);
  return { xz, index, attr, ext, y: ys, lines: sel };
}
