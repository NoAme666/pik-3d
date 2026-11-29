// Loads the compact scene (public/data/scene.json + scene.bin) produced by tools/build-data.mjs.
export async function loadScene(onProgress = () => {}) {
  const base = import.meta.env.BASE_URL + 'data/';
  const meta = await (await fetch(base + 'scene.json')).json();
  const res = await fetch(base + 'scene.bin');
  if (!res.ok) throw new Error('scene.bin missing — run `npm run data:fetch && npm run data:build`');
  const total = +res.headers.get('content-length') || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    if (total) onProgress(got / total);
  }
  const bytes = new Uint8Array(got);
  let o = 0;
  for (const c of chunks) { bytes.set(c, o); o += c.length; }
  const TYPES = { Uint16Array, Int16Array, Uint32Array, Float32Array };
  const get = (name) => {
    const b = meta.buffers[name];
    return new TYPES[b.type](bytes.buffer, b.offset, b.length);
  };
  const { lon: lon0, lat: lat0, kx, kz } = meta.origin;
  return {
    meta,
    get,
    // world: +X east, +Z south, metres, origin at the centre of the core area
    lonLatToWorld: (lon, lat) => [(lon - lon0) * kx, -(lat - lat0) * kz],
    worldToLonLat: (x, z) => [lon0 + x / kx, lat0 - z / kz],
  };
}
