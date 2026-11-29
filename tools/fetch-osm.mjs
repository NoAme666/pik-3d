// Fetch raw OpenStreetMap data for the PIK / PIK2 area via the Overpass API.
// Usage: node tools/fetch-osm.mjs [name ...]     (no args = fetch everything missing)
import { writeFile, stat, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RAW = path.join(ROOT, 'raw');

// Core area (detailed): south, west, north, east
export const CORE = [-6.135, 106.640, -6.000, 106.775];
// Wide area (coastline + trunk roads only, fades into the haze)
export const WIDE = [-6.36, 106.42, -5.84, 107.02];

const b = (a) => a.join(',');
const QUERIES = {
  count: `[out:json][timeout:120];(way["building"](${b(CORE)});relation["building"](${b(CORE)}););out count;way["highway"](${b(CORE)});out count;`,
  buildings: `[out:json][timeout:300][maxsize:1073741824];(way["building"](${b(CORE)});relation["building"]["type"="multipolygon"](${b(CORE)}););out tags geom qt;`,
  roads: `[out:json][timeout:300];way["highway"~"^(motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|residential|unclassified|living_street|service|pedestrian)$"](${b(CORE)});out tags geom qt;`,
  roads_wide: `[out:json][timeout:300];way["highway"~"^(motorway|trunk|primary)$"](${b(WIDE)});out tags geom qt;`,
  coast: `[out:json][timeout:300];way["natural"="coastline"](${b(WIDE)});out body geom qt;`,
  areas: `[out:json][timeout:300];(
    way["natural"~"^(water|wetland|wood|scrub|beach|sand|grassland)$"](${b(CORE)});
    relation["natural"~"^(water|wetland|wood|scrub|beach|sand)$"](${b(CORE)});
    way["landuse"](${b(CORE)});
    relation["landuse"](${b(CORE)});
    way["leisure"~"^(park|golf_course|pitch|garden|nature_reserve|marina|sports_centre|stadium)$"](${b(CORE)});
    relation["leisure"~"^(park|golf_course|nature_reserve)$"](${b(CORE)});
    way["waterway"](${b(CORE)});
    way["aeroway"](${b(CORE)});
    way["man_made"~"^(pier|breakwater|groyne|bridge)$"](${b(CORE)});
    way["golf"](${b(CORE)});
  );out tags geom qt;`,
  water_wide: `[out:json][timeout:300];(way["natural"="water"](${b(WIDE)});relation["natural"="water"](${b(WIDE)});way["waterway"~"^(river|canal)$"](${b(WIDE)}););out tags geom qt;`,
  pois: `[out:json][timeout:180];(
    nwr["name"]["shop"="mall"](${b(CORE)});
    nwr["name"]["tourism"](${b(CORE)});
    nwr["name"]["amenity"~"^(hospital|university|school|place_of_worship|marketplace|exhibition_centre|conference_centre|ferry_terminal|police|fire_station)$"](${b(CORE)});
    nwr["name"]["leisure"~"^(park|golf_course|marina|water_park|stadium|nature_reserve)$"](${b(CORE)});
    nwr["name"]["place"](${b(CORE)});
    nwr["name"]["aeroway"~"^(terminal|aerodrome)$"](${b(CORE)});
    nwr["name"]["building"~"^(apartments|hotel|office|commercial|retail)$"](${b(CORE)});
    nwr["name"]["landuse"~"^(residential|commercial|retail)$"](${b(CORE)});
  );out tags center qt;`,
};

const ENDPOINTS = [
  'https://overpass.openstreetmap.fr/api/interpreter',
  'https://z.overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

// heavy layers are fetched as an n x n grid of sub-boxes and merged (the public servers 502 on big answers)
const TILED = { buildings: 4, roads: 2, areas: 2 };

async function query(q, label) {
  let lastErr;
  for (let attempt = 0; attempt < 9; attempt++) {
    const url = ENDPOINTS[attempt % ENDPOINTS.length];
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'city-scene-builder/1.0', 'Accept': '*/*' },
        body: 'data=' + encodeURIComponent(q),
        signal: AbortSignal.timeout(240000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      const json = JSON.parse(await res.text());
      if (json.remark && /error|timed out/i.test(json.remark)) throw new Error(json.remark);
      return json;
    } catch (e) {
      lastErr = e;
      console.log(`  ${label} attempt ${attempt + 1} failed: ${e.message}`);
      await new Promise((r) => setTimeout(r, 3000 + attempt * 2500));
    }
  }
  throw lastErr;
}

async function run(name) {
  const out = path.join(RAW, `${name}.json`);
  if (name === 'count') { console.log(JSON.stringify((await query(QUERIES.count, 'count')).elements.map((e) => e.tags))); return; }
  try { const s = await stat(out); if (s.size > 100) { console.log(`skip ${name} (${(s.size / 1e6).toFixed(1)} MB cached)`); return; } } catch {}
  const t0 = Date.now();
  const n = TILED[name] || 1;
  const seen = new Set(), elements = [];
  for (let iy = 0; iy < n; iy++) for (let ix = 0; ix < n; ix++) {
    let q = QUERIES[name];
    if (n > 1) {
      const [s, w, nn, e] = CORE, dy = (nn - s) / n, dx = (e - w) / n;
      const box = [s + iy * dy, w + ix * dx, s + (iy + 1) * dy, w + (ix + 1) * dx].map((v) => v.toFixed(6)).join(',');
      q = q.replaceAll(b(CORE), box);
    }
    const json = await query(q, `${name}[${iy * n + ix + 1}/${n * n}]`);
    for (const el of json.elements) { const k = el.type[0] + el.id; if (!seen.has(k)) { seen.add(k); elements.push(el); } }
    if (n > 1) { console.log(`  ${name} tile ${iy * n + ix + 1}/${n * n}: ${json.elements.length} (total ${elements.length})`); await new Promise((r) => setTimeout(r, 1500)); }
  }
  const text = JSON.stringify({ elements });
  await writeFile(out, text);
  console.log(`ok ${name}: ${elements.length} elements, ${(text.length / 1e6).toFixed(1)} MB, ${((Date.now() - t0) / 1000).toFixed(0)}s`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await mkdir(RAW, { recursive: true });
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(QUERIES).filter((n) => n !== 'count');
  let failed = 0;
  for (const n of names) { try { await run(n); } catch (e) { failed++; console.log(`FAILED ${n}: ${e.message}`); } }
  process.exit(failed ? 1 : 0);
}